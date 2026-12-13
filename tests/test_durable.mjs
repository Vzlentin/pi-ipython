import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as ai from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import * as durable from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import emitted from "pi-ipython/durable";
import ipython from "../durable/index.ts";
import { preserveEnvironment, waitFor } from "./helpers.mjs";

const context = BACKGROUND_CONTEXT;
const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-ipython-durable-")));
const restoreEnvironment = preserveEnvironment("XDG_CACHE_HOME", "PI_IPYTHON_PERSISTENCE");

process.env.XDG_CACHE_HOME = join(root, "cache");

delete process.env.PI_IPYTHON_PERSISTENCE;

const faux = fauxProvider({ models: [{ id: "model" }] });
const models = createModels();

models.setProvider(faux.provider);

const store = join(root, "session.sqlite");
const blobs = join(root, "cache", "pi-ipython", "blobs");

/** The adapter's document, read by its kind, to check which record a conversation holds. */
const IpythonStateDoc = durable.defineDoc({
	kind: "pi-ipython.state",
	version: 1,
	scope: "conversation",
	history: "rewindable",
	fork: "asOf",
	initial: () => ({ record: null }),
});

/** The blob digests that `record` names. */
const valueBlobs = (record) => Object.values(record.entries).flatMap((entry) => (entry.blob ? [entry.blob] : []));

let turns = 0;

/** `[event name, conversation ID]` for every ipython event on the host bus, in order. */
const seen = [];

/** When set, the next cell-start listener commits a task-owned conversation and then writes this file. */
let commitMarker;

/**
 * When set, the next cell-start listener waits for this file, then runs an ipython call nested in that cell with its
 * api, and writes `<file>.done` when the nested call ends.
 */
let nestAfter;

/** The result of the last ipython call that the `caller` tool made through `executeTool`. */
let nested;

const caller = durable.defineTool({
	name: "caller",
	description: "Runs code through the ipython tool",
	parameters: { type: "object", required: ["code"], properties: { code: { type: "string" } } },
	async execute(args, api, context) {
		nested = await api.executeTool("ipython", { code: args.code }, context);

		return { output: [{ type: "text", text: "called" }] };
	},
});

/** The host's pi-ai without `Type`, as pi-ai 1.5.0 exports it. The entry must not need it. */
const { Type: _type, ...hostAi } = ai;

/** The JSON Schemas that models and nested callers see, equal to the TypeBox JSON of earlier releases. */
const PARAMETERS = {
	type: "object",
	required: ["code"],
	properties: { code: { type: "string", description: "Python or an IPython cell" } },
};

const STRUCTURED_OUTPUT = {
	type: "object",
	required: ["status", "output", "truncated", "notices"],
	properties: {
		status: {
			anyOf: [
				{ type: "string", const: "ok" },
				{ type: "string", const: "error" },
			],
			description: '"error" when the cell raised or was interrupted',
		},
		output: { type: "string", description: "Streams, display output and tracebacks, without ANSI codes" },
		executionCount: { type: "integer" },
		error: {
			type: "object",
			required: ["ename", "evalue"],
			properties: { ename: { type: "string" }, evalue: { type: "string" } },
		},
		truncated: { type: "boolean", description: "Only the tail of the output is kept" },
		fullOutputPath: { type: "string" },
		notices: {
			type: "array",
			items: { type: "string" },
			description: "Kernel restarts and checkpoint restores that happened before the cell ran",
		},
	},
};

/** A host process: a Harness over the store, with the ipython extension that `factory` builds. */
async function openHost(options, factory = ipython) {
	const events = new EventEmitter();

	for (const name of ["ipython:cell-start", "ipython:cell-end", "ipython:kernel-starting"]) {
		events.on(name, (data) => seen.push([name, String(data.conversationId)]));
	}

	events.on("ipython:cell-start", ({ api, context }) => {
		const marker = commitMarker;

		if (marker === undefined) return;
		commitMarker = undefined;
		api
			.commit((tx) => tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } }), context)
			.then(
				() => writeFileSync(marker, ""),
				(error) => console.error("commit from cell-start failed:", error),
			);
	});
	events.on("ipython:cell-start", ({ api, context }) => {
		const marker = nestAfter;

		if (marker === undefined) return;
		nestAfter = undefined;
		waitFor(() => existsSync(marker))
			.then(() => api.executeTool("ipython", { code: "pass" }, context))
			.catch(() => {})
			.finally(() => writeFileSync(`${marker}.done`, ""));
	});
	const tool = factory({ durable, ai: hostAi, events }, options);
	const [ipythonTool] = tool.extensions[0].tools;
	assert.deepEqual(ipythonTool.parameters, PARAMETERS);
	assert.deepEqual(ipythonTool.structuredOutputSchema, STRUCTURED_OUTPUT);
	const registry = durable.createRegistry();

	for (const extension of tool.extensions) registry.install(extension);
	registry.install(durable.defineExtension({ name: "caller", tools: [caller] }));
	const harness = await durable.Harness.open(await openNodeSqliteStorage(store), { models, registry }, context);

	const conversation = await harness.root(context, {
		agent: { model: { provider: "faux", modelId: "model" }, cwd: root },
	});

	return {
		conversation,
		/** The committed record in the document of `conversationId`, or null. */
		async record(conversationId = conversation.id) {
			return (await harness.snapshot(IpythonStateDoc, conversationId, context))?.record ?? null;
		},
		async close() {
			try {
				await harness.close(context);
			} finally {
				await tool.close();
			}
		},
	};
}

/** The events of one turn, which must be exactly a start and an end for `id`. */
function assertPaired(from, id) {
	assert.deepEqual(seen.slice(from), [
		["ipython:cell-start", id],
		["ipython:cell-end", id],
	]);
}

/** The count of kernels that started for `id` since the event at index `from`. */
function kernelStarts(from, id) {
	return seen.slice(from).filter(([name, conversation]) => name === "ipython:kernel-starting" && conversation === id)
		.length;
}

/** Resolves after `ms` milliseconds. */
function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Starts one model turn that runs `code` as a call of `tool`; returns its submission. */
async function submitCell(conversation, code, tool = "ipython") {
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall(tool, { code }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	turns += 1;

	return conversation.submit({ type: "input", content: `turn ${turns}`, requestId: `turn-${turns}` }, context);
}

/** One model turn that runs `code` as a call of `tool`; returns the call's result as the model saw it. */
async function cell(conversation, code, tool = "ipython") {
	const submission = await submitCell(conversation, code, tool);
	const settled = await submission.wait(context);
	assert.equal(settled.status, "done", `turn ${turns} was not answered: ${settled.reason ?? ""}`);
	const page = await conversation.entries({}, 20, undefined, context);
	const entry = page.items.find((item) => durable.ToolResultEntry.is(item));
	assert.ok(entry, `turn ${turns} has no tool result`);
	const message = entry.model[0];
	const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	const images = message.content.filter((part) => part.type === "image");

	return { text, images, content: message.content, isError: message.isError === true, entryId: entry.id };
}

try {
	let host = await openHost();

	try {
		const id = String(host.conversation.id);
		let from = seen.length;
		const first = await cell(host.conversation, "x = 41\nprint(hs.__name__)");
		assert.equal(first.isError, false, first.text);
		assert.match(first.text, /^headstart$/m);
		assert.deepEqual(
			seen.slice(from),
			[
				["ipython:cell-start", id],
				["ipython:kernel-starting", id],
				["ipython:cell-end", id],
			],
			"cell-start comes before the kernel exists, and kernel-starting names the conversation",
		);

		const marker = join(root, "committed");
		commitMarker = marker;
		from = seen.length;
		const poll = `import os, time\nfor _ in range(500):\n    if os.path.exists(${JSON.stringify(marker)}): break\n    time.sleep(0.01)\nprint(x + 1)\nprint(os.path.exists(${JSON.stringify(marker)}))`;
		const reuse = await cell(host.conversation, poll);
		assert.match(reuse.text, /^42$/m, "state carries across cells of one conversation");
		assert.doesNotMatch(reuse.text, /ipython_state_restored/, "a live kernel on the same branch needs no restore");
		assert.match(
			reuse.text,
			/^True$/m,
			"the api from cell-start commits a task-owned conversation while the cell runs",
		);
		assertPaired(from, id);

		from = seen.length;
		const exception = await cell(host.conversation, "raise ValueError('bad input')");
		assert.equal(exception.isError, true);
		assert.match(exception.text, /ValueError/);
		assertPaired(from, id);

		from = seen.length;
		const crash = await cell(host.conversation, "import os; os._exit(17)");
		assert.equal(crash.isError, true, "a lost kernel is an error result");
		assert.match(crash.text, /kernel state was lost/);
		assertPaired(from, id);

		from = seen.length;
		const recovered = await cell(host.conversation, "print(x)");
		assert.ok(
			seen.slice(from).some((event) => event[0] === "ipython:kernel-starting" && event[1] === id),
			"the restarted kernel names the conversation",
		);
		assert.equal(recovered.isError, false, recovered.text);
		assert.match(recovered.text, /<ipython_kernel_reset>/, "the next cell reports the lost kernel");
		assert.match(recovered.text, /<ipython_state_restored>/, "the next cell restores the checkpoint");
		assert.match(recovered.text, /^41$/m);
	} finally {
		await host.close();
	}

	// A new process on the same store finds the checkpoints in the conversation's document.
	host = await openHost();

	try {
		const reopened = await cell(host.conversation, "print(x * 2)");
		assert.equal(reopened.isError, false, reopened.text);
		assert.match(reopened.text, /<ipython_state_restored>/);
		assert.match(reopened.text, /^82$/m);

		const before = await cell(host.conversation, "x = 7");
		await cell(host.conversation, "x = 8");
		const fork = await host.conversation.fork(before.entryId, { ownership: { kind: "ownerless" } }, context);
		const from = seen.length;
		const forked = await cell(fork, "print(x)");
		assert.deepEqual(
			seen.slice(from),
			[
				["ipython:cell-start", String(fork.id)],
				["ipython:kernel-starting", String(fork.id)],
				["ipython:cell-end", String(fork.id)],
			],
			"a fork's kernel names the fork",
		);
		assert.match(forked.text, /<ipython_state_restored>/, "a fork restores its own history");
		assert.match(forked.text, /^7$/m, "the fork sees the state at its fork entry");

		const child = await cell(fork, "x = 70");
		await cell(fork, "x = 71");
		const grandchild = await fork.fork(child.entryId, { ownership: { kind: "ownerless" } }, context);
		assert.match(
			(await cell(grandchild, "print(x)")).text,
			/^70$/m,
			"a fork of a fork sees the state at its fork entry",
		);
		assert.match((await cell(fork, "print(x)")).text, /^71$/m, "the first fork keeps its own state");

		const main = await cell(host.conversation, "print(x)");
		assert.match(main.text, /^8$/m, "the parent keeps its own state");

		const figure = await cell(host.conversation, "import matplotlib.pyplot as plt; plt.plot([1, 2])");
		assert.equal(figure.isError, false, figure.text);
		assert.deepEqual(
			figure.content.map((part) => part.type),
			["text", "image"],
		);
		assert.equal(figure.images[0].mimeType, "image/png", "a figure reaches the model as a PNG after the text");

		const long = await cell(host.conversation, "for i in range(3000): print(f'line {i}')");
		assert.equal(long.isError, false, long.text);
		assert.match(long.text, /^line 2999$/m, "long output keeps its end");
		assert.doesNotMatch(long.text, /^line 999$/m, "long output loses its start");

		const saved = long.text.match(
			/\[info\] \[Output truncated: showing the last 2000 of 3000 lines.*Full output saved to: ([^\]]+)\]/,
		);

		assert.ok(saved, "a diagnostic names the file with the full output");
		assert.equal(readFileSync(saved[1], "utf8").trimEnd().split("\n").length, 3000);
		assert.doesNotMatch(long.text, /Output truncated to its end/, "the harness does not cut the tail again");

		await cell(host.conversation, "print(6 * 7)", "caller");
		assert.equal(nested.isError, false, JSON.stringify(nested));
		assert.equal(nested.structuredOutput.status, "ok");
		assert.equal(nested.structuredOutput.output, "42\n", "a tool gets the CellResult of a nested cell");

		await cell(host.conversation, "raise ValueError('bad')", "caller");
		assert.equal(nested.isError, true, JSON.stringify(nested));
		assert.equal(nested.structuredOutput.status, "error");
		assert.equal(nested.structuredOutput.error.ename, "ValueError", "a nested exception is data in the CellResult");
	} finally {
		await host.close();
	}

	// An idle kernel stops; the next cell starts a new one and restores from the document.
	host = await openHost({ idleTimeoutMs: 200 });

	try {
		const id = String(host.conversation.id);
		await cell(host.conversation, "y = 5");
		await new Promise((resolve) => setTimeout(resolve, 600));
		const from = seen.length;
		const later = await cell(host.conversation, "print(y + 1)");
		assert.deepEqual(
			seen.slice(from),
			[
				["ipython:cell-start", id],
				["ipython:kernel-starting", id],
				["ipython:cell-end", id],
			],
			"the cell after an idle stop starts a new kernel",
		);
		assert.equal(later.isError, false, later.text);
		assert.match(later.text, /<ipython_state_restored>/);
		assert.match(later.text, /^6$/m);
	} finally {
		await host.close();
	}

	// A cell that runs longer than the idle timeout keeps its kernel, and the next cell finds the same kernel.
	host = await openHost({ idleTimeoutMs: 800 });

	try {
		const id = String(host.conversation.id);
		await cell(host.conversation, "z = 1");
		const from = seen.length;
		const slow = await cell(host.conversation, "import time\ntime.sleep(1.4)\nz += 1");
		assert.equal(slow.isError, false, slow.text);
		const next = await cell(host.conversation, "print(z)");
		assert.equal(next.isError, false, next.text);
		assert.match(next.text, /^2$/m, "the slow cell ran to its end on the live kernel");
		assert.doesNotMatch(next.text, /ipython_state_restored/, "the live kernel needs no restore");
		assert.equal(kernelStarts(from, id), 0, "no kernel stops while a cell runs longer than the idle timeout");
	} finally {
		await host.close();
	}

	// Cells that come before the idle timeout ends keep the same kernel for longer than the idle timeout.
	host = await openHost({ idleTimeoutMs: 800 });

	try {
		const id = String(host.conversation.id);
		const from = seen.length;
		const started = Date.now();
		await cell(host.conversation, "n = 0");

		for (let index = 0; index < 6; index += 1) {
			await sleep(300);
			const step = await cell(host.conversation, "n += 1\nprint(n)");
			assert.equal(step.isError, false, step.text);
			assert.doesNotMatch(step.text, /ipython_state_restored/, "each cell finds the live kernel");
		}

		assert.ok(Date.now() - started > 1_600, "the cells span more than twice the idle timeout");
		assert.match((await cell(host.conversation, "print(n)")).text, /^6$/m);
		assert.equal(kernelStarts(from, id), 1, "each cell resets the idle timeout");
	} finally {
		await host.close();
	}

	// The end of a nested call does not stop the kernel while the cell around it still runs.
	host = await openHost({ idleTimeoutMs: 800 });

	try {
		const id = String(host.conversation.id);
		await cell(host.conversation, "w = 1");
		const marker = join(root, "nest-ready");
		nestAfter = marker;
		const from = seen.length;

		const outer = await cell(
			host.conversation,
			`import os, pathlib, time
pathlib.Path(${JSON.stringify(marker)}).touch()
while not os.path.exists(${JSON.stringify(`${marker}.done`)}):
    time.sleep(0.01)
time.sleep(1.4)
w += 1`,
		);

		assert.equal(outer.isError, false, outer.text);
		assert.ok(
			seen.slice(from).filter(([name]) => name === "ipython:cell-start").length === 2,
			"a nested call ran in the cell",
		);
		const next = await cell(host.conversation, "print(w)");
		assert.match(next.text, /^2$/m, "the outer cell ran to its end on the live kernel");
		assert.doesNotMatch(next.text, /ipython_state_restored/);
		assert.equal(kernelStarts(from, id), 0, "the kernel stays while the outer cell runs");
	} finally {
		nestAfter = undefined;
		await host.close();
	}

	// close() cancels the idle timers, so no idle stop runs after it.
	const idleMs = 657;
	const realSetTimeout = globalThis.setTimeout;
	let idleFires = 0;

	globalThis.setTimeout = (callback, delay, ...args) =>
		realSetTimeout(
			delay === idleMs
				? (...values) => {
						idleFires += 1;
						callback(...values);
					}
				: callback,
			delay,
			...args,
		);

	try {
		host = await openHost({ idleTimeoutMs: idleMs });
		await cell(host.conversation, "v = 1");
		await host.close();
		assert.equal(idleFires, 0, "the idle timer was still pending when close() ran");
		await sleep(idleMs + 500);
		assert.equal(idleFires, 0, "no idle timer fires after close()");
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}

	// A failed save keeps the live namespace, and the document gets only records whose blobs are on disk.
	host = await openHost();

	try {
		await cell(host.conversation, "a = 1");
		const before = await host.record();
		chmodSync(blobs, 0o500);
		let unsaved;

		try {
			unsaved = await cell(host.conversation, "b = 'unsaved b'");
		} finally {
			chmodSync(blobs, 0o700);
		}

		assert.equal(unsaved.isError, false, unsaved.text);
		assert.deepEqual(await host.record(), before, "a failed save commits no record");
		const live = await cell(host.conversation, "print(a, b)");
		assert.equal(live.isError, false, live.text);
		assert.match(live.text, /^1 unsaved b$/m, "a failed save leaves the live namespace alone");
		assert.doesNotMatch(live.text, /ipython_state_restored/);
		assert.match(live.text, /checkpoint for the previous cell was not saved/, "the next cell reports the failed save");
	} finally {
		await host.close();
	}

	// After a failed save, the next successful save is committed, and a new kernel or a fork restores from it.
	host = await openHost();

	try {
		await cell(host.conversation, "c = 'c'");
		chmodSync(blobs, 0o500);

		try {
			await cell(host.conversation, "d = 'd'");
		} finally {
			chmodSync(blobs, 0o700);
		}

		const saved = await cell(host.conversation, "e = 'e'");
		const newest = await host.record();

		for (const name of ["c", "d", "e"]) assert.ok(name in newest.entries, `the record after the failure has ${name}`);

		for (const digest of valueBlobs(newest))
			assert.ok(existsSync(join(blobs, digest)), "each blob of the record is on disk");
		const fork = await host.conversation.fork(saved.entryId, { ownership: { kind: "ownerless" } }, context);
		const forked = await cell(fork, "print(c, d, e)");
		assert.match(forked.text, /<ipython_state_restored>/);
		assert.match(forked.text, /^c d e$/m, "the fork restores the record saved after the failure");
	} finally {
		await host.close();
	}

	host = await openHost();

	try {
		const reopened = await cell(host.conversation, "print(c, d, e)");
		assert.match(reopened.text, /<ipython_state_restored>/);
		assert.match(reopened.text, /^c d e$/m, "a new kernel restores the record saved after the failure");
	} finally {
		await host.close();
	}

	// A save that the abort of its turn cancels keeps the live namespace for the next cell.
	host = await openHost();

	try {
		await cell(host.conversation, "f = 1");
		const ready = join(root, "save-ready");

		const delayed = `import pathlib as _pathlib, time as _time
class DelayedSave:
    def __reduce__(self):
        _pathlib.Path(${JSON.stringify(ready)}).touch()
        while True:
            _time.sleep(0.025)
delayed = DelayedSave()
g = 2`;

		const submission = await submitCell(host.conversation, delayed);
		await waitFor(() => existsSync(ready));
		await host.conversation.abort(context);
		await submission.wait(context);
		const next = await cell(host.conversation, "del delayed\nprint(f, g)");
		assert.equal(next.isError, false, next.text);
		assert.match(next.text, /^1 2$/m, "a cancelled save leaves the live namespace alone");
		assert.doesNotMatch(next.text, /ipython_state_restored/);
	} finally {
		await host.close();
	}

	// A cell that the abort of its turn interrupts returns its own result with the output so far, and the next cell keeps
	// its names. The idle stop still ends the kernel after it, and the next kernel restores the committed record.
	host = await openHost({ idleTimeoutMs: 1_500 });

	try {
		const pid = Number((await cell(host.conversation, "import os\nx = 1\nprint(os.getpid())")).text.match(/^\d+$/m)[0]);
		const ready = join(root, "abort-ready");

		const submission = await submitCell(
			host.conversation,
			`import pathlib, time
print("before abort")
y = 2
pathlib.Path(${JSON.stringify(ready)}).touch()
time.sleep(60)`,
		);

		await waitFor(() => existsSync(ready));
		await host.conversation.abort(context);
		await submission.wait(context);
		const page = await host.conversation.entries({}, 20, undefined, context);
		const entry = page.items.find((item) => durable.ToolResultEntry.is(item));
		const [message] = entry.model;
		const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		const codes = entry.data.diagnostics.map((diagnostic) => diagnostic.code);
		assert.match(text, /^before abort$/m, "the result has the output so far");
		assert.match(text, /interrupted, kernel state preserved/, "the result is the cell's interrupted result");
		assert.equal(message.isError, true);
		assert.equal(message.details?.status, "error", "the result has the cell's details");
		assert.ok(codes.includes("aborted"), "the model still sees the abort");
		assert.ok(!codes.includes("tool_error"), "the cell did not throw");

		const next = await cell(host.conversation, "print(x, y)");
		assert.equal(next.isError, false, next.text);
		assert.match(next.text, /^1 2$/m, "the next cell keeps the names of the interrupted cell");
		assert.doesNotMatch(next.text, /ipython_state_restored/);

		await waitFor(() => {
			try {
				process.kill(pid, 0);

				return false;
			} catch {
				return true;
			}
		});
		const restored = await cell(host.conversation, "print(x, y)");
		assert.match(restored.text, /<ipython_state_restored>/, "the idle stop ended the kernel after the abort");
		assert.match(restored.text, /^1 2$/m, "the next kernel restores the record of the cell after the abort");
	} finally {
		await host.close();
	}

	// A value whose load kills the kernel each time is skipped after two kills. The kills document keeps the count, so a
	// reopened store and a fork skip it with no kill, and its blob stays.
	host = await openHost();
	let stubborn;
	let stubbornBlob;

	try {
		stubborn = await cell(
			host.conversation,
			"class Stubborn:\n    def __setstate__(self, state): __import__('os')._exit(1)\nstubborn = Stubborn()\nstubborn.v = 1\nkept = 5",
		);
		stubbornBlob = join(blobs, (await host.record()).entries.stubborn.blob);
	} finally {
		await host.close();
	}

	host = await openHost();

	try {
		const id = String(host.conversation.id);
		const from = seen.length;
		const recovered = await cell(host.conversation, "print(kept, 'stubborn' in globals())");
		assert.match(recovered.text, /^5 False$/m);
		assert.match(recovered.text, /stubborn \(loading it killed the kernel 2 times/);
		assert.equal(kernelStarts(from, id), 3, "a first kill leaves a second chance, and the second kill skips");
		assert.ok(existsSync(stubbornBlob), "a value that kills the kernel keeps its blob");
	} finally {
		await host.close();
	}

	host = await openHost();

	try {
		const fork = await host.conversation.fork(stubborn.entryId, { ownership: { kind: "ownerless" } }, context);
		const from = seen.length;
		const forked = await cell(fork, "print(kept, 'stubborn' in globals())");
		assert.match(forked.text, /^5 False$/m);
		assert.match(forked.text, /stubborn \(loading it killed the kernel 2 times/);
		assert.doesNotMatch(forked.text, /ipython_kernel_reset/);
		assert.equal(kernelStarts(from, String(fork.id)), 1, "the fork skips the value with no kill");
	} finally {
		await host.close();
	}

	// A bad cache limit fails when the host builds the tool, not at the first cell.
	assert.throws(() => ipython({ durable, ai, events: new EventEmitter() }, { cache: { maxBytes: 0 } }), RangeError);

	// A host sets the cache limits. A blob that they expire gives one line for its name, and the other names restore.
	host = await openHost({ cache: { maxAgeMs: 24 * 60 * 60 * 1000 } });
	let expiring;
	let expired;

	try {
		await cell(host.conversation, "aged = 'aged value'");
		expired = join(blobs, (await host.record()).entries.aged.blob);
		expiring = await cell(host.conversation, "fresh = 'fresh value'");
		const time = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		utimesSync(expired, time, time);
		await cell(host.conversation, "del aged");
		assert.equal(existsSync(expired), false, "the next snapshot deletes a blob older than the host's age limit");
	} finally {
		await host.close();
	}

	host = await openHost();

	try {
		const fork = await host.conversation.fork(expiring.entryId, { ownership: { kind: "ownerless" } }, context);
		const restored = await cell(fork, "print(fresh, 'aged' in globals())");
		assert.match(restored.text, /^fresh value False$/m);
		assert.equal(restored.text.match(/expired from the cache/g)?.length, 1);
		assert.match(restored.text, /aged \(expired from the cache, run its cell again\)/);
	} finally {
		await host.close();
	}

	// The emitted JS of the package export runs a cell like the TS source.
	host = await openHost(undefined, emitted);

	try {
		const result = await cell(host.conversation, "print(6 * 7)");
		assert.equal(result.isError, false);
		assert.match(result.text, /^42$/m);
	} finally {
		await host.close();
	}

	console.log(
		"durable: cells, exceptions, kernel crash, host bus events, reopened store, forks, forks of forks, idle stop, idle timeout reset, long and nested cells kept, idle timers cleared on close, long output, nested calls, failed save, cancelled save, interrupted cell, kill counts, host cache limits and the emitted export passed",
	);
} finally {
	restoreEnvironment();
	rmSync(root, { recursive: true, force: true });
}

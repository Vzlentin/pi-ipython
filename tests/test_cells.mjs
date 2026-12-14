import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { KernelRuntime } from "../core/kernel-runtime.ts";
import { CellsView } from "../extensions/cells.ts";
import ipythonExtension from "../extensions/ipython.ts";
import { preserveEnvironment, waitFor } from "./helpers.mjs";

const restoreEnvironment = preserveEnvironment("MULTIPLEXER", "HERDR_ENV", "PI_IPYTHON_PERSISTENCE");

delete process.env.MULTIPLEXER;

delete process.env.HERDR_ENV;

const connectionDirectory = mkdtempSync(join(tmpdir(), "pi-cells-test-"));
const firstConnection = join(connectionDirectory, "first.json");
const secondConnection = join(connectionDirectory, "second.json");
const childPidLog = join(connectionDirectory, "uv-children.pids");

writeFileSync(firstConnection, JSON.stringify({ key: "test-key", iopub_port: 12345 }));

writeFileSync(secondConnection, JSON.stringify({ key: "next-test-key", iopub_port: 23456 }));

// Fake `uv` that behaves like `uv tool run`: spawns a child process in the same process group and waits for it.
const uvPath = join(connectionDirectory, "uv");

writeFileSync(
	uvPath,
	`#!/bin/sh
sleep 60 &
child=$!
printf '%s\\n' "$child" >> '${childPidLog}'
trap 'kill "$child" 2>/dev/null; exit 0' TERM INT
wait "$child"
`,
	{ mode: 0o700 },
);

const isAlive = (pid) => {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
};

const readChildPids = () =>
	existsSync(childPidLog) ? readFileSync(childPidLog, "utf8").trim().split("\n").filter(Boolean).map(Number) : [];

const calls = [];
const lastScript = () => calls.at(-1).args.at(-1);
const spawned = [];
let failPlace;
let onPlace;

const pi = {
	async exec(command, args, options) {
		calls.push({ command, args, cwd: options.cwd, timeout: options.timeout });
		assert.equal(options.timeout, 10_000);

		if (onPlace) {
			onPlace();
			await new Promise((_resolve, reject) =>
				options.signal.addEventListener("abort", () => reject(new Error("placement cancelled")), { once: true }),
			);
		}

		if (failPlace) return failPlace;

		const separator = args.indexOf("--");
		assert.notEqual(separator, -1);
		const placed = args.slice(separator + 1);
		assert.equal(placed[0], "sh");
		assert.equal(placed[1], "-c");

		// Detached matches Rex/hc PTY panes where the placed command is its own process-group leader.
		const child = spawn(placed[0], placed.slice(1), {
			cwd: options.cwd,
			detached: true,
			stdio: "ignore",
			env: { ...process.env, PATH: `${connectionDirectory}:${process.env.PATH}` },
		});

		child.unref();
		spawned.push(child);

		return { code: 0, stdout: "", stderr: "" };
	},
};

const cleanupSpawned = () => {
	for (const child of spawned) {
		if (child.pid && isAlive(child.pid)) {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		}
	}

	for (const pid of readChildPids()) {
		if (isAlive(pid)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	}
};

const cwd = process.cwd();
const view = new CellsView(pi);
let unrelated;

try {
	view.begin("print('hello')\n42");
	view.output("hel");
	view.output("hello\n");
	view.output("hello\n");
	view.note("children completed: 1/2");
	view.output("");
	view.output("\x1b[31mreplacement\x1b[0m\n\x1b]52;c;clipboard\x07\x00");
	view.finish("ok");

	// Without MULTIPLEXER, /cells falls back to `harness place side -- ...`.
	await Promise.all([view.toggle(cwd, firstConnection), view.toggle(cwd, firstConnection)]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].command, "harness");
	assert.deepEqual(calls[0].args.slice(0, 3), ["place", "side", "--"]);
	assert.equal(calls[0].cwd, cwd);

	const script = calls[0].args.at(-1);
	assert.match(
		script,
		/; \/bin\/cat '[^']+'; exec 'env' 'JUPYTER_PATH=[^']+\/pi-ipython\/python\/[0-9a-f]{16}\/share\/jupyter' 'uv' 'tool' 'run' .*'--from' 'euporie==2\.10\.4' 'euporie-console' '--connection-file' /,
	);
	assert.match(
		script,
		/'--kernel-name' 'python3' '--show-remote-inputs' '--show-remote-outputs' '--no-mouse-support' '--no-lsp'$/,
	);

	const file = script.match(/cat '([^']+)';/)[1];
	const pidFile = join(dirname(file), "console.pid");
	const connectionCopy = script.match(/'--connection-file' '([^']+)'/)[1];
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(statSync(connectionCopy).mode & 0o777, 0o600);
	assert.notEqual(connectionCopy, firstConnection);
	assert.equal(readFileSync(connectionCopy, "utf8"), readFileSync(firstConnection, "utf8"));

	const text = readFileSync(file, "utf8");
	assert.match(text, />>> print\('hello'\)\n\.\.\. 42/);
	assert.equal(text.split("hello\n").length - 1, 1);
	assert.match(text, /children completed: 1\/2/);
	assert.match(text, /output cleared\/replaced/);
	assert.match(text, /replacement/);
	assert.doesNotMatch(text, /clipboard/);
	assert.equal(text.includes("\x1b"), false);
	assert.equal(text.includes("\x00"), false);
	assert.match(text, /Cell 1 \| ok/);

	// The console and its child process are both running, and toggle OFF reaps the process group.
	const firstPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(isAlive(firstPid));
	await waitFor(() => readChildPids().length >= 1);
	const firstChildPid = readChildPids().at(-1);
	assert.ok(isAlive(firstChildPid));

	// A shell alias must not replace history output with an interactive pager.
	const aliasDir = mkdtempSync(join(connectionDirectory, "alias-"));
	writeFileSync(join(aliasDir, "uv"), "#!/bin/sh\nprintf 'viewer started\\n'\n", { mode: 0o700 });
	const aliasScript = script.replace(pidFile, join(aliasDir, "alias.pid"));

	const launched = await promisify(execFile)(
		"bash",
		["--noprofile", "--norc", "-c", 'shopt -s expand_aliases\nalias cat=false\neval "$1"', "cells-test", aliasScript],
		{ env: { ...process.env, PATH: `${aliasDir}:${process.env.PATH}` }, timeout: 5_000 },
	);

	assert.equal(launched.stdout, `\x1b[2J\x1b[3J\x1b[H${text}viewer started\n`);

	// Toggle OFF kills both the uv process and its child, and cleans up pid/connection files.
	await view.toggle(cwd, firstConnection);
	assert.equal(calls.length, 1);
	await waitFor(() => !isAlive(firstPid) && !isAlive(firstChildPid));
	assert.equal(existsSync(pidFile), false);
	assert.equal(existsSync(connectionCopy), false);

	// History continues recording while closed, and MULTIPLEXER overrides `harness place`.
	process.env.MULTIPLEXER = "  my-mux   --pane  ";
	view.begin("second cell while hidden");
	view.finish("error: cancelled; kernel state lost");
	await view.toggle(cwd, firstConnection);
	assert.equal(calls.length, 2);
	assert.equal(calls[1].command, "my-mux");
	assert.deepEqual(calls[1].args.slice(0, 3), ["--pane", "side", "--"]);
	assert.match(readFileSync(file, "utf8"), /Cell 2 \| error: cancelled; kernel state lost/);

	// If the user closes the console manually, toggling opens a fresh one instead of silently returning.
	const secondPid = Number(readFileSync(pidFile, "utf8").trim());
	process.kill(-secondPid, "SIGTERM");
	await waitFor(() => !isAlive(secondPid));
	await view.toggle(cwd, firstConnection);
	assert.equal(calls.length, 3);
	const thirdPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(isAlive(thirdPid));

	// Guard against PID reuse: if the recorded PID now belongs to an unrelated process, do not kill it.
	process.kill(-thirdPid, "SIGTERM");
	await waitFor(() => !isAlive(thirdPid));
	unrelated = spawn("sleep", ["60"], { stdio: "ignore" });
	writeFileSync(pidFile, `${unrelated.pid}\n`);
	await view.toggle(cwd, firstConnection);
	assert.equal(isAlive(unrelated.pid), true, "unrelated process must not be killed on PID reuse");
	assert.equal(calls.length, 4);

	// Shutdown kills the live console, deletes the temp directory, and ignores later calls.
	const fourthPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(isAlive(fourthPid));
	await view.shutdown();
	await waitFor(() => !isAlive(fourthPid));
	assert.equal(existsSync(file), false);
	view.begin("must not recreate the file");
	await view.toggle(cwd, firstConnection);
	assert.equal(existsSync(file), false);
} finally {
	unrelated?.kill("SIGKILL");
	await view.shutdown();
}

// Missing harness (empty stderr) reports a clear hint, and failures clean up and recover.
delete process.env.MULTIPLEXER;

const failed = new CellsView(pi);

try {
	failPlace = { code: 1, stdout: "", stderr: "" };
	await assert.rejects(failed.toggle(cwd, firstConnection), /set MULTIPLEXER or install harness/);

	process.env.MULTIPLEXER = "custom-mux";
	failPlace = { code: 1, stdout: "", stderr: "mux socket closed\n" };
	await assert.rejects(failed.toggle(cwd, firstConnection), /mux socket closed/);

	failPlace = undefined;
	await failed.toggle(cwd, firstConnection);
	const pidFile = join(dirname(lastScript().match(/cat '([^']+)';/)[1]), "console.pid");
	const livePid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(isAlive(livePid));
	await failed.shutdown();
	await waitFor(() => !isAlive(livePid));
} finally {
	failPlace = undefined;
	delete process.env.MULTIPLEXER;
	await failed.shutdown();
}

// Shutdown racing with placement cancels startup cleanly.
const racing = new CellsView(pi);

const waiting = new Promise((resolve) => {
	onPlace = resolve;
});

const opening = racing.toggle(cwd, firstConnection);

await waiting;

const rejected = assert.rejects(opening, /placement cancelled/);

await racing.shutdown();

await rejected;

onPlace = undefined;

// Transcript caps at 16 MiB.
const limited = new CellsView(pi);

try {
	await limited.toggle(cwd, firstConnection);
	const file = lastScript().match(/cat '([^']+)';/)[1];
	limited.begin("output flood");
	limited.output("x".repeat(16 * 1024 * 1024));
	limited.note("must not append after the cap");
	assert.match(readFileSync(file, "utf8"), /History limit reached/);
	assert.doesNotMatch(readFileSync(file, "utf8"), /must not append/);
} finally {
	await limited.shutdown();
}

// A new kernel (after a reset) replaces the running console instead of toggling it off.
const live = new CellsView(pi);

try {
	await live.toggle(cwd, firstConnection);
	const script = calls.at(-1).args.at(-1);
	const copy = script.match(/'--connection-file' '([^']+)'/)[1];
	const pidFile = join(dirname(copy), "console.pid");
	const firstPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(isAlive(firstPid));
	const beforeCount = calls.length;

	await live.toggle(cwd, secondConnection);
	assert.equal(calls.length, beforeCount + 1);
	await waitFor(() => !isAlive(firstPid));
	const secondPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(isAlive(secondPid));
	assert.equal(readFileSync(copy, "utf8"), readFileSync(secondConnection, "utf8"));

	await live.toggle(cwd, secondConnection);
	await waitFor(() => !isAlive(secondPid));
	assert.equal(existsSync(copy), false);
	assert.equal(existsSync(firstConnection), true);
} finally {
	await live.shutdown();
}

// Exercise the real tool wiring without a model, a kernel process, or HERDR_ENV.
let tool;
let shortcut;
const commands = new Map();
const events = new Map();
const notices = [];

process.env.PI_IPYTHON_PERSISTENCE = "0";

delete process.env.HERDR_ENV;

delete process.env.MULTIPLEXER;

ipythonExtension({
	...pi,
	events: { emit() {} },
	registerTool(value) {
		tool = value;
	},
	registerCommand(name, value) {
		commands.set(name, value);
	},
	registerShortcut(key, value) {
		assert.equal(key, "ctrl+shift+i");
		assert.ok(value.handler instanceof Function);
		shortcut = value.handler;
	},
	on(name, handler) {
		events.set(name, handler);
	},
});

const ctx = {
	mode: "tui",
	cwd: process.cwd(),
	modelRegistry: {},
	sessionManager: { getBranch: () => [] },
	ui: {
		setWidget() {},
		notify(...args) {
			notices.push(args);
		},
	},
};

const execute = KernelRuntime.prototype.execute;
const getConnectionFile = KernelRuntime.prototype.getConnectionFile;
let connectionRequests = 0;
let executions = 0;
let outputDirectory;

try {
	KernelRuntime.prototype.getConnectionFile = async () => {
		connectionRequests++;

		return firstConnection;
	};

	KernelRuntime.prototype.execute = async (_id, _code, _cwd, _signal, progress, output) => {
		executions++;
		progress("Starting IPython kernel...");
		output("streamed output\n");

		return {
			kernelReset: true,
			result: { status: "ok", executionCount: 1, output: "streamed output\n", images: [], imagesDropped: 0 },
		};
	};

	// Non-tui modes warn on /cells without invoking a multiplexer.
	const beforeHeadless = calls.length;
	await commands.get("cells").handler("", { ...ctx, mode: "print" });
	assert.equal(calls.length, beforeHeadless);
	assert.equal(notices.length, 1);
	assert.match(notices[0][0], /requires interactive Pi/);
	notices.length = 0;

	// In tui mode without HERDR_ENV, cells still record history before /cells is opened.
	const result = await tool.execute("cell", { code: "answer = 42" }, undefined, () => {}, ctx);
	assert.equal(result.details.status, "ok");
	await commands.get("cells").handler("", ctx);
	assert.equal(connectionRequests, 1);
	const script = calls.at(-1).args.at(-1);
	assert.match(script, /'euporie-console' '--connection-file'/);
	const file = script.match(/cat '([^']+)';/)[1];
	const pidFile = join(dirname(file), "console.pid");
	const openPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(isAlive(openPid));
	assert.match(readFileSync(file, "utf8"), />>> answer = 42/);
	assert.match(readFileSync(file, "utf8"), /streamed output/);
	assert.match(readFileSync(file, "utf8"), /Starting IPython kernel/);
	assert.match(readFileSync(file, "utf8"), /ipython_kernel_reset/);

	await commands.get("cells").handler("", ctx);
	await waitFor(() => !isAlive(openPid));

	await tool.execute("hidden", { code: "print('while closed')" }, undefined, () => {}, ctx);
	await shortcut(ctx);
	const shortcutPid = Number(readFileSync(pidFile, "utf8").trim());
	assert.ok(isAlive(shortcutPid));
	assert.match(readFileSync(file, "utf8"), />>> print\('while closed'\)/);
	assert.equal(executions, 2);
	assert.equal(connectionRequests, 3);

	KernelRuntime.prototype.execute = async () => {
		throw new Error("cancelled; kernel state lost");
	};

	await assert.rejects(
		tool.execute("cancel", { code: "await pending" }, undefined, () => {}, ctx),
		/cancelled/,
	);
	assert.match(readFileSync(file, "utf8"), /Cell 3 \| error: Error: cancelled; kernel state lost/);
	assert.deepEqual(notices, []);

	// A failed removal of saved output is reported, and the console still closes.
	KernelRuntime.prototype.execute = async () => ({
		kernelReset: false,
		result: { status: "ok", executionCount: 4, output: "line\n".repeat(3000), images: [], imagesDropped: 0 },
	});
	const long = await tool.execute("long", { code: "print('line\\n' * 3000, end='')" }, undefined, () => {}, ctx);
	outputDirectory = dirname(long.details.fullOutputPath);
	chmodSync(outputDirectory, 0o500);
	assert.ok(isAlive(shortcutPid));
	await assert.rejects(events.get("session_shutdown")(), (error) => String(error.path).startsWith(outputDirectory));
	await waitFor(() => !isAlive(shortcutPid));
	assert.equal(existsSync(file), false);
} finally {
	KernelRuntime.prototype.execute = execute;
	KernelRuntime.prototype.getConnectionFile = getConnectionFile;
	await events.get("session_shutdown")();

	if (outputDirectory) {
		chmodSync(outputDirectory, 0o700);
		rmSync(outputDirectory, { recursive: true, force: true });
	}
}

if (process.argv.includes("--kernel")) {
	const kernel = new KernelRuntime({ events: { emit() {} } });
	const kernelView = new CellsView(pi);
	let recoveredConnection;

	try {
		const first = await kernel.getConnectionFile(cwd, undefined, () => {});
		assert.equal(existsSync(first), true);
		await kernelView.toggle(cwd, first);
		const firstPidFile = join(dirname(lastScript().match(/cat '([^']+)';/)[1]), "console.pid");
		const firstPid = Number(readFileSync(firstPidFile, "utf8").trim());
		assert.ok(isAlive(firstPid));

		await assert.rejects(
			kernel.execute(
				"crash",
				"import os; os._exit(1)",
				cwd,
				undefined,
				() => {},
				() => {},
			),
			/kernel state was lost/,
		);
		recoveredConnection = await kernel.getConnectionFile(cwd, undefined, () => {});
		assert.notEqual(recoveredConnection, first);
		assert.equal(existsSync(first), false);
		await kernelView.toggle(cwd, recoveredConnection);
		await waitFor(() => !isAlive(firstPid));
		const secondPid = Number(readFileSync(firstPidFile, "utf8").trim());
		assert.ok(isAlive(secondPid));

		const recovered = await kernel.execute(
			"recovered",
			"saved = 42\nprint(saved)",
			cwd,
			undefined,
			() => {},
			() => {},
		);

		assert.equal(recovered.kernelReset, true);
		assert.equal(recovered.result.output.trim(), "42");

		await kernelView.shutdown();
		await waitFor(() => !isAlive(secondPid));
		assert.equal(existsSync(recoveredConnection), true);

		const next = await kernel.execute(
			"after-close",
			"print(saved + 1)",
			cwd,
			undefined,
			() => {},
			() => {},
		);

		assert.equal(next.kernelReset, false);
		assert.equal(next.result.output.trim(), "43");
	} finally {
		await kernelView.shutdown();
		await kernel.shutdown();
	}

	assert.equal(existsSync(recoveredConnection), false);
	await assert.rejects(
		kernel.getConnectionFile(cwd, undefined, () => {}),
		/shutting down/,
	);
}

cleanupSpawned();

rmSync(connectionDirectory, { recursive: true, force: true });

restoreEnvironment();

console.log(
	"cells: MULTIPLEXER and harness place fallback, PID reaping and reuse protection, transcript recording, toggle and shutdown passed",
);

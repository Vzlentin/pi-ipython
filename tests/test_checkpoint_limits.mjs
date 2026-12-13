import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createExtensionHarness, createKernel, preserveEnvironment, runKernel } from "./helpers.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-ipython-limits-")));
const restoreEnvironment = preserveEnvironment("XDG_CACHE_HOME", "PI_IPYTHON_PERSISTENCE");

process.env.XDG_CACHE_HOME = join(root, "cache");

delete process.env.PI_IPYTHON_PERSISTENCE;

try {
	const base = join(root, "state");
	mkdirSync(base, { mode: 0o700 });
	const kernel = createKernel();

	try {
		await kernel.start(root, undefined, () => {});
		await kernel.evaluate(`__import__('pi_ipython_state').initialize(get_ipython(), ${JSON.stringify(base)})`);

		const setup = await runKernel(
			kernel,
			`
import asyncio, functools, pickle, math
value = 10
def f(): return value
functions = {f}
keys = {f: 'function key'}
partial = functools.partial(f)
def make(x):
    def inner(): return x + value
    return inner
closure = make(2)
class Slotted:
    __slots__ = ('fn',)
slotted = Slotted()
slotted.fn = f
class Stateful:
    def __getstate__(self): return {}
    def __setstate__(self, state): self.n = math.sqrt(value * value)
stateful = Stateful()
class Buffer:
    def __reduce_ex__(self, protocol):
        return bytes, (pickle.PickleBuffer(bytes(1100000)),)
buffer = Buffer()
class Estimated:
    nbytes = 65 * 1024 * 1024
    def __reduce__(self): raise AssertionError('must not pickle estimate')
estimated = Estimated()
wrapped = [bytes(65 * 1024 * 1024)]
file = open(${JSON.stringify(join(root, "resource"))}, 'w+')
task = asyncio.create_task(asyncio.sleep(60))
a1 = a2 = a3 = a4 = a5 = bytes(63 * 1024 * 1024)
`,
			root,
		);

		assert.equal(setup.result.status, "ok", setup.result.output);
		const snapshot = await kernel.evaluate("__import__('pi_ipython_state').snapshot()");
		assert.match(snapshot.skipped.estimated, /64 MB.*size estimate/);
		assert.match(snapshot.skipped.wrapped, /64 MB/);
		assert.match(snapshot.skipped.file, /live file resource/);
		assert.match(snapshot.skipped.task, /live Task/);
		assert.match(snapshot.skipped.a5, /checkpoint full/);

		const values = Object.values(snapshot.entries).filter((entry) => entry.kind === "value");
		assert.ok(values.reduce((total, entry) => total + entry.bytes, 0) <= 256 * 1024 * 1024);
		assert.equal(snapshot.entries.buffer.kind, "value");
		assert.equal(snapshot.entries.math.kind, "module");
		const arrays = ["a1", "a2", "a3", "a4"].map((name) => snapshot.entries[name].blob);
		assert.equal(new Set(arrays).size, 1);
		const blobRoot = join(base, "pi-ipython", "blobs");

		const diskBytes = readdirSync(blobRoot).reduce((total, name) => total + statSync(join(blobRoot, name)).size, 0);

		assert.ok(diskBytes < 70 * 1024 * 1024, `expected deduplicated disk use, saw ${diskBytes}`);

		await runKernel(kernel, "%reset -f", root);
		await kernel.evaluate("__import__('pi_ipython_state').clear()");

		for (const [name, entry] of Object.entries(snapshot.entries)) {
			const payload = JSON.stringify(JSON.stringify([name, entry]));

			const reason = await kernel.evaluate(
				`__import__('pi_ipython_state').load(*__import__('json').loads(${payload}))`,
			);

			assert.equal(reason, null, name);
		}

		const loaded = await runKernel(
			kernel,
			"value = 25\nprint(next(iter(functions))(), next(iter(keys))(), partial(), closure(), slotted.fn(), stateful.n, len(buffer), len(a4))",
			root,
		);

		assert.equal(loaded.result.output.trim(), `25 25 25 27 25 10.0 1100000 ${63 * 1024 * 1024}`);
		await runKernel(
			kernel,
			"task.cancel() if 'task' in globals() else None\nfile.close() if 'file' in globals() else None",
			root,
		);
	} finally {
		await kernel.shutdown();
	}

	// A hung unpickler is interrupted after its load deadline; the other names restore on the same kernel.
	const hangRoot = join(root, "hang");
	mkdirSync(hangRoot);
	process.env.XDG_CACHE_HOME = join(hangRoot, "cache");
	const manager = SessionManager.inMemory(hangRoot);
	let extension = createExtensionHarness({ root: hangRoot, sessionManager: manager });
	await extension.cell(
		"class Hang:\n    def __setstate__(self, state): __import__('time').sleep(60)\nhang = Hang()\nhang.v = 1\nkept = 5",
	);
	await extension.shutdown("reload");
	extension = createExtensionHarness({ root: hangRoot, sessionManager: manager });

	try {
		const hung = await extension.cell("print('kept' in globals(), 'hang' in globals())");
		assert.match(hung.text, /^True False$/m);
		assert.match(hung.text, /hang \(restore failed: .*10s/i);
		assert.equal(hung.details.kernelReset, false);
		assert.equal((await extension.cell("print(1 + 1)")).text.trim(), "2");
	} finally {
		await extension.shutdown();
	}

	// A value whose load kills the kernel once gets a second chance, and loads.
	const flakyRoot = join(root, "flaky");
	mkdirSync(flakyRoot);
	process.env.XDG_CACHE_HOME = join(flakyRoot, "cache");
	const flakyManager = SessionManager.inMemory(flakyRoot);
	extension = createExtensionHarness({ root: flakyRoot, sessionManager: flakyManager });
	await extension.cell(
		[
			"class Flaky:",
			"    def __setstate__(self, state):",
			`        marker = __import__('pathlib').Path(${JSON.stringify(join(flakyRoot, "killed-once"))})`,
			"        if not marker.exists():",
			"            marker.touch()",
			"            __import__('os')._exit(1)",
			"        self.__dict__.update(state)",
			"flaky = Flaky()",
			"flaky.v = 3",
			"kept = 5",
		].join("\n"),
	);
	await extension.shutdown("reload");
	extension = createExtensionHarness({ root: flakyRoot, sessionManager: flakyManager });

	try {
		const second = await extension.cell("print(kept, flaky.v)");
		assert.equal(second.details.kernelReset, true);
		assert.match(second.text, /^5 3$/m);
		assert.doesNotMatch(second.text, /Not restored: flaky/);
	} finally {
		await extension.shutdown();
	}

	// A value whose load kills the kernel each time is skipped after two kills, and its blob stays. A return to its
	// branch skips it with no kill.
	const stubbornRoot = join(root, "stubborn");
	mkdirSync(stubbornRoot);
	process.env.XDG_CACHE_HOME = join(stubbornRoot, "cache");
	const stubbornManager = SessionManager.inMemory(stubbornRoot);
	extension = createExtensionHarness({ root: stubbornRoot, sessionManager: stubbornManager });

	const original = await extension.cell(
		[
			"class Stubborn:",
			"    def __setstate__(self, state): __import__('os')._exit(1)",
			"stubborn = Stubborn()",
			"stubborn.v = 1",
			"kept = 5",
		].join("\n"),
	);

	const stubbornBlob = join(
		stubbornRoot,
		"cache",
		"pi-ipython",
		"blobs",
		original.details.record.entries.stubborn.blob,
	);

	await extension.shutdown("reload");
	extension = createExtensionHarness({ root: stubbornRoot, sessionManager: stubbornManager });

	try {
		const recovered = await extension.cell("fresh = 1\nprint(kept, 'stubborn' in globals())");
		assert.equal(recovered.details.kernelReset, true);
		assert.match(recovered.text, /^5 False$/m);
		assert.match(recovered.text, /stubborn \(loading it killed the kernel 2 times/);
		assert.equal(existsSync(stubbornBlob), true, "a value that kills the kernel keeps its blob");
		const next = await extension.cell("print(kept)");
		assert.equal(next.details.kernelReset, false);
		assert.equal(next.text.trim(), "5");

		stubbornManager.branch(original.entryId);
		const returned = await extension.cell("print(kept, 'fresh' in globals(), 'stubborn' in globals())");
		assert.equal(returned.details.kernelReset, false, "the skip needs no third kill");
		assert.match(returned.text, /^5 False False$/m);
		assert.match(returned.text, /stubborn \(loading it killed the kernel 2 times/);
	} finally {
		await extension.shutdown();
	}

	// The next process has no counts, but the newest record no longer names the value.
	extension = createExtensionHarness({ root: stubbornRoot, sessionManager: stubbornManager });

	try {
		const reloaded = await extension.cell("print(kept)");
		assert.equal(reloaded.details.kernelReset, false);
		assert.match(reloaded.text, /^5$/m);
	} finally {
		await extension.shutdown();
	}
} finally {
	rmSync(root, { recursive: true, force: true });
	restoreEnvironment();
}

console.log(
	"checkpoint limits: buffers, rebound functions, live resources, per-value/total caps, dedup, hung load, second chance after one kill and skip after two kills passed",
);

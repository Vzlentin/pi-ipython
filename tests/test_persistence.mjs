import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { cacheLimits, createRuntime } from "../core/persistence.ts";
import { PYTHON_PATH, syncEnvironment } from "../core/python.ts";
import { createExtensionHarness, preserveEnvironment, runKernel, waitFor } from "./helpers.mjs";

function delayedSerialization(ready, release) {
	return `
import pathlib as _pathlib, time as _time
class DelayedSave:
    def __reduce__(self):
        _pathlib.Path(${JSON.stringify(ready)}).touch()
        while not _pathlib.Path(${JSON.stringify(release)}).exists():
            _time.sleep(0.025)
        return (int, (42,))
delayed = DelayedSave()`;
}

function processExists(id, group = false) {
	try {
		process.kill(group ? -id : id, 0);

		return true;
	} catch (error) {
		if (error.code === "ESRCH") return false;
		throw error;
	}
}

// A spawned host gets its own XDG_CACHE_HOME, so it links the Python environment of this process into that cache.
function createHostRoot(hostRoot) {
	const environment = dirname(dirname(PYTHON_PATH));
	const environments = join(hostRoot, "cache", "pi-ipython", "python");
	mkdirSync(environments, { recursive: true, mode: 0o700 });
	symlinkSync(environment, join(environments, basename(environment)));
}

async function ownerDeath(base, mode) {
	const hostRoot = join(base, `owner-death-${mode}`);
	createHostRoot(hostRoot);
	const ready = join(hostRoot, "ready");
	const idsPath = join(hostRoot, "ids.json");
	const release = join(hostRoot, "release");

	if (mode === "launch") {
		writeFileSync(join(hostRoot, "sitecustomize.py"), "import time\ntime.sleep(60)\n");
	}

	const recordIds = `
import os as _os, json as _json, pathlib as _pathlib
_pathlib.Path(${JSON.stringify(idsPath)}).write_text(_json.dumps({
    'bridgePid': _os.getppid(), 'bridgePgid': _os.getpgid(_os.getppid()),
    'kernelPid': _os.getpid(), 'kernelPgid': _os.getpgid(0),
}))`;

	const quietCell = `__import__('pathlib').Path(${JSON.stringify(ready)}).touch()\n__import__('time').sleep(60)`;
	const code = mode === "checkpoint" ? delayedSerialization(ready, release) : quietCell;

	const stalledCleanup = `
import pathlib, runpy, time
from jupyter_client import KernelManager
def stalled_shutdown(self, **kwargs):
    pathlib.Path(${JSON.stringify(ready)}).touch()
    time.sleep(60)
KernelManager.shutdown_kernel = stalled_shutdown
runpy.run_path(${JSON.stringify(fileURLToPath(new URL("../core/bridge.py", import.meta.url)))}, run_name='__main__')`;

	const stalledLaunch = `
import json, os, pathlib, runpy, signal, time
from jupyter_client.provisioning import local_provisioner
original_launch = local_provisioner.launch_kernel
def stalled_launch(*args, **kwargs):
    process = original_launch(*args, **dict(kwargs, independent=True))
    pathlib.Path(${JSON.stringify(idsPath)}).write_text(json.dumps({
        'bridgePid': os.getpid(), 'bridgePgid': os.getpgid(0),
        'kernelPid': process.pid, 'kernelPgid': os.getpgid(process.pid),
    }))
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    pathlib.Path(${JSON.stringify(ready)}).touch()
    time.sleep(60)
    return process
local_provisioner.launch_kernel = stalled_launch
runpy.run_path(${JSON.stringify(fileURLToPath(new URL("../core/bridge.py", import.meta.url)))}, run_name='__main__')`;

	const hostCode = ["cleanup", "launch"].includes(mode)
		? `
import { spawn } from 'node:child_process';
const bridge = spawn(${JSON.stringify(PYTHON_PATH)}, ['-I', '-c', ${JSON.stringify(mode === "launch" ? stalledLaunch : stalledCleanup)}], {
    detached: true, cwd: ${JSON.stringify(hostRoot)},
    env: { ...process.env, PI_IPYTHON_OWNER_PID: String(process.pid) },
    stdio: ['pipe', 'ignore', 'inherit'],
});
bridge.stdin.end([
    { type: 'startup', code: [] },
    { type: 'execute', request_id: 'ids', code: ${JSON.stringify(recordIds)}, cwd: ${JSON.stringify(hostRoot)} },
    { type: 'shutdown' },
].map((message) => JSON.stringify(message) + '\\n').join(''));
await new Promise((resolve) => bridge.on('exit', resolve));
`
		: `
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createExtensionHarness, waitFor } from ${JSON.stringify(new URL("./helpers.mjs", import.meta.url).href)};
import { existsSync } from 'node:fs';
const root = ${JSON.stringify(hostRoot)};
const harness = createExtensionHarness({
    root, sessionManager: SessionManager.inMemory(root),
    startup: (event) => { if (${JSON.stringify(mode)} === 'startup') event.startupCode.push(${JSON.stringify(`${recordIds}\n${quietCell}`)}); },
});
await harness.cell(${JSON.stringify(recordIds)});
// The result of a cell waits for its save, which the checkpoint mode blocks.
const pending = harness.cell(${JSON.stringify(code)});
pending.catch(() => {});
if (${JSON.stringify(mode)} !== 'checkpoint') await pending;
await waitFor(() => existsSync(${JSON.stringify(ready)}));
const closing = harness.shutdown();
process.send('shutdown_started');
await closing;
`;

	const env = { ...process.env, XDG_CACHE_HOME: join(hostRoot, "cache") };

	if (mode === "launch") env.PYTHONPATH = hostRoot;

	const host = spawn(process.execPath, ["--no-warnings", "--input-type=module", "--eval", hostCode], {
		env,
		stdio: ["ignore", "pipe", "pipe", "ipc"],
	});

	let diagnostics = "";
	let shutdownStarted = false;
	let ids;
	host.stdout.on("data", (chunk) => {
		diagnostics += chunk;
	});
	host.stderr.on("data", (chunk) => {
		diagnostics += chunk;
	});
	host.on("message", (message) => {
		shutdownStarted ||= message === "shutdown_started";
	});

	try {
		await waitFor(() => {
			assert.equal(host.exitCode, null, diagnostics);
			assert.equal(host.signalCode, null, diagnostics);

			return existsSync(ready) && (mode !== "checkpoint" || shutdownStarted);
		}, 60_000);
		ids = JSON.parse(readFileSync(idsPath, "utf8"));

		for (const [name, id] of Object.entries(ids)) {
			assert.ok(Number.isSafeInteger(id) && id > 1, name);
			assert.ok(processExists(id, name.endsWith("Pgid")), name);
		}

		assert.notEqual(ids.bridgePgid, ids.kernelPgid);
		const killedAt = performance.now();
		assert.equal(host.kill("SIGKILL"), true);
		await waitFor(() => Object.entries(ids).every(([name, id]) => !processExists(id, name.endsWith("Pgid"))), 5_000);
		assert.ok(performance.now() - killedAt <= 5_000, `${mode}: owner-death cleanup exceeded five seconds`);
	} finally {
		// Emergency cleanup runs only after the disappearance assertion.
		host.kill("SIGKILL");

		if (!ids && existsSync(idsPath)) ids = JSON.parse(readFileSync(idsPath, "utf8"));

		for (const pgid of [ids?.kernelPgid, ids?.bridgePgid]) {
			if (pgid) {
				try {
					process.kill(-pgid, "SIGKILL");
				} catch {}
			}
		}
	}
}

async function signalShutdown(base, mode) {
	const hostRoot = join(base, `signal-${mode}`);
	createHostRoot(hostRoot);
	const ready = join(hostRoot, "ready");
	const release = join(hostRoot, "release");
	const idsPath = join(hostRoot, "ids.json");
	const nativeExit = ["native", "recreate", "failed-close"].includes(mode);

	const recordIds = `
import os as _os, json as _json, pathlib as _pathlib
_pathlib.Path(${JSON.stringify(idsPath)}).write_text(_json.dumps({
    'bridgePid': _os.getppid(), 'bridgePgid': _os.getpgid(_os.getppid()),
    'kernelPid': _os.getpid(), 'kernelPgid': _os.getpgid(0),
}))`;

	const hostCode = `
import assert from 'node:assert/strict';
import { chmodSync, existsSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { createExtensionHarness, waitFor } from ${JSON.stringify(new URL("./helpers.mjs", import.meta.url).href)};
const mode = ${JSON.stringify(mode)};
// Keep import-time exit hooks in the recreated-runtime native-exit case.
if (mode !== 'recreate') process.removeAllListeners('SIGTERM');
const root = ${JSON.stringify(hostRoot)};
const harness = createExtensionHarness({
    root, sessionManager: SessionManager.inMemory(root),
    startup: (event) => event.startupCode.push(${JSON.stringify(recordIds)}),
});
let closing;
let closed = false;
const shutdown = () => closing ??= harness.shutdown().then(() => {
    closed = true;
    process.send('shutdown_complete');
}).then(() => process.send('cleanup_complete'));
// Keep the host alive even after all kernel work has stopped.
setInterval(() => {}, 1_000);
if (!${nativeExit} && mode !== 'sigint') process.once('SIGTERM', shutdown);
if (mode === 'sigint') process.on('SIGINT', () => process.send('signal_received'));
if (mode === 'recreate' || mode === 'failed-close') {
    const first = await harness.cell(${JSON.stringify("print('line\\n' * 3000, end='')")});
    const outputDirectory = dirname(first.details.fullOutputPath);
    if (mode === 'failed-close') {
        chmodSync(outputDirectory, 0o500);
        try {
            await assert.rejects(harness.shutdown(), (error) => error.path?.startsWith(outputDirectory));
        } finally {
            chmodSync(outputDirectory, 0o700);
            rmSync(outputDirectory, { recursive: true, force: true });
        }
    } else await harness.shutdown();
}
if (mode === 'restart') {
    await harness.cell('value = 42');
    await assert.rejects(harness.cell("__import__('os')._exit(0)"), /lost|stopped/);
}
// The result of this cell waits for its blocked save, so the host does not await it.
harness.cell(${JSON.stringify(delayedSerialization(ready, release))}).catch(() => {});
await waitFor(() => existsSync(${JSON.stringify(ready)}), 45_000);
if (mode !== 'initiating') {
    shutdown();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(closed, false, 'shutdown must be draining the blocked checkpoint');
}
process.send('ready');
`;

	const host = spawn(process.execPath, ["--no-warnings", "--input-type=module", "--eval", hostCode], {
		env: { ...process.env, XDG_CACHE_HOME: join(hostRoot, "cache") },
		stdio: ["ignore", "pipe", "pipe", "ipc"],
	});

	const exited = new Promise((resolve) => host.once("exit", (code, signal) => resolve({ code, signal })));
	const messages = new Set();
	let diagnostics = "";
	let ids;
	host.stdout.on("data", (chunk) => {
		diagnostics += chunk;
	});
	host.stderr.on("data", (chunk) => {
		diagnostics += chunk;
	});
	host.on("message", (message) => messages.add(message));

	const assertAlive = () => {
		assert.equal(host.exitCode, null, diagnostics);
		assert.equal(host.signalCode, null, diagnostics);
	};

	try {
		await waitFor(() => {
			assertAlive();

			return existsSync(ready) && messages.has("ready");
		}, 60_000);
		ids = JSON.parse(readFileSync(idsPath, "utf8"));

		for (const [name, id] of Object.entries(ids)) {
			assert.ok(Number.isSafeInteger(id) && id > 1, name);
			assert.ok(processExists(id, name.endsWith("Pgid")), name);
		}

		const signalledAt = performance.now();
		assert.equal(host.kill(mode === "sigint" ? "SIGINT" : "SIGTERM"), true);

		if (mode === "sigint") {
			await waitFor(() => messages.has("signal_received"), 2_000);
			await new Promise((resolve) => setTimeout(resolve, 250));
			assertAlive();
			assert.equal(messages.has("shutdown_complete"), false, "SIGINT must not interrupt the checkpoint drain");

			for (const [name, id] of Object.entries(ids)) assert.ok(processExists(id, name.endsWith("Pgid")), name);
			writeFileSync(release, "release");
		}

		await waitFor(
			() => {
				if (!nativeExit) assertAlive();

				const completed = nativeExit
					? host.signalCode !== null
					: messages.has("shutdown_complete") && messages.has("cleanup_complete");

				return completed && Object.entries(ids).every(([name, id]) => !processExists(id, name.endsWith("Pgid")));
			},
			mode === "sigint" ? 10_000 : 2_000,
		).catch((error) => {
			throw new Error(
				`${mode}: messages=${[...messages]}, processes=${JSON.stringify(Object.entries(ids).filter(([name, id]) => processExists(id, name.endsWith("Pgid"))))}\n${diagnostics}`,
				{ cause: error },
			);
		});

		if (mode !== "sigint")
			assert.ok(performance.now() - signalledAt <= 2_000, `${mode}: shutdown exceeded two seconds`);

		if (nativeExit) assert.deepEqual(await exited, { code: null, signal: "SIGTERM" });
		else assertAlive();
		assert.equal(diagnostics, "");
	} finally {
		// Do not let owner-death cleanup satisfy the shutdown assertions.
		host.kill("SIGKILL");
		await exited;

		if (!ids && existsSync(idsPath)) ids = JSON.parse(readFileSync(idsPath, "utf8"));

		for (const pgid of [ids?.kernelPgid, ids?.bridgePgid]) {
			if (pgid) {
				try {
					process.kill(-pgid, "SIGKILL");
				} catch {}
			}
		}
	}
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-ipython-persistence-")));
const restoreEnvironment = preserveEnvironment("XDG_CACHE_HOME", "PI_IPYTHON_PERSISTENCE");
const cache = join(root, "cache");

process.env.XDG_CACHE_HOME = cache;

delete process.env.PI_IPYTHON_PERSISTENCE;

const blobs = (base = cache) => join(realpathSync(base), "pi-ipython", "blobs");

/** A host for the core procedure, as a third host would write it. `check` runs inside each commit. */
function createHost(check = () => {}) {
	const records = [];
	const kills = new Map();
	let killReads = 0;

	return {
		records,
		get killReads() {
			return killReads;
		},
		read: async () => records.at(-1),
		async commit(record) {
			check(record);
			records.push(record);
		},
		kills: {
			read: async () => {
				killReads += 1;

				return kills;
			},
			count: async (key) => void kills.set(key, (kills.get(key) ?? 0) + 1),
		},
	};
}

const valueBlobs = (record) => Object.values(record.entries).flatMap((entry) => (entry.blob ? [entry.blob] : []));

const startup = (event) =>
	event.startupCode.push("import threading\nbaseline_lock = threading.Lock()\nstartup_value = 99");

// The spawned hosts link the Python environment of this process, so it must exist before the first host starts.
await syncEnvironment(undefined, () => {});

const manager = SessionManager.inMemory(root);
let extension = createExtensionHarness({ root, sessionManager: manager, startup });

try {
	for (const mode of ["drain", "initiating", "native", "sigint", "recreate", "failed-close", "restart"]) {
		await signalShutdown(root, mode);
	}

	const ownerDeathFailures = [];

	for (const mode of ["cell", "checkpoint", "startup", "cleanup", "launch"]) {
		try {
			await ownerDeath(root, mode);
		} catch (error) {
			ownerDeathFailures.push(new Error(mode, { cause: error }));
		}
	}

	if (ownerDeathFailures.length) throw new AggregateError(ownerDeathFailures, "owner-death cleanup failed");

	// Functions, classes, modules, and ordinary values round-trip; resources and baseline names do not.
	const setup = await extension.cell(`
import functools, math as mm, socket
value = 41
items = [1, {'answer': 42}]
_private = 'secret'
def f(): return value
def locked(): return baseline_lock.locked()
def recurse(n): return 1 if n == 0 else n * recurse(n - 1)
def make(x):
    def inner(): return x + value
    return inner
closure = make(2)
functions = {f}
partial = functools.partial(f)
class Box:
    def __init__(self, x): self.x = x
    def answer(self): return self.x + value
box = Box(1)
generator = (x for x in range(3))
handle = open(${JSON.stringify(join(root, "resource"))}, 'w+')
sock = socket.socket()
startup_value = 0
print('saved')`);

	assert.match(setup.text, /saved/);
	const saveReady = join(root, "save-ready");
	const saveRelease = join(root, "save-release");
	// The result of this cell waits for its save, which stays blocked until the release.
	const blockedCell = extension.cell(`print(value)\n${delayedSerialization(saveReady, saveRelease)}`);
	await waitFor(() => existsSync(saveReady));
	let closed = false;

	const closing = extension.shutdown("reload").then(() => {
		closed = true;
	});

	try {
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(closed, false, "normal shutdown must wait for the pending checkpoint");
	} finally {
		writeFileSync(saveRelease, "release");
	}

	await closing;
	await blockedCell;
	extension = createExtensionHarness({ root, sessionManager: manager, startup });

	const restored = await extension.cell(
		"print(value, items[1]['answer'], mm.sqrt(16), box.answer(), locked(), recurse(5), closure(), next(iter(functions))(), partial(), startup_value, '_private' in globals(), 'handle' in globals(), 'sock' in globals(), delayed, hs.__name__)",
	);

	assert.match(restored.text, /41 42 4\.0 42 False 120 43 41 41 99 False False False 42 headstart/);
	assert.match(restored.text, /ipython_state_restored/);
	assert.match(restored.text, /generator .*live generator/i);
	assert.match(restored.text, /handle .*live file resource/i);
	assert.equal(restored.details.executionCount, 1);

	const rebound = await extension.cell(
		"value = 100\nprint(f(), box.answer(), closure(), next(iter(functions))(), partial())",
	);

	assert.match(rebound.text, /100 101 102 100 100/);

	// Store ownership and modes are externally visible security guarantees.
	await extension.shutdown("reload");
	const blobRoot = blobs();

	for (const directory of [dirname(blobRoot), blobRoot]) assert.equal(lstatSync(directory).mode & 0o777, 0o700);
	assert.ok(readdirSync(blobRoot).length > 0);

	for (const name of readdirSync(blobRoot)) assert.equal(lstatSync(join(blobRoot, name)).mode & 0o777, 0o600);
	assert.ok("value" in rebound.details.record.entries);
	assert.equal("hs" in rebound.details.record.entries, false);

	// Deletion produces a checkpoint whose restored namespace remains empty.
	extension = createExtensionHarness({ root, sessionManager: manager, startup });
	await extension.cell("del value, items, box, f, closure, functions, partial, recurse, locked, mm");
	await extension.shutdown("reload");
	extension = createExtensionHarness({ root, sessionManager: manager, startup });
	const deleted = await extension.cell("print('value' in globals(), 'box' in globals(), startup_value)");
	assert.match(deleted.text, /False False 99/);
	await extension.shutdown("quit");

	// Saving an unchanged 10 MiB value twice writes one content-addressed blob.
	const dedupRoot = join(root, "dedup");
	mkdirSync(dedupRoot);
	process.env.XDG_CACHE_HOME = join(dedupRoot, "cache");
	const dedupManager = SessionManager.inMemory(dedupRoot);
	let dedup = createExtensionHarness({ root: dedupRoot, sessionManager: dedupManager });
	await dedup.cell("payload = b'x' * (10 * 1024 * 1024)");
	await dedup.cell("pass");
	await dedup.shutdown();
	assert.equal(readdirSync(blobs(process.env.XDG_CACHE_HOME)).length, 1);

	// The core procedure: blobs are on disk before the commit, and the result waits for the commit.
	const coreRoot = join(root, "core");
	mkdirSync(coreRoot);
	process.env.XDG_CACHE_HOME = join(coreRoot, "cache");
	const coreBlobs = () => blobs(process.env.XDG_CACHE_HOME);
	const checked = [];

	const coreHost = createHost((record) => {
		for (const digest of valueBlobs(record)) assert.ok(existsSync(join(coreBlobs(), digest)), digest);
		checked.push(...valueBlobs(record));
	});

	let core = createRuntime({ events: { emit: () => {} } }, coreRoot);

	const runCore = (code, signal) =>
		core.state.run(
			coreHost,
			randomUUID(),
			code,
			coreRoot,
			signal,
			() => {},
			() => {},
		);

	try {
		const coreReady = join(coreRoot, "save-ready");
		const coreRelease = join(coreRoot, "save-release");
		let committed = false;

		const running = runCore(`${delayedSerialization(coreReady, coreRelease)}\nkept_value = 'kept'`).then(() => {
			committed = true;
		});

		try {
			await waitFor(() => existsSync(coreReady));
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(committed, false, "a cell must not resolve before its save ends");
		} finally {
			writeFileSync(coreRelease, "release");
		}

		await running;
		assert.equal(coreHost.records.length, 1);
		assert.deepEqual(checked, valueBlobs(coreHost.records[0]), "the commit saw every blob of its record on disk");
		assert.ok(checked.includes(coreHost.records[0].entries.kept_value.blob));
		assert.match(coreHost.records[0].id, /^[0-9a-f-]{36}$/);

		// A cancelled save keeps the live namespace: the next sync on the same committed record restores nothing.
		const cancelReady = join(coreRoot, "cancel-ready");
		const controller = new AbortController();

		const cancelled = runCore(
			`${delayedSerialization(cancelReady, join(coreRoot, "never-released"))}\nlive_after_cancel = 5`,
			controller.signal,
		);

		await waitFor(() => existsSync(cancelReady));
		controller.abort();
		assert.equal((await cancelled).execution.result.status, "ok", "a cancelled save still returns the cell");
		assert.equal(coreHost.records.length, 1, "a cancelled save commits nothing");
		assert.deepEqual(await core.state.sync(coreHost, coreRoot, undefined, () => {}), []);

		assert.equal(
			(await runKernel(core.kernel, "del delayed\nprint(live_after_cancel)", coreRoot)).result.output.trim(),
			"5",
		);

		// A failed commit keeps the live namespace too, and the next cell reports it with no restore.
		const commit = coreHost.commit;

		coreHost.commit = async () => {
			throw new Error("store is read-only");
		};

		await runCore("after_failed_commit = 6");
		coreHost.commit = commit;
		const afterFailure = await runCore("print(after_failed_commit, kept_value)");
		assert.equal(afterFailure.execution.result.output.trim(), "6 kept");
		assert.equal(afterFailure.notices.length, 1);
		assert.match(afterFailure.notices[0], /not saved: store is read-only/);
	} finally {
		await core.close();
	}

	// A missing blob gives one line for its name, and the other names restore. A restore reads kill counts once per pass,
	// and skips reading them for an empty record.
	core = createRuntime({ events: { emit: () => {} } }, coreRoot);

	try {
		await runCore("first_name = 'first'\nsecond_name = 'second'");
		const record = coreHost.records.at(-1);
		rmSync(join(coreBlobs(), record.entries.second_name.blob));
		await core.close();
		core = createRuntime({ events: { emit: () => {} } }, coreRoot);
		const readsBeforeRestore = coreHost.killReads;
		const restored = await runCore("print(first_name, 'second_name' in globals())");
		assert.equal(
			coreHost.killReads - readsBeforeRestore,
			1,
			"restoring multiple entries reads kill counts once per pass",
		);
		assert.equal(restored.execution.result.output.trim(), "first False");
		assert.match(restored.notices[0], /first_name/);
		assert.match(restored.notices[0], /Not restored: [^]*second_name \(expired from the cache, run its cell again\)/);

		// Restoring an empty record (e.g. a branch with no cells yet) skips reading kill counts.
		const readsBeforeEmpty = coreHost.killReads;
		const emptyHost = { ...coreHost, read: async () => undefined };
		await core.state.sync(emptyHost, coreRoot, undefined, () => {});
		assert.equal(coreHost.killReads, readsBeforeEmpty, "restoring an empty record does not read kill counts");
	} finally {
		await core.close();
	}

	// The cache limits are checked once, when they are parsed.
	for (const limits of [
		{ maxAgeMs: 0 },
		{ maxBytes: -1 },
		{ maxBytes: Number.POSITIVE_INFINITY },
		{ maxAgeMs: Number.NaN },
	]) {
		assert.throws(() => cacheLimits(limits), RangeError);
	}

	// A cancel during a load that ignores the interrupt kills the kernel, but it is not a kill by the value.
	core = createRuntime({ events: { emit: () => {} } }, coreRoot);
	const stuckReady = join(coreRoot, "stuck-ready");
	const stuckRelease = join(coreRoot, "stuck-release");

	try {
		await runCore(`
class Stuck:
    def __setstate__(self, state):
        import os, time
        open(${JSON.stringify(stuckReady)}, 'w').close()
        while not os.path.exists(${JSON.stringify(stuckRelease)}):
            try:
                time.sleep(0.05)
            except KeyboardInterrupt:
                pass
        self.__dict__.update(state)
stuck = Stuck()
stuck.v = 7`);

		const stuckBlob = coreHost.records.at(-1).entries.stuck.blob;
		await core.close();
		core = createRuntime({ events: { emit: () => {} } }, coreRoot);
		const controller = new AbortController();
		const cancelled = runCore("print(stuck.v)", controller.signal);
		await waitFor(() => existsSync(stuckReady));
		controller.abort();
		await assert.rejects(cancelled);
		assert.equal((await coreHost.kills.read()).get(stuckBlob) ?? 0, 0, "a user cancel does not count a kill");
		writeFileSync(stuckRelease, "release");
		const restored = await runCore("print(stuck.v)");
		assert.equal(restored.execution.result.output.trim(), "7");
	} finally {
		writeFileSync(stuckRelease, "release");
		await core.close();
	}

	// A record from imported session JSON is data: a blob that is not a digest is never a path.
	const hostileRoot = join(root, "hostile");
	mkdirSync(hostileRoot);
	process.env.XDG_CACHE_HOME = join(hostileRoot, "cache");
	const hostileManager = SessionManager.inMemory(hostileRoot);
	const sentinel = join(hostileRoot, "sentinel");
	writeFileSync(sentinel, "untouched");
	hostileManager.appendMessage({
		role: "toolResult",
		toolCallId: "forged",
		toolName: "ipython",
		content: [{ type: "text", text: "forged" }],
		details: {
			status: "ok",
			record: {
				id: "forged",
				cell: 1,
				entries: { forged_value: { kind: "value", blob: "../../sentinel", bytes: 9 } },
				skipped: {},
			},
		},
		isError: false,
		timestamp: Date.now(),
	});
	let hostile = createExtensionHarness({ root: hostileRoot, sessionManager: hostileManager });
	const ignored = await hostile.cell("print('forged_value' in globals())");
	assert.match(ignored.text, /False/);
	assert.equal(readFileSync(sentinel, "utf8"), "untouched");
	await hostile.shutdown();

	// A symlink in the store is refused without touching its target.
	const unsafeRoot = join(root, "unsafe");
	const unsafeCache = join(unsafeRoot, "cache");
	mkdirSync(unsafeCache, { recursive: true });
	const target = join(unsafeRoot, "target");
	mkdirSync(target);
	symlinkSync(target, join(unsafeCache, "pi-ipython"));
	process.env.XDG_CACHE_HOME = unsafeCache;
	const unsafeManager = SessionManager.inMemory(unsafeRoot);
	let unsafe = createExtensionHarness({ root: unsafeRoot, sessionManager: unsafeManager });
	assert.match((await unsafe.cell("safe_live_value = 5\nprint(safe_live_value)")).text, /5/);
	const refused = await unsafe.cell("print(safe_live_value)");
	assert.match(refused.text, /^5$/m, "a refused save keeps the live namespace");
	assert.match(refused.text, /not saved: .*checkpoint storage unavailable/i);
	assert.deepEqual(readdirSync(target), []);
	await unsafe.shutdown();

	// An existing non-private blob directory is refused rather than silently chmodded.
	const looseRoot = join(root, "loose");
	const looseCache = join(looseRoot, "cache");
	mkdirSync(join(looseCache, "pi-ipython", "blobs"), { recursive: true, mode: 0o700 });
	chmodSync(join(looseCache, "pi-ipython", "blobs"), 0o755);
	process.env.XDG_CACHE_HOME = looseCache;
	const looseManager = SessionManager.inMemory(looseRoot);
	const loose = createExtensionHarness({ root: looseRoot, sessionManager: looseManager });
	await loose.cell("loose_value = 8");
	assert.match((await loose.cell("print(loose_value)")).text, /not saved: .*checkpoint storage unavailable/i);
	await loose.shutdown();

	// Symlinked cache bases are resolved once; extension-owned descendants remain private.
	const linkedRoot = join(root, "linked");
	const realCache = join(linkedRoot, "real-cache");
	mkdirSync(realCache, { recursive: true });
	symlinkSync(realCache, join(linkedRoot, "cache-link"));
	process.env.XDG_CACHE_HOME = join(linkedRoot, "cache-link");
	const linkedManager = SessionManager.inMemory(linkedRoot);
	let linked = createExtensionHarness({ root: linkedRoot, sessionManager: linkedManager });
	await linked.cell("linked_value = 6");
	await linked.shutdown();
	assert.equal(existsSync(join(realCache, "pi-ipython", "blobs")), true);

	// Environment and project opt-outs have no checkpoint object, details, writes, or restores.
	const offRoot = join(root, "off");
	mkdirSync(offRoot);
	process.env.XDG_CACHE_HOME = join(offRoot, "cache");
	process.env.PI_IPYTHON_PERSISTENCE = "0";
	const offManager = SessionManager.inMemory(offRoot);
	let off = createExtensionHarness({ root: offRoot, sessionManager: offManager });
	const offCell = await off.cell("off_value = 12");
	assert.equal(offCell.details.record, undefined);
	await off.shutdown("reload");
	off = createExtensionHarness({ root: offRoot, sessionManager: offManager });
	assert.equal((await off.cell("print('off_value' in globals())")).text.trim(), "False");
	await off.shutdown();
	assert.equal(existsSync(process.env.XDG_CACHE_HOME), false);
	delete process.env.PI_IPYTHON_PERSISTENCE;

	const configRoot = join(root, "config-off");
	mkdirSync(join(configRoot, ".git"), { recursive: true });
	mkdirSync(join(configRoot, ".pi"));
	writeFileSync(join(configRoot, ".pi", "pi-ipython.json"), '{"persistence":false}');
	process.env.XDG_CACHE_HOME = join(configRoot, "cache");
	const configManager = SessionManager.inMemory(configRoot);
	const configOff = createExtensionHarness({ root: configRoot, sessionManager: configManager });
	assert.equal((await configOff.cell("value = 1")).details.record, undefined);
	await configOff.shutdown();

	// A malformed project configuration names the file instead of throwing a bare SyntaxError.
	const brokenRoot = join(root, "config-broken");
	mkdirSync(join(brokenRoot, ".git"), { recursive: true });
	mkdirSync(join(brokenRoot, ".pi"));
	writeFileSync(join(brokenRoot, ".pi", "pi-ipython.json"), "{persistence:");

	const brokenConfig = createExtensionHarness({
		root: brokenRoot,
		sessionManager: SessionManager.inMemory(brokenRoot),
	});

	await assert.rejects(brokenConfig.cell("pass"), /Invalid IPython configuration .*pi-ipython\.json/);
	await brokenConfig.shutdown();
} finally {
	await extension.shutdown().catch(() => {});
	rmSync(root, { recursive: true, force: true });
	restoreEnvironment();
}

console.log(
	"persistence: signal shutdown, owner-death cleanup, shutdown flush, round trips, dedup, blobs before commit, cancelled save, failed commit, missing blob, forged records, security, permissions and opt-out passed",
);

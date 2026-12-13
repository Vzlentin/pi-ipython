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
import { createRuntime } from "../core/persistence.ts";
import { PYTHON_PATH } from "../core/python.ts";
import { createExtensionHarness, createKernel, preserveEnvironment, runKernel, waitFor } from "./helpers.mjs";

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
await harness.cell(${JSON.stringify(code)});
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
await harness.cell(${JSON.stringify(delayedSerialization(ready, release))});
await waitFor(() => existsSync(${JSON.stringify(ready)}));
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

const store = (base = cache) => join(realpathSync(base), "pi-ipython", "checkpoints");

const startup = (event) =>
	event.startupCode.push("import threading\nbaseline_lock = threading.Lock()\nstartup_value = 99");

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
	await extension.cell(`print(value)\n${delayedSerialization(saveReady, saveRelease)}`);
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
	const checkpointRoot = store();

	for (const directory of [checkpointRoot, join(checkpointRoot, "blobs"), join(checkpointRoot, "manifests")]) {
		assert.equal(lstatSync(directory).mode & 0o777, 0o700);
	}

	for (const directory of [checkpointRoot, join(checkpointRoot, "blobs"), join(checkpointRoot, "manifests")]) {
		for (const name of readdirSync(directory)) {
			const path = join(directory, name);

			if (lstatSync(path).isFile()) assert.equal(lstatSync(path).mode & 0o777, 0o600);

			if (directory.endsWith("manifests")) {
				const { saved } = JSON.parse(readFileSync(path, "utf8"));
				assert.equal(
					saved.some((entry) => entry.name === "hs"),
					false,
				);
			}
		}
	}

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
	assert.equal(readdirSync(join(store(process.env.XDG_CACHE_HOME), "blobs")).length, 1);

	// A small GC cap evicts the oldest manifest and only its unshared blob.
	const gcBase = join(root, "gc-cache");
	mkdirSync(gcBase, { mode: 0o700 });
	const kernel = createKernel();

	try {
		await kernel.start(root, undefined, () => {});
		await kernel.evaluate(`__import__('pi_ipython_state').initialize(get_ipython(), ${JSON.stringify(gcBase)})`);
		await runKernel(kernel, "shared = b's' * (1024 * 1024)\nonly_old = b'o' * (1024 * 1024)", root);
		const oldId = randomUUID();
		await kernel.evaluate(`__import__('pi_ipython_state').save(${JSON.stringify(oldId)})`);
		const gcRoot = join(gcBase, "pi-ipython", "checkpoints");
		const oldManifest = JSON.parse(readFileSync(join(gcRoot, "manifests", `${oldId}.json`), "utf8"));
		const oldBlob = oldManifest.saved.find((entry) => entry.name === "only_old").blob;
		await new Promise((resolve) => setTimeout(resolve, 30));
		await runKernel(kernel, "del only_old\nonly_new = b'n' * (1024 * 1024)", root);
		const newId = randomUUID();
		await kernel.evaluate(`__import__('pi_ipython_state').save(${JSON.stringify(newId)}, 2621440)`);
		const newManifest = JSON.parse(readFileSync(join(gcRoot, "manifests", `${newId}.json`), "utf8"));
		const sharedBlob = newManifest.saved.find((entry) => entry.name === "shared").blob;
		assert.equal(existsSync(join(gcRoot, "manifests", `${oldId}.json`)), false);
		assert.equal(existsSync(join(gcRoot, "blobs", oldBlob)), false);
		assert.equal(existsSync(join(gcRoot, "blobs", sharedBlob)), true);
		assert.equal(readdirSync(join(gcRoot, "blobs")).length, 2);
		await runKernel(kernel, "del shared, only_new", root);

		// The kernel already holds newId, so name a missing newer checkpoint to force a restore.
		const summary = await kernel.evaluate(
			`__import__('pi_ipython_state').restore(${JSON.stringify([randomUUID(), newId])})`,
		);

		assert.equal(summary.id, newId);
		assert.equal(summary.fellBack, true);
		assert.equal(
			(await runKernel(kernel, "print(len(shared), len(only_new))", root)).result.output.trim(),
			"1048576 1048576",
		);
	} finally {
		await kernel.shutdown();
	}

	// saveNow resolves only after the checkpoint is on disk.
	const awaitedRoot = join(root, "awaited");
	mkdirSync(awaitedRoot);
	process.env.XDG_CACHE_HOME = join(awaitedRoot, "cache");
	const awaited = createRuntime({ events: { emit: () => {} } }, awaitedRoot);

	try {
		await awaited.checkpoints.sync([], awaitedRoot, undefined, () => {});
		const awaitedReady = join(awaitedRoot, "save-ready");
		const awaitedRelease = join(awaitedRoot, "save-release");
		await runKernel(awaited.kernel, delayedSerialization(awaitedReady, awaitedRelease), awaitedRoot);
		let savedId;

		const saving = awaited.checkpoints.saveNow(null).then((id) => {
			savedId = id;
		});

		try {
			await waitFor(() => existsSync(awaitedReady));
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(savedId, undefined, "saveNow must not resolve before the save ends");
		} finally {
			writeFileSync(awaitedRelease, "release");
		}

		await saving;
		assert.match(savedId, /^[0-9a-f-]{36}$/);
		assert.equal(existsSync(join(store(process.env.XDG_CACHE_HOME), "manifests", `${savedId}.json`)), true);

		// A cancelled save keeps the live namespace: the next sync on the same committed checkpoint restores nothing.
		const cancelReady = join(awaitedRoot, "cancel-ready");

		await runKernel(
			awaited.kernel,
			`${delayedSerialization(cancelReady, join(awaitedRoot, "never-released"))}\nlive_after_cancel = 5`,
			awaitedRoot,
		);

		const controller = new AbortController();
		const cancelled = awaited.checkpoints.saveNow(savedId, controller.signal);
		await waitFor(() => existsSync(cancelReady));
		controller.abort();
		await assert.rejects(cancelled, /cancelled/);
		const notices = await awaited.checkpoints.sync([savedId], awaitedRoot, undefined, () => {});
		assert.deepEqual(notices, [], "a cancelled save must not make the next sync restore");

		assert.equal(
			(await runKernel(awaited.kernel, "del delayed\nprint(live_after_cancel)", awaitedRoot)).result.output.trim(),
			"5",
		);
	} finally {
		await awaited.close();
	}

	// A checkpoint ID from imported session JSON is data, never a path.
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
		details: { status: "ok", checkpoint: "../../sentinel" },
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
	const refused = await unsafe.cell("safe_live_value = 5\nprint(safe_live_value)");
	assert.match(refused.text, /5/);
	assert.match(refused.text, /checkpoint storage unavailable/i);
	assert.deepEqual(readdirSync(target), []);
	await unsafe.shutdown();

	// Existing non-private checkpoint directories are refused rather than silently chmodded.
	const looseRoot = join(root, "loose");
	const looseCache = join(looseRoot, "cache");
	mkdirSync(join(looseCache, "pi-ipython", "checkpoints"), { recursive: true, mode: 0o700 });
	mkdirSync(join(looseCache, "pi-ipython", "checkpoints", "blobs"), { mode: 0o700 });
	mkdirSync(join(looseCache, "pi-ipython", "checkpoints", "manifests"), { mode: 0o700 });
	chmodSync(join(looseCache, "pi-ipython", "checkpoints"), 0o755);
	process.env.XDG_CACHE_HOME = looseCache;
	const looseManager = SessionManager.inMemory(looseRoot);
	const loose = createExtensionHarness({ root: looseRoot, sessionManager: looseManager });
	assert.match((await loose.cell("print(8)")).text, /checkpoint storage unavailable/i);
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
	assert.equal(existsSync(join(realCache, "pi-ipython", "checkpoints")), true);

	// Environment and project opt-outs have no checkpoint object, details, writes, or restores.
	const offRoot = join(root, "off");
	mkdirSync(offRoot);
	process.env.XDG_CACHE_HOME = join(offRoot, "cache");
	process.env.PI_IPYTHON_PERSISTENCE = "0";
	const offManager = SessionManager.inMemory(offRoot);
	let off = createExtensionHarness({ root: offRoot, sessionManager: offManager });
	const offCell = await off.cell("off_value = 12");
	assert.equal(offCell.details.checkpoint, undefined);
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
	assert.equal((await configOff.cell("value = 1")).details.checkpoint, undefined);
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
	"persistence: signal shutdown, owner-death cleanup, shutdown flush, round trips, dedup, GC, awaited save, cancelled save, security, UUID validation, permissions and opt-out passed",
);

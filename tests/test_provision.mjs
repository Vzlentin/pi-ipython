import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { environmentDir, PYTHON_PATH as python } from "../core/python.ts";
import { createKernel, execShim, preserveEnvironment, runKernel } from "./helpers.mjs";

const environment = dirname(dirname(python));

// The test changes its environment, so it runs only in the temporary cache of tests/isolated-cache.mjs.
assert.ok(environment.startsWith(tmpdir()), `${environment} is not in a temporary cache`);

const sitePackages = join(environment, "lib", "python3.12", "site-packages");
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-ipython-provision-")));
const restoreEnvironment = preserveEnvironment("PATH", "UV_OFFLINE", "UV_NO_CACHE");
const kernels = Array.from({ length: 8 }, () => createKernel());
const day = 24 * 60 * 60 * 1000;
const unused = join(dirname(environment), `pi-ipython-test-unused-${process.pid}`);
const recent = join(dirname(environment), `pi-ipython-test-recent-${process.pid}`);

// Sets the time of last use of an environment directory to a number of days ago.
const age = (path, days) => {
	const time = new Date(Date.now() - days * day);
	utimesSync(path, time, time);
};

// A package that is not in uv.lock, as an agent installs it. It is written by hand, so it needs no package index.
const installExtra = () => {
	const distInfo = join(sitePackages, "pi_ipython_extra-1.0.dist-info");
	mkdirSync(distInfo, { recursive: true });
	writeFileSync(join(sitePackages, "pi_ipython_extra.py"), "");
	writeFileSync(join(distInfo, "METADATA"), "Metadata-Version: 2.1\nName: pi-ipython-extra\nVersion: 1.0\n");

	const files = [
		"pi_ipython_extra.py",
		"pi_ipython_extra-1.0.dist-info/METADATA",
		"pi_ipython_extra-1.0.dist-info/RECORD",
	];

	writeFileSync(join(distInfo, "RECORD"), files.map((file) => `${file},,\n`).join(""));
};

const start = async (kernel) => {
	const progress = [];

	const run = await runKernel(kernel, "import xlsxwriter, pi_ipython_extra; print('xlsxwriter')", cwd, {
		onProgress: (message) => progress.push(message),
	});

	return { output: run.result.output, provisioned: progress.some((message) => message.startsWith("Provisioning")) };
};

try {
	// The first start in an empty cache provisions the environment.
	const provisioning = [];

	const initial = await runKernel(kernels[7], "import xlsxwriter; print('xlsxwriter')", cwd, {
		onProgress: (message) => provisioning.push(message),
	});

	assert.equal(initial.result.output, "xlsxwriter\n");
	assert.ok(provisioning.some((message) => message.startsWith("Provisioning")));

	// An environment that drifted from uv.lock is synced again before the kernel starts, also by two hosts at once.
	// The sync keeps packages that are not in uv.lock.
	installExtra();
	const uninstall = await execShim("uv", ["pip", "uninstall", "--python", python, "xlsxwriter"]);
	assert.equal(uninstall.code, 0, uninstall.stderr);
	const [first, second] = await Promise.all([start(kernels[0]), start(kernels[1])]);
	assert.deepEqual([first.output, second.output], ["xlsxwriter\n", "xlsxwriter\n"]);
	assert.ok(first.provisioned || second.provisioned);

	// An environment with all the packages of uv.lock starts without provisioning.
	assert.deepEqual(await start(kernels[2]), { output: "xlsxwriter\n", provisioned: false });

	// Without uv, the start fails with the spawn error, and the same runtime recovers when uv is back.
	process.env.PATH = cwd;
	await assert.rejects(start(kernels[3]), /Failed to provision the Python environment with uv:\n.*ENOENT/);
	restoreEnvironment();
	assert.deepEqual(await start(kernels[3]), { output: "xlsxwriter\n", provisioned: false });

	// A sync that uv cannot do fails with uv's own error, and the same runtime recovers.
	const drift = await execShim("uv", ["pip", "uninstall", "--python", python, "xlsxwriter"]);
	assert.equal(drift.code, 0, drift.stderr);
	process.env.UV_OFFLINE = "1";
	process.env.UV_NO_CACHE = "1";
	await assert.rejects(start(kernels[4]), /Failed to provision the Python environment with uv:\n[^]*xlsxwriter/);
	restoreEnvironment();
	assert.deepEqual(await start(kernels[4]), { output: "xlsxwriter\n", provisioned: true });

	// A cancel during the sync reports a cancellation, not a uv failure, and the same runtime recovers.
	const undo = await execShim("uv", ["pip", "uninstall", "--python", python, "xlsxwriter"]);
	assert.equal(undo.code, 0, undo.stderr);
	const controller = new AbortController();

	await assert.rejects(
		runKernel(kernels[5], "print(1)", cwd, { signal: controller.signal, onProgress: () => controller.abort() }),
		/^Error: Python environment provisioning cancelled$/,
	);

	assert.deepEqual(await start(kernels[5]), { output: "xlsxwriter\n", provisioned: true });

	// A start renews the time of last use of its environment, and deletes the other environments unused for 30 days.
	mkdirSync(join(unused, "bin"), { recursive: true });
	mkdirSync(recent);
	age(unused, 31);
	age(recent, 29);
	age(environment, 31);
	assert.deepEqual(await start(kernels[6]), { output: "xlsxwriter\n", provisioned: false });
	assert.equal(existsSync(unused), false);
	assert.equal(existsSync(recent), true);
	assert.ok(Date.now() - statSync(environment).mtimeMs < day);

	// Each kernel start renews it, also a restart of the same runtime.
	age(environment, 31);
	await assert.rejects(runKernel(kernels[6], "__import__('os')._exit(0)", cwd), /lost|stopped/);
	assert.deepEqual(await start(kernels[6]), { output: "xlsxwriter\n", provisioned: false });
	assert.ok(Date.now() - statSync(environment).mtimeMs < day);

	// Each uv.lock content has its own environment directory, in the cache that XDG_CACHE_HOME names.
	assert.notEqual(environmentDir("lock a"), environmentDir("lock b"));
	assert.equal(dirname(environmentDir("lock a")), dirname(environmentDir("lock b")));

	const located = await execShim(
		process.execPath,
		[
			"--no-warnings",
			"--input-type=module",
			"--eval",
			`import { PYTHON_PATH } from ${JSON.stringify(new URL("../core/python.ts", import.meta.url).href)}; console.log(PYTHON_PATH);`,
		],
		{ env: { ...process.env, XDG_CACHE_HOME: cwd } },
	);

	assert.equal(located.code, 0, located.stderr);
	assert.match(located.stdout, new RegExp(`^${cwd}/pi-ipython/python/[0-9a-f]{16}/bin/python\n$`));
} finally {
	restoreEnvironment();
	await Promise.all(kernels.map((kernel) => kernel.shutdown()));
	await execShim("uv", ["pip", "uninstall", "--python", python, "pi-ipython-extra"]);
	rmSync(cwd, { recursive: true, force: true });
	rmSync(unused, { recursive: true, force: true });
	rmSync(recent, { recursive: true, force: true });
}

console.log(
	"provision: an empty cache provisions, concurrent hosts sync drift and keep extra packages, a synced environment is kept, a missing uv, a failed sync and a cancelled sync recover, a start renews its environment and deletes unused ones, each uv.lock has its own directory",
);

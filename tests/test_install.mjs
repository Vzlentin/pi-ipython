// Installs the committed HEAD like a user does: no node_modules, no dev dependencies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim();
const directory = mkdtempSync(join(tmpdir(), "pi-ipython-install-"));

try {
	// git archive exports the tracked files only, also from shallow and detached CI checkouts.
	const archive = spawnSync("git", ["-C", root, "archive", "HEAD"], { maxBuffer: 256 * 1024 * 1024 });

	assert.equal(archive.status, 0, `git archive failed:\n${archive.stderr}`);

	const extract = spawnSync("tar", ["-x", "-C", directory], { input: archive.stdout });

	assert.equal(extract.status, 0, `tar failed:\n${extract.stderr}`);

	const install = spawnSync("npm", ["install", "--omit=dev"], { cwd: directory, encoding: "utf8" });

	assert.equal(install.status, 0, `npm install --omit=dev failed:\n${install.stdout}\n${install.stderr}`);
	assert.ok(existsSync(join(directory, "dist", "durable", "index.js")), "the prepare build emits the durable export");
	console.log("npm install --omit=dev passed on a clean export of HEAD and emitted the durable export");
} finally {
	rmSync(directory, { force: true, recursive: true });
}

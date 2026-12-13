import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// pyproject.toml and uv.lock in this directory define the Python environment.
export const CORE_DIR = dirname(fileURLToPath(import.meta.url));
const ENVIRONMENTS_DIR = join(cacheBase(), "pi-ipython", "python");
const MAX_UNUSED_MS = 30 * 24 * 60 * 60 * 1000;
const SYNC_TIMEOUT_MS = 6 * 60_000;
const CHECK_TIMEOUT_MS = 15_000;
const CANCELLED = "Python environment provisioning cancelled";
const execFileAsync = promisify(execFile);

/** The user cache directory: `$XDG_CACHE_HOME` when set, else `~/.cache`. It holds the Python environments and the checkpoints. */
export function cacheBase(): string {
	return resolve(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"));
}

/** The environment directory of a uv.lock content. Each lock content gets its own directory in the user cache. */
export function environmentDir(lock: string | Uint8Array): string {
	return join(ENVIRONMENTS_DIR, createHash("sha256").update(lock).digest("hex").slice(0, 16));
}

const PYTHON_DIR = environmentDir(readFileSync(join(CORE_DIR, "uv.lock")));

export const PYTHON_PATH = join(PYTHON_DIR, "bin", "python");

/** The Jupyter data directory of the Python environment. It holds the kernelspec that consoles find. */
export const JUPYTER_DATA_DIR = join(PYTHON_DIR, "share", "jupyter");

/** Runs uv on the environment of this directory. A failure rejects with uv's stderr in its message. */
function uv(args: string[], timeout: number, signal: AbortSignal | undefined) {
	const env = { ...process.env, UV_PROJECT_ENVIRONMENT: PYTHON_DIR };

	return execFileAsync("uv", args, { env, signal, timeout, maxBuffer: 16 * 1024 * 1024 });
}

/**
 * Marks the Python environment as used now, and deletes the other environments that are not used for 30 days.
 * The mtime of an environment directory is its time of last use. The renewal comes first, so the current
 * environment is never old enough to delete. The directories are private, as the checkpoint store in the same
 * cache requires.
 */
export function renewEnvironment(): void {
	mkdirSync(PYTHON_DIR, { recursive: true, mode: 0o700 });
	const now = new Date();
	utimesSync(PYTHON_DIR, now, now);

	for (const name of readdirSync(ENVIRONMENTS_DIR)) {
		const path = join(ENVIRONMENTS_DIR, name);

		// Another start can delete the same directory at the same time.
		const stats = statSync(path, { throwIfNoEntry: false });

		if (stats && now.getTime() - stats.mtimeMs > MAX_UNUSED_MS) rmSync(path, { recursive: true, force: true });
	}
}

/**
 * Syncs the Python environment with uv.lock when the offline check finds drift.
 * Packages that are not in uv.lock stay, so packages that an agent installs survive other sessions.
 */
export async function syncEnvironment(
	signal: AbortSignal | undefined,
	onProgress: (message: string) => void,
): Promise<void> {
	// uv locks the environment while it syncs, so concurrent hosts can provision at the same time.
	const sync = ["sync", "--locked", "--inexact", "--no-config", "--managed-python", "--project", CORE_DIR];

	try {
		// The check runs before every first kernel start, so it stays offline and keeps out of the uv cache.
		await uv([...sync, "--check", "--offline", "--no-cache", "--quiet"], CHECK_TIMEOUT_MS, signal);

		return;
	} catch {
		if (signal?.aborted) throw new Error(CANCELLED);
	}

	onProgress("Provisioning the extension-owned Python 3.12 environment with uv...");

	try {
		await uv(sync, SYNC_TIMEOUT_MS, signal);
	} catch (error) {
		if (signal?.aborted) throw new Error(CANCELLED);
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to provision the Python environment with uv:\n${message}`);
	}
}

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { JUPYTER_DATA_DIR } from "../core/python.ts";

const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const PLACE_TIMEOUT_MS = 10_000;
const PID_WAIT_MS = 2_000;
const STOP_GRACE_MS = 1_500;
const POLL_MS = 25;
const execFileAsync = promisify(execFile);

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Splits `MULTIPLEXER` like harness does, or falls back to `harness place`. */
function multiplexerCommand() {
	const words = (process.env.MULTIPLEXER ?? "").split(/\s+/u).filter((word) => word !== "");

	if (words.length > 0) return { command: words[0], prefix: [...words.slice(1), "side", "--"], fallback: false };

	return { command: "harness", prefix: ["place", "side", "--"], fallback: true };
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);

		return true;
	} catch {
		return false;
	}
}

function sendSignal(target: number, signal: NodeJS.Signals): void {
	try {
		process.kill(target, signal);
	} catch {}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();

	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);

		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};

		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Removes the C0 controls except tab and newline, DEL and the C1 controls. */
function withoutControlCharacters(value: string): string {
	let text = "";

	for (const character of value) {
		const code = character.charCodeAt(0);

		if (code > 0x9f || (code >= 0x20 && code < 0x7f) || code === 0x09 || code === 0x0a) text += character;
	}

	return text;
}

export class CellsView {
	private readonly pi: ExtensionAPI;
	private directory?: string;
	private connectionFile?: string;
	private toggling?: Promise<void>;
	private disposed = false;
	private readonly lifecycle = new AbortController();
	private failure?: string;
	private bytes = 0;
	private full = false;
	private count = 0;
	private started = 0;
	private latestOutput = "";

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
	}

	private file(): string {
		if (!this.directory) {
			this.directory = mkdtempSync(join(tmpdir(), "pi-ipython-cells-"));
			writeFileSync(
				join(this.directory, "cells.txt"),
				"IPython cells recorded before this console opened. New cells appear live below the prompt.\n",
				{ mode: 0o600 },
			);
		}

		return join(this.directory, "cells.txt");
	}

	private pidPath(): string | undefined {
		return this.directory ? join(this.directory, "console.pid") : undefined;
	}

	private connectionCopyPath(): string | undefined {
		return this.directory ? join(this.directory, "kernel.json") : undefined;
	}

	private append(value: string): void {
		if (this.disposed || this.failure || this.full) return;

		try {
			const text = withoutControlCharacters(stripVTControlCharacters(value));
			this.bytes += Buffer.byteLength(text);

			// ponytail: cap each session at 16 MiB; rotate transcripts if longer history is needed.
			if (this.bytes > MAX_TRANSCRIPT_BYTES) {
				appendFileSync(this.file(), "\n[History limit reached (16 MiB). Recording stopped until /reload.]\n");
				this.full = true;
			} else {
				appendFileSync(this.file(), text);
			}
		} catch (error) {
			// A display failure must not change cell execution or its result.
			this.failure = String(error);
		}
	}

	begin(code: string): void {
		this.count++;
		this.started = Date.now();
		this.latestOutput = "";
		this.append(`\n=== Cell ${this.count} | running ===\n>>> ${code.replaceAll("\n", "\n... ")}\n\n`);
	}

	output(text: string): void {
		if (!text.startsWith(this.latestOutput)) this.note("output cleared/replaced");
		this.append(text.startsWith(this.latestOutput) ? text.slice(this.latestOutput.length) : text);
		this.latestOutput = text;
	}

	note(message: string): void {
		this.append(`\n[${message}]\n`);
	}

	finish(status: string): void {
		this.note(`Cell ${this.count} | ${status} | ${((Date.now() - this.started) / 1000).toFixed(1)}s`);
		this.latestOutput = "";
	}

	private readPid(): number | undefined {
		const path = this.pidPath();

		if (!path || !existsSync(path)) return undefined;

		try {
			const raw = readFileSync(path, "utf8").trim();

			if (!/^\d+$/.test(raw)) return undefined;
			const pid = Number(raw);

			return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
		} catch {
			return undefined;
		}
	}

	/** Checks that the recorded PID is still alive and belongs to this viewer's connection file. */
	private async liveConsole(): Promise<{ pid: number; pgid: number } | undefined> {
		const pid = this.readPid();
		const connectionCopy = this.connectionCopyPath();

		if (!pid || !connectionCopy) return undefined;

		try {
			const { stdout } = await execFileAsync("ps", ["-ww", "-p", String(pid), "-o", "pgid=,args="], {
				timeout: 2_000,
			});

			const match = stdout.trim().match(/^(\d+)\s+([\s\S]+)$/);

			if (!match) return undefined;

			// Guard against PID reuse after the user closes the console manually.
			if (!match[2].includes(connectionCopy)) return undefined;
			const pgid = Number(match[1]);

			return { pid, pgid: Number.isSafeInteger(pgid) && pgid > 1 ? pgid : 0 };
		} catch {
			return undefined;
		}
	}

	private async waitForPidFile(): Promise<void> {
		const deadline = Date.now() + PID_WAIT_MS;

		while (Date.now() < deadline && !this.lifecycle.signal.aborted) {
			if (this.readPid() !== undefined) return;
			await sleep(POLL_MS, this.lifecycle.signal);
		}
	}

	private async closeConsole(): Promise<void> {
		const live = await this.liveConsole();

		if (live) {
			// When the pane command is its own process-group leader, signal the group so uv and euporie stop together.
			const target = live.pgid === live.pid ? -live.pgid : live.pid;
			sendSignal(target, "SIGTERM");
			const deadline = Date.now() + STOP_GRACE_MS;

			while (Date.now() < deadline && isProcessAlive(live.pid)) await sleep(POLL_MS);

			if (isProcessAlive(live.pid) && (await this.liveConsole())?.pid === live.pid) sendSignal(target, "SIGKILL");
		}

		this.connectionFile = undefined;

		if (this.directory) {
			rmSync(join(this.directory, "console.pid"), { force: true });
			rmSync(join(this.directory, "console.pid.tmp"), { force: true });
			rmSync(join(this.directory, "kernel.json"), { force: true });
		}
	}

	toggle(cwd: string, connectionFile: string): Promise<void> {
		if (this.toggling) return this.toggling;
		this.toggling = this.togglePane(cwd, connectionFile).finally(() => {
			this.toggling = undefined;
		});

		return this.toggling;
	}

	private async togglePane(cwd: string, connectionFile: string): Promise<void> {
		if (this.disposed) return;

		if (this.failure) throw new Error(`Cell history unavailable: ${this.failure}`);

		if (this.connectionFile) {
			const existing = await this.liveConsole();
			const sameConnection = connectionFile === this.connectionFile;
			await this.closeConsole();

			if (existing && sameConnection) return;
		}

		const file = this.file();
		const dir = dirname(file);
		// Keep a private copy: if the kernel exits during launch, the console must not create a new kernel.
		const connectionCopy = join(dir, "kernel.json");
		const pidFile = join(dir, "console.pid");
		const pidTemp = `${pidFile}.tmp`;
		rmSync(pidFile, { force: true });
		rmSync(pidTemp, { force: true });
		writeFileSync(connectionCopy, readFileSync(connectionFile), { mode: 0o600 });

		const euporie = [
			// Euporie needs a discoverable kernelspec even when attaching to an existing kernel.
			"env",
			`JUPYTER_PATH=${JUPYTER_DATA_DIR}`,
			"uv",
			"tool",
			"run",
			"--no-config",
			"--python",
			"3.12",
			"--from",
			"euporie==2.10.4",
			"euporie-console",
			"--connection-file",
			connectionCopy,
			"--kernel-name",
			"python3",
			"--show-remote-inputs",
			"--show-remote-outputs",
			"--no-mouse-support",
			"--no-lsp",
		]
			.map(shellQuote)
			.join(" ");

		// History stays in terminal scrollback; Euporie renders new cells without replaying old code.
		// Shell aliases can open a pager and block the console launch.
		const script = [
			`printf '%s\\n' "$$" > ${shellQuote(pidTemp)} && mv -f ${shellQuote(pidTemp)} ${shellQuote(pidFile)}`,
			`printf '\\033[2J\\033[3J\\033[H'`,
			`/bin/cat ${shellQuote(file)}`,
			`exec ${euporie}`,
		].join("; ");

		const { command, prefix, fallback } = multiplexerCommand();

		try {
			const result = await this.pi.exec(command, [...prefix, "sh", "-c", script], {
				cwd,
				timeout: PLACE_TIMEOUT_MS,
				signal: this.lifecycle.signal,
			});

			if (result.code !== 0) {
				const detail = result.stderr.trim() || result.stdout.trim();

				if (detail) throw new Error(detail);

				if (fallback) throw new Error("No multiplexer is known: set MULTIPLEXER or install harness.");
				throw new Error(`${command} exited with code ${result.code}`);
			}

			await this.waitForPidFile();

			if (this.disposed) throw new Error("IPython viewer startup cancelled");

			// ponytail: after a kernel reset, repeat /cells to reconnect; automate only if this becomes disruptive.
			this.connectionFile = connectionFile;
		} catch (error) {
			await this.closeConsole().catch(() => {});
			throw error;
		}
	}

	async shutdown(): Promise<void> {
		this.disposed = true;
		this.lifecycle.abort();
		await this.toggling?.catch(() => {});

		try {
			await this.closeConsole();
		} finally {
			if (this.directory) rmSync(this.directory, { recursive: true, force: true });
		}
	}
}

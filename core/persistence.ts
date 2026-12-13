import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { errorText, type JsonValue, type KernelHost, KernelLostError, KernelRuntime } from "./kernel-runtime.ts";
import { cacheBase } from "./python.ts";

/** Limit for each `load` call, so a hung value loses only its own name. */
const LOAD_TIMEOUT_MS = 10_000;
const SAVE_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 10_000;

/** The count of kernel deaths after which a restore skips a value. One death leaves a second chance. */
const KILL_LIMIT = 2;

const BLOB = /^[0-9a-f]{64}$/;

/** What `load` returns when a value killed the kernel: the kill is counted, and the restore runs again. */
const KILLED = Symbol("killed");

export type StateEntry = { kind: "module"; module: string } | { kind: "value"; blob: string; bytes: number };

/** The namespace after a cell: the blobs and modules of its names, and the reasons of the names not saved. */
export type StateSnapshot = {
	cell: number;
	entries: { [name: string]: StateEntry };
	skipped: { [name: string]: string };
};

/** A committed snapshot. `id` is random for each snapshot, and it is the token that the kernel holds. */
export type StateRecord = StateSnapshot & { id: string };

/**
 * Where a host keeps the records of a conversation branch and the kernel deaths of each value. `read` gives the
 * committed record of the current branch. `kills` counts by key: a blob digest, or `module:<name>`.
 */
export interface StateHost {
	read(): Promise<StateRecord | undefined>;
	commit(record: StateRecord): Promise<void>;
	readonly kills: {
		read(): Promise<ReadonlyMap<string, number>>;
		count(key: string): Promise<void>;
	};
}

/** Data that came from JSON: from the kernel, or from the store of a host. Its fields are checked one by one. */
function isJsonObject(value: unknown): value is { [key: string]: JsonValue | undefined } {
	return value instanceof Object && !Array.isArray(value);
}

function isString(value: JsonValue | undefined): value is string {
	return typeof value === "string";
}

function isStringMap(value: unknown): value is { [name: string]: string } {
	return isJsonObject(value) && Object.values(value).every(isString);
}

function isStateEntry(value: unknown): value is StateEntry {
	if (!isJsonObject(value)) return false;

	if (value.kind === "module") return typeof value.module === "string";

	return (
		value.kind === "value" && typeof value.blob === "string" && BLOB.test(value.blob) && typeof value.bytes === "number"
	);
}

function isStateSnapshot(value: unknown): value is StateSnapshot {
	return (
		isJsonObject(value) &&
		typeof value.cell === "number" &&
		isStringMap(value.skipped) &&
		isJsonObject(value.entries) &&
		Object.values(value.entries).every(isStateEntry)
	);
}

/** Parses a record that a host stored. Session data can be forged, so a host checks each record that it reads. */
export function isStateRecord(value: unknown): value is StateRecord {
	return isJsonObject(value) && typeof value.id === "string" && isStateSnapshot(value);
}

function persistenceEnabled(cwd: string): boolean {
	if (process.env.PI_IPYTHON_PERSISTENCE === "0") return false;

	for (let path = resolve(cwd); ; path = dirname(path)) {
		const configPath = join(path, ".pi", "pi-ipython.json");
		let text: string | undefined;

		try {
			text = readFileSync(configPath, "utf8");
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}

		if (text !== undefined) {
			let config: unknown;

			try {
				config = JSON.parse(text);
			} catch (error) {
				throw new Error(`Invalid IPython configuration ${configPath}: ${errorText(error)}`);
			}

			if (config instanceof Object && "persistence" in config && config.persistence === false) return false;
		}

		try {
			lstatSync(join(path, ".git"));
			break;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		}

		if (dirname(path) === path) break;
	}

	return true;
}

/** Creates and resolves the cache base once; the kernel refuses symlinks below it. */
function stateBase(): string {
	const base = cacheBase();
	mkdirSync(base, { recursive: true });

	return realpathSync(base);
}

/** The limits of the blob cache. Each snapshot deletes the blobs that the age limit expires, then the least recently used blobs above the size limit. */
export interface CacheLimits {
	/** Time since the last use after which a blob is deleted. The default is 30 days. */
	readonly maxAgeMs?: number;
	/** Cache size above which the least recently used blobs are deleted. The default is 2 GiB. */
	readonly maxBytes?: number;
}

export interface Runtime {
	kernel: KernelRuntime;
	state: KernelState;
	/** Waits for a pending save, then stops the kernel. */
	close(): Promise<void>;
}

/** Applies the default cache limits, and checks that each limit is a positive finite number. */
export function cacheLimits({
	maxAgeMs = 30 * 24 * 60 * 60 * 1000,
	maxBytes = 2 * 1024 ** 3,
}: CacheLimits = {}): Required<CacheLimits> {
	for (const [name, limit] of Object.entries({ maxAgeMs, maxBytes })) {
		if (!(Number.isFinite(limit) && limit > 0)) throw new RangeError(`${name} must be a positive finite number`);
	}

	return { maxAgeMs, maxBytes };
}

/** Creates the kernel and its state procedure, enabled unless `cwd` opts out. */
export function createRuntime(
	host: KernelHost,
	cwd: string,
	{ maxAgeMs, maxBytes }: Required<CacheLimits> = cacheLimits(),
): Runtime {
	const enabled = persistenceEnabled(cwd);

	// Runs after all other startup code, so names supplied by extensions are never saved.
	const startupCode = enabled
		? [
				`__import__('pi_ipython_state').initialize(get_ipython(), ${JSON.stringify(stateBase())}, ${maxAgeMs / 1000}, ${maxBytes})`,
			]
		: [];

	const kernel = new KernelRuntime(host, startupCode);
	const state = new KernelState(kernel, enabled);

	return {
		kernel,
		state,
		async close() {
			try {
				await state.close();
			} finally {
				await kernel.shutdown();
			}
		},
	};
}

function restoreNotice(record: StateRecord | undefined, restored: string[], skipped: { [name: string]: string }) {
	if (record === undefined) {
		return [
			"<ipython_state_restored>",
			"No IPython cell on this branch yet; namespace reset to startup state.",
			"</ipython_state_restored>",
		].join("\n");
	}

	const names = restored.join(", ") || "none";

	const reasons =
		Object.entries(skipped)
			.map(([name, reason]) => `${name} (${reason})`)
			.join("; ") || "none";

	return [
		"<ipython_state_restored>",
		`Kernel state now matches this branch as of In [${record.cell}]: ${names}. Not restored: ${reasons}. Variables created on the branch you left are gone.`,
		"</ipython_state_restored>",
	].join("\n");
}

/** The kill-count key of an entry. */
function killKey(entry: StateEntry): string {
	return entry.kind === "module" ? `module:${entry.module}` : entry.blob;
}

export interface CellRun {
	execution: Awaited<ReturnType<KernelRuntime["execute"]>>;
	/** Restores and a failed save of the previous cell, for the result of this cell. */
	notices: string[];
}

/**
 * The cell procedure of both hosts. Before a cell, it makes the namespace match the committed record of the host. After
 * the cell, it writes the blobs, then commits the next record. The kernel keeps the ID of the record that its namespace
 * holds.
 */
export class KernelState {
	private pending: Promise<void> = Promise.resolve();
	private saveFailure?: string;
	private readonly kernel: KernelRuntime;
	private readonly enabled: boolean;

	/** With `enabled` false, nothing is restored or saved. */
	constructor(kernel: KernelRuntime, enabled: boolean) {
		this.kernel = kernel;
		this.enabled = enabled;
	}

	/** Starts the kernel and makes its namespace match the record of `host`. Returns notices for the next result. */
	async sync(
		host: StateHost,
		cwd: string,
		signal: AbortSignal | undefined,
		onProgress: (message: string) => void,
	): Promise<string[]> {
		if (!this.enabled) return [];

		return (await this.enqueue(() => this.restore(host, cwd, signal, onProgress))).notices;
	}

	/**
	 * Runs one cell: sync, execute, then save and commit. Resolves after the commit. A failed or cancelled save keeps the
	 * live namespace for the next cell, and a failed save is reported there.
	 */
	async run(
		host: StateHost,
		requestId: string,
		code: string,
		cwd: string,
		signal: AbortSignal | undefined,
		onProgress: (message: string) => void,
		onOutput: (output: string) => void,
	): Promise<CellRun> {
		if (!this.enabled) {
			return { execution: await this.kernel.execute(requestId, code, cwd, signal, onProgress, onOutput), notices: [] };
		}

		const { record, notices } = await this.enqueue(() => this.restore(host, cwd, signal, onProgress));
		// The execution stays out of the queue: a nested call during the cell must not wait for the cell.
		const execution = await this.kernel.execute(requestId, code, cwd, signal, onProgress, onOutput);
		await this.enqueue(() => this.save(host, record, signal));

		return { execution, notices };
	}

	/** Runs `task` after the queued restores and saves; the kernel refuses overlapping requests as busy. */
	private enqueue<T>(task: () => Promise<T>): Promise<T> {
		const run = this.pending.then(task);
		this.pending = run.then(
			() => {},
			() => {},
		);

		return run;
	}

	private async restore(
		host: StateHost,
		cwd: string,
		signal: AbortSignal | undefined,
		onProgress: (message: string) => void,
	): Promise<{ record: StateRecord | undefined; notices: string[] }> {
		await this.kernel.start(cwd, signal, onProgress);
		const record = await host.read();
		let notice: string | typeof KILLED | undefined;

		// Each pass counts one more kill, and a value killed KILL_LIMIT times is skipped, so the loop ends. Other errors
		// go to the caller and leave the namespace partial, so the next sync loads again.
		while ((notice = await this.load(host, record, signal)) === KILLED) {
			await this.kernel.start(cwd, signal, onProgress);
		}

		const notices = [this.saveFailure, notice].filter((text): text is string => typeof text === "string");
		this.saveFailure = undefined;

		return { record, notices };
	}

	/**
	 * Loads the entries of `record` into a cleared namespace, one call for each, and returns the notice. Returns nothing
	 * when the namespace already holds `record`, and KILLED after it counts the kill of a value. A cancel leaves the
	 * namespace marked partial, so the next sync loads again.
	 */
	private async load(
		host: StateHost,
		record: StateRecord | undefined,
		signal: AbortSignal | undefined,
	): Promise<string | typeof KILLED | undefined> {
		if ((await this.call("holds", [record?.id ?? null], { signal })) === true) return undefined;
		await this.call("clear", [], { signal });
		const restored: string[] = [];
		const skipped = { ...record?.skipped };
		const entries = Object.entries(record?.entries ?? {});

		if (entries.length > 0) {
			// Modules first, so that values whose classes live in them can load.
			entries.sort(([, a], [, b]) => Number(a.kind === "value") - Number(b.kind === "value"));
			const kills = await host.kills.read();

			for (const [name, entry] of entries) {
				const key = killKey(entry);

				if ((kills.get(key) ?? 0) >= KILL_LIMIT) {
					skipped[name] = `loading it killed the kernel ${KILL_LIMIT} times; run its cell again`;
					continue;
				}

				let reason: JsonValue | undefined;

				try {
					reason = await this.call("load", [name, entry], { timeoutMs: LOAD_TIMEOUT_MS, signal });
				} catch (error) {
					// A cancel can kill a kernel that ignores the interrupt; that is not a kill by the value.
					if (signal?.aborted) throw error;

					if (error instanceof KernelLostError) {
						await host.kills.count(key);

						return KILLED;
					}

					reason = `restore failed: ${errorText(error)}`;
				}

				if (reason === null) restored.push(name);
				else skipped[name] = isString(reason) ? reason : "restore failed: invalid reply";
			}
		}

		await this.call("accept", [record?.id ?? null], { signal });

		return restoreNotice(record, restored, skipped);
	}

	/**
	 * Writes the blobs, commits the next record, and marks the namespace with the ID of the committed record.
	 *
	 * After the abort of the turn, the snapshot rejects at once, nothing is committed, and the namespace keeps the ID of
	 * the record restored before the cell. So the next cell on the live kernel keeps the live namespace, the interrupted
	 * cell's names included, with no restore. The save does not try to commit there: pi-durable refuses a commit on an
	 * aborted context and after the abort mark of the task, and a cancel must stop a snapshot that hangs. An idle stop or
	 * a restart before the next saved cell restores the last committed record, without those names.
	 */
	private async save(host: StateHost, record: StateRecord | undefined, signal: AbortSignal | undefined) {
		let held = record?.id ?? null;

		try {
			const snapshot = await this.call("snapshot", [], { timeoutMs: SAVE_TIMEOUT_MS, signal });

			if (!isStateSnapshot(snapshot)) throw new Error("pi_ipython_state.snapshot returned an invalid snapshot");
			const next: StateRecord = { id: randomUUID(), ...snapshot };
			await host.commit(next);
			held = next.id;
		} catch (error) {
			if (!signal?.aborted) {
				this.saveFailure = `IPython checkpoint for the previous cell was not saved: ${errorText(error)}`;
			}
		} finally {
			// Fails after a lost kernel, which is fine: the next kernel restores the committed record.
			await this.call("accept", [held]).catch(() => {});
		}
	}

	async close(): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			this.pending,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
			}),
		]);
		clearTimeout(timer);
	}

	private call(name: string, args: JsonValue[], options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
		const payload = JSON.stringify(JSON.stringify(args));

		return this.kernel.evaluate(
			`__import__('pi_ipython_state').${name}(*__import__('json').loads(${payload}))`,
			options,
		);
	}
}

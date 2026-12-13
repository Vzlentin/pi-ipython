import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	CELL_PARAMETERS,
	CELL_RESULT_SCHEMA,
	type CellResult,
	cellResult,
	DESCRIPTION,
	RESET_NOTICE,
} from "../core/cell.ts";
import { describeError, KernelLostError } from "../core/kernel-runtime.ts";
import { partialText } from "../core/output.ts";
import {
	type CellRun,
	createRuntime,
	isStateRecord,
	type Runtime,
	type StateHost,
	type StateRecord,
} from "../core/persistence.ts";
import { CellsView } from "./cells.ts";

const CODEMODE_NOTE =
	'In codemode scripts, a Python exception resolves with `status: "error"`; the call rejects when the kernel is lost. Pass data into a cell as a JSON string, for example `json.loads(${JSON.stringify(JSON.stringify(data))})`.';

/** Custom entry type for the state records of cells that another tool ran, since Pi does not save their results. */
const STATE_ENTRY_TYPE = "ipython-state";

/** Data of a state entry, and the part of an ipython result's details that holds its record. */
const RecordRef = Type.Object({ record: Type.Unknown() });

/** The newest valid state record on `branch`. */
function newestRecord(branch: SessionEntry[]): StateRecord | undefined {
	for (let index = branch.length - 1; index >= 0; index -= 1) {
		const entry = branch[index];
		let stored: unknown;

		if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE) {
			stored = entry.data;
		} else if (
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.toolName === "ipython"
		) {
			stored = entry.message.details;
		}

		if (Value.Check(RecordRef, stored) && isStateRecord(stored.record)) return stored.record;
	}

	return undefined;
}

/**
 * The `PI_*` variables that Pi's bash tool gives each command, from the current session. `null` removes an
 * inherited value, as bash does.
 */
function sessionEnvironment(ctx: ExtensionContext) {
	return {
		PI_SESSION_ID: ctx.sessionManager.getSessionId(),
		PI_SESSION_FILE: ctx.sessionManager.getSessionFile() || null,
		PI_PROVIDER: ctx.model?.provider ?? null,
		PI_MODEL: ctx.model?.id ?? null,
		PI_REASONING_LEVEL: ctx.thinkingLevel || null,
	};
}

/** Kernel startup code that sets the session's `PI_*` variables in `os.environ`, and leaves no names behind. */
function sessionEnvironmentCode(ctx: ExtensionContext): string {
	const values = JSON.stringify(JSON.stringify(sessionEnvironment(ctx)));

	return `(lambda env, values: [env.pop(k, None) if v is None else env.__setitem__(k, v) for k, v in values.items()])(__import__('os').environ, __import__('json').loads(${values}))`;
}

const parameters = Type.Unsafe<{ code: string }>(CELL_PARAMETERS);

const outputSchema = Type.Unsafe<CellResult>(CELL_RESULT_SCHEMA);

/** The part of an ipython result's structured content that the calling tool's result receives. */
const ForwardedNotices = Type.Object({ notices: Type.Array(Type.String()) });

interface IpythonDetails {
	status: "ok" | "error" | "running" | "starting";
	executionCount?: number;
	kernelReset?: boolean;
	truncated?: boolean;
	fullOutputPath?: string;
	record?: StateRecord;
}

export default function ipythonExtension(pi: ExtensionAPI) {
	let runtime: (Runtime & { sigterm: () => void }) | undefined;
	// Checkpoint notices from opening the console, delivered with the next result.
	let undelivered: string[] = [];
	// Kernel deaths for each value that a restore loaded, for this process. A Pi session has no store for them.
	const kills = new Map<string, number>();

	/** The host of one call: the records are on the session branch, and `commit` gives the record to `onCommit`. */
	const stateHost = (ctx: ExtensionContext, onCommit: (record: StateRecord) => void): StateHost => ({
		read: async () => newestRecord(ctx.sessionManager.getBranch()),
		commit: async (record) => onCommit(record),
		kills: {
			get: async (key) => kills.get(key) ?? 0,
			count: async (key) => void kills.set(key, (kills.get(key) ?? 0) + 1),
		},
	});

	// Notices of cells that another tool ran, keyed by that tool's call until its result reaches the model.
	const forwarded = new Map<string, string[]>();
	const cells = new CellsView(pi);

	const getRuntime = (ctx: ExtensionContext) => {
		if (runtime) return runtime;

		const created = createRuntime(
			{
				events: {
					emit: (name, starting) => {
						// `process.env` can hold the `PI_*` values of an older session. Bash takes them from the ctx, and so does the kernel.
						starting.startupCode.push(sessionEnvironmentCode(ctx));
						pi.events.emit(name, starting);
					},
				},
			},
			ctx.cwd,
		);

		const sigterm = () => {
			// Another handler can remove itself while shutdown is in progress.
			const ownsExit = process.listeners("SIGTERM").every((listener) => listener === sigterm);
			void created.kernel
				.shutdown()
				.catch(() => {})
				.finally(() => {
					if (ownsExit) {
						process.off("SIGTERM", sigterm);
						process.kill(process.pid, "SIGTERM");
					}
				});
		};

		process.prependOnceListener("SIGTERM", sigterm);

		return (runtime = { ...created, sigterm });
	};

	const toggleCells = async (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || process.env.HERDR_ENV !== "1") {
			ctx.ui.notify("/cells requires interactive Pi in Herdr.", "warning");

			return;
		}

		try {
			const { kernel, state } = getRuntime(ctx);
			const progress = (message: string) => ctx.ui.notify(message, "info");
			const host = stateHost(ctx, () => {});
			undelivered.push(...(await state.sync(host, ctx.cwd, ctx.signal, progress)));
			const connectionFile = await kernel.getConnectionFile(ctx.cwd, ctx.signal, progress);
			await cells.toggle(ctx.cwd, connectionFile);
		} catch (error) {
			ctx.ui.notify(String(error), "error");
		}
	};

	pi.registerCommand("cells", {
		description: "Toggle an IPython console on the kernel in Herdr: recorded history, live cells, and your own input",
		handler: async (_args, ctx) => toggleCells(ctx),
	});
	pi.registerShortcut("ctrl+shift+i", {
		description: "Toggle the IPython console in Herdr",
		handler: toggleCells,
	});

	const runCell = async (
		toolCallId: string,
		params: { code: string },
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<IpythonDetails> | undefined,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<IpythonDetails>> => {
		const { kernel, state } = getRuntime(ctx);
		const transcript = ctx.mode === "tui" && process.env.HERDR_ENV === "1" ? cells : undefined;
		transcript?.begin(params.code);
		let latestOutput = "";
		let lastUpdate = 0;
		let updateTimer: ReturnType<typeof setTimeout> | undefined;

		const progress = (message: string) => {
			transcript?.note(message);

			if (updateTimer) {
				clearTimeout(updateTimer);
				updateTimer = undefined;
			}

			lastUpdate = Date.now();
			const status = message.startsWith("Starting") || message.startsWith("Provisioning") ? "starting" : "running";
			const text = latestOutput ? `${message}\n\n${partialText(latestOutput)}` : message;
			onUpdate?.({
				content: [{ type: "text", text }],
				details: { status } satisfies IpythonDetails,
			});
		};

		const emitOutput = () => {
			updateTimer = undefined;
			lastUpdate = Date.now();
			onUpdate?.({
				content: [{ type: "text", text: partialText(latestOutput) }],
				details: { status: "running" } satisfies IpythonDetails,
			});
		};

		const output = (text: string) => {
			transcript?.output(text);
			latestOutput = text;
			const delay = Math.max(0, 100 - (Date.now() - lastUpdate));

			if (delay === 0) emitOutput();
			else if (!updateTimer) updateTimer = setTimeout(emitOutput, delay);
		};

		let run: CellRun;
		let record: StateRecord | undefined;

		try {
			const host = stateHost(ctx, (committed) => {
				record = committed;
			});

			run = await state.run(host, toolCallId, params.code, ctx.cwd, signal, progress, output);
		} catch (error) {
			if (error instanceof KernelLostError) forwarded.set(toolCallId, [RESET_NOTICE]);
			transcript?.finish(`error: ${String(error)}`);
			throw error;
		} finally {
			if (updateTimer) clearTimeout(updateTimer);
		}

		const { execution, notices } = run;
		const { result, kernelReset } = execution;
		const received = [...undelivered, ...notices];
		const { data, header, figures } = cellResult(execution, received, (text) => kernel.saveOutput(text));
		const notice = data.notices.join("\n\n");
		undelivered = [];
		transcript?.output(result.output);

		if (notice) transcript?.note(notice);

		if (result.status !== "ok" && !result.output) transcript?.note(describeError(result.error));
		transcript?.finish(
			`${result.status}${result.executionCount === undefined ? "" : ` | In [${result.executionCount}]`}`,
		);
		const body = header ? `${header}\n${data.output}` : data.output;

		const text =
			(notice && body ? `${notice}\n\n${body}` : notice || body) ||
			(data.status === "error" && describeError(result.error)) ||
			"[no output]";

		const details: IpythonDetails = {
			status: data.status,
			executionCount: data.executionCount,
			kernelReset,
			truncated: data.truncated,
			fullOutputPath: data.fullOutputPath,
			record,
		};

		return {
			content: [{ type: "text", text }, ...figures],
			details,
			structuredContent: data,
			isError: data.status === "error",
		};
	};

	pi.registerTool({
		name: "ipython",
		label: "IPython",
		description: `${DESCRIPTION}\n\n${CODEMODE_NOTE}`,
		promptSnippet: "Persistent Python workspace for computation and data analysis",
		parameters,
		outputSchema,
		executionMode: "sequential",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			pi.events.emit("ipython:cell-start", { toolCallId, ctx });

			try {
				return await runCell(toolCallId, params, signal, onUpdate, ctx);
			} finally {
				pi.events.emit("ipython:cell-end", { toolCallId });
			}
		},
	});

	pi.on("tool_result", (event) => {
		const notices = forwarded.get(event.toolCallId) ?? [];
		forwarded.delete(event.toolCallId);

		if (event.toolName === "ipython" && event.parentToolCallId !== undefined) {
			// Must be on the branch before the calling tool runs its next cell.
			if (Value.Check(RecordRef, event.details) && isStateRecord(event.details.record)) {
				pi.appendEntry(STATE_ENTRY_TYPE, { record: event.details.record });
			}

			if (Value.Check(ForwardedNotices, event.structuredContent)) notices.push(...event.structuredContent.notices);
		}

		if (notices.length === 0) return;

		if (event.parentToolCallId !== undefined) {
			forwarded.set(event.parentToolCallId, [...(forwarded.get(event.parentToolCallId) ?? []), ...notices]);

			return;
		}

		return {
			content: [...event.content, { type: "text", text: notices.join("\n\n") }],
			structuredContent: event.structuredContent,
		};
	});

	pi.on("session_shutdown", async () => {
		const closing = runtime;
		runtime = undefined;
		forwarded.clear();
		kills.clear();

		try {
			await closing?.close();
		} finally {
			if (closing) process.off("SIGTERM", closing.sigterm);
			await cells.shutdown();
		}
	});
}

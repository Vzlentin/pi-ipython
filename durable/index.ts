/**
 * The `ipython` tool for hosts that run agents on pi-durable, such as the workflows engine.
 *
 * Each conversation gets its own kernel, which stops after it has been idle for some time. The state record of a
 * conversation is a rewindable document, so a fork, a store reopened after a crash, or the next kernel after an idle stop,
 * restores the namespace of its own history.
 *
 * The host passes its pi-durable and pi-ai modules, so this package loads no second copy of either. It also passes the
 * event bus that its other extensions share; pi-rlm adds its kernel setup there on `ipython:kernel-starting`.
 */
import type * as Ai from "@earendil-works/pi-ai";
import type * as Durable from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { CELL_PARAMETERS, CELL_RESULT_SCHEMA, cellResult, DESCRIPTION } from "../core/cell.ts";
import { describeError, KERNEL_STARTING_EVENT, type KernelStartingEvent } from "../core/kernel-runtime.ts";
import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES } from "../core/output.ts";
import {
	type CacheLimits,
	cacheLimits,
	createRuntime,
	isStateRecord,
	type Runtime,
	type StateHost,
	type StateRecord,
} from "../core/persistence.ts";

type Context = Parameters<Durable.ToolExecutionApi["agent"]>[0];

/** The events this adapter emits on the host's bus. */
export interface DurableEvents {
	emit(name: typeof KERNEL_STARTING_EVENT, data: KernelStartingEvent & { conversationId: ConversationId }): void;
	emit(
		name: "ipython:cell-start",
		data: { conversationId: ConversationId; api: Durable.ToolExecutionApi; context: Context },
	): void;
	emit(name: "ipython:cell-end", data: { conversationId: ConversationId }): void;
}

export interface DurableHost {
	readonly durable: typeof Durable;
	readonly ai: typeof Ai;
	readonly events: DurableEvents;
}

export interface DurableOptions {
	/** How long a conversation's kernel stays alive with no cell running. The default is 5 minutes. */
	readonly idleTimeoutMs?: number;
	/** The limits of the blob cache, which is one for the machine. The defaults are 30 days and 2 GiB. */
	readonly cache?: CacheLimits;
}

/** The kernel of one conversation, with the count of its cells in progress, nested calls included. */
interface Live {
	readonly runtime: Runtime;
	cells: number;
	idle?: ReturnType<typeof setTimeout>;
}

export default function ipython(
	{ durable, events }: DurableHost,
	{ idleTimeoutMs = 300_000, cache }: DurableOptions = {},
) {
	const limits = cacheLimits(cache);

	// The committed state record of the conversation. A fork reads it as of its fork entry.
	const IpythonStateDoc = durable.defineDoc<{ record: StateRecord | null }>({
		kind: "pi-ipython.state",
		version: 1,
		scope: "conversation",
		history: "rewindable",
		fork: "asOf",
		initial: () => ({ record: null }),
		checkpointWhen: () => true,
	});

	// The kernel deaths of the conversation for each value that a restore loaded. A fork keeps the counts of its parent.
	const IpythonKillsDoc = durable.defineDoc<{ counts: { [key: string]: number } }>({
		kind: "pi-ipython.kills",
		version: 1,
		scope: "conversation",
		history: "latest",
		fork: "current",
		initial: () => ({ counts: {} }),
		checkpointWhen: () => true,
	});

	const lives = new Map<string, Live>();
	// The result of the last cell that the abort of its turn interrupted, for each conversation, until the abort handler's
	// afterTool hook takes it. One entry for each conversation at most; the next cell of the conversation drops it.
	const interrupted = new Map<string, { taskId: string; result: Durable.ToolExecutionResult }>();
	// Closes of idle kernels; a failed one stays here so that close() reports it.
	const evictions = new Set<Promise<void>>();
	let closing: Promise<void> | undefined;

	/** Stops the kernel of `key` after `idleTimeoutMs`, unless a cell starts before. */
	function armIdle(key: string, live: Live): void {
		live.idle = setTimeout(() => {
			lives.delete(key);
			const eviction = live.runtime.close();
			evictions.add(eviction);
			eviction.then(
				() => evictions.delete(eviction),
				() => {},
			);
		}, idleTimeoutMs).unref();
	}

	const tool = durable.defineTool({
		name: "ipython",
		description: DESCRIPTION,
		parameters: CELL_PARAMETERS,
		executionMode: "sequential",
		structuredOutputSchema: CELL_RESULT_SCHEMA,
		// The returned output is the cell's output tail, already within these limits, so the harness never cuts it again.
		outputLimits: { maxLines: OUTPUT_MAX_LINES, maxBytes: OUTPUT_MAX_BYTES, retain: "tail" },
		async execute(args: { code: string }, api, context) {
			const signal = context.abortSignal;
			const { cwd = process.cwd() } = await api.agent(context);

			if (closing) throw new Error("IPython runtime is shutting down");
			const { conversationId } = api;
			const key = String(conversationId);
			interrupted.delete(key);
			events.emit("ipython:cell-start", { conversationId, api, context });

			let live: Live | undefined;

			try {
				live = lives.get(key);

				if (!live) {
					const emit = (name: typeof KERNEL_STARTING_EVENT, data: KernelStartingEvent) =>
						events.emit(name, Object.assign(data, { conversationId }));

					live = { runtime: createRuntime({ events: { emit } }, cwd, limits), cells: 0 };
					lives.set(key, live);
				}

				live.cells += 1;
				clearTimeout(live.idle);
				const { kernel, state } = live.runtime;

				const host: StateHost = {
					async read() {
						const record = (await api.snapshot(IpythonStateDoc, conversationId, context))?.record;

						return isStateRecord(record) ? record : undefined;
					},
					async commit(record) {
						await api.commit(async (tx) => {
							(await tx.doc(IpythonStateDoc, conversationId)).record = record;
						}, context);
					},
					kills: {
						async read() {
							const counts = (await api.snapshot(IpythonKillsDoc, conversationId, context))?.counts;

							return new Map(counts ? Object.entries(counts) : undefined);
						},
						async count(key) {
							await api.commit(async (tx) => {
								const { counts } = await tx.doc(IpythonKillsDoc, conversationId);
								counts[key] = (counts[key] ?? 0) + 1;
							}, context);
						},
					},
				};

				let streamed = "";

				const { execution, notices } = await state.run(
					host,
					api.callId,
					args.code,
					cwd,
					signal,
					() => {},
					(output) => {
						// Running output for viewers. api.output only appends, so after a clear they see the old output, then the new.
						api.output(output.startsWith(streamed) ? output.slice(streamed.length) : output);
						streamed = output;
					},
				);

				// Resets, restores and the truncation line are remarks for the model, which the harness renders after the output.
				const { data, header, figures } = cellResult(execution, notices, (text) => kernel.saveOutput(text));
				const diagnostics: Durable.ToolDiagnostic[] = data.notices.map((message) => ({ severity: "info", message }));

				if (header) diagnostics.push({ severity: "info", code: "output_truncated", message: header });
				const text = data.output || (data.status === "error" && describeError(execution.result.error)) || "[no output]";

				const result = {
					output: [{ type: "text" as const, text }, ...figures],
					structuredOutput: data,
					details: { status: data.status, kernelReset: execution.kernelReset, truncated: data.truncated },
					diagnostics,
					isError: data.status === "error",
				};

				// pi-durable drops what an aborted call returns and writes its result from the slot, so the hook below
				// puts this one back.
				if (signal?.aborted) interrupted.set(key, { taskId: String(api.taskId), result });

				return result;
			} finally {
				if (live) {
					live.cells -= 1;

					if (live.cells === 0 && !closing) armIdle(key, live);
				}

				events.emit("ipython:cell-end", { conversationId });
			}
		},
	});

	// Gives the model the output, the interrupt notice and the details of a cell that the abort of its turn interrupted,
	// in place of the slot's partial output. The harness diagnostics stay last, so the model still sees the abort.
	const keepInterrupted = durable.hook(durable.ToolTask, {
		afterTool(_call, result, api) {
			const key = String(api.conversationId);
			const kept = interrupted.get(key);

			// The run's own afterTool pass comes first and has no "aborted" diagnostic; the abort handler's pass comes after.
			const aborted = result.diagnostics?.some((diagnostic) => diagnostic.code === "aborted");

			if (kept?.taskId !== String(api.taskId) || !aborted) return undefined;

			interrupted.delete(key);

			return { ...kept.result, diagnostics: [...(kept.result.diagnostics ?? []), ...(result.diagnostics ?? [])] };
		},
	});

	return {
		extensions: [durable.defineExtension({ name: "pi-ipython", tools: [tool], hooks: [keepInterrupted] })],
		/** Stops every kernel, idle stops in progress included, also when one of them fails to stop. */
		close(): Promise<void> {
			closing ??= (async () => {
				for (const live of lives.values()) clearTimeout(live.idle);

				const results = await Promise.allSettled([
					...[...lives.values()].map((live) => live.runtime.close()),
					...evictions,
				]);

				lives.clear();
				evictions.clear();
				interrupted.clear();
				const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));

				if (errors.length > 0) throw new AggregateError(errors, "Some IPython kernels did not stop");
			})();

			return closing;
		},
	};
}

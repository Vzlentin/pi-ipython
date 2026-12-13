import type { ESTree } from "@oxlint/plugins";
import { propertyName } from "./ast.ts";

/** The calls that run a callback in a transaction that commits on its own. */
export const TRANSACTIONS: ReadonlySet<string> = new Set(["write", "commit"]);

/** A function that a transaction call runs, such as `async (tx) => { ... }`. */
export type TransactionCallback = ESTree.ArrowFunctionExpression | ESTree.Function;

/** A call of a transaction: its callback, and the receiver of its method, such as `store` in `store.write(...)`. */
export type Transaction = { callback: TransactionCallback; receiver: ESTree.Expression };

/**
 * The transaction of `node` when `node` is a call of one of `methods` with a function as its first argument, such as
 * `store.write(async (tx) => { ... })`. A call such as `socket.write(data)` is no transaction.
 */
export function transaction(node: ESTree.CallExpression, methods: ReadonlySet<string>): Transaction | undefined {
	if (node.callee.type !== "MemberExpression") return undefined;
	const name = propertyName(node.callee);

	if (name === undefined || !methods.has(name)) return undefined;
	const [first] = node.arguments;

	return first?.type === "ArrowFunctionExpression" || first?.type === "FunctionExpression"
		? { callback: first, receiver: node.callee.object }
		: undefined;
}

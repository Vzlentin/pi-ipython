import type { ESTree, Reference, Scope, SourceCode, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { ancestors, propertyName, within } from "./ast.ts";
import type { Transaction, TransactionCallback } from "./transactions.ts";
import { TRANSACTIONS, transaction } from "./transactions.ts";

/** The operators that compare two values. */
const COMPARISONS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">="]);

/** The nodes that keep the value of the expression they wrap, such as `parley!` or `(parley)`. */
const WRAPPERS = new Set(["ChainExpression", "ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression"]);

/** The statements that can run a transaction again after a later statement of their body. */
const LOOPS = new Set(["DoWhileStatement", "ForInStatement", "ForOfStatement", "ForStatement", "WhileStatement"]);

/** An `await` of a read of `receiver`, such as `await store.parleyBySlug(slug)`. */
type Read = { node: ESTree.AwaitExpression; receiver: string };

/** A transaction, with the source text of its receiver. */
type Named = Transaction & { receiverText: string };

/** A transaction whose callback has a transaction parameter: `tx` holds its variables. */
type Checked = Named & { tx: Set<Variable> };

/** The outermost node around `node` that keeps its value, such as `parley!` for `parley`. */
function lift(node: ESTree.Node): ESTree.Node {
	let current = node;

	while (current.parent !== null && WRAPPERS.has(current.parent.type)) current = current.parent;

	return current;
}

/** Whether `node` reads only the `id` of the object it gives, such as `parley` in `parley.id`. */
function readsId(node: ESTree.Node): boolean {
	const top = lift(node);
	const { parent } = top;

	return (
		parent !== null && parent.type === "MemberExpression" && parent.object === top && propertyName(parent) === "id"
	);
}

/** Whether the binding `identifier` takes only an `id`, such as `id` in `const { id } = parley`. */
function bindsId(identifier: ESTree.Node): boolean {
	const { parent } = identifier;

	return (
		parent !== null &&
		parent.type === "Property" &&
		parent.parent?.type === "ObjectPattern" &&
		!parent.computed &&
		parent.key.type === "Identifier" &&
		parent.key.name === "id"
	);
}

/** Whether a loop around `callback` also holds `node`, so `node` can run before `callback` runs again. */
function sharesLoop(node: ESTree.Node, callback: TransactionCallback): boolean {
	return ancestors(callback).some((ancestor) => LOOPS.has(ancestor.type) && within(node, ancestor));
}

/** The references of `scope` and of its inner scopes that are in the source range of `node`. */
function referencesIn(scope: Scope, node: ESTree.Node): Reference[] {
	return [
		...scope.references.filter((reference) => within(reference.identifier, node)),
		...scope.childScopes.flatMap((child) => (within(child.block, node) ? referencesIn(child, node) : [])),
	];
}

/** The member call that `node` awaits, such as `store.parleyBySlug(slug)` or `store?.parleyBySlug(slug)`. */
function awaitedCall(node: ESTree.AwaitExpression): ESTree.CallExpression | undefined {
	const call = node.argument.type === "ChainExpression" ? node.argument.expression : node.argument;

	return call.type === "CallExpression" && call.callee.type === "MemberExpression" ? call : undefined;
}

/**
 * Whether `node` holds a value that the transaction `checked` read: a reference to its transaction parameter, or to a
 * variable that the callback set to such a value.
 */
function readInTransaction(sourceCode: SourceCode, node: ESTree.Node, checked: Checked, seen: Set<Variable>): boolean {
	return referencesIn(sourceCode.getScope(node), node).some(({ resolved }) => {
		if (resolved === null) return false;

		if (checked.tx.has(resolved)) return true;

		if (seen.has(resolved)) return false;
		seen.add(resolved);

		return resolved.references.some(
			(reference) =>
				reference.isWrite() &&
				reference.writeExpr !== null &&
				within(reference.identifier, checked.callback) &&
				readInTransaction(sourceCode, reference.writeExpr, checked, seen),
		);
	});
}

/** Whether `node` is in a comparison with a value that the transaction `checked` read, such as `current.status !== parley.status`. */
function comparedToTransaction(sourceCode: SourceCode, node: ESTree.Node, checked: Checked): boolean {
	let current = lift(node);

	while (current.parent?.type === "MemberExpression" && current.parent.object === current) {
		current = lift(current.parent);
	}

	const { parent } = current;

	if (parent?.type !== "BinaryExpression" || !COMPARISONS.has(parent.operator)) return false;

	return readInTransaction(sourceCode, parent.left === current ? parent.right : parent.left, checked, new Set());
}

/** Whether the use `identifier` of an outer read in the callback of `checked` keeps the transaction right. */
function allowed(sourceCode: SourceCode, identifier: ESTree.Node, checked: Checked): boolean {
	if (readsId(identifier)) return true;

	const throws = ancestors(identifier).some(
		(ancestor) => ancestor.type === "ThrowStatement" && within(ancestor, checked.callback),
	);

	return throws || comparedToTransaction(sourceCode, identifier, checked);
}

/**
 * Reject a transaction callback, such as `store.write(async (tx) => { ... })`, that uses a value that an `await` of the
 * same receiver read before the transaction, such as `const parley = await store.parleyBySlug(slug)`. The value can
 * change before the transaction starts. Read it again in the transaction. The callback can use the `id` of the value,
 * compare the value with a value that it read in the transaction, and name the value in an error that it throws.
 */
export const noOuterReadInCommitRule = defineRule({
	meta: {
		type: "problem",
		docs: { description: "Disallow the use in a transaction of a value read before the transaction." },
		messages: {
			stale:
				"`{{name}}` was read from `{{receiver}}` before this transaction, so it can be stale. Read it again in the transaction.",
		},
	},
	createOnce(context) {
		let reads: Read[] = [];
		let transactions: Named[] = [];
		let checks: Checked[] = [];

		/** Whether `node` holds a read of `receiver` outside of the transactions of `receiver`, which read it fresh. */
		function holds(node: ESTree.Node, receiver: string, callback: TransactionCallback, seen: Set<Variable>): boolean {
			const fresh = transactions.flatMap((found) =>
				found.receiverText === receiver && within(found.callback, node) ? [found.callback] : [],
			);

			const outside = (inner: ESTree.Node) => !fresh.some((freshCallback) => within(inner, freshCallback));

			if (reads.some((read) => read.receiver === receiver && within(read.node, node) && outside(read.node)))
				return true;

			return referencesIn(context.sourceCode.getScope(node), node).some(
				(reference) =>
					reference.resolved !== null &&
					reference.isRead() &&
					!readsId(reference.identifier) &&
					outside(reference.identifier) &&
					stale(reference.resolved, receiver, callback, seen),
			);
		}

		/** Whether `variable` holds a read of `receiver` when `callback` runs: a write before it sets it to one. */
		function stale(variable: Variable, receiver: string, callback: TransactionCallback, seen: Set<Variable>): boolean {
			if (seen.has(variable)) return false;
			seen.add(variable);

			return variable.references.some(
				(reference) =>
					reference.isWrite() &&
					reference.writeExpr !== null &&
					!within(reference.identifier, callback) &&
					(reference.identifier.start < callback.start || sharesLoop(reference.identifier, callback)) &&
					!bindsId(reference.identifier) &&
					holds(reference.writeExpr, receiver, callback, seen),
			);
		}

		return {
			before() {
				reads = [];
				transactions = [];
				checks = [];
			},
			AwaitExpression(node) {
				const call = awaitedCall(node);

				if (call === undefined || call.callee.type !== "MemberExpression" || readsId(node)) return;
				const name = propertyName(call.callee);

				if (name !== undefined && !TRANSACTIONS.has(name)) {
					reads.push({ node, receiver: context.sourceCode.getText(call.callee.object) });
				}
			},
			CallExpression(node) {
				const found = transaction(node, TRANSACTIONS);

				if (found === undefined) return;
				const named = { ...found, receiverText: context.sourceCode.getText(found.receiver) };
				transactions.push(named);
				const [parameter] = found.callback.params;

				if (parameter === undefined) return;

				const tx = context.sourceCode
					.getDeclaredVariables(found.callback)
					.filter((variable) => variable.identifiers.some((identifier) => within(identifier, parameter)));

				checks.push({ ...named, tx: new Set(tx) });
			},
			"Program:exit"() {
				const { sourceCode } = context;

				for (const checked of checks) {
					const receiver = checked.receiverText;

					for (const reference of sourceCode.getScope(checked.callback).through) {
						const { identifier, resolved } = reference;

						if (resolved === null || !reference.isRead() || allowed(sourceCode, identifier, checked)) continue;

						if (stale(resolved, receiver, checked.callback, new Set())) {
							context.report({ node: identifier, messageId: "stale", data: { name: identifier.name, receiver } });
						}
					}
				}
			},
		};
	},
});

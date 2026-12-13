import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { ancestors, within } from "./ast.ts";
import { TRANSACTIONS, transaction } from "./transactions.ts";

/** The calls whose callback must stay one transaction. */
const COMMITS = new Set(["commit"]);

/**
 * Reject a commit callback, such as `harness.commit(async (tx) => { ... })`, that starts another transaction, such as
 * `store.write(async (stx) => { ... })` or a nested `commit`. The two transactions commit apart, so a crash between them
 * keeps half of the work.
 */
export const oneTransactionPerCommitRule = defineRule({
	meta: {
		type: "problem",
		docs: { description: "Disallow a transaction write in the callback of a commit." },
		messages: {
			nested:
				"This commit starts another transaction in its callback, so the work commits in two transactions. Write it in one transaction.",
		},
	},
	createOnce(context) {
		const reported = new WeakSet<ESTree.Node>();

		return {
			CallExpression(node) {
				if (transaction(node, TRANSACTIONS) === undefined) return;

				for (const ancestor of ancestors(node)) {
					if (ancestor.type !== "CallExpression" || reported.has(ancestor)) continue;
					const commit = transaction(ancestor, COMMITS);

					if (commit !== undefined && within(node, commit.callback)) {
						reported.add(ancestor);
						context.report({ node: ancestor, messageId: "nested" });
					}
				}
			},
		};
	},
});

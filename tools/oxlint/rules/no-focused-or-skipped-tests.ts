import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { propertyName } from "./ast.ts";

/** The test functions that a modifier can focus or skip. */
const TEST_FUNCTIONS = new Set(["it", "test", "describe", "suite", "bench"]);

/** The modifiers that focus or skip a test or a suite. */
const MODIFIERS = new Set(["only", "skip", "todo"]);

/** The Jasmine-style functions that focus or skip a test or a suite. */
const FOCUS_OR_SKIP_FUNCTIONS = new Set(["fit", "xit", "fdescribe", "xdescribe"]);

/** What focuses or skips a test: a function such as `xit`, or a modifier such as `.only`. */
type Focus = { messageId: "function"; data: { name: string } } | { messageId: "modifier"; data: { modifier: string } };

/** What focuses or skips the test that `callee` calls, such as `it.only`, `describe.skip.each` or `fit.each`. */
function focus(callee: ESTree.Expression): Focus | undefined {
	let modifier: string | undefined;
	let current: ESTree.Expression = callee;

	while (current.type === "MemberExpression") {
		const name = propertyName(current);

		if (name !== undefined && MODIFIERS.has(name)) modifier = name;
		current = current.object;
	}

	if (current.type !== "Identifier") return undefined;

	if (FOCUS_OR_SKIP_FUNCTIONS.has(current.name)) return { messageId: "function", data: { name: current.name } };

	return TEST_FUNCTIONS.has(current.name) && modifier !== undefined
		? { messageId: "modifier", data: { modifier } }
		: undefined;
}

/** Reject tests and suites that are focused or skipped, such as `it.only`, `describe.skip`, `test.todo` and `xit`. */
export const noFocusedOrSkippedTestsRule = defineRule({
	meta: {
		type: "problem",
		docs: { description: "Disallow focused and skipped tests and suites." },
		messages: {
			modifier: "Remove `.{{modifier}}`. A focused or skipped test hides the other tests from the check.",
			function: "Replace `{{name}}` with the plain test function. A focused or skipped test hides the other tests.",
		},
	},
	createOnce(context) {
		return {
			CallExpression(node) {
				const found = focus(node.callee);

				if (found !== undefined) context.report({ node: node.callee, ...found });
			},
			TaggedTemplateExpression(node) {
				const found = focus(node.tag);

				if (found !== undefined) context.report({ node: node.tag, ...found });
			},
		};
	},
});

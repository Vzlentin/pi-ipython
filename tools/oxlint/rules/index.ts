import { eslintCompatPlugin } from "@oxlint/plugins";
import { noBreadcrumbsRule } from "./no-breadcrumbs.ts";
import { noFocusedOrSkippedTestsRule } from "./no-focused-or-skipped-tests.ts";
import { noOuterReadInCommitRule } from "./no-outer-read-in-commit.ts";
import { noTsOrLintSuppressionRule } from "./no-ts-or-lint-suppression.ts";
import { oneTransactionPerCommitRule } from "./one-transaction-per-commit.ts";

/** The rules of this repository. Each file imports only `@oxlint/plugins`, Node and the files of this folder. */
const localPlugin = eslintCompatPlugin({
	meta: { name: "local" },
	rules: {
		"no-breadcrumbs": noBreadcrumbsRule,
		"no-focused-or-skipped-tests": noFocusedOrSkippedTestsRule,
		"no-outer-read-in-commit": noOuterReadInCommitRule,
		"no-ts-or-lint-suppression": noTsOrLintSuppressionRule,
		"one-transaction-per-commit": oneTransactionPerCommitRule,
	},
});

export default localPlugin;

import type { Comment } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

/** A TypeScript directive, such as `@ts-ignore`, and the text after it. TypeScript reads it in any case. */
const TS_DIRECTIVE = /^@ts-(ignore|expect-error|nocheck)\b(.*)$/isu;

/**
 * A lint directive, such as `oxlint-disable-next-line`, its kind, its place, and the text after it.
 * Oxlint ignores `enable-line` and `enable-next-line`, so they are not directives.
 */
const LINT_DIRECTIVE = /^((?:oxlint|eslint)-(?:(disable)(-next-line|-line)?|(enable)))(?=\s|$)(.*)$/su;

/** The line of the start of the file. A report there is out of reach of the disable comments of the file. */
const FILE_START = { start: { line: 1, column: 0 } };

/** A lint directive of a comment, with the rules that it names and its reason. */
type LintDirective = { name: string; kind: string; place: string; rules: string[]; reason: string };

/** The text of `comment` on one line, to name it in a report. */
function oneLine(comment: Comment): string {
	return comment.value.trim().replaceAll(/\s+/gu, " ");
}

/** The line of `comment` where TypeScript reads a directive: the text of a line comment, or the last line of a block comment. */
function tsDirectiveLine(comment: Comment): string {
	if (comment.type === "Line") return comment.value.replace(/^\/*\s*/u, "").trim();

	return (comment.value.split("\n").at(-1) ?? "").replace(/^[\s/*]*/u, "").trim();
}

/** The lint directive of `comment`, if it has one. */
function lintDirective(comment: Comment): LintDirective | undefined {
	const match = LINT_DIRECTIVE.exec(comment.value.trim());

	if (match === null) return undefined;
	const [rules = "", ...reason] = (match[5] ?? "").split("--");

	return {
		name: match[1] ?? "",
		kind: match[2] ?? match[4] ?? "",
		place: match[3] ?? "",
		rules: rules.split(/[\s,]+/u).filter((rule) => rule !== ""),
		reason: reason.join("--").trim(),
	};
}

/** Add the lines from `from` to `to` to `lines`. */
function addLines(lines: Set<number>, from: number | undefined, to: number): void {
	if (from === undefined) return;

	for (let line = from; line <= to; line++) lines.add(line);
}

/**
 * The lines where the directives of `comments` disable the rule `id`, so that Oxlint drops a report there.
 * As in Oxlint, a blanket disable and a disable that names `id` are separate intervals:
 * a blanket enable closes only the blanket one, and an enable that names `id` closes only the other.
 */
function disabledLines(comments: Comment[], id: string): Set<number> {
	const lines = new Set<number>();
	let blanketFrom: number | undefined;
	let namedFrom: number | undefined;

	for (const comment of comments) {
		const directive = lintDirective(comment);

		if (directive === undefined) continue;
		const blanket = directive.rules.length === 0;

		if (!blanket && !directive.rules.includes(id)) continue;
		const { start, end } = comment.loc;

		if (directive.kind === "enable" && blanket) {
			addLines(lines, blanketFrom, start.line);
			blanketFrom = undefined;
		} else if (directive.kind === "enable") {
			addLines(lines, namedFrom, start.line);
			namedFrom = undefined;
		} else if (directive.place === "-line") {
			addLines(lines, start.line, end.line);
		} else if (directive.place === "-next-line") {
			lines.add(end.line + 1);
		} else if (blanket) {
			blanketFrom ??= start.line;
		} else {
			namedFrom ??= start.line;
		}
	}

	const last = comments.at(-1)?.loc.end.line ?? 0;

	addLines(lines, blanketFrom, last);
	addLines(lines, namedFrom, last);

	return lines;
}

/** Reject TypeScript suppressions and lint disable comments that do not state a reason. */
export const noTsOrLintSuppressionRule = defineRule({
	meta: {
		type: "problem",
		docs: { description: "Require a reason on each TypeScript suppression and lint disable comment." },
		messages: {
			ts: "Write the reason after `@ts-{{directive}}`, or fix the type error.",
			lint: "Write the reason after `--` in `{{directive}}`, or fix the lint error.",
			hidden:
				"Write the reason in the comment `{{text}}` on line {{line}}, or fix the error. A disable comment hides this rule on that line.",
		},
	},
	createOnce(context) {
		return {
			Program() {
				const comments = context.sourceCode.getAllComments();
				const disabled = disabledLines(comments, context.id);

				for (const comment of comments) {
					const ts = TS_DIRECTIVE.exec(tsDirectiveLine(comment));
					const lint = lintDirective(comment);
					const bareTs = ts !== null && (ts[2] ?? "").replace(/^[\s:-]+/u, "") === "";
					const bareLint = lint !== undefined && lint.kind === "disable" && lint.reason === "";

					if (!bareTs && !bareLint) continue;
					const { start, end } = comment.loc;
					let hidden = false;

					for (let line = start.line; line <= end.line; line++) hidden ||= disabled.has(line);

					if (hidden) {
						context.report({
							loc: FILE_START,
							messageId: "hidden",
							data: { text: oneLine(comment), line: start.line },
						});
					} else {
						if (bareTs) {
							context.report({ loc: comment.loc, messageId: "ts", data: { directive: (ts?.[1] ?? "").toLowerCase() } });
						}

						if (bareLint) context.report({ loc: comment.loc, messageId: "lint", data: { directive: lint.name } });
					}
				}
			},
		};
	},
});

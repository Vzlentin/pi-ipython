import type { Comment } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";

/** Words that tell the history of the code, not its current state. */
const HISTORY_PHRASES = [
	/\b(?:previously|formerly)\b/iu,
	/\bchanged from\b/iu,
	/\bnow (?:uses?|calls?|returns?|lives?|reads?|writes?)\b/iu,
	/\b(?:was|were|has been|have been) (?:removed|deleted|renamed|replaced|moved)\b/iu,
	/^(?:removed|deleted|renamed|replaced|moved)\b/iu,
	/\bmoved (?:to|from|into) \S*[/.]\w/iu,
	/\b(?:kept|left) for (?:backwards? )?compat(?:ibility)?\b/iu,
	/^old (?:code|version|implementation)\b/iu,
];

/** Lines of JavaScript or TypeScript code. */
const CODE_LINES = [
	/^(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+[\w${[].*=/u,
	/^(?:import|export)\s.*\bfrom\s+["']/u,
	/^import\s+["']/u,
	/^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type)\s+[\w$]+\s*[(<{=]/u,
	/^(?:if|for|while|switch)\s*\(.*\)\s*\{?$/u,
	/^return\b.*;$/u,
	/^[\w$]+(?:\.[\w$]+)+\(.*\);?$/u,
	/^await\s+[\w$]+(?:\.[\w$]+)*\(.*\);?$/u,
	/^[\w$]+\(.*\);$/u,
	/^[\w$.[\]]+\s*[-+*/]?=\s*.+;$/u,
	/^\}\s*(?:else\b.*)?\{?$/u,
];

/** Comments that a tool reads, such as `oxlint-disable` or `/// <reference>`. */
const DIRECTIVE = /^(?:\/\s*<(?:reference|amd-)|\/*\s*@ts-|(?:oxlint|eslint)-|global\s|globals\s)/u;

/** The text of `comment` without its code spans, so that a quoted message or path does not count as history. */
function prose(comment: Comment): string {
	return comment.value.replaceAll(/`[^`]*`/gu, "`");
}

/** The lines of the comment text `value`, without the leading `*` of a block comment or `/` of a `///` comment. */
function commentLines(value: string): string[] {
	return value.split("\n").map((line) => line.replace(/^\s*(?:\*|\/+)?/u, "").trim());
}

/** Whether `comment` is a JSDoc block comment, which starts with two stars. */
function isJsDoc(comment: Comment): boolean {
	return comment.type === "Block" && comment.value.startsWith("*");
}

/** Reject comments that tell the history of the code, and commented-out code. */
export const noBreadcrumbsRule = defineRule({
	meta: {
		type: "suggestion",
		docs: { description: "Disallow code-history comments and commented-out code." },
		messages: {
			history: "Describe the current state of the code. Its history belongs in the commit message.",
			code: "Delete the commented-out code. Git keeps the old code.",
		},
	},
	createOnce(context) {
		return {
			Program() {
				for (const comment of context.sourceCode.getAllComments()) {
					if (comment.type === "Shebang" || DIRECTIVE.test(comment.value.trim())) continue;
					const lines = commentLines(prose(comment));

					if (lines.some((line) => HISTORY_PHRASES.some((phrase) => phrase.test(line)))) {
						context.report({ loc: comment.loc, messageId: "history" });
						continue;
					}

					if (isJsDoc(comment)) continue;

					if (commentLines(comment.value).some((line) => CODE_LINES.some((code) => code.test(line)))) {
						context.report({ loc: comment.loc, messageId: "code" });
					}
				}
			},
		};
	},
});

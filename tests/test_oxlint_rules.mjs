import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import localPlugin from "../tools/oxlint/rules/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The diagnostics that `oxlint -f json` prints. */
const OxlintReport = Type.Object({
	diagnostics: Type.Array(Type.Object({ code: Type.String(), filename: Type.String(), message: Type.String() })),
});

/** The fixtures of a rule: the snippets it refuses (`fails`), then the snippets it accepts. */
function fixtures(rule, failing, passing) {
	return [
		...Object.entries(failing).map(([name, source]) => ({ rule, name, source, fails: true })),
		...Object.entries(passing).map(([name, source]) => ({ rule, name, source, fails: false })),
	];
}

/** `endParley` of commit `bd6f2ef`: its commit of the asks writes the store in two other transactions. */
const SPLIT_COMMIT = `export async function endParley(harness, store, asks, { slug, status, by }, context) {
	return store.writeAcross(() =>
		harness.commit(async (tx) => {
			const parley = await store.parleyBySlug(slug);

			if (parley.status === "open") {
				if (status !== "dropped") throw new Error(\`Parley \${slug} is open: it ends only as dropped\`);
				const open = parleyAsks(await asks.inCommit(tx), parley.id).filter((ask) => ask.state === "open");

				for (const ask of open) await asks.drop(tx, ask.id, by);

				const sense = parley.design_sense ?? DROPPED_OPEN;

				return await store.write(async (stx) => endContract(stx, { ...parley, design_sense: sense }, status, by));
			}

			if (parley.status !== "contract") {
				throw new Error(\`Parley \${slug} is \${parley.status}: only an open parley or a contract ends\`);
			}

			return await store.write(async (stx) => {
				await closedWork(stx, parley.slug);

				return endContract(stx, parley, status, by);
			});
		}, context),
	);
}
`;

/** `endParley` of the patch P2 on `21bc126`: its store write ends the parley that it read before the transaction. */
const STALE_READ = `export async function endParley(harness, store, asks, { slug, status, by }, context) {
	const parley = await store.parleyBySlug(slug);

	if (parley.status !== "open" && parley.status !== "contract") {
		throw new Error(\`Parley \${slug} is \${parley.status}: only an open parley or a contract ends\`);
	}

	return await harness.commit(async (tx) => {
		const open = parleyAsks(await asks.inCommit(tx), parley.id).filter((ask) => ask.state === "open");

		for (const ask of open) await asks.drop(tx, ask.id, by);

		return await store.write(async (stx) => {
			if (parley.status === "open") {
				return endContract(stx, { ...parley, design_sense: parley.design_sense ?? DROPPED_OPEN }, status, by);
			}

			await closedWork(stx, parley.slug);

			return endContract(stx, parley, status, by);
		});
	}, context);
}
`;

/** `endParley` of `main`: its store write reads the parley again, and checks that its status did not change. */
const FRESH_READ = `export async function endParley(harness, store, asks, { slug, status, by }, context) {
	const parley = await store.parleyBySlug(slug);

	if (parley.status !== "open" && parley.status !== "contract") {
		throw new Error(\`Parley \${slug} is \${parley.status}: only an open parley or a contract ends\`);
	}

	const open = await harness.commit(async (tx) => {
		return parleyAsks(await asks.inCommit(tx), parley.id).find((ask) => ask.state === "open");
	}, context);

	if (open !== undefined) throw new Error(\`Parley \${slug} has an open ask\`);

	return await store.write(async (stx) => {
		const current = await stx.parley(parley.id);

		if (current.status !== parley.status) {
			throw new Error(\`Parley \${slug} is \${current.status}: it is no longer \${parley.status}\`);
		}

		if (current.status === "open") {
			return endContract(stx, { ...current, design_sense: current.design_sense ?? DROPPED_OPEN }, status, by);
		}

		await closedWork(stx, current.slug);

		return endContract(stx, current, status, by);
	});
}
`;

const FIXTURES = [
	...fixtures(
		"no-focused-or-skipped-tests",
		{
			"it.only": 'it.only("runs alone", () => {});',
			"test.skip": 'test.skip("is skipped", () => {});',
			"test.todo": 'test.todo("is not written");',
			"describe.only": 'describe.only("suite", () => {});',
			"suite.skip": 'suite.skip("suite", () => {});',
			"bench.only": 'bench.only("bench", () => {});',
			"a computed key": 'it["only"]("runs alone", () => {});',
			"a chained modifier": 'describe.skip.each([1])("suite %i", () => {});',
			"a modifier after another one": 'test.concurrent.only("runs alone", () => {});',
			fit: 'fit("runs alone", () => {});',
			xit: 'xit("is skipped", () => {});',
			fdescribe: 'fdescribe("suite", () => {});',
			xdescribe: 'xdescribe("suite", () => {});',
			"fit.each": 'fit.each([1])("runs", () => {});',
			"a tagged template table": 'test.skip.each`a | b`("runs", () => {});',
		},
		{
			"plain tests": 'describe("suite", () => {\n\tit("runs", () => {});\n\ttest("runs", () => {});\n});',
			"a table test": 'test.each([1, 2])("runs %i", () => {});',
			"a condition": 'it.skipIf(process.platform === "win32")("runs", () => {});',
			"a helper named todo": "const todo = (id: number) => ({ id });\ntodo(1);",
			"a skip method of another object": "const list = { skip: () => 0 };\nlist.skip();",
		},
	),
	...fixtures(
		"no-ts-or-lint-suppression",
		{
			"@ts-ignore": "// @ts-ignore\nconst value: number = 1;",
			"@ts-expect-error": "// @ts-expect-error\nconst value: number = 1;",
			"@ts-nocheck": "// @ts-nocheck\nconst value = 1;",
			"oxlint-disable-next-line": "// oxlint-disable-next-line\nconst value = 1;",
			"eslint-disable-next-line with a rule": "// eslint-disable-next-line no-console\nconsole.log(1);",
			"an empty reason": "// oxlint-disable-next-line no-console --\nconsole.log(1);",
			"a blanket oxlint-disable": "/* oxlint-disable */\nconst value = 1;",
			"a blanket eslint-disable-line": "const value = 1;\nconsole.log(value); // eslint-disable-line",
			"a disable of this rule": "/* oxlint-disable local/no-ts-or-lint-suppression */\nconst value = 1;",
			"a disable-line of this rule": "const value = 1; // oxlint-disable-line local/no-ts-or-lint-suppression",
			"a disable of a list with this rule":
				"/* oxlint-disable no-console, local/no-ts-or-lint-suppression */\nconst value = 1;",
			"@ts-ignore after a file disable":
				"/* oxlint-disable -- generated file */\n// @ts-ignore\nconst value: number = 1;",
			"/// @ts-nocheck": "/// @ts-nocheck\nconst value = 1;",
			"/// @ts-ignore": "/// @ts-ignore\nconst value: number = 1;",
			"//// @ts-ignore": "//// @ts-ignore\nconst value: number = 1;",
			"a bare disable in a block that ends with a reasoned @ts-ignore":
				"/* oxlint-disable no-console\n * @ts-ignore because */\nconsole.log(1);",
			"a JSDoc @ts-ignore": "/** @ts-ignore */\nconst value: number = 1;",
			"@ts-expect-error on the last line of a block": "/*\n * foo\n * @ts-expect-error */\nconst value: number = 1;",
			"@TS-NOCHECK": "// @TS-NOCHECK\nconst value = 1;",
			"@ts-ignore after a blanket enable of a disable of this rule":
				"/* eslint-disable local/no-ts-or-lint-suppression -- reason */\nconst a = 1;\n/* eslint-enable */\n// @ts-ignore\nconst b = a;",
			"@ts-ignore after an enable of this rule in a blanket disable":
				"/* oxlint-disable -- reason */\n/* oxlint-enable local/no-ts-or-lint-suppression */\n// @ts-ignore\nconst b = 1;",
			"@ts-ignore after an enable-line in a blanket disable":
				"/* oxlint-disable -- reason */\n/* oxlint-enable-line local/no-ts-or-lint-suppression */\n// @ts-ignore\nconst b = 1;",
		},
		{
			"@ts-expect-error with a reason": "// @ts-expect-error: the test passes a wrong type\nconst value: number = 1;",
			"@ts-nocheck with a reason": "// @ts-nocheck generated code\nconst value = 1;",
			"oxlint-disable-next-line with a reason":
				"// oxlint-disable-next-line no-console -- the CLI prints its report\nconsole.log(1);",
			"a blanket eslint-disable with a reason": "/* eslint-disable -- generated file */\nconst value = 1;",
			"oxlint-enable": "// oxlint-enable no-console\nconst value = 1;",
			"@ts-ignore with a reason after a disable that ends":
				"/* oxlint-disable -- generated part */\nconst a = 1;\n/* oxlint-enable */\n// @ts-ignore the test passes a wrong type\nconst value: number = a;",
		},
	),
	...fixtures(
		"no-breadcrumbs",
		{
			previously: "// Previously this used a Map.\nconst value = new Set();",
			"now uses": "// Now uses the index of the store.\nconst value = 1;",
			"changed from": "// Changed from a list to a set.\nconst value = new Set();",
			"a removed note": "// Removed: the old cache.\nconst value = 1;",
			"moved to a path": "// The helper was moved to src/util.ts.\nconst value = 1;",
			"a commented-out declaration": "// const old = compute();\nconst value = 1;",
			"a commented-out call": "// cache.clear();\nconst value = 1;",
			"a commented-out block": "/* if (ready) {\n\tstart();\n} */\nconst value = 1;",
			"a commented-out export": "// export const old = 1;\nconst value = 1;",
			"a commented-out exported function": "// export function old() {}\nconst value = 1;",
			"a triple-slash history": "/// Previously this used a Map.\nconst value = new Set();",
			"a triple-slash declaration": "/// const old = 1;\nconst value = 1;",
			"a commented-out await": "// await start()\nconst value = 1;",
		},
		{
			"a quoted message": "/** A move adds `moved to item <id>: <text>` to the log of the item. */\nconst value = 1;",
			"a removed property":
				"/** A property that becomes optional breaks a reader of a reply, as a removed one does. */\nconst value = 1;",
			"an older version":
				"// An older version kept the terms and the parts of the vault in these documents of the store.\nconst value = 1;",
			"no longer":
				"// A change of the user makes the user its author: the words no longer back the text.\nconst value = 1;",
			"a JSDoc example": "/**\n * The sum of two numbers, such as:\n * const total = add(1, 2);\n */\nconst value = 1;",
			"a triple-slash directive": '/// <reference types="node" />\nconst value = 1;',
			"a plural in prose": "// item(s)\nconst value = 1;",
		},
	),
	...fixtures(
		"one-transaction-per-commit",
		{
			"the split commit of bd6f2ef": SPLIT_COMMIT,
			"a commit in a commit":
				"await harness.commit(async (tx) => {\n\tawait other.commit(async (otx) => otx.put(1));\n}, context);",
			"a write in a nested function of a commit":
				"await harness.commit(async function (tx) {\n\tconst save = () => store.write((stx) => stx.put(1));\n\tawait save();\n}, context);",
		},
		{
			"one commit": "await harness.commit(async (tx) => {\n\t(await tx.doc(Moves)).at = 1;\n}, context);",
			"a write of data in a commit":
				'await harness.commit(async (tx) => {\n\tprocess.stdout.write("moved\\n");\n\tcall.write({ key: 1 });\n}, context);',
			"one write": "await store.write(async (stx) => {\n\tawait stx.put(1);\n});",
			"two commits one after the other":
				"await harness.commit((tx) => tx.put(1), context);\nawait store.write((stx) => stx.put(2));",
			"a disable with a reason":
				"// oxlint-disable-next-line local/one-transaction-per-commit -- two transactions by design\nawait harness.commit(async (tx) => {\n\tawait store.write((stx) => stx.put(1));\n}, context);",
		},
	),
	...fixtures(
		"no-outer-read-in-commit",
		{
			"the stale read of P2 on 21bc126": STALE_READ,
			"a snapshot written in a commit":
				"const state = await store.snapshot(Records, context);\nawait store.commit(async (tx) => {\n\tObject.assign(await tx.doc(Next), state);\n}, context);",
			"a value derived from a read":
				'const parley = await store.parleyBySlug(slug);\nconst ended = { ...parley, status: "done" };\nawait store.write((stx) => stx.putParley(ended));',
			"a read again that writes the stale value":
				'const parley = await store.parleyBySlug(slug);\nawait store.write(async (stx) => {\n\tconst current = await stx.parley(parley.id);\n\n\tif (current.status !== parley.status) throw new Error("changed");\n\tawait stx.putParley({ ...parley, status: "done" });\n});',
			"a read assigned before a write":
				"let items = [];\nitems = await store.items();\nawait store.write((stx) => stx.loadItems(items));",
			"a clone of a read":
				"const state = Value.Clone(await store.snapshot(Records, context));\nawait store.commit(async (tx) => {\n\tObject.assign(await tx.doc(Next), state);\n}, context);",
			"a spread of a read":
				'const ended = { ...(await store.parleyBySlug(slug)), status: "done" };\nawait store.write((stx) => stx.putParley(ended));',
			"an optional read":
				"const parley = await store?.parleyBySlug(slug);\nawait store.write((stx) => stx.putParley(parley));",
			"a destructured transaction parameter":
				"const parley = await store.parleyBySlug(slug);\nawait store.write(async ({ putParley }) => {\n\tawait putParley(parley);\n});",
			"a read in a loop after the write":
				"let parley = initial;\nfor (const slug of slugs) {\n\tawait store.write((stx) => stx.putParley(parley));\n\tparley = await store.parleyBySlug(slug);\n}",
		},
		{
			"the read again of main": FRESH_READ,
			"an ID": "const parley = await store.parleyBySlug(slug);\nawait store.write((stx) => stx.parley(parley.id));",
			"a read of another receiver":
				"const hasList = await todos.has(harness, root, context);\nawait harness.commit(async (tx) => {\n\tconst list = hasList ? await todos.draft(tx, root) : { todos: [] };\n\tawait tx.put(list);\n}, context);",
			"an awaited helper":
				"const workers = await readItemWorkers(host, request.id);\nawait store.write((tx) => setItem(tx, request, workers));",
			"the result of a write":
				'const parley = await store.write((tx) => tx.putParley(framed));\nawait store.write((tx) => tx.putParley({ ...parley, status: "contract" }));',
			"a shadowed name":
				'const parley = await store.parleyBySlug(slug);\nawait store.write(async (stx) => {\n\tconst parley = await stx.parleyBySlug(slug);\n\tawait stx.putParley({ ...parley, status: "done" });\n});',
			"a callback with no transaction":
				"const answer = await runtime.ask(question);\nawait runtime.commit(() => ({ status: answer.status }), context);",
			"the result of a write that compares and throws":
				"const parley = await store.parleyBySlug(slug);\nconst saved = await store.write(async (stx) => {\n\tconst current = await stx.parley(parley.id);\n\n\tif (current.status !== parley.status) throw new Error(`Parley ${parley.slug} changed`);\n\treturn current;\n});\nawait store.write((stx) => stx.archive(saved));",
			"a read after the write":
				"let parley = initial;\nawait store.write((stx) => stx.putParley(parley));\nparley = await store.parleyBySlug(slug);",
			"a read again assigned to the outer name":
				"let parley = await store.parleyBySlug(slug);\nawait store.write(async (stx) => {\n\tparley = await stx.parley(parley.id);\n\tawait stx.archive(parley.id);\n});",
			"a destructured ID":
				"const { id } = await store.parleyBySlug(slug);\nawait store.write((stx) => stx.parley(id));",
			"a destructured ID of a read value":
				"const parley = await store.parleyBySlug(slug);\nconst { id: parleyId } = parley;\nawait store.write((stx) => stx.parley(parleyId));",
			"an optional and a non-null comparison":
				'const parley = await store.parleyBySlug(slug);\nawait store.write(async (stx) => {\n\tconst current = await stx.parley(parley.id);\n\n\tif (current?.status !== parley?.status || current.slug !== parley!.slug) throw new Error("changed");\n});',
			"a comparison with a reassigned read":
				'const parley = await store.parleyBySlug(slug);\nawait store.write(async (stx) => {\n\tlet current;\n\tcurrent = await stx.parley(parley.id);\n\n\tif (current.status !== parley.status) throw new Error("changed");\n});',
		},
	),
];

const directory = mkdtempSync(join(tmpdir(), "oxlint-rules-"));

/** The codes of the diagnostics of each fixture file, such as `local(no-breadcrumbs)`. */
const codesByFile = new Map();

try {
	const rules = Object.fromEntries(Object.keys(localPlugin.rules).map((rule) => [`local/${rule}`, "error"]));
	const config = { jsPlugins: [{ name: "local", specifier: join(ROOT, "tools/oxlint/rules/index.ts") }], rules };
	writeFileSync(join(directory, ".oxlintrc.json"), JSON.stringify(config));

	for (const [index, fixture] of FIXTURES.entries())
		writeFileSync(join(directory, `fixture-${index}.ts`), fixture.source);

	const oxlint = join(ROOT, "node_modules/.bin/oxlint");
	const run = spawnSync(oxlint, ["-c", ".oxlintrc.json", "-f", "json", "."], { cwd: directory, encoding: "utf8" });
	const report = Value.Parse(OxlintReport, JSON.parse(run.stdout));

	for (const { filename, code } of report.diagnostics) {
		codesByFile.set(filename, [...(codesByFile.get(filename) ?? []), code]);
	}
} finally {
	rmSync(directory, { recursive: true, force: true });
}

for (const [index, { rule, name, fails }] of FIXTURES.entries()) {
	const codes = codesByFile.get(`fixture-${index}.ts`) ?? [];
	const label = `${rule} on ${name}: fails ${fails}`;
	assert.equal(codes.includes(`local(${rule})`), fails, label);

	if (!fails)
		assert.deepEqual(
			codes.filter((code) => code.startsWith("local(")),
			[],
			label,
		);
}

const failing = new Set(FIXTURES.flatMap((fixture) => (fixture.fails ? [fixture.rule] : [])));

assert.deepEqual(
	Object.keys(localPlugin.rules).filter((rule) => !failing.has(rule)),
	[],
	"each rule has a failing fixture",
);

console.log(`oxlint rules: ${FIXTURES.length} fixtures give the expected local diagnostics`);

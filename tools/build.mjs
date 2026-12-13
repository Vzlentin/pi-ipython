// Emits JS for durable/ and core/ into dist/ with Node's own type stripping, so the build needs no dev dependency.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");

/** A relative specifier that ends in `.ts`, in quotes. */
const RELATIVE_TS = /(["'])(\.{1,2}\/[^"'\n]*)\.ts\1/g;

/** The Python files of core/ that the emitted python.js and kernel-runtime.js find next to them. */
const CORE_ASSETS = ["bridge.py", "pyproject.toml", "uv.lock"];

rmSync(dist, { force: true, recursive: true });

for (const directory of ["core", "durable"]) {
	mkdirSync(join(dist, directory), { recursive: true });

	for (const name of readdirSync(join(root, directory)).filter((file) => file.endsWith(".ts"))) {
		const source = readFileSync(join(root, directory, name), "utf8");
		const code = stripTypeScriptTypes(source).replace(RELATIVE_TS, "$1$2.js$1");

		writeFileSync(join(dist, directory, name.replace(/\.ts$/, ".js")), code);
	}
}

for (const name of CORE_ASSETS) copyFileSync(join(root, "core", name), join(dist, "core", name));

mkdirSync(join(dist, "core", "kernel"));

for (const name of readdirSync(join(root, "core", "kernel")).filter((file) => file.endsWith(".py"))) {
	copyFileSync(join(root, "core", "kernel", name), join(dist, "core", "kernel", name));
}

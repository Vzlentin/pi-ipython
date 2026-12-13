// Preloaded with --import before each test file. It gives the test process an empty cache of its own, so that no
// test changes the Python environments or the checkpoints of the user's cache. core/python.ts reads XDG_CACHE_HOME
// when it loads, so the cache must be set before the first import of the core.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const userCache = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
const cache = mkdtempSync(join(tmpdir(), "pi-ipython-cache-"));

// uv keeps the cache of the user, so a new environment links its packages from there and needs no package index.
process.env.UV_CACHE_DIR ||= join(userCache, "uv");

process.env.XDG_CACHE_HOME = cache;

process.on("exit", () => rmSync(cache, { recursive: true, force: true }));

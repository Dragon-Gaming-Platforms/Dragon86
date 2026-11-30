#!/usr/bin/env node
/**
 * Rename and restore must never silently replace a file.
 *
 * Runs the real src/core/entry-names.ts against ZenFS (in-memory), and checks
 * the trash restore path through the same helper. ZenFS's rename overwrites
 * its destination, so these checks fail if a collision is ever passed straight
 * through to rename().
 *
 *   node --experimental-strip-types tools/test-entry-names.mjs
 */
import { configure, fs, InMemory } from "@zenfs/core";
import { entryNameProblem, freeSiblingPath, renameEntry } from "../src/core/entry-names.ts";

await configure({ mounts: { "/": InMemory } });

const results = [];
const check = (name, cond, detail = "") => results.push({ name, ok: !!cond, detail });
const read = (p) => fs.promises.readFile(p, "utf8");
const exists = (p) => fs.promises.stat(p).then(() => true, () => false);
const never = async () => {
  throw new Error("confirm should not have been asked");
};
const yes = async () => true;
const no = async () => false;

async function fresh() {
  await fs.promises.rm("/work", { recursive: true, force: true });
  await fs.promises.mkdir("/work/sub", { recursive: true });
  await fs.promises.writeFile("/work/a.txt", "AAA");
  await fs.promises.writeFile("/work/b.txt", "BBB-important");
  await fs.promises.mkdir("/work/folder");
}

/* 1. names */
check("empty name refused", entryNameProblem("") !== null);
check("'.' refused", entryNameProblem(".") !== null);
check("'..' refused", entryNameProblem("..") !== null);
check("slash refused", entryNameProblem("x/y") !== null);
check("backslash refused", entryNameProblem("x\\y") !== null);
check("NUL refused", entryNameProblem("x\0y") !== null);
check("ordinary name allowed", entryNameProblem("report 2026.pdf") === null);

/* 2. rename onto an existing FILE asks, and keeps the original if declined */
await fresh();
let asked = null;
let out = await renameEntry("/work/a.txt", "/work", "b.txt", async (n) => ((asked = n), false));
check("rename onto existing file asks first", asked === "b.txt", `asked=${asked}`);
check("declined replace is refused", out.ok === false);
check("declined replace leaves the target intact", (await read("/work/b.txt")) === "BBB-important");
check("declined replace leaves the source in place", (await read("/work/a.txt")) === "AAA");

/* 3. confirmed replace goes through */
await fresh();
out = await renameEntry("/work/a.txt", "/work", "b.txt", yes);
check("confirmed replace renames", out.ok === true && (await read("/work/b.txt")) === "AAA");

/* 4. rename onto an existing FOLDER is refused, never asked, never replaced */
await fresh();
await fs.promises.writeFile("/work/folder/inside.txt", "keep");
out = await renameEntry("/work/a.txt", "/work", "folder", never);
check("rename onto a folder is refused", out.ok === false);
check("folder contents survive", (await read("/work/folder/inside.txt")) === "keep");

/* 5. a plain rename to a free name just works */
await fresh();
out = await renameEntry("/work/a.txt", "/work", "fresh.txt", never);
check("free name renames without asking", out.ok === true && (await exists("/work/fresh.txt")) && !(await exists("/work/a.txt")));

/* 6. renaming to the same name is a no-op, not an error to hide */
out = await renameEntry("/work/fresh.txt", "/work", "fresh.txt", never);
check("same name is reported, not done", out.ok === false);

/* 7. a path-like name cannot move the file somewhere else */
await fresh();
out = await renameEntry("/work/a.txt", "/work", "../escape.txt", never);
check("'../' name refused", out.ok === false && !(await exists("/escape.txt")));
check("source untouched after refused name", (await read("/work/a.txt")) === "AAA");

/* 8. desktop-root names */
await fresh();
out = await renameEntry("/work/a.txt", "/", "root.txt", never);
check("rename into / works", out.ok === true && (await exists("/root.txt")));

/* 9. restore: a free sibling name, never an overwrite */
await fresh();
await fs.promises.writeFile("/work/new.txt", "NEW");
const restored = await freeSiblingPath("/work/new.txt");
check("restore picks a free name beside the original", restored === "/work/new (2).txt", restored);
check("restore leaves the existing file alone", (await read("/work/new.txt")) === "NEW");
const free = await freeSiblingPath("/work/unused.txt");
check("restore keeps the original name when it is free", free === "/work/unused.txt");
const noExt = await freeSiblingPath("/work/folder");
check("restore handles folders without an extension", noExt === "/work/folder (2)", noExt);

/* The app's modules import "./vfs" without an extension, which Vite resolves
   and plain Node does not. Teach Node to try ".ts" for that case. */
const { register } = await import("node:module");
register(
  "data:text/javascript," +
    encodeURIComponent(`
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (err) {
    if (err && err.code === "ERR_MODULE_NOT_FOUND" && /^\\.{1,2}\\//.test(specifier) && !/\\.\\w+$/.test(specifier)) {
      return next(specifier + ".ts", context);
    }
    throw err;
  }
}`),
);

/* 10. the archive-fs exists() bug: vfs.exists is a boolean, not a throw */
const { exists: vfsExists } = await import("../src/core/vfs.ts");
check("vfs.exists answers false for a missing path", (await vfsExists("/work/missing.txt")) === false);
check("vfs.exists answers true for a present path", (await vfsExists("/work/a.txt")) === true);

/* 11. extraction without overwrite: the one file that is NOT there must come out */
{
  const { createZipArchive } = await import("../src/core/archive-write.ts");
  const { extractArchive } = await import("../src/core/archive-fs.ts");
  await fs.promises.rm("/out", { recursive: true, force: true });
  await fs.promises.mkdir("/out", { recursive: true });
  await fs.promises.writeFile("/out/hello.txt", "mine");
  const blob = createZipArchive([
    { path: "hello.txt", bytes: new TextEncoder().encode("from zip") },
    { path: "other.txt", bytes: new TextEncoder().encode("new") },
  ]);
  await fs.promises.writeFile("/pack.zip", new Uint8Array(await blob.arrayBuffer()));
  const res = await extractArchive("/pack.zip", "/out", { overwrite: false });
  check("extract without overwrite still writes new files", (await exists("/out/other.txt")) && (await read("/out/other.txt")) === "new", `files=${res.files}`);
  check("extract without overwrite keeps the existing file", (await read("/out/hello.txt")) === "mine");
  check("the existing file is reported as skipped", res.skipped.includes("hello.txt"), JSON.stringify(res.skipped));
}

let failures = 0;
for (const r of results) {
  if (!r.ok) failures++;
  console.log(`[${r.ok ? "PASS" : "FAIL"}] ${r.name}${r.detail ? `  (${r.detail})` : ""}`);
}
console.log(`\n${results.length - failures}/${results.length} passed`);
process.exit(failures ? 1 : 0);

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as prettier from "prettier";

const paths = [
  "src/common/state-machine.ts",
  "src/content/ui/panel.ts",
  "tests/panel.test.ts",
  "scripts/verify-package.mjs",
  "src/content/composer.ts",
  "tests/composer.test.ts",
  "tests/checkpoint-recovery.test.ts"
];
if (prettier.version !== "3.9.6") throw new Error("Unexpected formatter version");
const root = "artifacts/ci/formatter";
const sourceHead = await readFile("diagnostics/formatter/source-head.txt", "utf8");
const changed = [];
const checksums = {};
const hash = (text) => createHash("sha256").update(text).digest("hex");
for (const path of paths) {
  const input = join("diagnostics/formatter", path + ".txt");
  const source = await readFile(input, "utf8");
  const options = { ...(await prettier.resolveConfig(path)), filepath: path };
  const formatted = await prettier.format(source, options);
  if (!(await prettier.check(formatted, options))) throw new Error("Formatting failed: " + path);
  const output = join(root, path);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, formatted);
  checksums[path] = { source: hash(source), formatted: hash(formatted) };
  if (source !== formatted) {
    changed.push(path);
    const diff = spawnSync("git", ["diff", "--no-index", "--", input, output], { encoding: "utf8" });
    if (diff.status !== 1) throw new Error("Could not capture formatting diff: " + path);
    console.log(diff.stdout);
  }
}
await writeFile(join(root, "provenance.json"), JSON.stringify({ sourceHead: sourceHead.trim(), version: prettier.version, paths, changed, checksums }, null, 2) + "\n");
console.log("Verified pinned formatter output: " + changed.join(", "));

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as prettier from "prettier";

const source = "diagnostics/formatter";
const output = "artifacts/ci/formatter";
const paths = ["tests/checkpoint-recovery.test.ts","tests/panel.test.ts"];
const hash = (text) => createHash("sha256").update(text).digest("hex");
const sourceHead = (await readFile(source + "/source-head.txt", "utf8")).trim();
const checksums = {};
if (prettier.version !== "3.9.6") throw new Error("Unexpected formatter version");
for (const path of paths) {
  const input = join(source, path + ".txt");
  const original = await readFile(input, "utf8");
  const options = { ...(await prettier.resolveConfig(path)), filepath: path };
  const formatted = await prettier.format(original, options);
  const target = join(output, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, formatted);
  if (!(await prettier.check(formatted, options))) throw new Error("Formatting failed");
  checksums[path] = { original: hash(original), formatted: hash(formatted) };
  if (original !== formatted) {
    const diff = spawnSync("git", ["diff", "--no-index", "--", input, target], { encoding: "utf8" });
    if (diff.status !== 1) throw new Error("Could not capture formatting diff");
    console.info(diff.stdout);
  }
}
console.info("Verified pinned formatter output");
await writeFile(output + "/provenance.json", JSON.stringify({ sourceHead, checksums }, null, 2) + "\n");

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as prettier from "prettier";

const paths = [
  "src/content/run-controller.ts",
  "src/content/ui/panel.ts",
  "tests/checkpoint-recovery.test.ts",
  "tests/continuation-panel.test.ts",
  "tests/panel.test.ts"
];
const sourceHead = "c33040d4feb4b13f892ab48a29aec3777e91b7c6";
if (prettier.version !== "3.9.6") throw new Error("Unexpected formatter version");
const root = "artifacts/ci/formatter";
const changed = [];
for (const path of paths) {
  const source = await readFile(join("diagnostics/formatter", path + ".txt"), "utf8");
  const options = { ...(await prettier.resolveConfig(path)), filepath: path };
  const formatted = await prettier.format(source, options);
  if (!(await prettier.check(formatted, options))) throw new Error("Formatting failed: " + path);
  const output = join(root, path);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, formatted);
  if (source !== formatted) changed.push(path);
}
await writeFile(join(root, "provenance.json"), JSON.stringify({ sourceHead, version: prettier.version, paths, changed }, null, 2) + "\n");
console.log("Verified pinned formatter output for " + sourceHead + ": " + changed.join(", "));

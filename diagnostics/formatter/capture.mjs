import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as prettier from "prettier";

const source = "diagnostics/formatter";
const output = "artifacts/ci/formatter";
const paths = ["src/content/run-controller.ts", "tests/run-controller.test.ts"];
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
const project = resolve(output, "resolved");
await mkdir(project, { recursive: true });
const packageText = await readFile("package.json", "utf8");
const lockText = await readFile("package-lock.json", "utf8");
await writeFile(project + "/package.json", packageText);
await writeFile(project + "/package-lock.json", lockText);
const npm = (args) => execFileSync("npm", args, { cwd: project, encoding: "utf8" });
console.info(npm(["audit", "fix", "--package-lock-only", "--ignore-scripts"]));
const updated = await readFile(project + "/package-lock.json", "utf8");
const before = JSON.parse(lockText);
const after = JSON.parse(updated);
const keys = new Set([...Object.keys(before.packages), ...Object.keys(after.packages)]);
const changes = [...keys].filter((key) => JSON.stringify(before.packages[key]) !== JSON.stringify(after.packages[key]));
console.info("Resolved package entries:", JSON.stringify(changes.map((key) => ({ key, entry: after.packages[key] }))));
console.info(npm(["audit", "--audit-level=high"]));
await writeFile(output + "/provenance.json", JSON.stringify({ sourceHead, originalLock: hash(lockText), resolvedLock: hash(updated), changes, checksums }, null, 2) + "\n");

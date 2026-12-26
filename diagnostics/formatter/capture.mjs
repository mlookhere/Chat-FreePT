import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as prettier from "prettier";

const source = "diagnostics/formatter";
const output = "artifacts/ci/formatter";
const project = resolve(output, "resolved");
await mkdir(project, { recursive: true });
const hash = (text) => createHash("sha256").update(text).digest("hex");
const sourceHead = (await readFile(source + "/source-head.txt", "utf8")).trim();
const packageText = await readFile(source + "/package.json.txt", "utf8");
const lockText = await readFile(source + "/package-lock.json.txt", "utf8");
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
const path = "src/content/run-controller.ts";
const input = await readFile(source + "/" + path + ".txt", "utf8");
const options = { ...(await prettier.resolveConfig(path)), filepath: path };
const formatted = await prettier.format(input, options);
if (prettier.version !== "3.9.6" || !(await prettier.check(formatted, options))) {
  throw new Error("Pinned formatter verification failed");
}
await writeFile(output + "/run-controller.ts", formatted);
await writeFile(output + "/provenance.json", JSON.stringify({ sourceHead, package: hash(packageText), originalLock: hash(lockText), resolvedLock: hash(updated), originalController: hash(input), formattedController: hash(formatted), changes }, null, 2) + "\n");
console.info("Verified pinned formatter output: " + (input === formatted ? "unchanged" : path));

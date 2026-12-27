import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { verifyDist } from "./verify-package.mjs";

const verified = await verifyDist("dist");
await mkdir("artifacts/ci", { recursive: true });
const target = resolve("artifacts/chat-freept.zip");
const python = process.env.CI_PYTHON || process.env.PYTHON_BIN || "python";
execFileSync(python, ["scripts/package_zip.py", "dist", target, ...verified.files], {
  stdio: "inherit",
});

const archive = await readFile(target);
const sha256 = createHash("sha256").update(archive).digest("hex");
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const report = {
  version: verified.version,
  sourceCommit,
  sha256,
  bytes: archive.length,
  files: verified.files,
};
await writeFile("artifacts/ci/package.json", JSON.stringify(report, null, 2) + "\n");
console.info(
  `packaged Chat FreePT ${verified.version}: ${verified.files.length} files -> ${target}`,
);
console.info(`SHA-256: ${sha256}`);

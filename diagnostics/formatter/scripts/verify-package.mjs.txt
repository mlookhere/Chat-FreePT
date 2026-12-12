import { execFileSync } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const EXPECTED_FILES = [
  "background.js",
  "content.js",
  "diagnostics-bridge.js",
  "chat-state-bridge.js",
  "icons/icon16.png",
  "icons/icon48.png",
  "icons/icon128.png",
  "manifest.json",
  "options.html",
  "options.js",
].sort();

function portable(path) {
  return path.split(sep).join("/");
}

async function filesUnder(root, dir = root) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await filesUnder(root, path)));
    } else if (entry.isFile()) {
      files.push(portable(relative(root, path)));
    }
  }
  return files;
}

function referencedFiles(manifest) {
  const references = [];
  const worker = manifest.background?.service_worker;
  if (typeof worker === "string") references.push(worker);
  if (typeof manifest.options_page === "string") references.push(manifest.options_page);

  for (const script of manifest.content_scripts ?? []) {
    for (const file of script.js ?? []) {
      if (typeof file === "string") references.push(file);
    }
  }
  for (const file of Object.values(manifest.icons ?? {})) {
    if (typeof file === "string") references.push(file);
  }
  for (const entry of manifest.web_accessible_resources ?? []) {
    for (const file of entry.resources ?? []) {
      if (typeof file === "string") references.push(file);
    }
  }
  return references;
}

function assertFileSet(actual) {
  const missing = EXPECTED_FILES.filter((file) => !actual.includes(file));
  const unexpected = actual.filter((file) => !EXPECTED_FILES.includes(file));
  if (missing.length === 0 && unexpected.length === 0) return;

  const details = [];
  if (missing.length) details.push(`missing: ${missing.join(", ")}`);
  if (unexpected.length) details.push(`unexpected: ${unexpected.join(", ")}`);
  throw new Error(`invalid dist file set (${details.join("; ")})`);
}

async function assertNonEmpty(root, files) {
  for (const file of files) {
    const info = await stat(join(root, file));
    if (info.size === 0) throw new Error(`built extension file is empty: ${file}`);
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function versionParts(version) {
  if (
    typeof version !== "string" ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
  ) {
    throw new Error(`invalid extension version: ${String(version)}`);
  }
  const parts = version.split(".").map(Number);
  if (parts.some((part) => part > 65535) || parts.every((part) => part === 0)) {
    throw new Error(`invalid Chrome extension version: ${version}`);
  }
  return parts;
}

function assertVersionIncrease(version, baseRef) {
  if (!baseRef) return;
  const previous = JSON.parse(
    execFileSync("git", ["show", `${baseRef}:package.json`], { encoding: "utf8" }),
  ).version;
  const currentParts = versionParts(version);
  const previousParts = versionParts(previous);
  const firstDifference = currentParts.findIndex((part, index) => part !== previousParts[index]);
  if (firstDifference < 0 || currentParts[firstDifference] < previousParts[firstDifference]) {
    throw new Error(`candidate version ${version} must increase over ${baseRef} (${previous})`);
  }
}

async function verifySourceVersion(version) {
  versionParts(version);
  const [pkg, lock, manifest, project, extension] = await Promise.all(
    [
      "package.json",
      "package-lock.json",
      "src/manifest.json",
      ".chatfreept/project.json",
      ".chatfreept/extension.json",
    ].map(readJson),
  );
  const declared = {
    package: pkg.version,
    lockfile: lock.version,
    lockfileRoot: lock.packages?.[""]?.version,
    sourceManifest: manifest.version,
    project: project.extension?.source_version,
    extension: extension.source_version,
  };
  for (const [name, value] of Object.entries(declared)) {
    if (value !== version) {
      throw new Error(`version mismatch: ${name} ${String(value)} != built manifest ${version}`);
    }
  }
  assertVersionIncrease(version, process.env.CI_BASE_REF);
}

export async function verifyDist(root = "dist") {
  let actual;
  try {
    actual = (await filesUnder(root)).sort();
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`${root}/ is missing — run \`npm run build\` first.`, { cause: error });
    }
    throw error;
  }

  assertFileSet(actual);
  await assertNonEmpty(root, actual);

  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
  if (manifest.manifest_version !== 3) {
    throw new Error(`expected Manifest V3, found ${String(manifest.manifest_version)}`);
  }
  await verifySourceVersion(manifest.version);

  const available = new Set(actual);
  for (const reference of referencedFiles(manifest)) {
    if (!available.has(reference)) {
      throw new Error(`manifest references missing file: ${reference}`);
    }
  }

  return { files: actual, version: manifest.version };
}

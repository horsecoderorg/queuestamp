import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const ZIP_SIZE_BUDGET_BYTES = 131_072;
export const FILE_COUNT_BUDGET = 25;

const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/;
const ZIP_ENTRY_TIME = new Date("2000-01-01T00:00:00Z");

export function parseReleaseVersion(value) {
  const match = RELEASE_VERSION.exec(String(value ?? "").trim());
  if (!match) return null;
  return [1, 2, 3, 4].map((index) => Number(match[index] ?? 0));
}

export function parseTagVersion(tag) {
  return parseReleaseVersion(String(tag ?? "").trim().replace(/^v/, "").replace(/-.*$/, ""));
}

export function compareReleaseVersions(left, right) {
  const a = Array.isArray(left) ? left : parseReleaseVersion(left);
  const b = Array.isArray(right) ? right : parseReleaseVersion(right);
  if (!a || !b) throw new Error("Invalid dotted version");
  for (let index = 0; index < 4; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

export function latestReleaseTag(tags) {
  let best = null;
  for (const tag of tags) {
    const numbers = parseTagVersion(tag);
    if (!numbers) continue;
    if (!best || compareReleaseVersions(numbers, best.numbers) > 0) best = { tag, numbers };
  }
  return best;
}

export function readVersionTags(repoDir) {
  const result = spawnSync("git", ["tag", "--list", "v*"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) {
    const detail = result.stderr || result.error?.message || "git tag failed";
    throw new Error(`Could not read git tags to check the manifest version bump: ${detail.trim()}`);
  }
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function archiveRejection(entryName) {
  const parts = String(entryName)
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .split("/")
    .filter((part) => part && part !== ".");
  if (parts.length === 0) return "empty archive path";
  for (const part of parts) {
    if (part === "..") return "path escapes the archive";
    if (part.startsWith(".")) return "dotfile or dot-directory";
    const lower = part.toLowerCase();
    if (lower === "node_modules") return "node_modules";
    if (lower === "test" || lower === "e2e") return "test directory";
    if (lower.includes(".test.")) return "test file";
    if (lower.endsWith(".map")) return "source map";
    if (lower.endsWith(".pem") || lower.endsWith(".key")) return "private key material";
    if (lower.includes(".local.")) return "local config";
    if (lower.includes("secret")) return "secret file";
    if (lower.includes("credential")) return "credential file";
  }
  return null;
}

function readManifest(sourceDir) {
  const manifestPath = path.join(sourceDir, "manifest.json");
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Could not read ${manifestPath}: ${error.message}`);
  }
  const version = String(parsed.version ?? "");
  const numbers = parseReleaseVersion(version);
  if (!numbers) {
    throw new Error(
      `manifest.json version ${JSON.stringify(parsed.version)} must be dotted integers such as 1.15.14`,
    );
  }
  return { version, numbers, contents: parsed };
}

export function collectExtensionFiles(sourceDir) {
  const included = [];
  const excluded = [];
  const visit = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const reason = archiveRejection(rel);
      if (reason) {
        excluded.push({ path: rel, reason });
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        excluded.push({ path: rel, reason: "symlink" });
        continue;
      }
      if (entry.isDirectory()) {
        visit(fullPath, rel);
        continue;
      }
      if (!entry.isFile()) {
        excluded.push({ path: rel, reason: "not a regular file" });
        continue;
      }
      included.push({ path: rel, fullPath });
    }
  };
  visit(sourceDir, "");
  return { included, excluded };
}

export function assertStoreArchive(entryNames) {
  const files = [];
  for (const name of entryNames) {
    const reason = archiveRejection(name);
    if (reason) throw new Error(`Refusing to package ${name}: ${reason}`);
    if (!name.endsWith("/")) files.push(name);
  }
  if (!files.includes("manifest.json")) {
    throw new Error("Chrome Web Store zip is missing manifest.json at the archive root");
  }
  if (files.length > FILE_COUNT_BUDGET) {
    throw new Error(`Chrome Web Store zip contains ${files.length} files, above the ${FILE_COUNT_BUDGET}-file budget`);
  }
  return files;
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, COPYFILE_DISABLE: "1", TZ: "UTC", ZIPOPT: "" },
    ...options,
  });
  if (result.error) {
    throw new Error(`The ${command} command is required to build the Chrome Web Store package.`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${(result.stderr || result.stdout || String(result.status)).trim()}`);
  }
  return result.stdout ?? "";
}

function listZipEntries(zipPath) {
  return runCommand("zipinfo", ["-1", zipPath])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function writeStoreZip(zipPath, files, stage, manifest) {
  for (const file of files) {
    const dest = path.join(stage, file.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (file.path === "manifest.json" && Object.hasOwn(manifest, "key")) {
      // The Web Store signs the package, and its uploader rejects the unpacked development key.
      const storeManifest = { ...manifest };
      delete storeManifest.key;
      fs.writeFileSync(dest, `${JSON.stringify(storeManifest, null, 2)}\n`);
    } else {
      fs.copyFileSync(file.fullPath, dest);
    }
    fs.chmodSync(dest, 0o644);
    fs.utimesSync(dest, ZIP_ENTRY_TIME, ZIP_ENTRY_TIME);
  }
  const entries = files.map((file) => `./${file.path}`).sort();
  runCommand("zip", ["-X", "-q", path.resolve(zipPath), ...entries], { cwd: stage });
}

export function packageStoreZip({
  sourceDir,
  outputDir,
  repoDir = null,
  skipVersionCheck = false,
  releaseTag = null,
  tags = null,
}) {
  const manifest = readManifest(sourceDir);
  if (releaseTag !== null) {
    if (skipVersionCheck) throw new Error("--release-tag cannot be combined with --skip-version-check.");
    if (releaseTag !== `v${manifest.version}`) {
      throw new Error(`Release tag ${releaseTag} must match manifest.json version ${manifest.version} (v${manifest.version}).`);
    }
  } else if (!skipVersionCheck) {
    const tagNames = tags ?? readVersionTags(repoDir ?? sourceDir);
    const latest = latestReleaseTag(tagNames);
    if (latest && compareReleaseVersions(manifest.numbers, latest.numbers) <= 0) {
      throw new Error(
        `manifest.json version ${manifest.version} must be greater than the latest tag ${latest.tag}. `
        + "Bump extension/manifest.json before a Chrome Web Store upload. "
        + "Pass --skip-version-check only for a CI budget build of an already-tagged commit.",
      );
    }
  }
  const { included, excluded } = collectExtensionFiles(sourceDir);
  if (!included.some((file) => file.path === "manifest.json")) {
    throw new Error("Chrome Web Store zip is missing manifest.json at the archive root");
  }
  if (included.length > FILE_COUNT_BUDGET) {
    throw new Error(
      `Chrome Web Store zip contains ${included.length} files, above the ${FILE_COUNT_BUDGET}-file budget`,
    );
  }
  fs.mkdirSync(outputDir, { recursive: true });
  const zipPath = path.join(outputDir, `queuestamp-chrome-${manifest.version}.zip`);
  const tempDir = fs.mkdtempSync(path.join(outputDir, ".queuestamp-store-"));
  const tempZip = path.join(tempDir, path.basename(zipPath));
  try {
    writeStoreZip(tempZip, included, path.join(tempDir, "extension"), manifest.contents);
    const files = assertStoreArchive(listZipEntries(tempZip));
    const byteSize = fs.statSync(tempZip).size;
    if (byteSize > ZIP_SIZE_BUDGET_BYTES) {
      throw new Error(
        `Chrome Web Store zip is ${byteSize} bytes, above the ${ZIP_SIZE_BUDGET_BYTES}-byte (128 KB) budget`,
      );
    }
    fs.renameSync(tempZip, zipPath);
    return { zipPath, version: manifest.version, byteSize, fileCount: files.length, files, excluded };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = { outputDir: path.join(repoRoot, "dist"), skipVersionCheck: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--skip-version-check") {
      args.skipVersionCheck = true;
    } else if (arg === "--release-tag") {
      const value = argv[index + 1];
      if (!value) throw new Error("--release-tag requires a tag");
      args.releaseTag = value;
      index += 1;
    } else if (arg === "--output-dir") {
      const value = argv[index + 1];
      if (!value) throw new Error("--output-dir requires a directory");
      args.outputDir = path.resolve(value);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const packed = packageStoreZip({
    sourceDir: path.join(repoRoot, "extension"),
    repoDir: repoRoot,
    ...args,
  });
  if (packed.excluded.length > 0) {
    console.error(`Excluded ${packed.excluded.length} path(s) from the store zip:`);
    for (const item of packed.excluded) console.error(`  ${item.path} (${item.reason})`);
  }
  console.log(`${packed.zipPath} (${packed.byteSize} bytes, ${packed.fileCount} files)`);
}

const invokedDirectly = process.argv[1]
  && pathToFileURL(fs.realpathSync(process.argv[1])).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;

if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

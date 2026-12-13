import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
  FILE_COUNT_BUDGET,
  ZIP_SIZE_BUDGET_BYTES,
  archiveRejection,
  assertStoreArchive,
  compareReleaseVersions,
  latestReleaseTag,
  packageStoreZip,
  readVersionTags,
} from "../scripts/package.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const forbiddenPaths = [
  "panel.test.mjs",
  "test/hidden.mjs",
  "e2e/flow.mjs",
  "app.js.map",
  ".env",
  ".env.local",
  ".profile.local.json",
  ".DS_Store",
  ".git/config",
  "node_modules/left-pad/index.js",
  "vendor/node_modules/pkg/index.js",
  "profile.local.mjs",
  "config/settings.local.json",
  "dev.pem",
  "private.key",
  "api-secret.txt",
  "user-credentials.json",
  "nested/.env",
];

function writeFile(root, rel, contents = "ok\n") {
  const dest = path.join(root, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, contents);
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "queuestamp-package-"));
}

function zipFileNames(zipPath) {
  const listed = spawnSync("python3", ["-c", `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    print(json.dumps([name for name in archive.namelist() if not name.endswith("/")]))
`, zipPath], { encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  return JSON.parse(listed.stdout);
}

test("store zip omits forbidden paths and keeps manifest.json at the root", () => {
  const source = tempDir();
  const output = tempDir();
  try {
    const manifest = { manifest_version: 3, name: "QueueStamp", version: "1.2.3" };
    const unpackedManifest = { ...manifest, key: "unpacked-public-key" };
    writeFile(source, "manifest.json", JSON.stringify(unpackedManifest));
    writeFile(source, "panel.mjs", "export const panel = true;\n");
    writeFile(source, "latest.mjs", "export const latest = true;\n");
    writeFile(source, "contest/note.mjs", "export const note = true;\n");
    for (const rel of forbiddenPaths) writeFile(source, rel, "leak\n");
    const outside = path.join(output, "outside-secret.txt");
    fs.writeFileSync(outside, "secret\n");
    fs.symlinkSync(outside, path.join(source, "alias.txt"));

    for (const rel of forbiddenPaths) assert.ok(archiveRejection(rel), rel);
    assert.equal(archiveRejection("manifest.json"), null);
    assert.equal(archiveRejection("latest.mjs"), null);
    assert.equal(archiveRejection("contest/note.mjs"), null);
    assert.equal(archiveRejection("alias.txt"), null);

    const packed = packageStoreZip({ sourceDir: source, outputDir: output, tags: ["v1.2.0"] });
    assert.equal(path.basename(packed.zipPath), "queuestamp-chrome-1.2.3.zip");
    const names = zipFileNames(packed.zipPath);
    assert.deepEqual(names.sort(), ["contest/note.mjs", "latest.mjs", "manifest.json", "panel.mjs"]);
    const archivedManifest = spawnSync("unzip", ["-p", packed.zipPath, "manifest.json"], { encoding: "utf8" });
    assert.equal(archivedManifest.status, 0, archivedManifest.stderr);
    assert.deepEqual(JSON.parse(archivedManifest.stdout), manifest);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8")), unpackedManifest);
    for (const rel of [...forbiddenPaths, "alias.txt"]) assert.equal(names.includes(rel), false, rel);
    assert.ok(packed.excluded.some((item) => item.path === "alias.txt" && item.reason === "symlink"));
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("archive validator rejects forbidden names and a wrapped manifest", () => {
  assert.throws(
    () => assertStoreArchive(["QueueStamp/manifest.json", "QueueStamp/panel.mjs"]),
    /missing manifest.json at the archive root/,
  );
  for (const rel of forbiddenPaths) {
    assert.throws(() => assertStoreArchive(["manifest.json", rel]), new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.deepEqual(assertStoreArchive(["panel.mjs", "manifest.json"]).sort(), ["manifest.json", "panel.mjs"]);

  const source = tempDir();
  const output = tempDir();
  try {
    writeFile(source, "manifest.json", JSON.stringify({ version: "2.0.0" }));
    writeFile(source, "panel.mjs", "ok\n");
    const packed = packageStoreZip({ sourceDir: source, outputDir: output, tags: [] });
    assert.equal(zipFileNames(packed.zipPath).includes("manifest.json"), true);
    assert.throws(
      () => packageStoreZip({
        sourceDir: source,
        outputDir: output,
        tags: ["v2.0.0"],
      }),
      /must be greater than the latest tag v2.0.0/,
    );
    assert.equal(
      packageStoreZip({
        sourceDir: source,
        outputDir: output,
        tags: ["v2.0.0"],
        skipVersionCheck: true,
      }).version,
      "2.0.0",
    );
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("tagged packaging requires the exact manifest version and keeps version checks enabled", () => {
  const source = tempDir();
  const output = tempDir();
  try {
    writeFile(source, "manifest.json", JSON.stringify({ version: "2.3.4" }));
    const options = { sourceDir: source, outputDir: output, tags: ["v2.3.4"] };
    assert.throws(() => packageStoreZip({ ...options, releaseTag: "v2.3.5" }), /must match manifest.json version/);
    assert.throws(() => packageStoreZip({ ...options, releaseTag: "v2.3.4-beta" }), /must match manifest.json version/);
    assert.throws(
      () => packageStoreZip({ ...options, releaseTag: "v2.3.4", skipVersionCheck: true }),
      /cannot be combined/,
    );
    assert.deepEqual(fs.readdirSync(output), []);
    assert.equal(packageStoreZip({ ...options, releaseTag: "v2.3.4" }).version, "2.3.4");
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("version bump compares dotted tags numerically", () => {
  assert.equal(latestReleaseTag(["v1.9.0", "v1.15.2", "v1.15.13", "latest", "v1"]).tag, "v1.15.13");
  assert.ok(compareReleaseVersions("1.15.14", "1.15.13") > 0);
  assert.ok(compareReleaseVersions("1.15.13", "1.15.13") === 0);
  assert.ok(compareReleaseVersions("1.15.9", "1.15.13") < 0);
  assert.equal(latestReleaseTag(["nope"]), null);
});

test("store zip is reproducible and a failed rebuild preserves the last valid archive", () => {
  const source = tempDir();
  const output = tempDir();
  try {
    writeFile(source, "manifest.json", JSON.stringify({ version: "3.0.0" }));
    writeFile(source, "panel.mjs");
    const options = { sourceDir: source, outputDir: output, tags: [] };
    const { zipPath } = packageStoreZip(options);
    const original = fs.readFileSync(zipPath);
    const panel = path.join(source, "panel.mjs");
    fs.chmodSync(panel, 0o755);
    fs.utimesSync(panel, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    packageStoreZip(options);
    assert.deepEqual(fs.readFileSync(zipPath), original);

    writeFile(source, "payload.bin", randomBytes(180 * 1024));
    assert.throws(() => packageStoreZip(options), /131072-byte/);
    assert.deepEqual(fs.readFileSync(zipPath), original);
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("packaging fails closed when the file-count or zip-size budget is exceeded", () => {
  assert.equal(FILE_COUNT_BUDGET, 25);
  assert.equal(ZIP_SIZE_BUDGET_BYTES, 131_072);
  const source = tempDir();
  const output = tempDir();
  try {
    writeFile(source, "manifest.json", JSON.stringify({ version: "3.0.0" }));
    for (let index = 0; index < FILE_COUNT_BUDGET; index += 1) {
      writeFile(source, `file-${index}.mjs`, "ok\n");
    }
    assert.throws(
      () => packageStoreZip({ sourceDir: source, outputDir: output, tags: [] }),
      /above the 25-file budget/,
    );

    fs.rmSync(source, { recursive: true, force: true });
    fs.mkdirSync(source);
    writeFile(source, "manifest.json", JSON.stringify({ version: "3.0.1" }));
    writeFile(source, "payload.bin", randomBytes(180 * 1024));
    assert.throws(
      () => packageStoreZip({ sourceDir: source, outputDir: output, tags: [] }),
      /131072-byte/,
    );
    assert.equal(fs.existsSync(path.join(output, "queuestamp-chrome-3.0.1.zip")), false);
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
  }
});

test("cli packages the checkout within budget and enforces the live version bump", () => {
  const output = tempDir();
  const skipped = tempDir();
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "extension/manifest.json"), "utf8"));
    const latest = latestReleaseTag(readVersionTags(repoRoot));
    const bumped = !latest || compareReleaseVersions(manifest.version, latest.numbers) > 0;
    const blocked = spawnSync(process.execPath, ["scripts/package.mjs", "--output-dir", output], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (bumped) {
      assert.equal(blocked.status, 0, blocked.stderr);
    } else {
      assert.notEqual(blocked.status, 0);
      assert.match(blocked.stderr, new RegExp(`latest tag ${latest.tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assert.equal(fs.readdirSync(output).length, 0);
    }

    const built = spawnSync(
      process.execPath,
      ["scripts/package.mjs", "--skip-version-check", "--output-dir", skipped],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.equal(built.status, 0, built.stderr);
    const zipPath = path.join(skipped, `queuestamp-chrome-${manifest.version}.zip`);
    const names = zipFileNames(zipPath);
    const byteSize = fs.statSync(zipPath).size;
    assert.equal(names.includes("manifest.json"), true);
    assert.ok(byteSize <= ZIP_SIZE_BUDGET_BYTES, byteSize);
    assert.ok(names.length <= FILE_COUNT_BUDGET, names.length);
    for (const name of names) assert.equal(archiveRejection(name), null, name);
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
    fs.rmSync(skipped, { recursive: true, force: true });
  }
});

test("personal ZIP uses the numeric manifest version and refuses custom archive names", () => {
  const output = tempDir();
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "extension", "manifest.json"), "utf8"));
    const packageScript = path.join(repoRoot, "scripts", "package-personal.mjs");
    const clientId = "1234-preview.apps.googleusercontent.com";
    const run = (target) => spawnSync(process.execPath, [packageScript, target, clientId], { encoding: "utf8" });
    const packed = run(output);
    assert.equal(packed.status, 0, packed.stderr);
    const expected = path.join(output, `queuestamp-personal-${manifest.version}.zip`);
    assert.equal(packed.stdout.trim(), expected);

    const archived = spawnSync("unzip", ["-p", expected, "QueueStamp/manifest.json"], { encoding: "utf8" });
    assert.equal(archived.status, 0, archived.stderr);
    const personal = JSON.parse(archived.stdout);
    assert.equal(personal.version, manifest.version);
    assert.equal(personal.version_name, manifest.version_name);
    assert.equal(personal.key, manifest.key);
    assert.equal(personal.oauth2.client_id, clientId);

    assert.notEqual(run(output).status, 0);
    const custom = run(path.join(output, "arbitrary.zip"));
    assert.notEqual(custom.status, 0);
    assert.match(custom.stderr, /OUTPUT_DIRECTORY/);
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
});

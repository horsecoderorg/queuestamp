import { execFileSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectExtensionFiles, parseReleaseVersion } from "./package.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const source = join(repo, "extension");
const feature = join(repo, "personal", "schoology");
const [outputDir, clientId, ...extra] = process.argv.slice(2);
if (!outputDir || /\.zip$/i.test(outputDir) || extra.length ||
    !/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(clientId ?? "")) {
  throw new Error("Usage: node scripts/package-personal.mjs OUTPUT_DIRECTORY GOOGLE_CHROME_OAUTH_CLIENT_ID");
}

const manifest = JSON.parse(await readFile(join(source, "manifest.json"), "utf8"));
if (!parseReleaseVersion(manifest.version)) throw new Error("Set a dotted QueueStamp version in extension/manifest.json.");
const archive = resolve(outputDir, `queuestamp-personal-${manifest.version}.zip`);
const staging = await mkdtemp(join(tmpdir(), "queuestamp-personal-"));
try {
  const extension = join(staging, "QueueStamp");
  for (const { path, fullPath } of collectExtensionFiles(source).included) {
    const destination = join(extension, path);
    await mkdir(dirname(destination), { recursive: true });
    await cp(fullPath, destination);
  }
  await cp(feature, join(extension, "schoology"), { recursive: true });
  const manifestPath = join(extension, "manifest.json");
  manifest.host_permissions.push("https://sheets.googleapis.com/*");
  manifest.optional_host_permissions.push("https://app.schoology.com/*");
  manifest.oauth2 = {
    client_id: clientId,
    scopes: ["https://www.googleapis.com/auth/drive.file"],
  };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const panelPath = join(extension, "panel.html");
  const panel = await readFile(panelPath, "utf8");
  const section = await readFile(join(feature, "panel.html"), "utf8");
  const publishingStart = '    <div class="connections"';
  const settingsButton = panel.match(/^ {6}<button id="settings-button"[^\n]+/m)?.[0];
  const panelEnd = "  </main>";
  if (!settingsButton || !panel.includes(publishingStart) || !panel.includes(panelEnd)) {
    throw new Error("QueueStamp's panel layout changed.");
  }
  const publishingTools = [
    '    <section id="publishing-panel" role="tabpanel" aria-labelledby="publishing-tab">',
    '      <div class="publishing-tools">',
    settingsButton.replace('class="secondary"', 'class="text-button"').replace('>Settings<', '>Publishing settings<'),
    '      </div>',
  ].join("\n");
  const assets = [
    '  <link rel="stylesheet" href="schoology/panel.css">',
    '  <script type="module" src="schoology/navigation.mjs"></script>',
    '  <script type="module" src="schoology/panel.mjs"></script>',
  ].join("\n");
  await writeFile(panelPath, panel
    .replace("</head>", `${assets}\n</head>`)
    .replace(`${settingsButton}\n`, "")
    .replace(publishingStart, `${section}${publishingTools}\n${publishingStart}`)
    .replace(panelEnd, `    </section>\n${panelEnd}`));
  await unlink(join(extension, "schoology", "panel.html"));

  // Build a fresh archive and refuse to overwrite an existing download.
  execFileSync("zip", ["-q", "-r", "queue.zip", "QueueStamp"], {
    cwd: staging,
    env: { ...process.env, COPYFILE_DISABLE: "1", ZIPOPT: "" },
  });
  await mkdir(dirname(archive), { recursive: true });
  await cp(join(staging, "queue.zip"), archive, { force: false, errorOnExist: true });
  console.log(archive);
} finally {
  await rm(staging, { recursive: true, force: true });
}

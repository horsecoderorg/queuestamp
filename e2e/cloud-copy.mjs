import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chromium } from "playwright";
import { dropboxHash, driveScope } from "../extension/cloud-storage/providers.mjs";

const fixtureDir = await mkdtemp(join(tmpdir(), "cloud-copy-e2e-"));
const extension = join(fixtureDir, "extension");
await cp(new URL("../extension/", import.meta.url), extension, {
  recursive: true, filter: (path) => basename(path) !== "profile.local.mjs",
});
const manifestPath = join(extension, "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
manifest.host_permissions.push(...manifest.optional_host_permissions);
delete manifest.optional_host_permissions;
manifest.oauth2 = { client_id: "test.apps.googleusercontent.com", scopes: [driveScope] };
await writeFile(manifestPath, JSON.stringify(manifest));

const workspace = "T0123456789";
const channel = "C0123456789";
const publisher = "UPUBLISHER";
const appKey = "dropboxkey";
const clientId = "123456.123456";
const name = "Café & notes.pdf";
const folder = "/Incoming";
const path = `${folder}/${name}`;
const bytes = Buffer.from("binary file fixture\0");
const content_hash = await dropboxHash(bytes);
const reaction = "hourglass_flowing_sand";
const message = {
  ts: "1763630000.000001", user: "USENDER",
  text: "Copy to Dropbox\n<https://drive.google.com/file/d/file-1/view?resourcekey=key-1|Source file>",
};
const replies = [];
let claimed = false;
let uploads = 0;
let downloads = 0;
let version = 5;
let existing;
let receiptAttempts = 0;
let context;
try {
  context = await chromium.launchPersistentContext(join(fixtureDir, "profile"), {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  await context.route("https://slack.com/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const params = request.method() === "POST" ? new URLSearchParams(request.postData()) : url.searchParams;
    const send = (result) => route.fulfill({ json: { ok: true, ...result } });
    assert.equal(params.get("channel"), channel);
    switch (url.pathname.split("/").at(-1)) {
      case "conversations.history":
        return send({ messages: [message] });
      case "conversations.replies":
        assert.equal(params.get("ts"), message.ts);
        return send({ messages: [{ ...message, reactions: claimed ? [{ name: reaction, count: 1, users: [publisher] }] : [] }, ...replies] });
      case "reactions.add":
        assert.equal(params.get("name"), reaction);
        assert.equal(claimed, false);
        claimed = true;
        return send({});
      case "reactions.remove":
        claimed = false;
        return send({});
      case "chat.postMessage":
        assert.equal(params.get("thread_ts"), message.ts);
        assert.equal(params.get("text"), "QueueStamp copied and verified in Dropbox: /Incoming/Café &amp; notes.pdf");
        receiptAttempts += 1;
        if (receiptAttempts === 1) return route.abort("failed");
        replies.push({ ts: "1763630001.000001", user: publisher, text: params.get("text") });
        return send({ ts: replies.at(-1).ts });
      default:
        throw new Error(`Unexpected Slack request ${url.pathname}`);
    }
  });
  await context.route("https://www.googleapis.com/drive/v3/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    assert.equal(request.headers().authorization, "Bearer drive-token");
    if (url.pathname.endsWith("/about")) {
      return route.fulfill({ json: { user: { permissionId: "google-account", emailAddress: "drive@example.test" } } });
    }
    assert.equal(url.pathname, "/drive/v3/files/file-1");
    assert.equal(request.headers()["x-goog-drive-resource-keys"], "file-1/key-1");
    if (url.searchParams.get("alt") === "media") {
      assert(claimed === false);
      downloads += 1;
      return route.fulfill({ body: bytes, contentType: "application/octet-stream" });
    }
    return route.fulfill({ json: { id: "file-1", name, size: String(bytes.length), mimeType: "application/pdf",
      version: String(version), capabilities: { canDownload: true } } });
  });
  await context.route("https://api.dropboxapi.com/**", async (route) => {
    const request = route.request();
    const endpoint = new URL(request.url()).pathname;
    if (endpoint === "/oauth2/token") {
      const params = new URLSearchParams(request.postData());
      assert.equal(params.get("client_id"), appKey);
      assert.equal(params.get("code"), "authorization-code");
      assert.match(params.get("code_verifier"), /^[a-zA-Z0-9_-]{43}$/);
      return route.fulfill({ json: { access_token: "dropbox-token", expires_in: 3600 } });
    }
    assert.equal(request.headers().authorization, "Bearer dropbox-token");
    if (endpoint === "/2/users/get_current_account") {
      return route.fulfill({ json: { account_id: "dbid:account", email: "dropbox@example.test" } });
    }
    assert.equal(endpoint, "/2/files/get_metadata");
    const args = request.postDataJSON();
    if (args.path === folder) return route.fulfill({ json: { ".tag": "folder", id: "id:folder", path_display: folder } });
    assert.equal(args.path, path);
    if (existing) return route.fulfill({ json: existing });
    return route.fulfill({ status: 409, json: { error: { ".tag": "path", path: { ".tag": "not_found" } } } });
  });
  await context.route("https://content.dropboxapi.com/2/files/upload", async (route) => {
    assert(claimed);
    const request = route.request();
    assert.deepEqual(JSON.parse(request.headers()["dropbox-api-arg"]), {
      path, mode: "add", autorename: false, strict_conflict: true, content_hash,
    });
    assert.deepEqual(request.postDataBuffer(), bytes);
    assert.equal(existing, undefined);
    uploads += 1;
    existing = { ".tag": "file", id: "id:copy", size: bytes.length, content_hash };
    return route.fulfill({ json: existing });
  });

  const [worker] = context.serviceWorkers().length ? context.serviceWorkers() : [await context.waitForEvent("serviceworker")];
  const extensionUrl = new URL(worker.url());
  await context.addInitScript(({ appKey, driveScope }) => {
    if (!chrome.identity) return;
    chrome.permissions.request = async () => true;
    chrome.identity.getAuthToken = async () => ({ token: "drive-token", grantedScopes: [driveScope] });
    chrome.identity.launchWebAuthFlow = async ({ url, interactive }) => {
      const auth = new URL(url);
      if (!interactive || auth.origin !== "https://www.dropbox.com" || auth.searchParams.get("client_id") !== appKey ||
          auth.searchParams.get("code_challenge_method") !== "S256") throw new Error("Incorrect Dropbox OAuth request");
      const redirect = new URL(auth.searchParams.get("redirect_uri"));
      redirect.search = new URLSearchParams({ state: auth.searchParams.get("state"), code: "authorization-code" }).toString();
      return redirect.href;
    };
  }, { appKey, driveScope });
  const page = await context.newPage();
  await page.goto(`${extensionUrl.protocol}//${extensionUrl.host}/panel.html`);
  await page.evaluate(async ({ workspace, channel, clientId, publisher }) => {
    await chrome.storage.local.set({
      settings: { channel, clientId, publisher },
      session: { clientId, teamId: workspace, userId: publisher, teamName: "Test Workspace", token: "slack-token" },
    });
  }, { workspace, channel, clientId, publisher });
  await page.reload();

  const button = (name) => page.getByRole("button", { name, exact: true });
  const waitFor = (selector, pattern) => page.locator(selector, { hasText: new RegExp(pattern) }).waitFor();

  await button("Cloud settings").click();
  await page.getByLabel("Dropbox app key").fill(appKey);
  await page.getByLabel("Dropbox destination folder").fill(folder);
  await button("Save cloud settings").click();
  await waitFor("#cloud-notice", "settings saved");
  await button("Connect Google Drive").click();
  await waitFor("#cloud-drive-status", "drive@example");
  await button("Connect Dropbox").click();
  await waitFor("#cloud-dropbox-status", "dropbox@example");
  await button("Load copy requests").click();

  existing = { ".tag": "file", id: "id:preexisting" };
  await button("Review copy").click();
  await waitFor("#cloud-error", "path already exists");
  assert.equal(uploads, 0);
  existing = undefined;

  await button("Review copy").click();
  await waitFor("#cloud-review-destination", "dropbox@example.test · /Incoming/Café & notes.pdf");
  assert.equal(await page.locator("#cloud-review-name").textContent(), name);
  assert.equal(downloads, 0);
  version += 1;
  await button("Approve and copy").click();
  await waitFor("#cloud-error", "Drive file changed since approval");
  assert.equal(uploads, 0);

  await button("Review copy").click();
  await button("Approve and copy").click();
  await waitFor("#cloud-error", "recover the Slack receipt");
  assert.equal(uploads, 1);
  assert.equal(downloads, 1);
  assert(claimed);

  await page.reload();
  await button("Load copy requests").click();
  await button("Review copy").click();
  await button("Recover copy").click();
  await waitFor("#cloud-notice", "Verified in Dropbox and recorded in Slack");
  assert.equal(uploads, 1);
  assert.equal(downloads, 1);
  assert.equal(replies.length, 1);
  assert.equal(claimed, false);
  assert.equal(await button("Review copy").count(), 0);
  console.log("Cloud copy browser workflow passed, including approval, collision, file version change, and Slack receipt recovery.");
} finally {
  await context?.close();
  await rm(fixtureDir, { recursive: true, force: true });
}

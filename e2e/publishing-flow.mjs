import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const fixtureDir = await mkdtemp(join(tmpdir(), "publishing-queue-e2e-"));
const extension = join(fixtureDir, "extension");
const userDataDir = join(fixtureDir, "profile");
await cp(fileURLToPath(new URL("../extension/", import.meta.url)), extension, {
  recursive: true, filter: (path) => basename(path) !== "profile.local.mjs",
});
// Grant the fixture origin up front so a headless test can skip Chrome's permission prompt.
const manifestPath = join(extension, "manifest.json");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
manifest.host_permissions.push(...manifest.optional_host_permissions);
delete manifest.optional_host_permissions;
await writeFile(manifestPath, JSON.stringify(manifest));
// Keep browser pacing tests short. The unit suite checks the production interval.
const fixtureSpacingMs = 1000;
const batchPath = join(extension, "x-publishing", "batch.mjs");
const batchSource = await readFile(batchPath, "utf8");
await writeFile(batchPath, batchSource.replace(/minimumBatchSpacingMs = [^;]+;/,
  `minimumBatchSpacingMs = ${fixtureSpacingMs};`));
// Use the HTTPS fixture directly for keepalive writes, since DevTools interception ends on page unload.
const slackPath = join(extension, "slack.mjs");
const slackSource = await readFile(slackPath, "utf8");
await writeFile(slackPath, slackSource.replace('https://slack.com/api/',
  'https://${method === "chat.postMessage" && !params.thread_ts ? "x.com" : "slack.com"}/api/'));

const keyPath = join(fixtureDir, "key.pem");
const certPath = join(fixtureDir, "cert.pem");
execFileSync("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1", "-subj", "/CN=x.com",
  "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
const cert = await readFile(certPath);
const publicKey = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
const certPin = createHash("sha256").update(publicKey).digest("base64");
const targetId = "1963000000000000000";
const deletedId = "1963000000000000040";
const unavailableId = "1963000000000000041";
const missingId = "1963000000000000042";
let unavailableState = true;
let incompleteThread = true;
let cancellationThreadUnread = false;
let profileNeedsFocus = false;
let preserveProfileNav = false;
let blockProfile = false;
let sessionFixture = "signed-in";
let hiddenPublication;
const legacyParentId = "1963000000000000002";
const sender = "USENDER";
const publisher = "UPUBLISHER";
const slackClientId = "123456.123456";
const receipts = "UMONITORD";
const makeMessage = (id, ts, text, options = {}) => ({
  ts, user: sender,
  text: JSON.stringify({ type: "monitor_command", command: "x-persona-enqueue", args: {
    id, kind: "post", approved_at: "2025-11-20T08:00:00Z", text, ...options,
  }}),
});
const original = makeMessage("original", "1763630000.000001", "Original draft fixture 🏒\nSecond line");
const reply = makeMessage("reply", "1763630000.000002", "Reply draft fixture", {
  kind: "reply", post_url: `https://x.com/target/status/${targetId}`, target_author: "target",
  in_reply_to_post_id: targetId, conversation_id: targetId,
});
const done = makeMessage("done", "1763630000.000003", "Previously published fixture");
const elsewhere = makeMessage("elsewhere", "1763630000.000004", "Claimed on another device fixture");
elsewhere.reactions = [{ name: "hourglass_flowing_sand", count: 1, users: [publisher] }];
const replyFields = {
  kind: "reply", post_url: `https://x.com/target/status/${targetId}`, target_author: "target",
  in_reply_to_post_id: targetId, conversation_id: targetId,
};
const replyCopy = makeMessage("reply-copy", "1763630000.000009", "Reply draft fixture", replyFields);
const legacy = makeMessage("legacy", "1763630000.000005", "Legacy reply fixture", {
  ...replyFields, post_url: `https://x.com/author/status/${legacyParentId}`, target_author: "author",
  in_reply_to_post_id: legacyParentId, conversation_id: legacyParentId,
});
legacy.reactions = structuredClone(elsewhere.reactions);
const exactText = "Exact permalink recovery fixture";
const exactId = "1964000000000000011";
const manual = makeMessage("exact", "1763630000.000008", exactText, {
  ...replyFields, post_url: `https://x.com/author/status/${legacyParentId}`, target_author: "author",
  in_reply_to_post_id: legacyParentId, conversation_id: legacyParentId,
});
manual.reactions = structuredClone(elsewhere.reactions);
const wrongTarget = makeMessage("wrong-target", "1763630000.000006", "Wrong published parent fixture", replyFields);
const selfThread = makeMessage("self-thread", "1763630000.000007", undefined, {
  texts: ["Self thread root fixture", "Self thread continuation fixture", "Self thread final fixture"],
});
const messages = [original, reply, replyCopy, done, elsewhere, legacy, wrongTarget, selfThread, manual];
const reacted = [];
const compose = [];
const clicks = [];
const clickTimes = new Map();
const slackReceipts = [];
const presenceEvents = [];
let failPresence = false;
function capturePresence(params, authorization) {
  const [line, , body] = params.get("text").split("\n");
  presenceEvents.push({ ...JSON.parse(body), line, authorization, channel: params.get("channel"),
    threadTs: params.get("thread_ts") });
  return failPresence ? { ok: false, error: "ratelimited" } : { ok: true };
}

async function waitForPresence(event, after = 0) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const match = presenceEvents.slice(after).find((entry) => entry.event === event);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`Missing Slack presence event ${event}`);
}
const published = [
  { id: "1964000000000000010", text: "Legacy reply fixture", target: legacyParentId, date: new Date().toISOString() },
  { id: exactId, text: exactText, target: legacyParentId, date: new Date().toISOString() },
];
const legacyParent = { id: legacyParentId, text: "Existing own parent fixture", date: "2025-11-21T00:00:00Z" };
const visited = [];
const escaped = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const article = (item, handle = "author") => `<div data-testid="cellInnerDiv"><article data-testid="tweet">
  <div data-testid="User-Name"><a href="/${handle}">Name</a></div>
  <a href="/${handle}/status/${item.id}"><time datetime="${item.date}">Time</time></a>
  <div style="white-space:pre-wrap" data-testid="tweetText">${escaped(item.text)}</div></article></div>`;
const server = createServer({
  key: await readFile(keyPath), cert,
}, (request, response) => {
  const url = new URL(request.url, "https://x.com");
  if (url.pathname === "/api/chat.postMessage") {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(capturePresence(new URLSearchParams(body), request.headers.authorization)));
    });
    return;
  }
  visited.push(url.pathname);
  if (url.pathname === "/still-loading.png") {
    const timer = setTimeout(() => response.end(), 22000);
    response.once("close", () => clearTimeout(timer));
    return;
  }
  if (url.pathname === "/clicked") {
    const text = url.searchParams.get("text");
    clicks.push(text);
    clickTimes.set(text, Number(url.searchParams.get("at")) || Date.now());
    published.unshift({ id: String(1964000000000000020n + BigInt(clicks.length)), text,
      target: url.searchParams.get("target"), date: new Date().toISOString() });
    response.end("recorded");
    return;
  }
  response.setHeader("Content-Type", "text/html; charset=UTF-8");
  const heading = '<a href="/author" data-testid="AppTabBar_Profile_Link">Profile</a>';
  if (url.pathname === "/home") {
    if (sessionFixture === "signed-out") {
      response.writeHead(302, { Location: "/i/flow/login" });
      return response.end();
    }
    return response.end(sessionFixture === "wrong-account" ? heading.replace("/author", "/other_account") : heading);
  }
  if (url.pathname === "/i/flow/login") return response.end("<main>Sign in to X</main>");
  if (url.pathname === "/author" || url.pathname === "/author/with_replies") {
    if (blockProfile) return response.end("<main>Profile is still loading</main>");
    const posts = published.filter((item) => Boolean(item.target) === url.pathname.endsWith("with_replies"))
      .filter((item) => ![hiddenPublication, "Legacy reply fixture", "Self thread continuation fixture", "Self thread final fixture", exactText].includes(item.text))
      .map((item) => article(item)).join("");
    const timeline = `<main data-testid="primaryColumn">${posts || '<div data-testid="emptyState">No posts yet</div>'}</main>`;
    if (!profileNeedsFocus || url.pathname !== "/author") return response.end(heading + timeline);
    return response.end(`${preserveProfileNav ? heading : ""}<template>${preserveProfileNav ? "" : heading}${timeline}</template><script>
      const readyAt = performance.now() + 4500;
      const render = () => {
        const template = document.querySelector('template');
        if (!document.hidden && performance.now() >= readyAt && template) template.replaceWith(template.content);
      };
      setTimeout(render, 4500);
      document.addEventListener('visibilitychange', render);
    </script>`);
  }
  if (url.pathname === `/target/status/${unavailableId}` && !unavailableState) {
    return response.end(heading + article({ id: unavailableId, text: "Parent fixture", date: "2025-11-21T00:00:00Z" }, "target"));
  }
  if ([deletedId, unavailableId, missingId].some((id) => url.pathname === `/target/status/${id}`)) {
    const notice = url.pathname.endsWith(deletedId) ? "This Post was deleted by the Post author."
      : url.pathname.endsWith(missingId) ? "Hmm...this page doesn’t exist. Try searching for something else." : "This Post is unavailable.";
    return response.end(`${heading}<main data-testid="primaryColumn"><div data-testid="error-detail">${notice}</div></main>`);
  }
  const item = [legacyParent, ...published].find((item) => url.pathname === `/author/status/${item.id}`);
  if (item) {
    const ownParent = [legacyParent, ...published].find((parent) => parent.id === item.target);
    const otherParent = { id: item.text.startsWith("Wrong published") ? "1963000000000000001" : item.target,
      text: "Parent fixture", date: "2025-11-21T00:00:00Z" };
    const parent = item.target ? article(ownParent ?? otherParent, ownParent ? "author" : "target") : "";
    const children = published.filter((reply) => reply.target === item.id && reply.id !== exactId).map((reply) => article(reply)).join("");
    const conversation = `<section aria-label="Timeline: Conversation">${parent}${article(item)}${children}</section>`;
    if (item === legacyParent || ownParent || item.text.startsWith("Self thread") || item.text === "Reply draft fixture") {
      return response.end(`${heading}<template>${conversation}</template><img src="/still-loading.png"><script>
        const render = () => {
          const template = document.querySelector('template');
          if (!document.hidden && template) template.replaceWith(template.content);
        };
        render();
        document.addEventListener('visibilitychange', render);
      </script>`);
    }
    return response.end(heading + conversation);
  }
  if (url.pathname !== "/intent/tweet") return response.end();
  compose.push(url);
  const standalone = url.searchParams.get("text") === "Reply draft fixture";
  response.end(`<!doctype html>${standalone
    ? '<main id="composer"><article data-testid="tweet"><div data-testid="UserAvatar-Container-target">Target</div></article><div data-testid="UserAvatar-Container-author">Author</div>'
    : '<a data-testid="AppTabBar_Profile_Link">Profile</a><div role="dialog" aria-modal="true" id="composer">'}
    <div data-testid="tweetTextarea_0" contenteditable="true" style="white-space:pre-wrap"></div>
    <div id="reply-spacing"></div><button data-testid="tweetButton"></button>${standalone ? "</main>" : "</div>"}
    <div aria-hidden="true" id="background" hidden>
      <div data-testid="tweetTextarea_0" contenteditable="true"></div>
      <button data-testid="tweetButtonInline">Reply</button>
    </div><script>
    const url = new URL(location.href);
    const text = url.searchParams.get('text');
    const target = url.searchParams.get('in_reply_to');
    const profileLink = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    if (profileLink) profileLink.href = text.startsWith('Wrong account') ? '/other_account' : '/author';
    const composer = document.querySelector('#composer');
    const button = composer.querySelector('button');
    composer.querySelector('[contenteditable]').textContent = text + ' ';
    button.textContent = target ? 'Reply' : 'Post';
    button.onclick = () => fetch('/clicked?' + new URLSearchParams({text,target:target??'',at:Date.now()}));
    if (text === 'New post with failed Slack receipt fixture') {
      const profile = document.querySelector('a');
      profile.removeAttribute('data-testid');
      setTimeout(() => profile.setAttribute('data-testid', 'AppTabBar_Profile_Link'), 350);
    }
    if (text === 'Reply draft fixture') {
      composer.style.cssText = 'height:180px;overflow:auto';
      document.querySelector('#reply-spacing').style.height = '400px';
      const background = document.querySelector('#background');
      background.hidden = false;
      background.querySelector('[contenteditable]').textContent = text + ' ';
      background.querySelector('button').onclick = () => fetch('/clicked?text=wrong-composer');
    }
    if (text.startsWith('Changed target')) url.searchParams.set('in_reply_to', '123');
    url.pathname = '/intent/post';
    history.replaceState(null, '', url);
    </script>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let context;
try {
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium", executablePath: process.env.PUBLISHING_TEST_CHROMIUM, headless: true, args: [
      `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
      "--no-proxy-server", `--host-resolver-rules=MAP x.com 127.0.0.1:${server.address().port}, MAP * ~NOTFOUND`,
      `--ignore-certificate-errors-spki-list=${certPin}`,
    ],
  });
  context.setDefaultTimeout(8000);
  let channelReads = 0;
  await context.route("https://slack.com/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = url.pathname.slice(5);
    const params = req.method() === "GET" ? url.searchParams : new URLSearchParams(req.postData());
    const msg = messages.find((entry) => entry.ts === (params.get("timestamp") ?? params.get("ts") ?? params.get("thread_ts")));
    let result = { ok: true };
    if (method === "oauth.v2.access") {
      assert.equal(params.get("client_id"), slackClientId);
      result.authed_user = { access_token: "fixture-token" };
    } else if (method === "auth.test") {
      assert.equal(req.headers().authorization, "Bearer fixture-token");
      Object.assign(result, { user_id: publisher, team_id: "TTEST", team: "Test Workspace" });
    } else if (method === "conversations.history") {
      channelReads += 1;
      result.messages = [...messages].reverse();
    } else if (method === "reactions.get") result.message = msg;
    else if (method === "conversations.replies") {
      result.messages = [msg, ...slackReceipts.filter((entry) => entry.thread_ts === msg.ts)];
      if (msg.ts === "1763630000.000036" && incompleteThread) result.has_more = true;
      if (msg.ts === "1763630000.000052" && cancellationThreadUnread) {
        result.messages = [msg];
        result.has_more = true;
      }
      if (msg === done) result.messages.push({
        ts: "1763630000.001000", user: receipts, text: "posted https://x.com/author/status/1964000000000000000",
      });
    } else if (method === "reactions.add") {
      const name = params.get("name");
      if (msg.reactions?.some((reaction) => reaction.name === name)) {
        return route.fulfill({ json: { ok: false, error: "already_reacted" } });
      }
      if (name === "hourglass_flowing_sand") reacted.push(msg.ts);
      (msg.reactions ??= []).push({ name, count: 1, users: [publisher] });
    } else if (method === "reactions.remove") {
      msg.reactions = msg.reactions.filter((reaction) => reaction.name !== params.get("name"));
    } else if (method === "chat.postMessage") {
      if (["1763630000.000026", "1763630000.000038"].includes(msg.ts)) {
        return route.fulfill({ json: { ok: false, error: "ratelimited" } });
      }
      slackReceipts.push({ thread_ts: msg.ts, user: publisher, recordedAt: Date.now(),
        ts: `1763630010.${String(slackReceipts.length).padStart(6, "0")}`, text: params.get("text") });
    } else throw new Error(`Unexpected Slack method ${method}`);
    await route.fulfill({ json: result });
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const panel = context.pages()[0];
  await panel.goto(`chrome-extension://${new URL(worker.url()).hostname}/panel.html`);
  const slackModule = panel.getByRole("region", { name: "Slack channel", exact: true });
  const xModule = panel.getByRole("region", { name: "X publishing", exact: true });
  await slackModule.getByRole("heading", { name: "Slack channel" }).waitFor();
  await xModule.getByRole("heading", { name: "Draft queue" }).waitFor();
  await xModule.getByRole("button", { name: "X settings", exact: true }).click();
  await xModule.getByLabel("X account", { exact: true }).fill("unsaved X account");
  await panel.getByLabel("Slack app Client ID").fill(slackClientId);
  await panel.getByLabel("Slack channel ID").fill("CQUEUE0001");
  await panel.evaluate(() => {
    chrome.identity.launchWebAuthFlow = async ({ url }) => {
      const { searchParams } = new URL(url);
      const callback = new URL(searchParams.get("redirect_uri"));
      callback.search = new URLSearchParams({ state: searchParams.get("state"), code: "fixture-code" });
      return callback.href;
    };
  });
  await panel.getByRole("button", { name: "Connect Slack", exact: true }).click();
  await panel.getByText("Connected to Test Workspace").waitFor();
  await xModule.getByText("Add an account in X settings to load drafts.").waitFor();
  assert.equal(await panel.getByRole("button", { name: "Load queue" }).isEnabled(), false);
  assert.equal(channelReads, 0);
  assert.equal(context.pages().length, 1);
  const channelLink = slackModule.getByRole("link", { name: "Open Slack channel" });
  assert.equal(await channelLink.getAttribute("href"), "https://app.slack.com/client/TTEST/CQUEUE0001");
  assert.equal(await xModule.getByLabel("X account", { exact: true }).inputValue(), "unsaved X account");
  await slackModule.getByRole("button", { name: "Slack settings", exact: true }).click();
  await slackModule.getByLabel("Slack channel ID").fill("unsaved Slack channel");
  await xModule.getByRole("button", { name: "Save X settings", exact: true }).click();
  await xModule.getByRole("alert").getByText("Enter a valid X account handle.").waitFor();
  assert.equal(await slackModule.getByRole("alert").isVisible(), false);
  await xModule.getByLabel("X account", { exact: true }).fill("@author");
  await xModule.getByRole("button", { name: "Save X settings", exact: true }).click();
  await xModule.getByRole("button", { name: "Refresh queue" }).waitFor();
  assert.equal(await slackModule.getByLabel("Slack channel ID").inputValue(), "unsaved Slack channel");
  const { settings: separatedSettings } = await panel.evaluate(() => chrome.storage.local.get("settings"));
  assert.equal(separatedSettings.account, "author");
  assert.equal(separatedSettings.channel, "CQUEUE0001");
  assert.equal(separatedSettings.publisher, publisher);
  console.log("Passed: settings are scoped to Slack and X, Slack connects independently, and unsaved fields stay local to each form.");

  await panel.evaluate(async ({ clientId, sender, receipts, publisher, legacyParentId, exactText }) => {
    const fingerprint = async (text) => {
      const signature = JSON.stringify([[text], {
        handle: "author", id: legacyParentId, url: `https://x.com/author/status/${legacyParentId}`,
      }, legacyParentId]);
      const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(signature)));
      return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    const digest = await fingerprint("Legacy reply fixture");
    const exactDigest = await fingerprint(exactText);
    await chrome.storage.local.set({
      settings: { clientId, publisher, senders: [sender], receiptSenders: [receipts], account: "author", channel: "CQUEUE0001" },
      session: { clientId, userId: publisher, teamId: "TTEST", teamName: "Test Workspace", token: "fixture-token" },
      "claim:TTEST:CQUEUE0001:UPUBLISHER:legacy": digest,
      "claim:TTEST:CQUEUE0001:UPUBLISHER:legacy:submission:0": digest,
      "claim:TTEST:CQUEUE0001:UPUBLISHER:exact": exactDigest,
      "claim:TTEST:CQUEUE0001:UPUBLISHER:exact:submission:0": exactDigest,
    });
  }, { clientId: slackClientId, sender, receipts, publisher, legacyParentId, exactText });
  await panel.reload();
  await panel.getByText("Connected to Test Workspace").waitFor();
  const draft = (text) => panel.getByRole("button", { name: new RegExp(text) });
  async function clickAndOpen(label, expectedText, result, expectedId = null) {
    const [tab] = await Promise.all([
      context.waitForEvent("page", { predicate: async (page) => {
        return page.waitForURL((url) => url.origin === "https://x.com" && url.pathname === "/intent/post",
          { waitUntil: "commit", timeout: 20000 }).then(() => true, () => false);
      } }),
      panel.getByRole("button", { name: label, exact: true }).click(),
    ]);
    const url = new URL(tab.url());
    assert.equal(url.searchParams.get("text"), expectedText);
    assert.equal(url.searchParams.get("in_reply_to"), expectedId);
    await panel.getByText(result, { exact: false }).waitFor({ timeout: 65000 }).catch(async (error) => {
      console.error('Panel notice and error:', await panel.locator('#notice, #error').allTextContents());
      if (!tab.isClosed()) console.error(await tab.evaluate(() => {const b=document.querySelector('button'); const r=b.getBoundingClientRect(); return {text:document.querySelector('[contenteditable]').innerText, label:b.innerText, visible:b.checkVisibility(),hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML,profile:document.querySelector('a')?.href};}));
      console.error('Captured clicks:', clicks);
      throw error;
    });
    if (!tab.isClosed()) await tab.waitForEvent("close", { timeout: 5000 });
  }
  await panel.getByRole("button", { name: "Refresh queue" }).waitFor();
  assert.deepEqual(presenceEvents, []);
  assert.deepEqual(compose, []);
  assert.deepEqual(reacted, []);
  await draft("Original draft fixture").click();
  assert.equal(await panel.getByRole("heading", { name: "Review post" }).evaluate((title) => title === document.activeElement), true);
  await panel.getByRole("button", { name: "Close review" }).click();
  assert.equal(await draft("Original draft fixture").evaluate((button) => button === document.activeElement), true);
  await draft("Original draft fixture").click();
  const checkSignIn = panel.getByRole("button", { name: "Check X sign-in", exact: true });
  const signInError = "Sign in to X as @author in this Chrome profile, then try again.";
  sessionFixture = "signed-out";
  await checkSignIn.click();
  await panel.locator("#error").getByText(signInError).waitFor();
  await panel.getByRole("button", { name: "Claim and publish on X" }).click();
  await panel.locator("#error").getByText(signInError).waitFor();
  const preflightSelection = panel.getByRole("checkbox", { name: /Original draft fixture/ });
  await preflightSelection.check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await panel.locator("#batch-feedback").getByText(signInError).waitFor();
  assert.deepEqual(reacted, []);
  assert.equal(compose.length, 0);
  assert.deepEqual(slackReceipts, []);
  await preflightSelection.uncheck();
  sessionFixture = "wrong-account";
  await checkSignIn.click();
  await panel.locator("#error").getByText("X is signed in as @other_account. Switch to @author and try again.").waitFor();
  sessionFixture = "signed-in";
  await checkSignIn.click();
  await panel.locator("#notice").getByText("Signed in to X as @author.").waitFor();
  await panel.locator("#x-status").getByText("Last verified @author", { exact: true }).waitFor();
  console.log("Passed: signed-out X blocks both publishing entry points before claims or composer actions.");
  const unrelatedTab = await context.newPage();
  await clickAndOpen("Claim and publish on X", "Original draft fixture 🏒\nSecond line", "Publication recorded in the original Slack thread.");
  assert.equal(unrelatedTab.isClosed(), false);
  await unrelatedTab.close();
  assert.deepEqual(reacted, [original.ts]);
  assert.match(slackReceipts[0].text, /1964000000000000021/);
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await draft("Reply draft fixture").first().waitFor();
  assert.equal(await draft("Reply draft fixture").count(), 1);
  await draft("Reply draft fixture").click();
  assert.equal(await draft("Original draft fixture").count(), 0);
  await clickAndOpen("Claim and publish on X", "Reply draft fixture", "Publication recorded in the original Slack thread.", targetId);
  assert.match(slackReceipts[1].text, /1964000000000000022/);
  assert.deepEqual(reacted, [original.ts, reply.ts]);
  await draft("Previously published fixture").click();
  await panel.getByRole("button", { name: "Claim and publish on X" }).click();
  await panel.getByRole("link", { name: "View published post" }).waitFor();
  await draft("Claimed on another device fixture").click();
  await panel.getByRole("button", { name: "Check Slack thread" }).click();
  await panel.getByRole("button", { name: "Check Slack thread" }).click({ trial: true });
  await panel.getByText("This draft is claimed. Continue on the device that started it", { exact: false }).waitFor();
  await draft("Legacy reply fixture").click();
  const beforeRecovery = visited.length;
  await panel.getByRole("button", { name: "Verify on X and save" }).click();
  await panel.getByText("Publication recorded in the original Slack thread.").waitFor({ timeout: 35000 });
  assert.match(slackReceipts[2].text, /1964000000000000010/);
  assert.ok(visited.slice(beforeRecovery).includes(`/author/status/${legacyParentId}`));
  assert.equal(visited.slice(beforeRecovery).includes("/author/with_replies"), false);
  await draft("Self thread root fixture").click();
  await clickAndOpen("Claim and publish on X", "Self thread root fixture", "Segment saved. The next segment is ready.");
  assert.match(slackReceipts[3].text, /1964000000000000023/);
  const beforeSegment = visited.length;
  await clickAndOpen("Publish on X", "Self thread continuation fixture", "Segment saved. The next segment is ready.", "1964000000000000023");
  assert.match(slackReceipts[4].text, /^Publishing Queue segment 2\/3.*1964000000000000024/s);
  assert.ok(visited.slice(beforeSegment).includes("/author/status/1964000000000000023"));
  assert.equal(visited.slice(beforeSegment).includes("/author/with_replies"), false);
  await clickAndOpen("Publish on X", "Self thread final fixture", "Publication recorded in the original Slack thread.", "1964000000000000024");
  assert.match(slackReceipts[5].text, /^Published on X.*1964000000000000023.*1964000000000000024.*1964000000000000025/s);
  await draft(exactText).click();
  await panel.getByRole("button", { name: "Check Slack thread" }).click();
  await panel.locator('#published-link').fill(`https://x.com/author/status/${exactId}`);
  const beforeExact = visited.length;
  await panel.getByRole("button", { name: "Save X link to Slack" }).click();
  await panel.getByText("Publication recorded in the original Slack thread.").waitFor({ timeout: 20000 });
  assert.match(slackReceipts[6].text, new RegExp(exactId));
  assert.ok(visited.slice(beforeExact).includes(`/author/status/${exactId}`));
  assert.equal(visited.slice(beforeExact).includes(`/author/status/${legacyParentId}`), false);
  await draft("Wrong published parent fixture").click();
  await clickAndOpen("Claim and publish on X", "Wrong published parent fixture", "Needs review was recorded in Slack", targetId);
  assert.equal(compose.length, 6);
  assert.deepEqual(reacted, [original.ts, reply.ts, selfThread.ts, wrongTarget.ts]);
  assert.deepEqual(clicks, ["Original draft fixture 🏒\nSecond line", "Reply draft fixture", "Self thread root fixture",
    "Self thread continuation fixture", "Self thread final fixture", "Wrong published parent fixture"]);
  assert.deepEqual(slackReceipts.map((entry) => entry.thread_ts), [original.ts, reply.ts, legacy.ts,
    selfThread.ts, selfThread.ts, selfThread.ts, manual.ts, wrongTarget.ts]);
  assert.match(slackReceipts.at(-1).text, /^unconfirmed reply_parent_unconfirmed/);
  await panel.reload();
  await panel.locator("#load").click();
  await draft("Wrong published parent fixture").waitFor();
  for (const completed of ["Original draft fixture", "Reply draft fixture", "Self thread root fixture"]) {
    assert.equal(await draft(completed).count(), 0);
  }
  console.log("Passed: one original post, one third-party reply, and a three-post thread with verified Slack receipts and no requeue after reload.");
  console.log("Passed: one claim for duplicate copies, recovery without a new click, and a review note for a mismatched parent.");

  const batchPost = makeMessage("batch-post", "1763630000.000020", "Batch post fixture");
  const batchReply = makeMessage("batch-reply", "1763630000.000021", "Batch reply fixture", {
    ...replyFields, wait_after_previous_minutes: 0.05,
  });
  const batchThread = makeMessage("batch-thread", "1763630000.000022", undefined, {
    texts: ["Batch thread root fixture", "Batch thread continuation fixture"],
  });
  const alreadyOnX = makeMessage("match-x", "1763630000.000023", "Batch existing X fixture");
  const unselected = makeMessage("unselected", "1763630000.000024", "Unselected draft fixture");
  const future = makeMessage("future", "1763630000.000019", "Future draft fixture", {
    not_before: new Date(Date.now() + 3600000).toISOString(),
  });
  const hold = makeMessage("stop-wait", "1763630000.000025", "Stop during wait fixture", { wait_after_previous_minutes: 60 });
  messages.push(batchPost, batchReply, batchThread, alreadyOnX, unselected, future, hold);
  published.unshift({ id: "1964000000000000099", text: "Batch existing X fixture", target: "", date: new Date().toISOString() });
  const select = (text) => panel.getByRole("checkbox", { name: new RegExp(text) });
  async function assertBatch(state, processed, total, counts, timeout = 30000) {
    await panel.locator("#batch-feedback").waitFor({ state: "hidden", timeout });
    await panel.getByText(new RegExp(`^${state} · ${processed} of ${total} processed(?: ·|$)`)).waitFor({ timeout });
    for (const [outcome, count] of Object.entries(counts)) {
      assert.equal(await panel.locator(`#batch-${outcome}`).innerText(), String(count));
    }
  }
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await select("Batch existing X fixture").check();
  const clicksBeforeVerify = clicks.length;
  await panel.getByRole("button", { name: "Verify selected on X" }).click();
  await assertBatch("Batch complete", 1, 1, { success: 1 });
  assert.equal(clicks.length, clicksBeforeVerify);
  assert.match(slackReceipts.find((receipt) => receipt.thread_ts === alreadyOnX.ts).text, /1964000000000000099/);

  await select("Batch reply fixture").check();
  await select("Batch thread root fixture").check();
  await select("Batch post fixture").check();
  await select("Future draft fixture").check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("Batch running", 3, 4, { success: 3, waiting: 1 }, 120000);
  await panel.getByText(/Waiting .* for the next scheduled draft/).waitFor();
  assert.match(await panel.locator("#batch-status").innerText(), /4 new X posts verified$/);
  assert.deepEqual(clicks.slice(clicksBeforeVerify), ["Batch post fixture", "Batch thread root fixture",
    "Batch thread continuation fixture", "Batch reply fixture"]);
  assert.ok(slackReceipts.some((receipt) => receipt.thread_ts === batchReply.ts));
  const threadReceipts = slackReceipts.filter((receipt) => receipt.thread_ts === batchThread.ts);
  const batchPostReceipt = slackReceipts.find((receipt) => receipt.thread_ts === batchPost.ts);
  assert.ok(clickTimes.get("Batch thread root fixture") >= batchPostReceipt.recordedAt + fixtureSpacingMs);
  assert.equal(threadReceipts.length, 2);
  assert.match(threadReceipts[0].text, /^Publishing Queue segment 1\/2/);
  assert.match(threadReceipts[1].text, /^Published on X.*1964000000000000028.*1964000000000000029/s);
  assert.ok(clickTimes.get("Batch reply fixture") >= threadReceipts[1].recordedAt + 3000);
  assert.equal(compose.find((url) => url.searchParams.get("text") === "Batch thread continuation fixture").searchParams.get("in_reply_to"), "1964000000000000028");
  assert.equal(await select("Batch reply fixture").count(), 0);
  assert.equal(await select("Unselected draft fixture").isChecked(), false);
  await panel.getByRole("button", { name: "Stop batch" }).click();
  await assertBatch("Batch stopped", 3, 4, { success: 3, waiting: 1 });

  const clicksBeforeFuture = clicks.length;
  const receiptsBeforeFuture = slackReceipts.length;
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("Batch running", 0, 1, { success: 0, waiting: 1 });
  assert.match(await panel.locator("#batch-status").innerText(), /0 new X posts verified$/);
  await panel.getByText(/Waiting .* for the next scheduled draft/).waitFor();
  assert.equal(await panel.locator("#batch-progress").evaluate((bar) => bar.value), 0);
  assert.equal(clicks.length, clicksBeforeFuture);
  assert.equal(slackReceipts.length, receiptsBeforeFuture);
  await panel.reload();
  await assertBatch("Batch interrupted", 0, 1, { success: 0, waiting: 1 });
  await panel.locator("#load").click();
  await select("Future draft fixture").waitFor();

  await select("Stop during wait fixture").check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await panel.getByText(/Waiting .* for the next scheduled draft/).waitFor();
  await assertBatch("Batch running", 0, 1, { waiting: 1 });
  await waitForPresence("queue-online");
  const presenceBeforeStop = presenceEvents.length;
  await panel.getByRole("button", { name: "Stop batch" }).click();
  await assertBatch("Batch stopped", 0, 1, { success: 0, waiting: 1 });
  assert.equal((await waitForPresence("queue-offline", presenceBeforeStop)).reason, "stopped");
  assert.equal(clickTimes.has("Stop during wait fixture"), false);
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await panel.getByText(/Waiting .* for the next scheduled draft/).waitFor();
  await panel.reload();
  await assertBatch("Batch interrupted", 0, 1, { success: 0, waiting: 1 });
  const afterClaim = makeMessage("after-claim", "1763630000.000029", "Post after foreign claim fixture");
  messages.push(afterClaim);
  await panel.locator("#load").click();
  await select("Claimed on another device fixture").check();
  await select("Post after foreign claim fixture").check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("Batch complete", 2, 2, { success: 1, review: 1 });
  assert.equal(clickTimes.has("Post after foreign claim fixture"), true);
  assert.equal(clickTimes.has("Unselected draft fixture"), false);
  console.log("Passed: selected-only publishing, queue order, both Slack wait fields, verified X recovery, and stopping a scheduled batch before it publishes.");

  const receiptBlocked = makeMessage("blocked-receipt", "1763630000.000026", "X found and Slack receipt blocked fixture");
  const afterBlocked = makeMessage("after-blocked", "1763630000.000030", "Post after Slack write failure fixture");
  messages.push(receiptBlocked, afterBlocked);
  const blockedLink = "https://x.com/author/status/1964000000000000098";
  published.unshift({ id: blockedLink.split("/").at(-1), text: "X found and Slack receipt blocked fixture", target: "", date: new Date().toISOString() });
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await select("Claimed on another device fixture").uncheck();
  await select("Unselected draft fixture").check();
  await panel.getByRole("button", { name: "Verify selected on X" }).click();
  await assertBatch("Batch complete", 1, 1, { success: 0, review: 1 });
  assert.match(await draft("Unselected draft fixture").innerText(), /Slack · Ready.*No match on X/s);
  const age = draft("Unselected draft fixture").locator("time");
  assert.match(await age.innerText(), /^Queued \d+[dhm] ago$/);
  assert.equal(await age.getAttribute("datetime"), new Date(Number(unselected.ts) * 1000).toISOString());
  await select("Unselected draft fixture").uncheck();
  await select("X found and Slack receipt blocked fixture").check();
  await select("Post after Slack write failure fixture").check();
  const attemptsBeforeReceiptCheck = clicks.length;
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("Batch complete", 2, 2, { success: 1, review: 1, failed: 0 });
  assert.match(await panel.locator("#batch-status").innerText(), /1 new X post verified$/);
  assert.match(await draft("X found and Slack receipt blocked fixture").innerText(), /Slack · Receipt unconfirmed.*Verified on X/s);
  assert.equal(await panel.locator("#published-link").inputValue(), blockedLink);
  assert.equal(await panel.getByRole("button", { name: "Publish on X", exact: true }).isVisible(), false);
  assert.deepEqual(clicks.slice(attemptsBeforeReceiptCheck), ["Post after Slack write failure fixture"]);
  assert.equal(await draft("Post after Slack write failure fixture").count(), 0);
  assert.equal(slackReceipts.some((receipt) => receipt.thread_ts === receiptBlocked.ts), false);
  await panel.reload();
  await panel.locator("#load").click();
  await draft("X found and Slack receipt blocked fixture").click();
  await panel.getByRole("button", { name: "Check Slack thread" }).click();
  await panel.locator("#draft-state").getByText("Slack · Receipt unconfirmed", { exact: true }).waitFor();
  assert.equal(await panel.getByRole("link", { name: "View published post" }).getAttribute("href"), blockedLink);
  assert.equal(await panel.getByRole("button", { name: "Publish on X", exact: true }).isVisible(), false);
  console.log("Passed: queue age and independent X evidence when Slack writeback is unconfirmed.");

  const preflightText = "Batch reply with a possible duplicate fixture";
  const preflight = makeMessage("preflight-parent", "1763630000.000027", preflightText, replyFields);
  const replyTo = (id) => ({ ...replyFields, post_url: `https://x.com/target/status/${id}`, in_reply_to_post_id: id, conversation_id: id });
  const deleted = makeMessage("deleted-parent", "1763630000.000031", "Reply to deleted parent fixture", replyTo(deletedId));
  const unavailable = makeMessage("unavailable-parent", "1763630000.000032", "Reply to unavailable parent fixture", replyTo(unavailableId));
  const afterReview = makeMessage("after-review", "1763630000.000033", "Post after reply holds fixture");
  const missing = makeMessage("missing-parent", "1763630000.000034", "Reply to missing parent fixture", replyTo(missingId));
  const bulkOther = makeMessage("bulk-other", "1763630000.000035", "Bulk cancellation companion fixture");
  const wrongAccount = makeMessage("wrong-account", "1763630000.000028", "Wrong account fixture");
  messages.push(preflight, deleted, unavailable, afterReview, missing, bulkOther, wrongAccount);
  published.unshift({ id: "1964000000000000097", text: preflightText, target: "1963000000000000011", date: new Date().toISOString() });
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  const clicksBeforeReview = clicks.length;
  for (const text of [preflightText, "Reply to deleted parent fixture", "Reply to unavailable parent fixture",
    "Post after reply holds fixture", "Reply to missing parent fixture", "Wrong account fixture"]) {
    await select(text).check();
  }
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("Batch complete", 6, 6, { success: 1, review: 2, failed: 1, canceled: 2, waiting: 0 }, 100000);
  const report = panel.getByRole("region", { name: "Batch report" });
  const failedRow = report.getByRole("listitem").filter({ hasText: "Wrong account fixture" });
  assert.match(await failedRow.innerText(), /Failed.*Switch X to @author/s);
  assert.deepEqual(context.pages(), [panel]);
  assert.equal(await report.getByRole("link", { name: "View on X" }).count(), 1);
  assert.match(await draft(preflightText).innerText(), /Slack · Needs review.*Reply parent unconfirmed on X/s);
  const notes = () => slackReceipts.filter((entry) => entry.thread_ts === preflight.ts);
  assert.equal(notes().length, 1);
  assert.match(notes()[0].text, /Do not retry this draft or queue a copy/);
  assert.match(slackReceipts.find((note) => note.thread_ts === deleted.ts).text,
    /^Canceled in Publishing Queue[^]*Reason: X says the reply target was deleted\./);
  assert.match(slackReceipts.find((note) => note.thread_ts === missing.ts).text,
    /^Canceled in Publishing Queue[^]*Reason: X says the reply target no longer exists\./);
  assert.match(slackReceipts.find((note) => note.thread_ts === unavailable.ts).text, /^unconfirmed publishing_queue_review/);
  assert.match(slackReceipts.find((note) => note.thread_ts === afterReview.ts).text, /^Published on X/);
  assert.deepEqual(clicks.slice(clicksBeforeReview), ["Post after reply holds fixture"]);
  assert.equal(await panel.getByRole("link", { name: "View possible match on X" }).getAttribute("href"), "https://x.com/author/status/1964000000000000097");
  await panel.reload();
  await assertBatch("Batch complete", 6, 6, { success: 1, review: 2, failed: 1, canceled: 2 });
  await panel.locator("#load").click();
  await failedRow.getByRole("button", { name: "Open draft" }).click();
  assert.equal(await panel.locator("#draft-text").innerText(), "Wrong account fixture");
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await assertBatch("Batch complete", 6, 6, { success: 1, review: 2, failed: 1, canceled: 2 });
  console.log("Passed: per-item success, review and failure remain distinct after reopening and refreshing the queue.");
  assert.match(await draft(preflightText).innerText(), /Slack · Needs review.*Reply parent unconfirmed on X/s);
  assert.match(await draft("Reply to unavailable parent fixture").innerText(), /Slack · Needs review/);
  assert.equal(await draft("Reply to deleted parent fixture").count(), 0);
  unavailableState = false;
  await select("Reply to unavailable parent fixture").check();
  await panel.getByRole("button", { name: "Retry selected" }).click();
  await assertBatch("Batch complete", 1, 1, { success: 1 }, 40000);
  assert.deepEqual(clicks.slice(clicksBeforeReview), ["Post after reply holds fixture", "Reply to unavailable parent fixture"]);
  assert.equal(await draft("Reply to unavailable parent fixture").count(), 0);
  await select(preflightText).check();
  await select("Bulk cancellation companion fixture").check();
  assert.equal(await panel.getByRole("button", { name: "Verify selected on X" }).isEnabled(), true);
  assert.equal(notes().length, 1);
  assert.equal(clicks.length, clicksBeforeReview + 2);
  await draft(preflightText).click();
  await panel.getByText("Publishing is paused for this draft and its copies.", { exact: false }).waitFor();
  const cancel = panel.getByRole("button", { name: "Cancel draft" });
  await cancel.click();
  await panel.getByRole("button", { name: "Keep draft" }).click();
  assert.equal(notes().length, 1);
  await panel.getByRole("button", { name: "Cancel selected" }).click();
  await panel.getByRole("button", { name: "Confirm batch cancellation" }).click();
  await assertBatch("Batch complete", 2, 2, { success: 0, canceled: 2 });
  assert.equal(notes().length, 2);
  assert.match(notes()[1].text, /^Canceled in Publishing Queue/);
  assert.equal(await draft(preflightText).count(), 0);
  assert.equal(clicks.length, clicksBeforeReview + 2);
  await panel.reload();
  await panel.locator("#load").click();
  const showCanceled = panel.getByRole("checkbox", { name: "Show canceled" });
  await showCanceled.waitFor();
  assert.equal(await draft(preflightText).count(), 0);
  await showCanceled.check();
  await draft("Reply to deleted parent fixture").click();
  await panel.getByText("X says the reply target was deleted.", { exact: true }).waitFor();
  assert.match(await draft(preflightText).innerText(), /Slack · Canceled/);
  assert.equal(await select(preflightText).isDisabled(), true);
  await draft(preflightText).click();
  assert.equal(await cancel.isVisible(), false);
  const candidate = published.find((item) => item.id === "1964000000000000097");
  candidate.target = targetId;
  const beforeRecheck = clicks.length;
  await panel.getByRole("button", { name: "Recheck canceled draft on X" }).click();
  await panel.getByText("Publication recorded in the original Slack thread.").waitFor({ timeout: 30000 });
  assert.equal(clicks.length, beforeRecheck);
  assert.equal(notes().length, 3);
  assert.match(notes()[2].text, /^Published on X[^]*1964000000000000097/);
  assert.equal(await draft(preflightText).count(), 0);
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  assert.equal(await draft(preflightText).count(), 0);
  const savedBulkId = "1964000000000000096";
  published.unshift({ id: savedBulkId, text: "Bulk cancellation companion fixture", target: "", date: new Date().toISOString() });
  await draft("Bulk cancellation companion fixture").click();
  await panel.locator("#published-link").fill(`https://x.com/author/status/${savedBulkId}`);
  await panel.getByRole("button", { name: "Save X link to Slack" }).click();
  await panel.getByText("Publication recorded in the original Slack thread.").waitFor({ timeout: 30000 });
  assert.equal(clicks.length, beforeRecheck);
  assert.match(slackReceipts.filter((note) => note.thread_ts === bulkOther.ts).at(-1).text, new RegExp(`Published on X[^]*${savedBulkId}`));
  console.log("Passed: missing parents are canceled, safe retry publishes once, and canceled drafts can recover existing receipts without another X click.");

  const readFailure = makeMessage("incomplete-thread", "1763630000.000036", "Unreadable Slack thread fixture");
  readFailure.reply_count = 533;
  messages.push(readFailure);
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await panel.getByText("Queue loaded. Slack checks are incomplete for 1 draft.", { exact: false }).waitFor();
  assert.match(await draft("Unreadable Slack thread fixture").innerText(), /Slack · Check incomplete/);
  assert.equal(await select("Unreadable Slack thread fixture").isDisabled(), true);
  assert.equal(await draft("Claimed on another device fixture").isVisible(), true);
  await draft("Unreadable Slack thread fixture").click();
  await panel.getByText("The Slack thread could not be checked completely.", { exact: false }).waitFor();
  assert.equal(await panel.getByRole("button", { name: "Cancel draft" }).isVisible(), false);
  incompleteThread = false;
  await panel.getByRole("button", { name: "Check Slack thread" }).click();
  await panel.locator("#draft-state").getByText("Slack · Ready", { exact: true }).waitFor();
  assert.equal(await select("Unreadable Slack thread fixture").isEnabled(), true);
  console.log("Passed: an incomplete Slack thread leaves other drafts visible and becomes eligible after a complete check.");

  const recovered = makeMessage("batch-no-new", "1763630000.000037", "Recover an existing post fixture");
  const newBlocked = makeMessage("batch-new-blocked", "1763630000.000038", "New post with failed Slack receipt fixture");
  published.unshift({ id: "1964000000000000095", text: "Recover an existing post fixture", target: "", date: new Date().toISOString() });
  messages.push(recovered, newBlocked);
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await select("Recover an existing post fixture").check();
  const beforePublishingExisting = clicks.length;
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("No new X posts verified", 1, 1, { success: 1 });
  assert.equal(clicks.length, beforePublishingExisting);
  assert.match(slackReceipts.find((receipt) => receipt.thread_ts === recovered.ts).text, /1964000000000000095/);

  await select("New post with failed Slack receipt fixture").check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("Batch complete", 1, 1, { success: 0, review: 1 });
  assert.match(await panel.locator("#batch-status").innerText(), /1 new X post verified$/);
  assert.deepEqual(clicks.slice(beforePublishingExisting), ["New post with failed Slack receipt fixture"]);
  assert.equal(slackReceipts.some((receipt) => receipt.thread_ts === newBlocked.ts), false);
  const lastSubmission = await panel.evaluate(async () => {
    const key = "last-publication:TTEST:CQUEUE0001:author";
    return (await chrome.storage.local.get(key))[key];
  });
  assert.ok(lastSubmission >= clickTimes.get("New post with failed Slack receipt fixture"));
  assert.equal(await panel.locator("#batch-publish").isDisabled(), true);
  await panel.getByText("Use Retry selected to recheck drafts on hold.").waitFor();
  await select("New post with failed Slack receipt fixture").uncheck();
  console.log("Passed: batch reports distinguish scheduled drafts, reconciled posts, and new posts with a Slack writeback failure.");

  const freshProfileDraft = makeMessage("focus-profile", "1763630000.000039", "Publish after the X profile loads");
  const existingProfileDraft = makeMessage("focus-existing", "1763630000.000040", "Existing publication on a delayed X timeline");
  const unconfirmedDraft = makeMessage("unconfirmed-focus", "1763630000.000041", "Publication still unconfirmed on X");
  messages.push(freshProfileDraft, existingProfileDraft, unconfirmedDraft);
  published.unshift({ id: "1964000000000000094", text: "Existing publication on a delayed X timeline",
    target: "", date: new Date().toISOString() });
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  profileNeedsFocus = true;
  const publicationClicks = clicks.length;
  await select("Publish after the X profile loads").check();
  assert.equal(await panel.locator("#batch-count").innerText(), "1 selected");
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("Batch complete", 1, 1, { success: 1, failed: 0 }, 70000);
  assert.match(slackReceipts.find(({ thread_ts }) => thread_ts === freshProfileDraft.ts).text, /^Published on X/);
  assert.deepEqual(clicks.slice(publicationClicks), ["Publish after the X profile loads"]);

  preserveProfileNav = true;
  await select("Existing publication on a delayed X timeline").check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("No new X posts verified", 1, 1, { success: 1 }, 30000);
  assert.match(slackReceipts.find(({ thread_ts }) => thread_ts === existingProfileDraft.ts).text, /1964000000000000094/);
  assert.equal(clicks.length, publicationClicks + 1);

  profileNeedsFocus = false;
  hiddenPublication = "Publication still unconfirmed on X";
  await select(hiddenPublication).check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await assertBatch("No new X posts verified", 1, 1, { success: 0, review: 1 }, 70000);
  assert.equal(clicks.length, publicationClicks + 2);
  await panel.getByRole("region", { name: "Batch report" })
    .getByText(/X hasn’t confirmed the submission yet/).waitFor();
  const draftText = hiddenPublication;
  hiddenPublication = undefined;
  await panel.getByRole("button", { name: "Retry selected" }).click();
  await assertBatch("No new X posts verified", 1, 1, { success: 1 }, 30000);
  assert.equal(clicks.filter((text) => text === draftText).length, 1);
  assert.match(slackReceipts.filter(({ thread_ts }) => thread_ts === unconfirmedDraft.ts).at(-1).text, /^Published on X/);
  console.log("Passed: foreground profile recovery publishes a new post, skips a duplicate, and verifies an unconfirmed submission without reposting.");

  const stalled = makeMessage("publish-again", "1763630000.000042", "Publish again after profile timeout");
  messages.push(stalled);
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  const publishSelected = panel.locator("#batch-publish");
  assert.equal(await publishSelected.isDisabled(), true);
  await panel.getByText("Check the boxes beside the drafts you want to publish.").waitFor();
  await select("Publish again after profile timeout").check();
  await panel.evaluate(() => {
    const original = chrome.permissions.request;
    chrome.permissions.request = () => new Promise((resolve) => {
      globalThis.refuseFixturePermission = () => {
        chrome.permissions.request = original;
        resolve(false);
      };
    });
  });
  const beforeTimeout = clicks.length;
  await publishSelected.click();
  const feedback = panel.locator("#batch-feedback");
  await feedback.getByText("Starting batch. Checking access to X…").waitFor();
  await panel.evaluate(() => globalThis.refuseFixturePermission());
  await feedback.getByText("Allow QueueStamp to access x.com to check your account or publish.").waitFor();
  assert.equal(clicks.length, beforeTimeout);

  blockProfile = true;
  await publishSelected.click();
  await assertBatch("No new X posts verified", 1, 1, { success: 0, failed: 1 }, 70000);
  await panel.getByText(/X didn’t finish loading @author for the duplicate check/).first().waitFor();
  assert.equal(clicks.length, beforeTimeout);
  assert.equal(await publishSelected.isEnabled(), true);
  blockProfile = false;
  await publishSelected.click();
  await assertBatch("Batch complete", 1, 1, { success: 1, failed: 0 }, 70000);
  assert.deepEqual(clicks.slice(beforeTimeout), ["Publish again after profile timeout"]);
  assert.match(slackReceipts.find(({ thread_ts }) => thread_ts === stalled.ts).text, /^Published on X/);
  console.log("Passed: batch guidance, permission feedback, and retrying a preflight timeout from Publish selected.");

  const nextWeek = new Date(Date.now() + 7 * 86400000).toISOString();
  const earlyPost = makeMessage("publish-now", "1763630000.000043", "Publish now approved post", { not_before: nextWeek });
  const earlyMatch = makeMessage("publish-now-match", "1763630000.000044", "Existing scheduled X publication", { not_before: nextWeek });
  const earlyPaced = makeMessage("publish-now-paced", "1763630000.000045", "Publish now paced post", {
    not_before: nextWeek, wait_after_previous_minutes: 0.1,
  });
  const futureApproval = makeMessage("publish-now-unapproved", "1763630000.000046", "Await scheduled approval", {
    approved_at: new Date(Date.now() + 86400000).toISOString(), not_before: nextWeek,
  });
  const unselectedEarly = makeMessage("publish-now-unselected", "1763630000.000047", "Unselected scheduled post", { not_before: nextWeek });
  messages.push(earlyPost, earlyMatch, earlyPaced, futureApproval, unselectedEarly);
  const existingScheduledId = "1964000000000000093";
  published.unshift({ id: existingScheduledId, text: "Existing scheduled X publication", target: "", date: new Date().toISOString() });
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  const publishNow = panel.getByRole("button", { name: "Publish now", exact: true });
  await select("Await scheduled approval").check();
  assert.equal(await publishNow.isVisible(), false);
  for (const title of ["Publish now approved post", "Existing scheduled X publication", "Publish now paced post"]) {
    await select(title).check();
  }
  const beforeEarly = clicks.length;
  await publishSelected.click();
  await assertBatch("Batch running", 0, 4, { waiting: 4, success: 0 });
  await panel.getByText(/Waiting .* for the next scheduled draft/).waitFor();
  await panel.getByRole("button", { name: "Stop batch" }).click();
  await assertBatch("Batch stopped", 0, 4, { waiting: 4, success: 0 });
  assert.equal(clicks.length, beforeEarly);
  await publishNow.click();
  await panel.getByRole("button", { name: "Keep schedule", exact: true }).click();
  assert.equal(clicks.length, beforeEarly);
  await publishNow.click();
  await panel.getByRole("button", { name: "Confirm early publish", exact: true }).click();
  await assertBatch("Batch complete", 3, 4, { scheduled: 1, success: 3 }, 120000);
  assert.match(await panel.locator("#batch-report-time").innerText(), /^Publish now ·/);
  assert.match(await panel.locator("#batch-status").innerText(), /2 new X posts verified$/);
  assert.deepEqual(clicks.slice(beforeEarly), ["Publish now approved post", "Publish now paced post"]);
  const earlyReceipts = slackReceipts.filter(({ thread_ts }) => [earlyPost.ts, earlyMatch.ts, earlyPaced.ts].includes(thread_ts));
  assert.equal(earlyReceipts.length, 3);
  const matchedReceipt = earlyReceipts.find(({ thread_ts }) => thread_ts === earlyMatch.ts);
  assert.match(matchedReceipt.text, new RegExp(existingScheduledId));
  assert.ok(clickTimes.get("Publish now paced post") >= matchedReceipt.recordedAt + 6000);
  assert.equal(slackReceipts.some(({ thread_ts }) => [futureApproval.ts, unselectedEarly.ts].includes(thread_ts)), false);
  assert.equal(await select("Await scheduled approval").isEnabled(), true);
  assert.equal(await select("Unselected scheduled post").isChecked(), false);
  console.log("Passed: Publish now bypasses only the selected approved schedule, preserves relative pacing, and saves verified Slack receipts without duplicates.");

  const regularSelection = makeMessage("select-ready", "1763630000.000048", "Ready draft for selection");
  const scheduledSelection = makeMessage("select-scheduled", "1763630000.000049", "Scheduled draft for selection", {
    not_before: new Date(Date.now() + 7 * 86400000).toISOString(),
  });
  const canceledSelection = makeMessage("select-canceled", "1763630000.000050", "Canceled draft for selection");
  canceledSelection.reply_count = 1;
  slackReceipts.push({ thread_ts: canceledSelection.ts, ts: "1763630010.000100", user: publisher,
    text: `Canceled in Publishing Queue · ${canceledSelection.ts}` });
  let unreadSelection = messages.find(({ ts }) => ts === "1763630000.000036");
  if (!unreadSelection) {
    unreadSelection = makeMessage("incomplete-thread", "1763630000.000036", "Unreadable Slack thread fixture");
    unreadSelection.reply_count = 533;
    messages.push(unreadSelection);
  }
  incompleteThread = true;
  messages.push(regularSelection, scheduledSelection, canceledSelection);
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await panel.getByRole("checkbox", { name: "Show canceled" }).check();

  const selectAll = panel.getByRole("button", { name: "Select all", exact: true });
  const selectScheduled = panel.getByRole("button", { name: "Select scheduled", exact: true });
  const clearSelection = panel.getByRole("button", { name: "Clear selection", exact: true });
  const batchCount = panel.locator("#batch-count");
  const checkedChoices = panel.locator("#drafts input[type=checkbox]:checked");
  await panel.locator("#batch-select-all:enabled").waitFor();
  const enabledCount = await panel.locator("#drafts input[type=checkbox]:enabled").count();
  const beforeBulk = { clicks: clicks.length, tabs: compose.length, claims: reacted.length, receipts: slackReceipts.length };

  await selectAll.click();
  assert.equal(await checkedChoices.count(), enabledCount);
  assert.equal(await batchCount.innerText(), `${enabledCount} selected`);
  assert.equal(await selectAll.isDisabled(), true);
  for (const title of ["Canceled draft for selection", "Unreadable Slack thread fixture"]) {
    assert.equal(await select(title).isDisabled(), true);
    assert.equal(await select(title).isChecked(), false);
  }
  const readyChoice = select("Ready draft for selection");
  await readyChoice.uncheck();
  assert.equal(await selectAll.isEnabled(), true);
  await selectAll.click();
  assert.equal(await readyChoice.isChecked(), true);

  await selectScheduled.click();
  assert.equal(await readyChoice.isChecked(), false);
  assert.equal(await select("Scheduled draft for selection").isChecked(), true);
  assert.equal(await selectScheduled.isDisabled(), true);
  assert.equal(await panel.getByRole("button", { name: "Publish now", exact: true }).isEnabled(), true);

  await clearSelection.click();
  assert.equal(await batchCount.innerText(), "0 selected");
  assert.equal(await checkedChoices.count(), 0);
  assert.equal(await clearSelection.isDisabled(), true);
  assert.equal(await panel.locator("#batch-publish").isDisabled(), true);
  assert.deepEqual({ clicks: clicks.length, tabs: compose.length, claims: reacted.length, receipts: slackReceipts.length }, beforeBulk);
  console.log("Passed: bulk selection covers eligible rows, replaces the selection with scheduled drafts, and clears checks without X or Slack writes.");

  const collapseFixture = makeMessage("collapse-report", "1763630000.000051", "Draft waiting in a collapsible report", {
    wait_after_previous_minutes: 60,
  });
  messages.push(collapseFixture);
  await panel.setViewportSize({ width: 320, height: 680 });
  await panel.evaluate(() => chrome.storage.local.set({ "last-publication:TTEST:CQUEUE0001:author": Date.now() }));
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await select("Draft waiting in a collapsible report").check();
  const submissionsBeforeCollapse = clicks.length;
  const receiptsBeforeCollapse = slackReceipts.length;
  await panel.getByRole("button", { name: "Publish selected", exact: true }).click();
  await panel.getByText(/Waiting .* for the next scheduled draft/).waitFor();
  const reportBody = panel.locator("#batch-report-body");
  const collapseReport = panel.getByRole("button", { name: "Collapse batch report", exact: true });
  const expandReport = panel.getByRole("button", { name: "Expand batch report", exact: true });
  const stopBatch = panel.getByRole("button", { name: "Stop batch", exact: true });

  await collapseReport.click();
  assert.equal(await expandReport.getAttribute("aria-expanded"), "false");
  assert.equal(await reportBody.isVisible(), false);
  await assertBatch("Batch running", 0, 1, {});
  assert.equal(await stopBatch.isVisible(), true);
  await stopBatch.click();
  await assertBatch("Batch stopped", 0, 1, {});
  assert.equal(await reportBody.isVisible(), false);

  await panel.reload();
  await assertBatch("Batch stopped", 0, 1, {});
  assert.equal(await reportBody.isVisible(), false);
  await expandReport.click();
  assert.equal(await collapseReport.getAttribute("aria-expanded"), "true");
  assert.equal(await reportBody.isVisible(), true);
  await assertBatch("Batch stopped", 0, 1, { waiting: 1 });
  await panel.reload();
  await collapseReport.waitFor();
  assert.equal(await reportBody.isVisible(), true);
  assert.equal(clicks.length, submissionsBeforeCollapse);
  assert.equal(slackReceipts.length, receiptsBeforeCollapse);
  console.log("Passed: collapse persists while status and Stop batch work, and the stopped report expands after reload.");

  const rememberedCancel = makeMessage("remember-canceled", "1763630000.000052", "Remember a canceled approval");
  const rememberedCopy = makeMessage("remember-canceled-copy", "1763630000.000053", "Remember a canceled approval");
  const renewed = makeMessage("new-approval-after-cancel", "1763630000.000054", "Remember a canceled approval", {
    approved_at: "2025-11-21T08:00:00Z",
  });
  rememberedCancel.reply_count = 1;
  messages.push(rememberedCancel, rememberedCopy);
  slackReceipts.push({ thread_ts: rememberedCancel.ts, ts: "1763630010.000101", user: publisher,
    text: `Canceled in Publishing Queue · ${rememberedCancel.ts}\nCanceled queue item remember-canceled.\nReason: Canceled for testing.` });
  const beforeInitialPresence = presenceEvents.length;
  await panel.locator("#load").click();
  const canceledFilter = panel.getByRole("checkbox", { name: "Show canceled" });
  await canceledFilter.waitFor();
  assert.equal(await select("Remember a canceled approval").count(), 0);
  const firstPresence = await waitForPresence("queue-online", beforeInitialPresence);
  assert.equal(firstPresence.type, "queue_event");
  assert.equal(firstPresence.line, "QueueStamp is online");
  assert.equal(firstPresence.version, manifest.version);
  assert.equal(firstPresence.channel, "CQUEUE0001");
  assert.equal(firstPresence.authorization, "Bearer fixture-token");
  assert.equal(firstPresence.threadTs, null);
  assert.match(firstPresence.instance, /^[0-9a-f-]{36}$/);
  assert.ok(firstPresence.started_at.endsWith("Z") && Number.isFinite(Date.parse(firstPresence.started_at)));
  assert.ok(Number.isSafeInteger(firstPresence.pending_count) && firstPresence.pending_count >= 0);
  cancellationThreadUnread = true;
  const beforeClose = presenceEvents.length;
  // Keep the fixture page alive while we observe the request initiated by pagehide.
  await panel.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  assert.equal((await waitForPresence("queue-offline", beforeClose)).reason, "panel_closed");
  await panel.reload();

  const beforeFailedOnline = presenceEvents.length;
  failPresence = true;
  await panel.locator("#load").click();
  const failedOnline = await waitForPresence("queue-online", beforeFailedOnline);
  await panel.locator("#presence-status").getByText(/Slack presence could not be updated/).waitFor();
  assert.equal(failedOnline.instance, firstPresence.instance);
  await canceledFilter.waitFor();
  assert.equal(await select("Remember a canceled approval").count(), 0);
  await canceledFilter.check();
  await select("Remember a canceled approval").waitFor();
  assert.equal(await select("Remember a canceled approval").isDisabled(), true);

  await canceledFilter.uncheck();
  messages.push(renewed);
  failPresence = false;
  const beforeOnlineRetry = presenceEvents.length;
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  const onlineAgain = await waitForPresence("queue-online", beforeOnlineRetry);
  await panel.locator("#presence-status").waitFor({ state: "hidden" });
  assert.equal(onlineAgain.instance, firstPresence.instance);
  assert.equal(await select("Remember a canceled approval").count(), 1);
  assert.equal(await select("Remember a canceled approval").isEnabled(), true);
  console.log("Passed: canceled approvals and copies stay out of the active queue during a later Slack read failure, while a new approval is selectable.");

  await panel.reload();
  const scheduledText = "Publish when the scheduled start arrives";
  const dueAt = Date.now() + 6500;
  const scheduledToPublish = makeMessage("scheduled-to-publish", "1763630000.000059", scheduledText, {
    not_before: new Date(dueAt).toISOString(),
  });
  messages.push(scheduledToPublish);
  await panel.locator("#load").click();
  await select(scheduledText).check();
  await panel.getByRole("button", { name: "Publish selected", exact: true }).click();
  await panel.getByText(/Waiting .* for the next scheduled draft/).waitFor({ timeout: 5000 });
  assert.equal(reacted.includes(scheduledToPublish.ts), false);
  assert.equal(clickTimes.has(scheduledText), false);
  await assertBatch("Batch complete", 1, 1, { success: 1 });
  assert.ok(clickTimes.get(scheduledText) >= dueAt);
  assert.equal(slackReceipts.filter(({ thread_ts }) => thread_ts === scheduledToPublish.ts).length, 1);
  console.log("Passed: a batch with only a future draft waits for its start, then publishes it once.");

  const queueReady = "Publish the current queue fixture";
  const queueScheduled = "Publish the scheduled queue fixture";
  const queueLate = "Arrived after queue confirmation opened";
  const readyDraft = makeMessage("queue-all-ready", "1763630000.000060", queueReady);
  const queueDueAt = Date.now() + 8000;
  const scheduledDraft = makeMessage("queue-all-scheduled", "1763630000.000061", queueScheduled, {
    not_before: new Date(queueDueAt).toISOString(),
  });
  const futureApprovalDraft = makeMessage("queue-all-future", "1763630000.000062", "Approval due tomorrow", {
    approved_at: new Date(Date.now() + 86400000).toISOString(),
  });
  const heldDraft = makeMessage("queue-all-held", "1763630000.000063", "Already claimed from another device");
  heldDraft.reactions = structuredClone(elsewhere.reactions);
  messages.splice(0, messages.length, readyDraft, scheduledDraft, futureApprovalDraft, heldDraft);
  await panel.reload();
  const beforeQueuePublish = { clicks: clicks.length, receipts: slackReceipts.length, claims: reacted.length };
  const publishQueue = panel.getByRole("button", { name: "Publish queue", exact: true });
  const queueConfirmation = panel.getByRole("dialog", { name: "Publish the approved queue?" });
  await publishQueue.click();
  await queueConfirmation.getByText(/Publish 2 approved drafts.*1 will wait/).waitFor();
  await queueConfirmation.getByRole("button", { name: "Go back" }).click();
  assert.equal(clicks.length, beforeQueuePublish.clicks);
  assert.equal(slackReceipts.length, beforeQueuePublish.receipts);
  assert.equal(reacted.length, beforeQueuePublish.claims);
  await publishQueue.click();
  messages.push(makeMessage("queue-all-late", "1763630000.000064", queueLate));
  await queueConfirmation.getByRole("button", { name: "Confirm queue publishing" }).click();
  await assertBatch("Batch complete", 2, 2, { success: 2 });
  assert.deepEqual(clicks.slice(beforeQueuePublish.clicks), [queueReady, queueScheduled]);
  assert.deepEqual(reacted.slice(beforeQueuePublish.claims), [readyDraft.ts, scheduledDraft.ts]);
  assert.ok(clickTimes.get(queueScheduled) >= queueDueAt);
  assert.deepEqual(slackReceipts.slice(beforeQueuePublish.receipts).map(({ thread_ts }) => thread_ts), [readyDraft.ts, scheduledDraft.ts]);
  console.log("Passed: the queue loads on open, and confirmed queue publishing respects approvals, claims, schedules, and the confirmed draft list.");

  // Playwright clocks affect every tab, so advance time after the publication checks.
  const timerPanel = await context.newPage();
  await timerPanel.clock.install();
  await timerPanel.goto(panel.url());
  await timerPanel.getByRole("button", { name: "Refresh queue" }).waitFor();
  const checkedLabel = await timerPanel.locator("#queue-updated").innerText();
  assert.match(checkedLabel, /^Checked /);
  const initialAge = await timerPanel.locator("#drafts time").first().innerText();
  await timerPanel.clock.fastForward(86400000);
  assert.equal(await timerPanel.locator("#queue-updated").innerText(), checkedLabel);
  assert.notEqual(await timerPanel.locator("#drafts time").first().innerText(), initialAge);
  await timerPanel.close();

  const beforeDisconnect = presenceEvents.length;
  await panel.getByRole("button", { name: "Slack settings", exact: true }).click();
  await panel.getByRole("button", { name: "Disconnect", exact: true }).click();
  const offline = await waitForPresence("queue-offline", beforeDisconnect);
  assert.equal(offline.reason, "disconnected");
  assert.equal(offline.instance, firstPresence.instance);
  assert.equal(offline.authorization, firstPresence.authorization);
  assert.equal(offline.threadTs, null);
  console.log("Passed: top-level Slack presence survives reload, reports failures, and uses the same publishing user and profile ID on disconnect.");
} finally {
  await context?.close();
  server.close();
  await rm(fixtureDir, { recursive: true, force: true });
}

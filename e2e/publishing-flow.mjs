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

const keyPath = join(fixtureDir, "key.pem");
const certPath = join(fixtureDir, "cert.pem");
execFileSync("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1", "-subj", "/CN=x.com",
  "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
const cert = await readFile(certPath);
const publicKey = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
const certPin = createHash("sha256").update(publicKey).digest("base64");
const targetId = "1963000000000000000";
const legacyParentId = "1963000000000000002";
const sender = "USENDER";
const publisher = "UPUBLISHER";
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
  visited.push(url.pathname);
  if (url.pathname === "/still-loading.png") {
    const timer = setTimeout(() => response.end(), 22000);
    response.once("close", () => clearTimeout(timer));
    return;
  }
  if (url.pathname === "/clicked") {
    const text = url.searchParams.get("text");
    clicks.push(text);
    clickTimes.set(text, Date.now());
    published.unshift({ id: String(1964000000000000020n + BigInt(clicks.length)), text,
      target: url.searchParams.get("target"), date: new Date().toISOString() });
    response.end("recorded");
    return;
  }
  response.setHeader("Content-Type", "text/html; charset=UTF-8");
  const heading = '<a href="/author" data-testid="AppTabBar_Profile_Link">Profile</a>';
  if (url.pathname === "/author" || url.pathname === "/author/with_replies") {
    return response.end(heading + published.filter((item) => Boolean(item.target) === url.pathname.endsWith("with_replies"))
      .filter((item) => !["Legacy reply fixture", "Self thread continuation fixture", "Self thread final fixture", exactText].includes(item.text))
      .map((item) => article(item)).join(""));
  }
  const item = [legacyParent, ...published].find((item) => url.pathname === `/author/status/${item.id}`);
  if (item) {
    const ownParent = [legacyParent, ...published].find((parent) => parent.id === item.target);
    const otherParent = { id: item.text.startsWith("Wrong published") ? "1963000000000000001" : item.target,
      text: "Parent fixture", date: "2025-11-21T00:00:00Z" };
    const parent = item.target ? article(ownParent ?? otherParent, ownParent ? "author" : "target") : "";
    const children = published.filter((reply) => reply.target === item.id && reply.id !== exactId).map((reply) => article(reply)).join("");
    const conversation = `<section aria-label="Timeline: Conversation">${parent}${article(item)}${children}</section>`;
    if (item === legacyParent || ownParent || item.text.startsWith("Self thread")) {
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
  response.end(`<!doctype html><a data-testid="AppTabBar_Profile_Link">Profile</a>
    <div role="dialog"><div data-testid="tweetTextarea_0" contenteditable="true" style="white-space:pre-wrap"></div>
    <button data-testid="tweetButton"></button></div><script>
    const url = new URL(location.href);
    const text = url.searchParams.get('text');
    const target = url.searchParams.get('in_reply_to');
    document.querySelector('a').href = text.startsWith('Wrong account') ? '/other_account' : '/author';
    document.querySelector('[contenteditable]').textContent = text + ' ';
    document.querySelector('button').textContent = target ? 'Reply' : 'Post';
    document.querySelector('button').onclick = () => fetch('/clicked?' + new URLSearchParams({text,target:target??''}));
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
  await context.route("https://slack.com/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = url.pathname.slice(5);
    const params = req.method() === "GET" ? url.searchParams : new URLSearchParams(req.postData());
    const msg = messages.find((entry) => entry.ts === (params.get("timestamp") ?? params.get("ts") ?? params.get("thread_ts")));
    let result = { ok: true };
    if (method === "conversations.history") result.messages = [...messages].reverse();
    else if (method === "reactions.get") result.message = msg;
    else if (method === "conversations.replies") {
      result.messages = [msg, ...slackReceipts.filter((entry) => entry.thread_ts === msg.ts)];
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
      if (msg.ts === "1763630000.000026") return route.fulfill({ json: { ok: false, error: "ratelimited" } });
      slackReceipts.push({ thread_ts: msg.ts, user: publisher, recordedAt: Date.now(),
        ts: `1763630010.${String(slackReceipts.length).padStart(6, "0")}`, text: params.get("text") });
    } else throw new Error(`Unexpected Slack method ${method}`);
    await route.fulfill({ json: result });
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const panel = context.pages()[0];
  await panel.goto(`chrome-extension://${new URL(worker.url()).hostname}/panel.html`);
  await panel.evaluate(async ({ sender, receipts, publisher, legacyParentId, exactText }) => {
    const clientId = "123456.123456";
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
  }, { sender, receipts, publisher, legacyParentId, exactText });
  await panel.reload();
  await panel.getByText("Connected to Test Workspace").waitFor();
  const draft = (text) => panel.getByRole("button", { name: new RegExp(text) });
  async function clickAndOpen(label, expectedText, result, expectedId = null) {
    const [tab] = await Promise.all([
      context.waitForEvent("page"), panel.getByRole("button", { name: label, exact: true }).click(),
    ]);
    await tab.waitForURL((url) => url.origin === "https://x.com" && url.pathname === "/intent/post", {
      waitUntil: "commit",
    }).catch((error) => {
      console.error("Opened tab URL:", tab.url(), "X requests:", compose.length);
      throw error;
    });
    await panel.getByText(result, { exact: false }).waitFor({ timeout: 65000 }).catch(async (error) => {
      console.error('Panel notice and error:', await panel.locator('#notice, #error').allTextContents());
      console.error(await tab.evaluate(() => {const b=document.querySelector('button'); const r=b.getBoundingClientRect(); return {text:document.querySelector('[contenteditable]').innerText, label:b.innerText, visible:b.checkVisibility(),hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML,profile:document.querySelector('a').href};}));
      console.error('Captured clicks:', clicks);
      throw error;
    });
    const url = new URL(tab.url());
    assert.equal(url.searchParams.get("text"), expectedText);
    assert.equal(url.searchParams.get("in_reply_to"), expectedId);
    await tab.close();
  }
  await panel.getByRole("button", { name: "Load queue" }).click();
  await draft("Original draft fixture").click();
  await clickAndOpen("Claim and publish on X", "Original draft fixture 🏒\nSecond line", "Publication recorded in the original Slack thread.");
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
  await clickAndOpen("Claim and publish on X", "Wrong published parent fixture", "the reply page did not confirm the exact parent", targetId);
  assert.equal(compose.length, 6);
  assert.deepEqual(reacted, [original.ts, reply.ts, selfThread.ts, wrongTarget.ts]);
  assert.deepEqual(clicks, ["Original draft fixture 🏒\nSecond line", "Reply draft fixture", "Self thread root fixture",
    "Self thread continuation fixture", "Self thread final fixture", "Wrong published parent fixture"]);
  assert.deepEqual(slackReceipts.map((entry) => entry.thread_ts), [original.ts, reply.ts, legacy.ts,
    selfThread.ts, selfThread.ts, selfThread.ts, manual.ts]);
  await panel.reload();
  await panel.getByRole("button", { name: "Load queue" }).click();
  await draft("Wrong published parent fixture").waitFor();
  for (const completed of ["Original draft fixture", "Reply draft fixture", "Self thread root fixture"]) {
    assert.equal(await draft(completed).count(), 0);
  }
  console.log("Passed: one original post, one third-party reply, and a three-post thread with verified Slack receipts and no requeue after reload.");
  console.log("Passed: one claim for duplicate copies, recovery without a new click, and no receipt for a mismatched parent.");

  const scheduledFor = Date.now() + 15000;
  const batchPost = makeMessage("batch-post", "1763630000.000020", "Batch post fixture");
  const batchReply = makeMessage("batch-reply", "1763630000.000021", "Batch reply fixture", {
    ...replyFields, not_before: new Date(scheduledFor).toISOString(), wait_after_previous_minutes: 0.05,
  });
  const batchThread = makeMessage("batch-thread", "1763630000.000022", undefined, {
    texts: ["Batch thread root fixture", "Batch thread continuation fixture"],
  });
  const alreadyOnX = makeMessage("match-x", "1763630000.000023", "Batch existing X fixture");
  const unselected = makeMessage("unselected", "1763630000.000024", "Unselected draft fixture");
  const future = makeMessage("future", "1763630000.000025", "Stop during wait fixture", {
    not_before: new Date(Date.now() + 3600000).toISOString(),
  });
  messages.push(batchPost, batchReply, batchThread, alreadyOnX, unselected, future);
  published.unshift({ id: "1964000000000000099", text: "Batch existing X fixture", target: "", date: new Date().toISOString() });
  const select = (text) => panel.getByRole("checkbox", { name: new RegExp(text) });
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await select("Batch existing X fixture").check();
  const clicksBeforeVerify = clicks.length;
  await panel.getByRole("button", { name: "Verify selected on X" }).click();
  await panel.getByText("X check complete · 1 jobs complete").waitFor({ timeout: 20000 });
  assert.equal(clicks.length, clicksBeforeVerify);
  assert.match(slackReceipts.find((receipt) => receipt.thread_ts === alreadyOnX.ts).text, /1964000000000000099/);

  await select("Batch reply fixture").check();
  await select("Batch thread root fixture").check();
  await select("Batch post fixture").check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await panel.getByText("Batch complete · 3 jobs complete").waitFor({ timeout: 120000 });
  assert.deepEqual(clicks.slice(clicksBeforeVerify), ["Batch post fixture", "Batch reply fixture",
    "Batch thread root fixture", "Batch thread continuation fixture"]);
  const firstReceipt = slackReceipts.find((receipt) => receipt.thread_ts === batchPost.ts);
  assert.ok(clickTimes.get("Batch reply fixture") >= Math.max(scheduledFor, firstReceipt.recordedAt + 3000));
  assert.ok(slackReceipts.some((receipt) => receipt.thread_ts === batchReply.ts));
  const threadReceipts = slackReceipts.filter((receipt) => receipt.thread_ts === batchThread.ts);
  assert.equal(threadReceipts.length, 2);
  assert.match(threadReceipts[0].text, /^Publishing Queue segment 1\/2/);
  assert.match(threadReceipts[1].text, /^Published on X.*1964000000000000029.*1964000000000000030/s);
  assert.equal(compose.at(-1).searchParams.get("in_reply_to"), "1964000000000000029");
  assert.equal(await select("Batch reply fixture").count(), 0);
  assert.equal(await select("Unselected draft fixture").isChecked(), false);

  await select("Stop during wait fixture").check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await panel.getByText(/1 of 1 · Waiting/).waitFor();
  await panel.getByRole("button", { name: "Stop batch" }).click();
  await panel.getByText("Batch stopped · 0 jobs complete").waitFor();
  assert.equal(clickTimes.has("Stop during wait fixture"), false);
  await select("Stop during wait fixture").uncheck();
  await select("Claimed on another device fixture").check();
  await select("Unselected draft fixture").check();
  await panel.getByRole("button", { name: "Publish selected" }).click();
  await panel.getByText("This draft is held by another device.", { exact: false }).waitFor();
  assert.equal(clickTimes.has("Unselected draft fixture"), false);
  console.log("Passed: selected-only publishing, queue order, both Slack wait fields, verified X recovery, and stopping a scheduled batch before it publishes.");

  const receiptBlocked = makeMessage("blocked-receipt", "1763630000.000026", "X found and Slack receipt blocked fixture");
  messages.push(receiptBlocked);
  const blockedLink = "https://x.com/author/status/1964000000000000098";
  published.unshift({ id: blockedLink.split("/").at(-1), text: "X found and Slack receipt blocked fixture", target: "", date: new Date().toISOString() });
  await panel.getByRole("button", { name: "Refresh queue" }).click();
  await select("Claimed on another device fixture").uncheck();
  await panel.getByRole("button", { name: "Verify selected on X" }).click();
  await panel.getByText("X check complete · 0 jobs complete").waitFor({ timeout: 15000 });
  assert.match(await draft("Unselected draft fixture").innerText(), /Slack · Ready.*No match on X/s);
  const age = draft("Unselected draft fixture").locator("time");
  assert.match(await age.innerText(), /^Queued \d+[dhm] ago$/);
  assert.equal(await age.getAttribute("datetime"), new Date(Number(unselected.ts) * 1000).toISOString());
  await select("Unselected draft fixture").uncheck();
  await select("X found and Slack receipt blocked fixture").check();
  const attemptsBeforeReceiptCheck = clicks.length;
  await panel.getByRole("button", { name: "Verify selected on X" }).click();
  await panel.getByRole("alert").waitFor({ timeout: 20000 });
  assert.match(await draft("X found and Slack receipt blocked fixture").innerText(), /Slack · Receipt unconfirmed.*Verified on X/s);
  assert.equal(await panel.locator("#published-link").inputValue(), blockedLink);
  assert.equal(await panel.getByRole("button", { name: "Publish on X", exact: true }).isVisible(), false);
  assert.equal(clicks.length, attemptsBeforeReceiptCheck);
  assert.equal(slackReceipts.some((receipt) => receipt.thread_ts === receiptBlocked.ts), false);
  await panel.reload();
  await panel.getByRole("button", { name: "Load queue" }).click();
  await draft("X found and Slack receipt blocked fixture").click();
  await panel.getByRole("button", { name: "Check Slack thread" }).click();
  await panel.getByText("Slack · Receipt unconfirmed", { exact: true }).waitFor();
  assert.equal(await panel.getByRole("link", { name: "View published post" }).getAttribute("href"), blockedLink);
  assert.equal(await panel.getByRole("button", { name: "Publish on X", exact: true }).isVisible(), false);
  console.log("Passed: queue age and independent X evidence when Slack writeback is unconfirmed.");
} finally {
  await context?.close();
  server.close();
  await rm(fixtureDir, { recursive: true, force: true });
}

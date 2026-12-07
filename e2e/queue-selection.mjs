import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const profile = await mkdtemp(join(tmpdir(), "queuestamp-queue-selection-"));
const extension = fileURLToPath(new URL("../extension/", import.meta.url));
const clientId = "123456.123456";
const channel = "C0123456789";
const publisher = "UPUBLISHER";
const sender = "USENDER";
const message = {
  ts: "1763630000.000001", user: sender, reply_count: 1,
  text: JSON.stringify({ type: "monitor_command", command: "x-persona-enqueue", args: {
    id: "selection", kind: "post", approved_at: "2025-11-20T08:00:00Z", text: "Queue selection fixture",
  } }),
};
const methods = [];
let checkBlocked = true;
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  context.setDefaultTimeout(7000);
  await context.route("https://slack.com/api/**", async (route) => {
    const method = new URL(route.request().url()).pathname.split("/").at(-1);
    methods.push(method);
    switch (method) {
      case "conversations.history":
        return route.fulfill({ json: { ok: true, messages: [message] } });
      case "conversations.replies":
        return route.fulfill({ json: checkBlocked
          ? { ok: false, error: "ratelimited" } : { ok: true, messages: [message] } });
      case "reactions.get":
        return route.fulfill({ json: { ok: true, message } });
      case "chat.postMessage":
        assert.match(new URLSearchParams(route.request().postData()).get("text"), /^QueueStamp is (online|offline)/);
        return route.fulfill({ json: { ok: true } });
      default:
        throw new Error(`Unexpected Slack request ${method}`);
    }
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/panel.html`);
  await panel.evaluate(async ({ clientId, channel, publisher, sender }) => {
    await chrome.storage.local.set({
      settings: { clientId, channel, publisher, account: "author", senders: [sender] },
      session: { clientId, userId: publisher, teamId: "T0123456789", teamName: "Test Workspace", token: "test-token" },
    });
  }, { clientId, channel, publisher, sender });
  await panel.reload();

  const choice = panel.getByRole("checkbox", { name: "Select original post Queue selection fixture" });
  const count = panel.locator("#batch-count");
  const publish = panel.locator("#batch-publish");
  await panel.getByText("Slack · Check incomplete").waitFor();
  assert.equal(await choice.isEnabled(), true, "An incomplete check should allow selecting the draft");
  await choice.check();
  assert.equal(await count.textContent(), "1 selected");
  assert.equal(await publish.isDisabled(), true);
  assert.equal(await panel.locator("#batch-verify").isDisabled(), true);
  assert.equal(await panel.locator("#batch-cancel").isDisabled(), true);

  await panel.getByRole("button", { name: /Queue selection fixture/ }).click();
  await panel.getByText("Slack is rate limiting requests.", { exact: false }).waitFor();
  checkBlocked = false;
  await panel.getByRole("button", { name: "Check Slack thread", exact: true }).click();
  await panel.locator("#draft-state").getByText("Slack · Ready", { exact: true }).waitFor();
  assert.equal(await choice.isChecked(), true);
  assert.equal(await publish.isEnabled(), true);
  assert.equal(methods.includes("reactions.add"), false);
  console.log("Queue selection passed with a rate-limited thread, then enabled batch actions after Slack recheck.");
} finally {
  await context?.close();
  await rm(profile, { recursive: true, force: true });
}

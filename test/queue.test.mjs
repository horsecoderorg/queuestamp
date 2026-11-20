import { test } from "node:test";
import assert from "node:assert/strict";
import { claimDraft, inspectGroup, loadQueue, previewGroup, releaseAfterVerification, saveLink } from "../extension/queue.mjs";

const settings = {
  channel: "CQUEUE0001", account: "author", publisher: "UPUBLISHER",
  senders: ["USENDER"], receiptSenders: ["UMONITORD"],
};
const first = "1760000000.000001";
const copy = "1760000000.000002";
const link1 = "https://x.com/author/status/1964000000000000000";
const link2 = "https://x.com/author/status/1964000000000000001";
const target = "https://x.com/target/status/1963000000000000000";

const command = (ts, id, args = {}, user = "USENDER") => ({
  user, ts, text: "```json\n" + JSON.stringify({
    type: "monitor_command", command: "x-persona-enqueue", actor: "Horse Coder",
    args: { id, kind: "post", approved_at: "2025-10-09T10:00:00Z", text: "Approved draft.", ...args },
  }) + "\n```\n*Sent using* <@UCONNECTOR|Cursor>",
});

function harness(messages, comments = {}, rejects = {}) {
  const state = new Map(messages.map((message) => [message.ts, message]));
  const sent = [];
  const api = async (method, params) => {
    const message = state.get(params.timestamp);
    if (method === "conversations.history") return { messages: [...state.values()].reverse() };
    if (method === "reactions.get") return { message: structuredClone(message) };
    if (method === "conversations.replies") return { messages: [state.get(params.ts), ...(comments[params.ts] ?? [])] };
    if (method === "reactions.add") {
      message.reactions ??= [];
      if (message.reactions.some((reaction) => reaction.name === params.name)) {
        throw Object.assign(new Error("Already reacted"), { code: "already_reacted" });
      }
      message.reactions.push({ name: params.name, count: 1, users: [settings.publisher] });
      return {};
    }
    if (method === "reactions.remove") {
      message.reactions = message.reactions.filter((reaction) => reaction.name !== params.name);
      return {};
    }
    if (method === "chat.postMessage") {
      sent.push(params);
      if (rejects[params.thread_ts]) throw Object.assign(new Error("Slack request failed"), { code: rejects[params.thread_ts] });
      comments[params.thread_ts] ??= [];
      comments[params.thread_ts].push({
        user: settings.publisher, ts: `1760000100.${String(sent.length).padStart(6, "0")}`, text: params.text,
      });
      return { ok: true };
    }
    throw new Error("Unexpected method " + method);
  };
  return { api, sent, comments, state };
}

test("a Slack reaction grants one claim on the oldest copy across devices", async () => {
  const { api } = harness([
    command(first, "same"), command(copy, "same"),
    command("1760000000.000003", "unknown", {}, "USOMEONE"),
    command("1760000000.000004", "future", { not_before: "2090-01-01T00:00:00Z" }),
  ]);
  const groups = await loadQueue(api, settings);
  assert.equal(groups.length, 1);
  assert.equal(groups[0][0].draft.ts, first);
  assert.equal(previewGroup(groups[0], settings).state, "unchecked");
  const racers = await Promise.allSettled([claimDraft(api, settings, groups[0]), claimDraft(api, settings, groups[0])]);
  assert.equal(racers.filter((r) => r.status === "fulfilled" && r.value.openedHere).length, 1);
  assert.equal((await inspectGroup(api, settings, groups[0])).state, "claimed");
});

test("checks repost threads for an old published receipt", async () => {
  const { api } = harness([command(first, "same"), command(copy, "same")], {
    [copy]: [{ ts: "1760000200.000001", user: "UMONITORD", text: "posted <" + link1 + "> (verified later)" }],
  });
  const [group] = await loadQueue(api, settings);
  const view = await claimDraft(api, settings, group);
  assert.equal(view.state, "posted");
  assert.equal(view.publishedUrl, link1);
});

test("waits on uncertain old attempts and allows an explicit verified release", async () => {
  const { api } = harness([command(first, "uncertain")], { [first]: [
    { ts: "1760000200.000001", user: "UMONITORD", text: "queued position 2" },
    { ts: "1760000200.000002", user: "UMONITORD", text: "unconfirmed interrupted_attempt; verification pending" },
  ] });
  const [group] = await loadQueue(api, settings);
  assert.equal((await claimDraft(api, settings, group)).state, "review");
  assert.equal((await releaseAfterVerification(api, settings, group)).state, "ready");
  assert.equal((await claimDraft(api, settings, group)).state, "claimed");
});

test("saves a thread across devices and writes one completion receipt", async () => {
  const { api, sent } = harness([command(first, "thread", { texts: ["One", "Two"] })]);
  const [group] = await loadQueue(api, settings);
  const started = await claimDraft(api, settings, group);
  const one = await saveLink(api, settings, group, started, link1);
  assert.equal(one.step, 1);
  assert.equal(one.text, "Two");
  assert.equal(one.target.url, link1);
  const elsewhere = await inspectGroup(api, settings, group);
  assert.equal(elsewhere.step, 1);
  const complete = await saveLink(api, settings, group, elsewhere, link2);
  assert.equal(complete.state, "posted");
  assert.equal(complete.publishedUrl, link1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].thread_ts, first);
  assert.match(sent[1].text, /^Published on X/);
  assert.ok(sent[1].text.includes(link1) && sent[1].text.includes(link2));
  assert.equal((await inspectGroup(api, settings, group)).state, "posted");
  assert.equal((await saveLink(api, settings, group, elsewhere, link2)).publishedUrl, link1);
  assert.equal(sent.length, 2);
});

test("keeps an uncertain receipt locked and checks the reply target", async () => {
  const { api, sent } = harness([command(first, "reply", {
    kind: "reply", post_url: `<${target}>`, target_author: "target",
    in_reply_to_post_id: "1963000000000000000", conversation_id: "1963000000000000000",
  })], {}, { [first]: "transport" });
  const [group] = await loadQueue(api, settings);
  const started = await claimDraft(api, settings, group);
  assert.equal(started.target.url, target);
  await assert.rejects(saveLink(api, settings, group, started, link1), /did not confirm/);
  await assert.rejects(saveLink(api, settings, group, started, link1), /already be pending/);
  assert.equal(sent.length, 1);
});

test("pauses claims when Slack still has unread history", async () => {
  await assert.rejects(loadQueue(async () => ({ messages: [], has_more: true }), settings), /could not be scanned completely/);
});

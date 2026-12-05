import { test } from "node:test";
import assert from "node:assert/strict";
import { draftAvailableAt, earliestBatchTime, minimumBatchSpacingMs, waitUntil } from "../extension/x-publishing/batch.mjs";
import { readMonitordDraft } from "../extension/x-publishing/monitord-command.mjs";
import { activeQueue, cancelDraft, claimDraft, inspectGroup, loadQueue, previewGroup, queueStates, releaseAfterVerification, saveLink, saveParentReview, xDestination } from "../extension/x-publishing/queue.mjs";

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
    type: "monitor_command", command: "x-persona-enqueue", actor: "Example Publisher",
    args: { id, kind: "post", approved_at: "2025-10-09T10:00:00Z", text: "Approved draft.", ...args },
  }) + "\n```\n*Sent using* <@UCONNECTOR|Example Connector>",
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
    command("1760000000.000005", "different-id"),
    command("1760000000.000003", "unknown", {}, "USOMEONE"),
    command("1760000000.000004", "future", { not_before: "2090-01-01T00:00:00Z" }),
  ]);
  const groups = await loadQueue(api, settings);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].length, 3);
  assert.equal(groups[0][0].draft.ts, first);
  assert.equal(previewGroup(groups[0], settings).state, "unchecked");
  const racers = await Promise.allSettled([claimDraft(api, settings, groups[0]), claimDraft(api, settings, groups[0])]);
  assert.equal(racers.filter((r) => r.status === "fulfilled" && r.value.openedHere).length, 1);
  assert.equal((await inspectGroup(api, settings, groups[0])).state, "claimed");
});

test("checks repost threads for an old published receipt", async () => {
  const { api } = harness([command(first, "original"), { ...command(copy, "requeued"), reply_count: 1 }], {
    [copy]: [{ ts: "1760000200.000001", user: "UMONITORD", text: "posted <" + link1 + "> (verified later)" }],
  });
  const [group] = await loadQueue(api, settings);
  const view = await claimDraft(api, settings, group);
  assert.equal(view.state, "posted");
  assert.equal(view.publishedUrl, link1);
  assert.deepEqual(await activeQueue(api, settings, [group]), []);
});

test("honors terminal receipts from other queue writers on any copy of an approval", async () => {
  const notes = { [copy]: [
    { ts: "1760000200.000001", user: "UCHANNELMEMBER", text: `Canceled in Publishing Queue · ${first}` },
    {
      ts: "1760000200.000002", user: "UCHANNELMEMBER",
      text: `Published on X · ${copy}\nhttps://x.com/another/status/1964000000000000002`,
    },
  ] };
  const { api, sent } = harness([command(first, "original"), { ...command(copy, "requeued"), reply_count: 1 }], notes);
  const groups = await loadQueue(api, settings);
  const [group] = groups;
  assert.equal((await queueStates(api, settings, groups)).get("original").state, "unchecked");

  notes[copy].push({
    ts: "1760000200.000003", user: "UCHANNELMEMBER",
    text: `Canceled in Publishing Queue · ${copy}\nCanceled queue item requeued.\nReason: Closed in Slack.`,
  });
  const canceled = (await queueStates(api, settings, groups)).get("original");
  assert.equal(canceled.state, "canceled");
  assert.equal(canceled.cancelReason, "Closed in Slack.");
  assert.equal((await claimDraft(api, settings, group)).state, "canceled");
  assert.deepEqual(await activeQueue(api, settings, groups), []);

  notes[copy].push({
    ts: "1760000200.000004", user: "UINTEGRATION", bot_id: "BQUEUEAPP",
    text: `Published on X · ${copy}\n<${link1}|Published post>`,
  });
  assert.equal((await queueStates(api, settings, groups)).get("original").state, "posted");
  assert.equal((await claimDraft(api, settings, group)).publishedUrl, link1);
  assert.deepEqual(sent, []);
});

test("separates identical reply text with another target, approval, or schedule", async () => {
  const reply = {
    kind: "reply", post_url: target, target_author: "target",
    in_reply_to_post_id: "1963000000000000000", conversation_id: "1963000000000000000",
  };
  const { api } = harness([
    command(first, "original", reply), command(copy, "requeued", reply),
    command("1760000000.000003", "another-target", {
      ...reply, post_url: "https://x.com/target/status/1963000000000000001", in_reply_to_post_id: "1963000000000000001",
    }),
    command("1760000000.000004", "approved-again", { ...reply, approved_at: "2025-10-09T10:01:00Z" }),
    command("1760000000.000005", "rescheduled", { ...reply, not_before: "2025-10-10T12:00:00Z" }),
  ]);
  const groups = await loadQueue(api, settings);
  assert.deepEqual(groups.map((group) => group.map(({ draft }) => draft.id)), [
    ["original", "requeued"], ["another-target"], ["approved-again"], ["rescheduled"],
  ]);
});

test("continues an older claim and partial thread on a copy with a different queue ID", async () => {
  const drafts = { texts: ["First segment", "Second segment"] };
  const { api, sent } = harness([command(first, "original", drafts), command(copy, "requeued", drafts)]);
  const [group] = await loadQueue(api, settings);
  const oldGroup = group.filter(({ draft }) => draft.id === "requeued");
  const oldClaim = await claimDraft(api, settings, oldGroup);
  await saveLink(api, settings, oldGroup, oldClaim, link1);

  const combined = await claimDraft(api, settings, group);
  assert.equal(combined.state, "claimed");
  assert.equal(combined.openedHere, undefined);
  assert.equal(combined.id, "original");
  assert.equal(combined.sourceId, "requeued");
  assert.equal(combined.ts, copy);
  assert.equal(combined.step, 1);
  const complete = await saveLink(api, settings, group, combined, link2);
  assert.equal(complete.state, "posted");
  assert.equal(sent[1].thread_ts, copy);
  assert.deepEqual(await activeQueue(api, settings, await loadQueue(api, settings)), []);
});

test("holds the merged draft for review when an older extension claimed multiple copies", async () => {
  const { api } = harness([command(first, "original"), command(copy, "requeued")]);
  const [group] = await loadQueue(api, settings);
  for (const source of group) await claimDraft(api, settings, [source]);
  const combined = await claimDraft(api, settings, group);
  assert.equal(combined.state, "review");
  assert.equal(combined.duplicateClaim, true);
  await assert.rejects(releaseAfterVerification(api, settings, group), /Resolve the duplicate claims/);
});

test("a confirmed Slack receipt hides the reply after refresh even if its completion reaction failed", async () => {
  const reply = command(first, "reply", {
    kind: "reply", post_url: target, target_author: "target",
    in_reply_to_post_id: "1963000000000000000", conversation_id: "1963000000000000000",
  });
  const { api: slack, sent } = harness([reply, command(copy, "untouched")]);
  const threadReads = [];
  const api = async (method, params) => {
    if (method === "reactions.add" && params.name === "rocket") throw new Error("completion reaction failed");
    if (method === "conversations.replies") threadReads.push(params.ts);
    return slack(method, params);
  };
  const [group] = await loadQueue(api, settings);
  const claim = await claimDraft(api, settings, group);
  assert.equal((await saveLink(api, settings, group, claim, link1)).state, "posted");
  assert.equal(sent.length, 1);
  threadReads.length = 0;

  const refreshed = await loadQueue(api, settings);
  assert.equal(previewGroup(refreshed[0], settings).state, "claimed");
  const remaining = await activeQueue(api, settings, refreshed);
  assert.deepEqual(remaining.map(([{ draft }]) => draft.id), ["untouched"]);
  assert.deepEqual(threadReads, [first]);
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
  assert.deepEqual(await activeQueue(api, settings, [group]), [group]);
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

test("a thread held for review completes only after all segment receipts", async () => {
  const { api, sent } = harness([command(first, "review-thread", { texts: ["One", "Two", "Three"] })], {
    [first]: [{ ts: "1760000200.000001", user: "UMONITORD", text: "unconfirmed interrupted_attempt" }],
  });
  const [group] = await loadQueue(api, settings);
  const initial = await inspectGroup(api, settings, group);
  assert.equal(initial.state, "review");
  const one = await saveLink(api, settings, group, initial, link1);
  assert.equal(one.state, "review");
  assert.match(sent[0].text, /^Publishing Queue segment 1\/3/);
  assert.deepEqual(await activeQueue(api, settings, [group]), [group]);
  const two = await saveLink(api, settings, group, one, link2);
  assert.equal(two.state, "review");
  assert.match(sent[1].text, /^Publishing Queue segment 2\/3/);
  const complete = await saveLink(api, settings, group, two, "https://x.com/author/status/1964000000000000002");
  assert.equal(complete.state, "posted");
  assert.match(sent[2].text, /^Published on X/);
});

test("a reply-parent review holds all copies and records one actionable note", async () => {
  const reply = { kind: "reply", post_url: target, target_author: "target",
    in_reply_to_post_id: "1963000000000000000", conversation_id: "1963000000000000000" };
  const { api, sent } = harness([command(first, "review-original", reply), command(copy, "review-copy", reply)]);
  const [group] = await loadQueue(api, settings);
  const before = await inspectGroup(api, settings, group);
  assert.equal(before.state, "ready");
  await Promise.allSettled([saveParentReview(api, settings, group, before, link1), saveParentReview(api, settings, group, before, link1)]);
  const hold = await saveParentReview(api, settings, group, before, link1);
  assert.equal(hold.state, "review");
  assert.equal(hold.parentReview.candidate, link1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].thread_ts, first);
  assert.match(sent[0].text, /^unconfirmed reply_parent_unconfirmed.*\n.*\nNeeds review\./);
  assert.match(sent[0].text, /Hold queue item review-original\. Do not retry this draft or queue a copy\./);
  const listed = (await queueStates(api, settings, await loadQueue(api, settings))).get(hold.id);
  assert.equal(listed.state, "review");
  assert.equal(listed.parentReview.candidate, link1);
  assert.equal((await claimDraft(api, settings, group)).openedHere, undefined);
  await assert.rejects(releaseAfterVerification(api, settings, group), /Resolve the reply-parent review/);
  assert.equal((await saveLink(api, settings, group, hold, link2)).state, "posted");
});

test("cancels the canonical draft and its copies once, and excludes them from later claims", async () => {
  const { api, sent } = harness([command(first, "cancel-original"), command(copy, "cancel-copy")]);
  const [group] = await loadQueue(api, settings);
  const before = await inspectGroup(api, settings, group);
  const claimed = [];
  const remember = async (view) => claimed.push(view.ts);
  const attempts = await Promise.allSettled([
    cancelDraft(api, settings, group, before, remember),
    cancelDraft(api, settings, group, before, remember),
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
  assert.equal((await cancelDraft(api, settings, group, before, remember)).state, "canceled");
  assert.deepEqual(claimed, [first]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].thread_ts, first);
  assert.match(sent[0].text, /^Canceled in Publishing Queue · 1760000000\.000001/);
  const reloaded = await loadQueue(api, settings);
  assert.equal(reloaded[0].length, 2);
  assert.equal((await queueStates(api, settings, reloaded)).get(before.id).state, "canceled");
  assert.deepEqual(await activeQueue(api, settings, reloaded), []);
  assert.equal((await claimDraft(api, settings, reloaded[0])).state, "canceled");
  const canceled = await inspectGroup(api, settings, reloaded[0]);
  await assert.rejects(saveLink(api, settings, reloaded[0], canceled, link1), /latest Slack state/);
  const reconciled = await saveLink(api, settings, reloaded[0], canceled, link1, { reconcileCanceled: true });
  assert.equal(reconciled.state, "posted");
  assert.equal((await saveLink(api, settings, reloaded[0], canceled, link1, { reconcileCanceled: true })).state, "posted");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].thread_ts, first);
  assert.deepEqual(await activeQueue(api, settings, await loadQueue(api, settings)), []);
});

test("only the active claim owner can cancel a partial thread, preserving saved links", async () => {
  const { api, sent } = harness([command(first, "cancel-partial", { texts: ["One", "Two"] })]);
  const [group] = await loadQueue(api, settings);
  const root = await claimDraft(api, settings, group);
  await saveLink(api, settings, group, root, link1);
  const before = await inspectGroup(api, settings, group);
  const remember = () => assert.fail("The Slack claim already exists");
  await assert.rejects(cancelDraft(api, settings, group, before, remember), /device that holds/);
  const canceled = await cancelDraft(api, settings, group, { ...before, openedHere: true }, remember);
  assert.equal(canceled.state, "canceled");
  assert.deepEqual(canceled.urls, [link1]);
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /^Publishing Queue segment 1\/2/);
  assert.match(sent[1].text, /remaining segments/);
});

test("recovery finds a committed review note after Slack loses its response", async () => {
  const { api: slack, sent } = harness([command(first, "pending-review", { kind: "reply", post_url: target,
    target_author: "target", in_reply_to_post_id: "1963000000000000000", conversation_id: "1963000000000000000" })]);
  const api = async (method, params) => {
    const result = await slack(method, params);
    if (method === "chat.postMessage") throw Object.assign(new Error("Lost response"), { code: "transport" });
    return result;
  };
  const [group] = await loadQueue(api, settings);
  const before = await claimDraft(api, settings, group);
  await assert.rejects(saveParentReview(api, settings, group, before, link1), /Slack did not confirm/);
  const reviewed = await saveParentReview(api, settings, group, before, link1);
  assert.equal(reviewed.state, "review");
  assert.equal(reviewed.pending, true);
  assert.equal(sent.length, 1);
});

test("a review note on one thread segment clears after that segment receives a verified link", async () => {
  const { api } = harness([command(first, "segment-review", { texts: ["One", "Two", "Three"] })]);
  const [group] = await loadQueue(api, settings);
  const root = await claimDraft(api, settings, group);
  const afterRoot = await saveLink(api, settings, group, root, link1);
  const onHold = await saveParentReview(api, settings, group, afterRoot, link2);
  assert.equal(onHold.state, "review");
  await saveLink(api, settings, group, onHold, link2);
  const next = await inspectGroup(api, { ...settings, receiptSenders: [settings.publisher] }, group);
  assert.equal(next.step, 2);
  assert.equal(next.state, "claimed");
  assert.equal(next.parentReview, undefined);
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

test("loads other drafts when one Slack thread cannot be read completely", async () => {
  const broken = { ...command(first, "broken", { text: "First draft." }), reply_count: 500 };
  const ready = command(copy, "ready", { text: "Second draft." });
  const { api: slack } = harness([broken, ready]);
  const api = async (method, params) => method === "conversations.replies" && params.ts === first
    ? { messages: [broken], has_more: true }
    : slack(method, params);
  const groups = await loadQueue(api, settings);
  const states = await queueStates(api, settings, groups);
  assert.equal(states.get("broken").state, "slackUnread");
  assert.match(states.get("broken").checkIssue, /could not be checked completely/);
  assert.equal(states.get("ready").state, "unchecked");
  await assert.rejects(claimDraft(api, settings, groups[0]), /could not be checked completely/);
  assert.equal((await claimDraft(api, settings, groups[1])).openedHere, true);
});

test("stops requesting thread receipts when Slack rate limits the queue preview", async () => {
  const messages = [
    { ...command(first, "first-thread", { text: "First draft." }), reply_count: 1 },
    { ...command(copy, "second-thread", { text: "Second draft." }), reply_count: 1 },
    command("1760000000.000003", "no-thread", { text: "Third draft." }),
  ];
  const { api: slack } = harness(messages);
  let reads = 0;
  const api = async (method, params) => {
    if (method === "conversations.replies") {
      reads += 1;
      throw Object.assign(new Error("Retry in 60 seconds."), { code: "ratelimited" });
    }
    return slack(method, params);
  };
  const states = await queueStates(api, settings, await loadQueue(api, settings));
  assert.equal(reads, 1);
  assert.equal(states.get("first-thread").state, "slackUnread");
  assert.equal(states.get("second-thread").checkIssue, "Retry in 60 seconds.");
  assert.equal(states.get("no-thread").state, "unchecked");
});

test("keeps a trusted cancellation despite incomplete receipt pages and lets publication take precedence", async () => {
  const original = { ...command(first, "closed"), reply_count: 500 };
  const repost = { ...command(copy, "closed-copy"), reply_count: 1 };
  const notes = { [copy]: [{
    ts: "1760000200.000001", user: settings.publisher,
    text: `Canceled in Publishing Queue · ${copy}\nCanceled queue item closed-copy.\nReason: Closed by operator.`,
  }] };
  const { api: slack } = harness([original, repost], notes);
  const api = async (method, params) => {
    const result = await slack(method, params);
    return method === "conversations.replies" && params.ts === first ? { ...result, has_more: true } : result;
  };
  const groups = await loadQueue(api, settings);
  const [group] = groups;
  const states = await queueStates(api, settings, groups);
  assert.equal(states.get("closed").state, "canceled");
  assert.equal(states.get("closed").cancelReason, "Closed by operator.");
  await assert.rejects(() => claimDraft(api, settings, group), { code: "incomplete_thread" });

  notes[first] = [{ ts: "1760000200.000002", user: settings.publisher, text: `Published on X · ${first}\n${link1}` }];
  assert.equal((await queueStates(api, settings, groups)).get("closed").state, "posted");
});

test("batch eligibility honors the queued absolute and relative waits", async () => {
  const due = Date.now() + 60000;
  const { api } = harness([
    command(first, "paced", { not_before: new Date(due).toISOString(), wait_after_previous_minutes: 3 }),
    command(copy, "invalid-wait", { wait_after_previous_minutes: -1 }),
  ]);
  const groups = await loadQueue(api, settings, { includeScheduled: true });
  const draft = previewGroup(groups[0], settings);
  assert.equal(draft.state, "scheduled");
  assert.equal(earliestBatchTime(draft, 0), due);
  assert.equal(earliestBatchTime(draft, due - 30000), due + 150000);
  assert.equal((await claimDraft(api, settings, groups[0])).state, "scheduled");
  const invalid = previewGroup(groups[1], settings);
  assert.equal(invalid.state, "invalidTiming");
  assert.throws(() => earliestBatchTime(invalid, 0), /invalid wait time/);
  assert.equal((await claimDraft(api, settings, groups[1])).state, "invalidTiming");
  assert.equal(await waitUntil(due, AbortSignal.abort(), () => assert.fail("already stopped")), false);
});

test("publishing early skips the schedule but keeps approval, relative waits, and expiry", async () => {
  const now = Date.now();
  const approval = new Date(now - 1000).toISOString();
  const due = new Date(now + 60000).toISOString();
  const { api } = harness([
    command(first, "approved", { approved_at: approval, not_before: due, wait_after_previous_minutes: 3 }),
    command(copy, "future-approval", { approved_at: new Date(now + 30000).toISOString(), not_before: due }),
    command("1760000000.000003", "expired-early", {
      kind: "reply", mode: "auto", approved_at: approval, not_before: due, post_url: target,
      in_reply_to_post_id: "1963000000000000000", conversation_id: "1963000000000000000",
      target_author: "target", target_created_at: new Date(now - 91 * 60000).toISOString(),
    }),
  ]);
  const [approved, futureApproval, expired] = await loadQueue(api, settings, { includeScheduled: true });
  const preview = previewGroup(approved, settings);
  const options = { publishEarly: true };
  assert.equal((await claimDraft(api, settings, approved)).state, "scheduled");
  assert.equal(draftAvailableAt(preview, options), Date.parse(approval));
  assert.equal(earliestBatchTime({ ...preview, availableAt: draftAvailableAt(preview, options) }, now), now + 180000);
  assert.equal((await claimDraft(api, settings, approved, options)).state, "claimed");
  assert.equal((await claimDraft(api, settings, futureApproval, options)).state, "scheduled");
  assert.equal((await claimDraft(api, settings, expired, options)).state, "expired");
});

test("presence announcements remain outside the draft queue", async () => {
  const timestamp = "2026-11-24T09:00:00-08:00";
  const events = [
    { event: "queue-online", started_at: timestamp, version: "1.15.13", pending_count: 0 },
    { event: "queue-offline", at: timestamp, reason: "stopped" },
  ];
  const reports = events.map((event, index) => {
    const envelope = JSON.stringify({ type: "queue_event", instance: "test-profile", ...event });
    return { ts: [first, copy][index], user: settings.publisher,
      text: `QueueStamp is ${index === 0 ? "online" : "offline"}\n\`\`\`\n${envelope}\n\`\`\``,
      reactions: [{ name: "white_check_mark", count: 1, users: [settings.publisher] }] };
  });
  for (const report of reports) {
    assert.equal(readMonitordDraft(report, Infinity), null);
    assert.equal(readMonitordDraft({ ...report, text: report.text.split("\n")[2] }, Infinity), null);
  }
  const { api } = harness(reports);
  assert.deepEqual(await loadQueue(api, { ...settings, senders: [settings.publisher] }, { includeScheduled: true }), []);
});

test("a backlog of due drafts with zero Slack waits gets two minutes between submissions", () => {
  assert.equal(minimumBatchSpacingMs, 120000);
  const now = Date.now();
  const draft = { availableAt: now - 60000, waitMs: 0 };
  const times = [];
  let previous = now;
  for (let index = 0; index < 28; index += 1) {
    previous = earliestBatchTime(draft, previous);
    times.push(previous);
  }
  assert.equal(times[0], now + 120000);
  assert.equal(times.at(-1), now + 28 * 120000);
  assert.equal(earliestBatchTime({ ...draft, availableAt: now + 240000 }, now), now + 240000);
  assert.equal(earliestBatchTime({ ...draft, waitMs: 180000 }, now), now + 180000);
});

test("passes draft text to the public X composer without changing it", () => {
  const text = "First line: 100% & more #🏒\nSecond line.";
  const url = new URL(xDestination({ text }));
  assert.equal(url.origin, "https://x.com");
  assert.equal(url.pathname, "/intent/tweet");
  assert.equal(url.searchParams.get("text"), text);
  assert.equal(url.searchParams.has("in_reply_to"), false);
});

test("accepts a quote enqueue and keeps the quoted target in the queue", async () => {
  const quoteId = "1963000000000000000";
  const quote = {
    kind: "quote", text: "Approved draft.", post_url: target, quote_post_id: quoteId,
    target_author: "Target", not_before: "2025-10-09T12:00:00Z", wait_after_previous_minutes: 15,
  };
  const reasons = [];
  const parsed = readMonitordDraft(command(first, "quote-1", quote), Infinity, (reason) => reasons.push(reason));
  assert.deepEqual(reasons, []);
  assert.equal(parsed.quoteOf, quoteId);
  assert.equal(parsed.target.url, target);
  assert.equal(parsed.target.handle, "target");
  assert.equal(parsed.texts.length, 1);
  assert.equal(parsed.waitMs, 15 * 60_000);
  assert.equal(parsed.conversationId, null);

  const plainTs = "1760000000.000004";
  const plainReply = {
    user: "UOTHER", ts: plainTs,
    text: `Reply to: ${target}\nApproved draft.`,
    reactions: [{ name: "white_check_mark", count: 1, users: [settings.publisher] }],
  };
  const scheduled = command("1760000000.000003", "quote-later", {
    ...quote, not_before: "2090-01-01T00:00:00Z",
  });
  const { api } = harness([
    command(first, "quote-1", quote), command(copy, "quote-copy", quote), plainReply, scheduled,
  ]);
  const groups = await loadQueue(api, settings, { includeScheduled: true });
  assert.deepEqual(groups.map((group) => group.map(({ draft }) => draft.id)), [
    ["quote-1", "quote-copy"], ["quote-later"], ["slack:" + plainTs],
  ]);
  const preview = previewGroup(groups[0], settings);
  assert.equal(preview.quoteOf, quoteId);
  assert.equal(preview.target.id, quoteId);
  const url = new URL(xDestination(preview));
  assert.equal(url.origin, "https://x.com");
  assert.equal(url.pathname, "/intent/tweet");
  assert.equal(url.searchParams.get("text"), "Approved draft.");
  assert.equal(url.searchParams.get("url"), target);
  assert.equal(url.searchParams.has("in_reply_to"), false);
  assert.equal(xDestination({ ...preview, quoteOf: "1963000000000000001" }), null);
});

test("rejects quote reply-fields, quote fields on post or reply, and unknown kinds", () => {
  const quoteId = "1963000000000000000";
  const quote = {
    kind: "quote", text: "Approved draft.", post_url: target, quote_post_id: quoteId, target_author: "target",
  };
  const cases = [
    [{ ...quote, in_reply_to_post_id: quoteId }, "fields"],
    [{ ...quote, conversation_id: quoteId }, "fields"],
    [{ ...quote, mode: "manual" }, "fields"],
    [{ ...quote, target_created_at: "2025-10-09T10:00:00Z" }, "fields"],
    [{ ...quote, quote_post_id: "1963000000000000001" }, "target"],
    [{ ...quote, post_url: "https://x.com/other/status/" + quoteId }, "target"],
    [{ kind: "post", quote_post_id: quoteId }, "fields"],
    [{
      kind: "reply", quote_post_id: quoteId, post_url: target, target_author: "target",
      in_reply_to_post_id: quoteId, conversation_id: quoteId,
    }, "fields"],
    [{ kind: "repost" }, "fields"],
    [{ ...quote, text: "a".repeat(281) }, "text"],
  ];
  for (const [args, reason] of cases) {
    const reasons = [];
    assert.equal(readMonitordDraft(command(first, "rejected", args), Infinity, (item) => reasons.push(item)), null);
    assert.deepEqual(reasons, [reason]);
  }
  const reply = readMonitordDraft(command(first, "reply", {
    kind: "reply", post_url: target, target_author: "target",
    in_reply_to_post_id: quoteId, conversation_id: quoteId,
  }), Infinity);
  assert.equal(reply.quoteOf, null);
  assert.equal(reply.target.id, quoteId);
  const post = readMonitordDraft(command(first, "post"), Infinity);
  assert.equal(post.quoteOf, null);
  assert.equal(post.target, null);
});

test("prefills the reply with a matching target and stops on an invalid target", () => {
  const text = "Exact approved reply.";
  const id = "1963000000000000000";
  const url = new URL(xDestination({ text, target: { id, url: target } }));
  assert.equal(url.searchParams.get("text"), text);
  assert.equal(url.searchParams.get("in_reply_to"), id);
  assert.equal(xDestination({ text, target: { id: "1963000000000000001", url: target } }), null);
  assert.equal(xDestination({ text, target: { id, url: "https://example.com/status/" + id } }), null);
  assert.equal(xDestination({ text: "" }), null);
});

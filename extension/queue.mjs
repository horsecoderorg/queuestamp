import { legacyReceipt, readMonitordDraft } from "./monitord-command.mjs";
import {
  approvedBy, hasReaction, holding, readDraft, receiptLink, receiptText, saved, saving,
  slackText, xLink,
} from "./publishing-queue.mjs";

const verified = "unlock";
const composeIntent = "https://x.com/intent/tweet";
const definitiveErrors = new Set([
  "invalid_auth", "token_expired", "token_revoked", "missing_scope", "channel_not_found", "not_in_channel",
  "restricted_action", "is_archived", "msg_too_long", "ratelimited", "no_permission",
]);

const owns = (message, name, userId) =>
  message.reactions?.some((reaction) => reaction.name === name && reaction.users?.includes(userId));
const actorAllowed = (message, ids) => ids.includes(message.user) || ids.includes(message.bot_id);
const isParent = (message) => !message.thread_ts || message.thread_ts === message.ts;

function asDraft(message, settings) {
  if (!isParent(message) || message.hidden) return null;
  if (actorAllowed(message, settings.senders)) {
    const draft = readMonitordDraft(message, Infinity);
    if (draft) return draft;
  }
  const draft = readDraft(message);
  if (!draft || !approvedBy(message, settings.publisher)) return null;
  return {
    ...draft, id: `slack:${draft.ts}`, texts: [draft.text], availableAt: 0,
    expiresAt: null, waitMs: 0, conversationId: null,
  };
}

function signature(draft) {
  return JSON.stringify([draft.texts, draft.target, draft.conversationId]);
}

function approvalKey(draft) {
  return JSON.stringify([draft.approvedAt, draft.availableAt, draft.expiresAt, draft.waitMs, signature(draft)]);
}

function groupRequeues(groups, includeScheduled) {
  const ordered = (left, right) => left.draft.ts.localeCompare(right.draft.ts);
  const now = Date.now();
  const byApproval = new Map();
  for (const group of groups) {
    group.sort(ordered);
    const { draft } = group[0];
    if (!includeScheduled && draft.availableAt > now) continue;
    const key = draft.approvedAt === undefined ? draft.id : approvalKey(draft);
    const copies = byApproval.get(key) ?? [];
    copies.push(...group);
    byApproval.set(key, copies);
  }
  return [...byApproval.values()].map((group) => group.sort(ordered))
    .sort(([left], [right]) => ordered(left, right));
}

export async function loadQueue(api, settings, { includeScheduled = false } = {}) {
  const groups = new Map();
  const seen = new Set();
  let cursor = "";
  let latest = "";
  for (let page = 0; page < 15; page += 1) {
    const result = await api("conversations.history", {
      channel: settings.channel, limit: 100, ...(cursor ? { cursor } : {}), ...(latest ? { latest } : {}),
    }, true);
    const messages = result.messages ?? [];
    for (const message of messages) {
      if (seen.has(message.ts)) continue;
      seen.add(message.ts);
      const draft = asDraft(message, settings);
      if (!draft) continue;
      const group = groups.get(draft.id) ?? [];
      group.push({ draft, message });
      groups.set(draft.id, group);
    }
    cursor = result.response_metadata?.next_cursor?.trim() ?? "";
    if (!cursor && result.has_more && messages.length) latest = messages.at(-1).ts;
    else if (!cursor && !result.has_more) return groupRequeues(groups.values(), includeScheduled);
    else if (!cursor) break;
  }
  throw new Error("Slack history could not be scanned completely. Claims are paused until the extension can check for reposted queue IDs.");
}

async function* thread(api, channel, ts) {
  let cursor = "";
  for (let page = 0; page < 6; page += 1) {
    const result = await api("conversations.replies", {
      channel, ts, limit: 100, ...(cursor ? { cursor } : {}),
    }, true);
    yield* result.messages ?? [];
    cursor = result.response_metadata?.next_cursor?.trim() ?? "";
    if (!cursor && !result.has_more) return;
    if (!cursor) break;
  }
  throw new Error("The Slack thread could not be checked completely. Review it in Slack before publishing.");
}

export function previewGroup(group, settings) {
  const [first] = group;
  const conflict = group.some(({ draft }) => signature(draft) !== signature(first.draft));
  return {
    id: first.draft.id,
    ts: first.draft.ts,
    approval: approvalKey(first.draft), availableAt: first.draft.availableAt, expiresAt: first.draft.expiresAt, waitMs: first.draft.waitMs,
    text: first.draft.texts[0],
    target: first.draft.target,
    total: first.draft.texts.length,
    state: group.some(({ message }) => owns(message, saved, settings.publisher)) ? "posted"
      : conflict ? "conflict"
      : group.some(({ message }) => hasReaction(message, holding)) ? "claimed"
      : first.draft.expiresAt !== null && first.draft.expiresAt < Date.now() ? "expired"
      : first.draft.waitMs === null ? "invalidTiming" : first.draft.availableAt > Date.now() ? "scheduled"
      : "unchecked",
  };
}

function matchingLink(value, account) {
  const link = xLink(value);
  return link?.handle.toLowerCase() === account.toLowerCase() ? link : null;
}

function publicationReceipt(comment, ts, settings, legacy) {
  return legacy?.publishedUrl ?? matchingLink(receiptLink(comment, ts, settings.publisher), settings.account)?.url;
}

export async function activeQueue(api, settings, groups) {
  const trustedReceipts = new Set(settings.receiptSenders);
  const active = [];
  for (const group of groups) {
    if (previewGroup(group, settings).state === "posted") continue;
    let published = false;
    for (const { draft, message } of group) {
      if (!message.reply_count && !message.latest_reply && message.thread_ts !== draft.ts &&
          !hasReaction(message, holding) && !hasReaction(message, saving) && !hasReaction(message, saved)) continue;
      for await (const comment of thread(api, settings.channel, draft.ts)) {
        if (comment.ts === draft.ts) continue;
        if (publicationReceipt(comment, draft.ts, settings, legacyReceipt(comment, trustedReceipts, settings.account))) {
          published = true;
          break;
        }
      }
      if (published) break;
    }
    if (!published) active.push(group);
  }
  return active;
}

function segmentPrefix(index, total, id) {
  return `Publishing Queue segment ${index}/${total} · ${id}`;
}

export async function inspectGroup(api, settings, group) {
  const [canonical] = group;
  const { draft } = canonical;
  const total = draft.texts.length;
  const segments = new Map();
  let conflict = false;
  let review = false;
  let published = null;
  const activity = [];
  let canonicalMessage;
  const trustedReceipts = new Set(settings.receiptSenders);

  for (const source of group) {
    const { message } = await api("reactions.get", { channel: settings.channel, timestamp: source.draft.ts, full: true }, true);
    if (!message || message.ts !== source.draft.ts) throw new Error("Slack did not return the expected source message.");
    const current = asDraft(message, settings);
    if (!current || signature(current) !== signature(draft) || current.id !== source.draft.id ||
        approvalKey(current) !== approvalKey(source.draft)) conflict = true;
    if (source === canonical) canonicalMessage = message;
    if (hasReaction(message, holding) || hasReaction(message, saving) || hasReaction(message, saved)) {
      activity.push({ source, message });
    }

    for await (const comment of thread(api, settings.channel, source.draft.ts)) {
      if (comment.ts === source.draft.ts) continue;
      const old = legacyReceipt(comment, trustedReceipts, settings.account);
      published = publicationReceipt(comment, source.draft.ts, settings, old) ?? published;
      if (old?.review) review = true;
      if (comment.user !== settings.publisher) continue;
      const [header, body] = slackText(comment.text ?? "").split("\n");
      for (let index = 1; index < total; index += 1) {
        if (header !== segmentPrefix(index, total, source.draft.id)) continue;
        const link = matchingLink(body, settings.account);
        if (!link || (segments.has(index) && segments.get(index) !== link.url)) conflict = true;
        else segments.set(index, link.url);
      }
    }
  }
  const urls = [];
  for (let index = 1; segments.has(index); index += 1) urls.push(segments.get(index));
  if (urls.length !== segments.size) conflict = true;
  // An older extension may have claimed a copy under a different queue ID before grouping existed.
  const [existing] = activity;
  const resumable = activity.length === 1 && existing.source.draft.id !== draft.id &&
    owns(existing.message, holding, settings.publisher);
  const workflow = resumable ? existing.source : canonical;
  const currentMessage = resumable ? existing.message : canonicalMessage;
  const otherActivity = activity.filter(({ source }) => source !== workflow);
  const duplicateClaim = otherActivity.some(({ source }) => source.draft.id !== draft.id);
  const claimed = owns(currentMessage, holding, settings.publisher);
  const pending = activity.some(({ message }) => hasReaction(message, saving));
  const needsReview = duplicateClaim || ((review || otherActivity.length) && !owns(currentMessage, verified, settings.publisher));
  const state = published ? "posted" : conflict ? "conflict"
    : (hasReaction(currentMessage, saved) || (hasReaction(currentMessage, holding) && !claimed)) ? "review"
    : needsReview ? "review" : claimed ? "claimed"
    : urls.length ? "review" : draft.expiresAt !== null && draft.expiresAt < Date.now() ? "expired"
    : draft.waitMs === null ? "invalidTiming" : draft.availableAt > Date.now() ? "scheduled" : "ready";

  return {
    id: draft.id, sourceId: workflow.draft.id, ts: workflow.draft.ts, state, pending, claimed, duplicateClaim, signature: signature(draft),
    step: urls.length, total, urls, publishedUrl: published, text: draft.texts[urls.length],
    target: urls.length ? xLink(urls.at(-1)) : draft.target,
  };
}

function react(api, settings, view, name, operation = "add") {
  return api(`reactions.${operation}`, { channel: settings.channel, timestamp: view.ts, name });
}

export async function claimDraft(api, settings, group) {
  const view = await inspectGroup(api, settings, group);
  if (view.state !== "ready" || view.pending) return view;
  await react(api, settings, view, holding);
  return { ...view, state: "claimed", claimed: true, openedHere: true };
}

export function xDestination(view) {
  if (typeof view.text !== "string" || !view.text.trim()) return null;
  const url = new URL(composeIntent);
  url.searchParams.set("text", view.text);
  if (view.target) {
    const target = xLink(view.target.url);
    if (!target || target.id !== view.target.id) return null;
    url.searchParams.set("in_reply_to", target.id);
  }
  return url.href;
}

export async function saveLink(api, settings, group, before, address) {
  const supplied = matchingLink(address, settings.account);
  if (!supplied) throw new Error(`Paste a published X link from @${settings.account}.`);
  const checked = await inspectGroup(api, settings, group);
  if (checked.state === "posted") return checked;
  if (checked.pending) throw new Error("A Slack receipt may already be pending. Check the thread before clearing the 📝 reaction.");
  if (checked.ts !== before.ts || checked.step !== before.step || checked.signature !== before.signature) {
    throw new Error("This draft changed. Check it again before saving a link.");
  }
  if (!["claimed", "review"].includes(checked.state)) throw new Error("Claim the draft before saving a published link.");
  await react(api, settings, checked, saving);

  let responseAttempted = false;
  try {
    const latest = await inspectGroup(api, settings, group);
    if (latest.state === "posted" || latest.urls.includes(supplied.url)) {
      await react(api, settings, checked, saving, "remove");
      return latest;
    }
    if (latest.ts !== checked.ts || latest.step !== checked.step || latest.signature !== checked.signature ||
        !["claimed", "review"].includes(latest.state)) {
      throw new Error("This draft changed on another device. Check it again.");
    }
    if (latest.target?.id === supplied.id) throw new Error("Paste the new post’s link, not the reply target.");
    const urls = [...latest.urls, supplied.url];
    const final = urls.length === latest.total;
    const text = final
      ? [receiptText(latest.ts, urls[0]), ...urls.slice(1).map((url) => `<${url}|${url}>`)].join("\n")
      : `${segmentPrefix(urls.length, latest.total, latest.sourceId)}\n<${supplied.url}|${supplied.url}>`;
    responseAttempted = true;
    await api("chat.postMessage", { channel: settings.channel, thread_ts: latest.ts, text, unfurl_links: false, unfurl_media: false });
    if (final) await react(api, settings, latest, saved).catch(() => {});
    const pending = !(await react(api, settings, latest, saving, "remove").then(() => true, () => false));
    return {
      ...latest, state: final ? "posted" : latest.state, pending, urls, step: urls.length,
      publishedUrl: final ? urls[0] : null,
      text: group[0].draft.texts[urls.length], target: supplied, openedHere: before.openedHere,
    };
  } catch (error) {
    if (!responseAttempted || definitiveErrors.has(error.code)) {
      await react(api, settings, checked, saving, "remove").catch(() => {});
      throw error;
    }
    throw new Error("Slack did not confirm the receipt. Check the source thread before retrying. The 📝 reaction keeps the draft on hold.");
  }
}

export async function releaseAfterVerification(api, settings, group) {
  const checked = await inspectGroup(api, settings, group);
  if (checked.duplicateClaim) throw new Error("Resolve the duplicate claims in Slack before returning this draft.");
  if (checked.pending || checked.step || !["claimed", "review"].includes(checked.state)) {
    throw new Error("This draft has a pending receipt or evidence of publication. Check the Slack thread.");
  }
  await react(api, settings, checked, saving);
  try {
    const latest = await inspectGroup(api, settings, group);
    if (latest.ts !== checked.ts || latest.duplicateClaim || latest.step || !["claimed", "review"].includes(latest.state)) {
      throw new Error("This draft changed. Refresh it before clearing a claim.");
    }
    if (latest.state === "review") {
      await react(api, settings, { ts: group[0].draft.ts }, verified).catch((error) => {
        if (error.code !== "already_reacted") throw error;
      });
    }
    if (latest.claimed) await react(api, settings, latest, holding, "remove");
  } finally {
    await react(api, settings, checked, saving, "remove").catch(() => {});
  }
  return inspectGroup(api, settings, group);
}

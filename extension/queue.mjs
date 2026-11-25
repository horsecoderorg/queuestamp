import { legacyReceipt, readMonitordDraft } from "./monitord-command.mjs";
import { draftAvailableAt } from "./batch.mjs";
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
const receiptReadErrors = new Set([
  "incomplete_thread", "thread_not_found", "no_permission", "access_denied", "channel_not_found",
  "not_in_channel", "missing_scope", "invalid_cursor", "ratelimited", "transport", "internal_error", "service_unavailable",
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
      channel, ts, limit: 200, ...(cursor ? { cursor } : {}),
    }, true);
    if (!Array.isArray(result.messages)) break;
    yield* result.messages;
    const next = result.response_metadata?.next_cursor?.trim() ?? "";
    if (!next && !result.has_more) return;
    if (!next || next === cursor) break;
    cursor = next;
  }
  throw Object.assign(new Error("The Slack thread could not be checked completely. Review it in Slack before publishing."),
    { code: "incomplete_thread" });
}

export function previewGroup(group, settings) {
  const [first] = group;
  const conflict = group.some(({ draft }) => signature(draft) !== signature(first.draft));
  return {
    id: first.draft.id,
    ts: first.draft.ts,
    approval: approvalKey(first.draft), approvedAt: first.draft.approvedAt, availableAt: first.draft.availableAt,
    expiresAt: first.draft.expiresAt, waitMs: first.draft.waitMs,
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

export async function queueStates(api, settings, groups) {
  const states = new Map();
  let rateLimit;
  const read = async (...args) => {
    if (rateLimit) throw rateLimit;
    try {
      return await api(...args);
    } catch (error) {
      if (error.code === "ratelimited") rateLimit = error;
      throw error;
    }
  };
  for (const group of groups) {
    const preview = previewGroup(group, settings);
    if (preview.state === "posted") {
      states.set(preview.id, preview);
      continue;
    }
    const { published, canceled, cancelReason, parentReview, reviewReason, readError } =
      await readThreadEvidence(read, settings, group, { preview: true });
    const state = published ? "posted" : canceled ? "canceled" : readError ? "slackUnread"
      : parentReview || reviewReason ? "review" : preview.state;
    states.set(preview.id, { ...preview, state, cancelReason, parentReview, reviewReason, checkIssue: readError?.message });
  }
  return states;
}

export async function activeQueue(api, settings, groups) {
  const states = await queueStates(api, settings, groups);
  return groups.filter(([{ draft }]) => !["posted", "canceled"].includes(states.get(draft.id).state));
}

function segmentPrefix(index, total, id) {
  return `Publishing Queue segment ${index}/${total} · ${id}`;
}

const parentReviewPrefix = (ts) => `unconfirmed reply_parent_unconfirmed · ${ts} · `;
const draftReviewPrefix = (ts) => `unconfirmed publishing_queue_review · ${ts} · `;
const cancelHeader = (ts) => `Canceled in Publishing Queue · ${ts}`;

async function* previewThread(api, channel, ts, onError) {
  try {
    yield* thread(api, channel, ts);
  } catch (error) {
    if (!receiptReadErrors.has(error.code)) throw error;
    onError(error);
  }
}

async function readThreadEvidence(api, settings, group, { preview = false } = {}) {
  const total = group[0].draft.texts.length;
  const segments = new Map();
  const parentReviews = new Map();
  const reviewReasons = new Map();
  let conflict = false;
  let review = false;
  let published = null;
  let canceled = false;
  let cancelReason;
  let readError;
  const trustedReceipts = new Set(settings.receiptSenders);

  for (const source of group) {
    const { message } = source;
    if (preview && !message.reply_count && !message.latest_reply && message.thread_ts !== source.draft.ts &&
        !hasReaction(message, holding) && !hasReaction(message, saving) && !hasReaction(message, saved)) continue;
    const replies = preview
      ? previewThread(api, settings.channel, source.draft.ts, (error) => { readError ??= error; })
      : thread(api, settings.channel, source.draft.ts);
    for await (const comment of replies) {
      if (comment.ts === source.draft.ts) continue;
      const [header, body, reason] = slackText(comment.text ?? "").split("\n");
      if (comment.user === settings.publisher && header === cancelHeader(source.draft.ts)) {
        canceled = true;
        if (reason?.startsWith("Reason: ")) cancelReason = reason.slice("Reason: ".length);
        continue;
      }
      const draftPrefix = draftReviewPrefix(source.draft.ts);
      if (comment.user === settings.publisher && header.startsWith(draftPrefix)) {
        const position = Number(header.slice(draftPrefix.length));
        if (Number.isInteger(position) && position >= 1 && position <= total && body) reviewReasons.set(position, body);
        continue;
      }
      const reviewPrefix = parentReviewPrefix(source.draft.ts);
      if (comment.user === settings.publisher && header.startsWith(reviewPrefix)) {
        const position = Number(header.slice(reviewPrefix.length));
        if (Number.isInteger(position) && position >= 1 && position <= total) {
          parentReviews.set(position, { candidate: matchingLink(body, settings.account)?.url ?? null });
          continue;
        }
      }
      const old = legacyReceipt(comment, trustedReceipts, settings.account);
      published = publicationReceipt(comment, source.draft.ts, settings, old) ?? published;
      if (old?.review) review = true;
      if (comment.user !== settings.publisher) continue;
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
  return { conflict, review, published, canceled, cancelReason, urls, readError,
    parentReview: parentReviews.get(urls.length + 1), reviewReason: reviewReasons.get(urls.length + 1) };
}

export async function inspectGroup(api, settings, group, options) {
  const [canonical] = group;
  const { draft } = canonical;
  const total = draft.texts.length;
  let sourceConflict = false;
  const activity = [];
  let canonicalMessage;
  for (const source of group) {
    const { message } = await api("reactions.get", { channel: settings.channel, timestamp: source.draft.ts, full: true }, true);
    if (!message || message.ts !== source.draft.ts) throw new Error("Slack did not return the expected source message.");
    const current = asDraft(message, settings);
    if (!current || signature(current) !== signature(draft) || current.id !== source.draft.id ||
        approvalKey(current) !== approvalKey(source.draft)) sourceConflict = true;
    if (source === canonical) canonicalMessage = message;
    if (hasReaction(message, holding) || hasReaction(message, saving) || hasReaction(message, saved)) {
      activity.push({ source, message });
    }
  }
  const { conflict, review, published, canceled, cancelReason, urls, parentReview, reviewReason } = await readThreadEvidence(api, settings, group);
  // An older extension may have claimed a copy under a different queue ID before grouping existed.
  const [existing] = activity;
  const resumable = activity.length === 1 && existing.source.draft.id !== draft.id &&
    owns(existing.message, holding, settings.publisher);
  const workflow = resumable ? existing.source : canonical;
  const currentMessage = resumable ? existing.message : canonicalMessage;
  const otherActivity = activity.filter(({ source }) => source !== workflow);
  const duplicateClaim = otherActivity.some(({ source }) => source.draft.id !== draft.id);
  const claimed = owns(currentMessage, holding, settings.publisher);
  const claimElsewhere = activity.some(({ source, message }) => hasReaction(message, holding) &&
    (source !== workflow || !owns(message, holding, settings.publisher)));
  const pending = activity.some(({ message }) => hasReaction(message, saving));
  const needsReview = parentReview || reviewReason || duplicateClaim || ((review || otherActivity.length) && !owns(currentMessage, verified, settings.publisher));
  const state = published ? "posted" : canceled ? "canceled" : (sourceConflict || conflict) ? "conflict"
    : (hasReaction(currentMessage, saved) || (hasReaction(currentMessage, holding) && !claimed)) ? "review"
    : needsReview ? "review" : claimed ? "claimed"
    : urls.length ? "review" : draft.expiresAt !== null && draft.expiresAt < Date.now() ? "expired"
    : draft.waitMs === null ? "invalidTiming" : draftAvailableAt(draft, options) > Date.now() ? "scheduled" : "ready";

  return {
    id: draft.id, sourceId: workflow.draft.id, ts: workflow.draft.ts, state, pending, claimed, claimElsewhere, duplicateClaim,
    cancelReason, parentReview, reviewReason, signature: signature(draft),
    step: urls.length, total, urls, publishedUrl: published, text: draft.texts[urls.length],
    target: urls.length ? xLink(urls.at(-1)) : draft.target,
  };
}

function react(api, settings, view, name, operation = "add") {
  return api(`reactions.${operation}`, { channel: settings.channel, timestamp: view.ts, name });
}

export async function claimDraft(api, settings, group, options) {
  const view = await inspectGroup(api, settings, group, options);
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

function sameSegment(left, right) {
  return left.ts === right.ts && left.step === right.step && left.signature === right.signature &&
    left.target?.id === right.target?.id;
}

async function writeThreadReceipt(api, settings, checked, action) {
  await react(api, settings, checked, saving);
  let responseAttempted = false;
  let updated;
  try {
    updated = await action(async (text) => {
      responseAttempted = true;
      await api("chat.postMessage", { channel: settings.channel, thread_ts: checked.ts, text, unfurl_links: false, unfurl_media: false });
    });
  } catch (error) {
    if (!responseAttempted || definitiveErrors.has(error.code)) {
      await react(api, settings, checked, saving, "remove").catch(() => {});
      throw error;
    }
    throw new Error("Slack did not confirm the receipt. Check the source thread before retrying. The 📝 reaction keeps the draft on hold.");
  }
  const pending = !(await react(api, settings, checked, saving, "remove").then(() => true, () => false));
  return { ...updated, pending };
}

export async function cancelDraft(api, settings, group, before, rememberClaim, cancelReason) {
  const checked = await inspectGroup(api, settings, group);
  if (checked.state === "canceled") return checked;
  if (!sameSegment(checked, before) || checked.state === "posted" || checked.pending || checked.state === "conflict") {
    throw new Error("Check the latest Slack state before canceling this draft.");
  }
  if (checked.claimElsewhere || (checked.claimed && !before.openedHere && !checked.parentReview && !checked.reviewReason)) {
    throw new Error("Cancel this draft from the device that holds its Slack claim.");
  }
  if (!checked.claimed) {
    await react(api, settings, checked, holding);
    await rememberClaim(checked);
  }
  return writeThreadReceipt(api, settings, checked, async (post) => {
    const latest = await inspectGroup(api, settings, group);
    if (latest.state === "canceled") return latest;
    if (!sameSegment(latest, checked) || latest.state === "posted" || latest.state === "conflict" || latest.claimElsewhere) {
      throw new Error("The Slack draft changed before cancellation. Check the thread and try again.");
    }
    await post([
      cancelHeader(latest.ts),
      `Canceled queue item ${latest.sourceId} and its copies. Stop publishing this draft and its remaining segments.`,
      ...(cancelReason ? [`Reason: ${cancelReason}`, `<${latest.target.url}|Reply target on X>`] : []),
      "Any posts already on X remain published.",
    ].join("\n"));
    return { ...latest, state: "canceled", cancelReason };
  });
}

export async function saveParentReview(api, settings, group, before, address, rememberClaim, { publishEarly } = {}) {
  const candidate = matchingLink(address, settings.account);
  if (!candidate || !before.target || candidate.id === before.target.id) throw new Error("The X review evidence is invalid.");
  return saveReview(api, settings, group, before, { candidate, rememberClaim, publishEarly });
}

export async function saveDraftReview(api, settings, group, before, reason, rememberClaim, { publishEarly } = {}) {
  return saveReview(api, settings, group, before, { reason, rememberClaim, publishEarly });
}

async function saveReview(api, settings, group, before, { candidate, reason, rememberClaim, publishEarly }) {
  const alreadyHeld = (view) => view.state === "posted" || view.state === "canceled" ||
    (sameSegment(view, before) && (view.parentReview || (reason && view.reviewReason)));
  let checked = await inspectGroup(api, settings, group, { publishEarly });
  if (alreadyHeld(checked)) return checked;
  if (!sameSegment(checked, before) || checked.pending || !["ready", "claimed", "review"].includes(checked.state) ||
      (checked.claimed && !before.openedHere)) {
    throw new Error("Check the Slack claim before recording this X review.");
  }
  if (checked.state === "ready") {
    checked = await claimDraft(api, settings, group, { publishEarly });
    if (checked.openedHere && rememberClaim) await rememberClaim(checked);
  }
  if (alreadyHeld(checked)) return checked;
  if (!sameSegment(checked, before) || checked.pending || !["claimed", "review"].includes(checked.state) ||
      (checked.claimed && !checked.openedHere && !before.openedHere)) {
    throw new Error("The Slack claim changed before the X review could be recorded.");
  }

  return writeThreadReceipt(api, settings, checked, async (post) => {
    const latest = await inspectGroup(api, settings, group);
    if (alreadyHeld(latest)) return latest;
    if (!sameSegment(latest, checked) || !["claimed", "review"].includes(latest.state)) {
      throw new Error("The Slack draft changed before the X review could be recorded.");
    }
    const hold = `Hold queue item ${latest.sourceId}. Do not retry this draft or queue a copy.`;
    await post((candidate ? [
      `${parentReviewPrefix(latest.ts)}${latest.step + 1}`,
      `<${candidate.url}|Matching text on X>`,
      `Needs review. X showed matching text, but the exact reply parent could not be verified. Expected parent: <${latest.target.url}|X post>.`,
      `${hold} Verify the existing X post or prepare a corrected draft for review.`,
    ] : [
      `${draftReviewPrefix(latest.ts)}${latest.step + 1}`,
      reason,
      hold,
    ]).join("\n"));
    return candidate ? { ...latest, state: "review", parentReview: { candidate: candidate.url } }
      : { ...latest, state: "review", reviewReason: reason };
  });
}

export async function saveLink(api, settings, group, before, address, { reconcileCanceled = false } = {}) {
  const supplied = matchingLink(address, settings.account);
  if (!supplied) throw new Error(`Paste a published X link from @${settings.account}.`);
  const checked = await inspectGroup(api, settings, group);
  if (checked.state === "posted") return checked;
  if (checked.pending) throw new Error("A Slack receipt may already be pending. Check the thread before clearing the 📝 reaction.");
  if (!sameSegment(checked, before)) {
    throw new Error("This draft changed. Check it again before saving a link.");
  }
  const writable = reconcileCanceled && before.state === "canceled" ? ["canceled"] : ["claimed", "review"];
  if (!writable.includes(checked.state)) throw new Error("Check the latest Slack state before saving a published link.");
  return writeThreadReceipt(api, settings, checked, async (post) => {
    const latest = await inspectGroup(api, settings, group);
    if (latest.state === "posted" || latest.urls.includes(supplied.url)) {
      return latest;
    }
    if (!sameSegment(latest, checked) ||
        !writable.includes(latest.state)) {
      throw new Error("This draft changed on another device. Check it again.");
    }
    if (latest.target?.id === supplied.id) throw new Error("Paste the new post’s link, not the reply target.");
    const urls = [...latest.urls, supplied.url];
    const final = urls.length === latest.total;
    const text = final
      ? [receiptText(latest.ts, urls[0]), ...urls.slice(1).map((url) => `<${url}|${url}>`)].join("\n")
      : `${segmentPrefix(urls.length, latest.total, latest.sourceId)}\n<${supplied.url}|${supplied.url}>`;
    await post(text);
    if (final) await react(api, settings, latest, saved).catch(() => {});
    return {
      ...latest, state: final ? "posted" : latest.state, parentReview: undefined, reviewReason: undefined, urls, step: urls.length,
      publishedUrl: final ? urls[0] : null,
      text: group[0].draft.texts[urls.length], target: supplied, openedHere: before.openedHere,
    };
  });
}

export async function releaseAfterVerification(api, settings, group, expectedClaim) {
  const checked = await inspectGroup(api, settings, group);
  if (expectedClaim && (!sameSegment(checked, expectedClaim) || checked.state !== "claimed" || checked.claimElsewhere)) {
    throw new Error("The Slack claim changed after checking X. Refresh the draft before returning it.");
  }
  if (checked.parentReview || checked.reviewReason) throw new Error("Resolve the reply-parent review or other X review before returning this draft.");
  if (checked.duplicateClaim) throw new Error("Resolve the duplicate claims in Slack before returning this draft.");
  if (checked.pending || checked.step || !["claimed", "review"].includes(checked.state)) {
    throw new Error("This draft has a pending receipt or evidence of publication. Check the Slack thread.");
  }
  await react(api, settings, checked, saving);
  try {
    const latest = await inspectGroup(api, settings, group);
    if (!sameSegment(latest, checked) || latest.parentReview || latest.reviewReason || latest.duplicateClaim || latest.step ||
        !["claimed", "review"].includes(latest.state) || (expectedClaim && (latest.state !== "claimed" || latest.claimElsewhere))) {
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

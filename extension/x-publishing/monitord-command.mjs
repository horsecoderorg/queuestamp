import { slackText, timestampPattern } from "../slack.mjs";
import { xLink } from "./publishing-queue.mjs";

const footer = /\s*(?:\*Sent using\*|Sent using)\s+(?:<@[UW][A-Z0-9]+(?:\|[^>]+)?>|[A-Za-z0-9][\w .'\-]{0,63})\s*$/;
const itemId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const author = /^[A-Za-z0-9_]{1,15}$/;
const decimalId = /^\d+$/;
const timezone = /(?:Z|[+-]\d\d:?\d\d)$/i;

function instant(value) {
  return typeof value === "string" && timezone.test(value) ? Date.parse(value) : NaN;
}

export function readMonitordDraft(message, now = Date.now(), rejected = (_reason) => {}) {
  const fail = (reason) => {
    rejected(reason);
    return null;
  };
  if (!timestampPattern.test(message?.ts ?? "") || typeof message.text !== "string") return fail("message");
  const raw = message.text.trim();
  if (raw.length > 16000) return fail("format");
  const body = raw.replace(footer, "").trim()
    .replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, "$1");

  let envelope;
  try {
    // Remove Slack's connector footer before decoding markup inside the JSON.
    envelope = JSON.parse(slackText(body));
  } catch {
    return fail("format");
  }
  if (envelope?.type !== "monitor_command" || envelope.command !== "x-persona-enqueue") return fail("envelope");
  const args = envelope.args;
  if (!args || typeof args.id !== "string" || !itemId.test(args.id)) return fail("fields");
  if (args.kind !== "post" && args.kind !== "reply" && args.kind !== "quote") return fail("fields");
  if (args.mode !== undefined && args.mode !== "manual" && args.mode !== "auto") return fail("fields");
  if (args.via !== undefined && args.via !== "browser" && args.via !== "api") return fail("fields");

  const approvalTime = instant(args.approved_at);
  const dueTime = args.not_before ? instant(args.not_before) : approvalTime;
  if (!(approvalTime <= now) || !(dueTime <= now)) return fail("timing");

  const texts = args.texts ?? [args.text];
  if (!Array.isArray(texts) || texts.length === 0 || texts.length > 20 ||
      texts.some((text) => typeof text !== "string" || !text.trim() || Array.from(text).length > 280)) return fail("text");
  let target = null;
  let quoteOf = null;
  let expiresAt = null;
  if (args.kind === "quote") {
    if (args.in_reply_to_post_id !== undefined || args.conversation_id !== undefined ||
        args.mode !== undefined || args.target_created_at !== undefined) return fail("fields");
    if (texts.length !== 1) return fail("text");
    target = xLink(args.post_url);
    if (!target || !decimalId.test(String(args.quote_post_id ?? "")) ||
        target.id !== String(args.quote_post_id) ||
        typeof args.target_author !== "string" || !author.test(args.target_author) ||
        target.handle.toLowerCase() !== args.target_author.toLowerCase()) return fail("target");
    quoteOf = target.id;
  } else if (args.quote_post_id !== undefined) {
    return fail("fields");
  } else if (args.kind === "reply") {
    target = xLink(args.post_url);
    if (texts.length !== 1 || args.via === "api" || !target ||
        target.id !== String(args.in_reply_to_post_id ?? "") ||
        !decimalId.test(String(args.conversation_id ?? "")) ||
        typeof args.target_author !== "string" || !author.test(args.target_author) ||
        target.handle.toLowerCase() !== args.target_author.toLowerCase()) return fail("target");
    if (args.mode === "auto") {
      const created = instant(args.target_created_at);
      if (!(created <= now)) return fail("timing");
      expiresAt = created + 90 * 60_000;
    }
  } else if (args.post_url || args.in_reply_to_post_id || args.conversation_id || args.target_author) {
    return fail("target");
  }

  const minutes = args.wait_after_previous_minutes === undefined ? 0 : args.wait_after_previous_minutes;
  const waitMs = typeof minutes === "number" && minutes >= 0 && Number.isSafeInteger(minutes * 60000)
    ? minutes * 60000 : null;
  return { id: args.id, ts: message.ts, texts, target, quoteOf, expiresAt, approvedAt: approvalTime, waitMs, availableAt: Math.max(approvalTime, dueTime),
    conversationId: args.conversation_id == null ? null : String(args.conversation_id) };
}

export function legacyReceipt(message, trusted, expectedAccount) {
  if (!trusted.has(message?.user) && !trusted.has(message?.bot_id)) return null;
  const text = slackText(message.text ?? "").trim();
  if (/^posted(?:\s|$)/i.test(text)) {
    const link = xLink(text.match(/^posted\s+(\S+)/i)?.[1]);
    return link && link.handle.toLowerCase() === expectedAccount.toLowerCase()
      ? { publishedUrl: link.url }
      : { review: "Monitord reported a post without a verifiable link for this X account." };
  }
  if (/^(?:unconfirmed|failed|verification blocked)(?:\s|$)/i.test(text)) {
    return { review: "Monitord may have submitted this draft. Check X before trying again." };
  }
  return null;
}

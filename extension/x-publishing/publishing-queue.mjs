import { slackText, timestampPattern } from "../slack.mjs";

export const approval = "white_check_mark";
export const holding = "hourglass_flowing_sand";
export const saved = "rocket";
export const saving = "memo";
export const handlePattern = /^[A-Za-z0-9_]{1,15}$/;

export function xLink(value) {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})\/status\/(\d{5,30})(?:[?#][^\s<>]*)?$/i);
  if (!match) return null;
  const [, handle, id] = match;
  return { handle, id, url: `https://x.com/${handle}/status/${id}` };
}

export function readDraft(message) {
  if (!timestampPattern.test(message?.ts ?? "") || typeof message.text !== "string") return null;
  const match = message.text.match(/^(Post|Reply to: ([^\n]+))\r?\n([\s\S]+)$/i);
  if (!match) return null;
  const target = match[2] ? xLink(slackText(match[2])) : null;
  if ((match[2] && !target) || !match[3].trim()) return null;
  return { text: slackText(match[3]), target, ts: message.ts };
}

export function receiptText(timestamp, link) {
  return `Published on X · ${timestamp}\n<${link}|${link}>`;
}

export function receiptLink(message, timestamp) {
  const prefix = `Published on X · ${timestamp}\n`;
  if (!message.text?.startsWith(prefix)) return null;
  return xLink(slackText(message.text.slice(prefix.length).split("\n", 1)[0]))?.url ?? null;
}

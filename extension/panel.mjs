import { channelPattern, clientIdPattern, handlePattern } from "./publishing-queue.mjs";
import { authorizeSlack, callbackUrl, slack, slackManifest } from "./slack.mjs";
import { claimDraft, inspectGroup, loadQueue, previewGroup, releaseAfterVerification, saveLink, xDestination } from "./queue.mjs";

const ui = (id) => document.getElementById(id);
const defaults = { clientId: "", channel: "", senders: [], receiptSenders: [], publisher: "", account: "" };
const memberPattern = /^[UBWA][A-Z0-9]+$/;
const labels = {
  unchecked: "Check thread", ready: "Ready", claimed: "In progress", review: "Verify on X",
  posted: "Published", expired: "Expired", conflict: "Conflicting drafts",
};
let settings = { ...defaults };
let session;
let groups = [];
let selected;
let views = new Map();
let busy = false;

function show(id, value) {
  const element = ui(id);
  element.textContent = value || "";
  element.hidden = !value;
}

function openSettings(open) {
  ui("settings").hidden = !open;
  ui("settings-button").setAttribute("aria-expanded", String(open));
}

function fillSettings() {
  for (const [name, value] of Object.entries(settings)) {
    ui("settings-form").elements[name].value = Array.isArray(value) ? value.join(", ") : value;
  }
}

function parseSettings() {
  const entries = Object.fromEntries(new FormData(ui("settings-form")));
  const channel = entries.channel.trim();
  const clientId = entries.clientId.trim();
  const account = entries.account.trim().replace(/^@/, "");
  const publisher = entries.publisher.trim();
  const split = (value) => [...new Set(value.split(/[\s,]+/).filter(Boolean))];
  const senders = split(entries.senders);
  const receiptSenders = split(entries.receiptSenders);
  if (!clientIdPattern.test(clientId)) throw new Error("Enter the Slack app’s OAuth Client ID.");
  if (!channelPattern.test(channel)) throw new Error("Enter the Slack queue channel ID.");
  if (!handlePattern.test(account)) throw new Error("Enter the X account handle.");
  if (!senders.length || !receiptSenders.length || [...senders, ...receiptSenders].some((id) => !memberPattern.test(id)) ||
      (publisher && !memberPattern.test(publisher))) throw new Error("Use Slack member or bot IDs in the sender fields.");
  return { clientId, channel, account, publisher, senders, receiptSenders };
}

function usable() {
  return Boolean(session && session.clientId === settings.clientId && session.userId === settings.publisher &&
    (!session.expires || session.expires > Date.now()));
}

function api(method, params, read = false) {
  if (!usable()) throw new Error("Connect Slack with the publishing account to continue.");
  return slack(method, params, session.token, read);
}

async function run(action) {
  if (busy) return;
  busy = true;
  show("error", "");
  show("notice", "");
  render();
  try {
    await action();
  } catch (error) {
    show("error", error.message || "Something went wrong.");
  } finally {
    busy = false;
    render();
  }
}

function first(group) {
  return previewGroup(group, settings);
}

function claimKey(view) {
  return `claim:${session.teamId}:${settings.channel}:${settings.publisher}:${view.id}`;
}

async function fingerprint(view) {
  const bytes = new TextEncoder().encode(view.signature);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function recoverLocalClaim(view) {
  if (view.state !== "claimed") return view;
  const key = claimKey(view);
  const ticket = (await chrome.storage.local.get(key))[key];
  return { ...view, openedHere: Boolean(ticket && ticket === await fingerprint(view)) };
}

function queueUi() {
  const list = ui("drafts");
  list.replaceChildren();
  for (const group of groups) {
    const item = first(group);
    const view = views.get(item.id) ?? item;
    if (view.state === "posted") continue;
    const node = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "draft-item";
    button.disabled = busy;
    button.setAttribute("aria-pressed", String(selected === item.id));
    const label = document.createElement("span");
    label.className = "draft-label";
    const kind = item.total > 1 ? `Thread · ${item.total} posts` : item.target ? `Reply to @${item.target.handle}` : "Original post";
    label.textContent = `${kind} · ${labels[view.state]}`;
    const text = document.createElement("span");
    text.className = "excerpt";
    text.textContent = item.text;
    button.append(label, text);
    button.addEventListener("click", () => {
      selected = item.id;
      ui("receipt").reset();
      show("error", "");
      show("notice", "");
      render();
    });
    node.append(button);
    list.append(node);
  }
}

function current() {
  const group = groups.find((entry) => entry[0].draft.id === selected);
  if (!group) return null;
  return { group, view: views.get(selected) ?? first(group) };
}

function reviewUi() {
  const item = current();
  ui("review").hidden = !item;
  if (!item) return;
  const { view } = item;
  const canClaim = ["unchecked", "ready"].includes(view.state) && !view.pending;
  const canPublish = view.state === "claimed" && view.openedHere && !view.pending;
  const canSave = Boolean(view.signature) && ["claimed", "review"].includes(view.state) && !view.pending;
  const showReview = view.state === "review" || view.pending ||
    (view.state === "claimed" && !view.openedHere) || view.state === "conflict";
  ui("draft-state").textContent = view.pending ? "Receipt pending" : labels[view.state];
  ui("review-title").textContent = view.total > 1
    ? `Thread · post ${Math.min((view.step ?? 0) + 1, view.total)} of ${view.total}`
    : view.target ? "Review reply" : "Review post";
  ui("draft-text").textContent = view.text ?? item.group[0].draft.texts[0];
  const target = ui("target");
  target.hidden = !view.target && !view.publishedUrl;
  target.href = view.publishedUrl || view.target?.url || "#";
  target.textContent = view.publishedUrl ? "View published post" : view.target ? `Open target post by @${view.target.handle}` : "";
  ui("claim").hidden = !canClaim;
  ui("check").hidden = canClaim || view.state === "posted";
  ui("copy-draft").hidden = !canPublish;
  ui("open-x").hidden = !canPublish;
  ui("open-x").href = canPublish ? xDestination(view) : "#";
  ui("receipt").hidden = !canSave;
  ui("release").hidden = !canSave || Boolean(view.step);
  let hint = "";
  if (view.pending) hint = "A Slack receipt may be pending. Check its thread before clearing the 📝 reaction.";
  else if (view.state === "conflict") hint = "This queue ID has inconsistent source messages. Resolve the drafts in Slack before publishing.";
  else if (view.state === "review") hint = "Check X for an earlier attempt. Save the published link, or return the draft after verifying it was never published.";
  else if (view.state === "claimed" && !view.openedHere) hint = "This draft is claimed. Continue on the device that started it, or check X before returning it.";
  show("draft-hint", showReview ? hint : "");
}

function render() {
  ui("connection").textContent = usable() ? `Connected to ${session.teamName}` : "Connect Slack to load your queue.";
  ui("disconnect").hidden = !session;
  ui("load").textContent = busy ? "Working…" : groups.length ? "Refresh queue" : "Load queue";
  queueUi();
  reviewUi();
  const count = ui("drafts").children.length;
  ui("empty").hidden = Boolean(count);
  ui("empty").textContent = usable() ? "Load or refresh your approved Slack drafts." : "Connect Slack, then load the queue.";
  for (const button of document.querySelectorAll("button")) button.disabled = busy;
  ui("load").disabled = busy || !usable();
}

async function refreshSelection() {
  if (!selected) throw new Error("Select a draft.");
  groups = await loadQueue(api, settings);
  const item = current();
  if (!item) throw new Error("This draft no longer appears in the Slack queue.");
  return item;
}

ui("settings-button").addEventListener("click", () => openSettings(ui("settings").hidden));
ui("settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void run(async () => {
    const entered = parseSettings();
    settings = { ...entered, publisher: entered.publisher || session?.userId || "" };
    await chrome.storage.local.set({ settings });
    groups = [];
    views = new Map();
    selected = undefined;
    show("notice", "Settings saved.");
    if (usable()) openSettings(false);
  });
});
ui("connect").addEventListener("click", () => void run(async () => {
  const entered = parseSettings();
  const authorized = await authorizeSlack(entered.clientId);
  if (entered.publisher && entered.publisher !== authorized.userId) {
    throw new Error("Sign in with the configured publishing Slack account.");
  }
  settings = { ...entered, publisher: authorized.userId };
  session = authorized;
  await chrome.storage.local.set({ settings, session });
  groups = [];
  views = new Map();
  selected = undefined;
  fillSettings();
  openSettings(false);
  show("notice", "Slack connected.");
}));
ui("disconnect").addEventListener("click", () => void run(async () => {
  await chrome.storage.local.remove("session");
  session = undefined;
  groups = [];
  views.clear();
  selected = undefined;
  openSettings(true);
}));
ui("copy-redirect").addEventListener("click", () => void run(async () => {
  await navigator.clipboard.writeText(callbackUrl());
  show("notice", "Redirect URL copied.");
}));
ui("copy-manifest").addEventListener("click", () => void run(async () => {
  await navigator.clipboard.writeText(JSON.stringify(slackManifest(), null, 2));
  show("notice", "Slack manifest copied.");
}));
ui("load").addEventListener("click", () => void run(async () => {
  groups = await loadQueue(api, settings);
  views.clear();
  selected = undefined;
  ui("receipt").reset();
  if (!groups.length) show("notice", "Slack returned no eligible drafts.");
}));
ui("claim").addEventListener("click", () => void run(async () => {
  const { group } = await refreshSelection();
  const view = await claimDraft(api, settings, group);
  if (view.openedHere) {
    await chrome.storage.local.set({ [claimKey(view)]: await fingerprint(view) });
    show("notice", "Claimed in Slack. Copy the text, open X, and publish when ready.");
  }
  views.set(selected, view);
}));
ui("check").addEventListener("click", () => void run(async () => {
  const { group } = await refreshSelection();
  views.set(selected, await recoverLocalClaim(await inspectGroup(api, settings, group)));
}));
ui("copy-draft").addEventListener("click", () => void run(async () => {
  const item = current();
  if (item) await navigator.clipboard.writeText(item.view.text);
  show("notice", "Text copied.");
}));
ui("receipt").addEventListener("submit", (event) => {
  event.preventDefault();
  const link = ui("published-link").value;
  void run(async () => {
    const { group, view } = await refreshSelection();
    const updated = await saveLink(api, settings, group, view, link);
    views.set(selected, updated);
    ui("receipt").reset();
    if (updated.state === "posted") {
      await chrome.storage.local.remove(claimKey(updated));
      show("notice", "Publication recorded in the original Slack thread.");
    } else show("notice", "Segment saved. Reply to that post with the next segment.");
  });
});
ui("release").addEventListener("click", () => {
  if (!window.confirm("Return this draft only after verifying it was never published on X.")) return;
  void run(async () => {
    const { group, view } = await refreshSelection();
    const released = await releaseAfterVerification(api, settings, group);
    views.set(selected, released);
    await chrome.storage.local.remove(claimKey(view));
    show("notice", "Draft returned after verification.");
  });
});

ui("redirect").textContent = callbackUrl();
const stored = await chrome.storage.local.get(["settings", "session"]);
const initial = await import("./profile.local.mjs").then((module) => module.profile, () => ({}));
settings = { ...defaults, ...initial, ...stored.settings };
session = stored.session;
fillSettings();
openSettings(!usable());
render();

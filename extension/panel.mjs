import { channelPattern, clientIdPattern, handlePattern, xLink } from "./publishing-queue.mjs";
import { authorizeSlack, callbackUrl, slack, slackManifest } from "./slack.mjs";
import { activeQueue, claimDraft, inspectGroup, loadQueue, previewGroup, releaseAfterVerification, saveLink, xDestination } from "./queue.mjs";
import { clickComposer } from "./x-composer.mjs";
import { findPublication } from "./x-verification.mjs";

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
  return `claim:${session.teamId}:${settings.channel}:${settings.publisher}:${view.sourceId ?? view.id}`;
}

function submissionKey(view) {
  return `${claimKey(view)}:submission:${view.step}`;
}

function completionKey(draft) {
  return `${claimKey(draft)}:published:${settings.account.toLowerCase()}:${draft.ts}`;
}

function completionEntries(groups) {
  return Object.fromEntries(groups.flatMap((group) => group.map(({ draft }) => [completionKey(draft), true])));
}

async function fingerprint(view) {
  const bytes = new TextEncoder().encode(view.signature);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sameSubmission(attempt, digest) {
  return attempt === digest || attempt?.digest === digest;
}

async function recoverLocalClaim(view) {
  if (view.state !== "claimed") return view;
  const claim = claimKey(view);
  const submission = submissionKey(view);
  const stored = await chrome.storage.local.get([claim, submission]);
  const digest = await fingerprint(view);
  const attempt = stored[submission];
  const attempted = sameSubmission(attempt, digest);
  return { ...view, openedHere: stored[claim] === digest, attempted, startedAt: attempted ? attempt?.startedAt : null };
}

function publishable(view) {
  return view.state === "claimed" && view.openedHere && !view.pending && !view.attempted;
}

async function requestXAccess() {
  if (!await chrome.permissions.request({ origins: ["https://x.com/*"] })) {
    throw new Error("Allow Publishing Queue to access x.com before publishing.");
  }
}

async function waitForXTab(tabId, expectedPath) {
  const deadline = Date.now() + 15000;
  do {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url?.startsWith("https://x.com/")) {
      if (expectedPath && !tab.pendingUrl && new URL(tab.url).pathname.toLowerCase() === expectedPath.toLowerCase()) return;
      if (!expectedPath && tab.status === "complete") return;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  throw new Error("The X tab did not finish loading. Make sure you are signed in to X.");
}

async function recordLink(group, view, link) {
  const updated = await saveLink(api, settings, group, view, link);
  views.set(view.id, updated);
  ui("receipt").reset();
  if (updated.state === "posted") {
    await chrome.storage.local.set(completionEntries([group]));
    await chrome.storage.local.remove(claimKey(updated));
    show("notice", "Publication recorded in the original Slack thread.");
  } else if (updated.step === view.step) show("notice", "Slack already has this segment’s receipt.");
  else if (updated.state === "review" || updated.pending) show("notice", "Segment saved. Check the Slack thread before continuing.");
  else show("notice", "Segment saved. The next segment is ready.");
}

async function verifyOnX(group, view, suppliedLink = "") {
  const targetId = view.target?.id ?? "";
  const account = settings.account;
  const posts = `https://x.com/${account}`;
  const profile = targetId ? `${posts}/with_replies` : posts;
  const ownThread = view.target?.handle.toLowerCase() === account.toLowerCase();
  const exact = suppliedLink ? xLink(suppliedLink) : null;
  if (suppliedLink && (!exact || exact.handle.toLowerCase() !== account.toLowerCase() || exact.id === targetId)) {
    throw new Error(`Enter the published draft’s link from @${account}.`);
  }
  const checks = exact ? [[exact.url, 0]] : ownThread
    ? [[view.target.url, 0], [posts, 1250], [view.target.url, 3500], [profile, 0]] : [[profile, 0], [profile, 2500], [profile, 7000]];
  const notBefore = Math.floor(Math.max(Number(view.ts) * 1000, view.startedAt || 0) / 1000) * 1000;
  const options = { account, text: view.text, notBefore, targetId };
  let openedPage = checks[0][0];
  const tab = await chrome.tabs.create({ url: openedPage, active: ownThread || Boolean(exact) });
  const navigate = async (page) => {
    if (openedPage === page) await chrome.tabs.reload(tab.id);
    else await chrome.tabs.update(tab.id, { url: page });
    openedPage = page;
  };
  const lookup = async (candidate) => {
    await waitForXTab(tab.id, new URL(openedPage).pathname);
    const [execution] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: findPublication, injectImmediately: true,
      args: [{ ...options, page: openedPage, candidate }, ownThread || exact ? 11000 : 6500],
    });
    return execution?.result;
  };

  show("notice", "Looking for the published draft on X…");
  let link;
  let parentUnconfirmed = false;
  try {
    for (const [index, [page, delay]] of checks.entries()) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (index) await navigate(page);
      const result = await lookup(exact?.url);
      if (result?.ambiguous) break;
      if (!result?.url) continue;
      if (!targetId || exact) {
        link = result.url;
        break;
      }
      await navigate(result.url);
      link = (await lookup(result.url))?.url;
      if (link) break;
      parentUnconfirmed = true;
    }
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
    show("notice", "");
  }
  if (!link) {
    if (exact) throw new Error("X did not verify this link against the draft and its reply target.");
    if (parentUnconfirmed) throw new Error("X showed matching text, but the reply page did not confirm the exact parent. Try verifying the published link directly.");
    throw new Error("X did not show one matching publication. Paste the published link to verify that exact post.");
  }
  ui("published-link").value = link;
  await recordLink(group, view, link);
}

async function submitInX(group, view) {
  const destination = xDestination(view);
  if (!destination) throw new Error("The X draft has missing text or an invalid reply target.");
  const key = submissionKey(view);
  await navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("This X submission is already running in another panel.");
    const digest = await fingerprint(view);
    if (sameSubmission((await chrome.storage.local.get(key))[key], digest)) {
      views.set(view.id, { ...view, attempted: true });
      throw new Error("X may already have received this draft. Verify on X before trying again.");
    }

    const tab = await chrome.tabs.create({ url: destination });
    await waitForXTab(tab.id);
    const startedAt = Date.now();
    await chrome.storage.local.set({ [key]: { digest, startedAt } });
    const attempt = { ...view, attempted: true, startedAt };
    views.set(view.id, attempt);
    const [execution] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: clickComposer,
      args: [{ account: settings.account, text: view.text, targetId: view.target?.id ?? "" }],
    }).catch(() => []);
    if (execution?.result?.error) {
      await chrome.storage.local.remove(key);
      views.set(view.id, view);
      throw new Error(execution.result.error);
    }
    await verifyOnX(group, attempt);
  });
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
    label.textContent = `${kind} · ${view.attempted ? "Verify on X" : labels[view.state]}`;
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
  const canPublish = publishable(view);
  const canSave = Boolean(view.signature) && ["claimed", "review"].includes(view.state) && !view.pending;
  const showReview = view.state === "review" || view.pending || view.attempted ||
    (view.state === "claimed" && !view.openedHere) || view.state === "conflict";
  ui("draft-state").textContent = view.pending ? "Receipt pending" : view.attempted ? "Verify on X" : labels[view.state];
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
  ui("verify").hidden = view.state !== "claimed" || view.pending || (view.signature && !view.attempted);
  ui("publish").hidden = !canPublish;
  ui("copy-draft").hidden = !canPublish;
  const destination = canPublish ? xDestination(view) : null;
  ui("open-x").hidden = busy || !destination;
  ui("open-x").href = destination || "#";
  ui("receipt").hidden = !canSave;
  ui("release").hidden = !canSave || Boolean(view.step) || view.duplicateClaim;
  let hint = "";
  if (view.pending) hint = "A Slack receipt may be pending. Check its thread before clearing the 📝 reaction.";
  else if (view.duplicateClaim) hint = "Multiple Slack copies have publishing activity. Check X and save the published link, or resolve the claims in Slack.";
  else if (view.attempted) hint = "Verify on X and save checks for a matching publication. You can also paste the published link.";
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
  const latest = await loadQueue(api, settings);
  const group = latest.find(([{ draft }]) => draft.id === selected);
  if (!group) {
    groups = groups.filter(([{ draft }]) => draft.id !== selected);
    throw new Error("This draft no longer appears in the Slack queue.");
  }
  groups = groups.map((entry) => entry[0].draft.id === selected ? group : entry);
  return current();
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
  const history = await loadQueue(api, settings);
  const cached = await chrome.storage.local.get(history.flatMap((group) => group.map(({ draft }) => completionKey(draft))));
  const unchecked = history.filter((group) => !group.some(({ draft }) => cached[completionKey(draft)]));
  groups = await activeQueue(api, settings, unchecked);
  const active = new Set(groups);
  await chrome.storage.local.set(completionEntries(unchecked.filter((group) => !active.has(group))));
  views.clear();
  selected = undefined;
  ui("receipt").reset();
  if (!groups.length) show("notice", "Slack returned no eligible drafts.");
}));
ui("claim").addEventListener("click", () => void run(async () => {
  const before = current()?.group[0].message;
  await requestXAccess();
  const { group } = await refreshSelection();
  if (group[0].message.ts !== before?.ts || group[0].message.text !== before?.text) {
    views.delete(selected);
    throw new Error("The Slack draft changed. Review the updated draft before publishing.");
  }
  const view = await claimDraft(api, settings, group);
  if (view.openedHere) {
    await chrome.storage.local.set({ [claimKey(view)]: await fingerprint(view) });
  }
  views.set(selected, view);
  if (publishable(view)) await submitInX(group, view);
}));
ui("check").addEventListener("click", () => void run(async () => {
  const { group } = await refreshSelection();
  views.set(selected, await recoverLocalClaim(await inspectGroup(api, settings, group)));
}));
ui("verify").addEventListener("click", () => void run(async () => {
  const suppliedLink = ui("published-link").value.trim();
  await requestXAccess();
  const { group } = await refreshSelection();
  const view = await recoverLocalClaim(await inspectGroup(api, settings, group));
  views.set(view.id, view);
  if (!view.openedHere || !view.attempted || view.pending) return;
  await navigator.locks.request(submissionKey(view), { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("This X submission is already being checked in another panel.");
    await verifyOnX(group, view, suppliedLink);
  });
}));
ui("publish").addEventListener("click", () => void run(async () => {
  await requestXAccess();
  const { group, view: before } = await refreshSelection();
  const view = await recoverLocalClaim(await inspectGroup(api, settings, group));
  views.set(selected, view);
  if (before.ts !== view.ts || before.signature !== view.signature || before.step !== view.step) {
    throw new Error("The Slack draft changed. Review the updated draft before publishing.");
  }
  if (publishable(view)) await submitInX(group, view);
}));
ui("copy-draft").addEventListener("click", () => void run(async () => {
  const item = current();
  if (item) await navigator.clipboard.writeText(item.view.text);
  show("notice", "Text copied.");
}));
ui("receipt").addEventListener("submit", (event) => {
  event.preventDefault();
  const link = ui("published-link").value.trim();
  void run(async () => {
    await requestXAccess();
    const { group, view: before } = await refreshSelection();
    const view = await recoverLocalClaim(await inspectGroup(api, settings, group));
    views.set(view.id, view);
    if (view.state === "posted") {
      show("notice", "Publication is already recorded in Slack.");
      return;
    }
    if (before.ts !== view.ts || before.signature !== view.signature || before.step !== view.step) {
      throw new Error("The Slack draft changed. Check it before saving a link.");
    }
    if (view.pending || !["claimed", "review"].includes(view.state)) {
      throw new Error("Check the Slack claim and any pending receipt before saving a link.");
    }
    await verifyOnX(group, view, link);
  });
});
ui("release").addEventListener("click", () => {
  if (!window.confirm("Return this draft only after verifying it was never published on X.")) return;
  void run(async () => {
    const { group, view } = await refreshSelection();
    const key = submissionKey(view);
    await navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("An X submission is still running. Check X before returning this draft.");
      const released = await releaseAfterVerification(api, settings, group);
      views.set(selected, released);
      await chrome.storage.local.remove([claimKey(view), key]);
      show("notice", "Draft returned after verification.");
    });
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

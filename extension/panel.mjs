import { channelPattern, clientIdPattern, handlePattern, xLink } from "./publishing-queue.mjs";
import { authorizeSlack, callbackUrl, slack, slackManifest } from "./slack.mjs";
import { activeQueue, claimDraft, inspectGroup, loadQueue, previewGroup, releaseAfterVerification, saveLink, xDestination } from "./queue.mjs";
import { clickComposer } from "./x-composer.mjs";
import { findPublication } from "./x-verification.mjs";
import { earliestBatchTime, waitUntil } from "./batch.mjs";
import { queueAge, xEvidenceLabel } from "./queue-display.mjs";

const ui = (id) => document.getElementById(id);
const defaults = { clientId: "", channel: "", senders: [], receiptSenders: [], publisher: "", account: "" };
const memberPattern = /^[UBWA][A-Z0-9]+$/;
const labels = {
  unchecked: "Unchecked", ready: "Ready", claimed: "Claimed", review: "Needs review",
  posted: "Receipt recorded", expired: "Expired", conflict: "Conflicting drafts",
  scheduled: "Scheduled", invalidTiming: "Invalid wait time",
};
let settings = { ...defaults };
let session;
let groups = [];
let selected;
let views = new Map();
let busy = false;
let loaded = false;
const batchSelection = new Set();
let batch;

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

function pacingKey() {
  return `last-publication:${session.teamId}:${settings.channel}:${settings.account.toLowerCase()}`;
}

async function withWorkspaceLock(action) {
  return navigator.locks.request(`${pacingKey()}:batch`, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("Another panel is already publishing or checking this queue.");
    return action();
  });
}

function runPublishing(action) {
  return run(async () => {
    await requestXAccess();
    return withWorkspaceLock(action);
  });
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
  const matchedX = attempted ? attempt?.matchedX : null;
  return {
    ...view, openedHere: stored[claim] === digest, attempted, startedAt: attempted ? attempt?.startedAt : null,
    matchedX, receiptUnconfirmed: Boolean(matchedX),
  };
}

function publishable(view) {
  return view.state === "claimed" && view.openedHere && !view.pending && !view.attempted && !view.matchedX;
}

async function claimLocally(group) {
  const view = await claimDraft(api, settings, group);
  if (view.openedHere) await chrome.storage.local.set({ [claimKey(view)]: await fingerprint(view) });
  views.set(view.id, view);
  return view;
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
  views.set(view.id, { ...view, matchedX: link, receiptUnconfirmed: true });
  ui("published-link").value = link;
  if (view.openedHere) {
    await chrome.storage.local.set({
      [submissionKey(view)]: { digest: await fingerprint(view), startedAt: view.startedAt ?? null, matchedX: link },
    });
  }
  const updated = await saveLink(api, settings, group, view, link);
  views.set(view.id, updated);
  ui("receipt").reset();
  if (updated.state === "posted") {
    batchSelection.delete(view.id);
    await chrome.storage.local.set({ ...completionEntries([group]), [pacingKey()]: Date.now() });
    await chrome.storage.local.remove(claimKey(updated));
    show("notice", "Publication recorded in the original Slack thread.");
  } else if (updated.step === view.step) show("notice", "Slack already has this segment’s receipt.");
  else if (updated.state === "review" || updated.pending) show("notice", "Segment saved. Check the Slack thread before continuing.");
  else show("notice", "Segment saved. The next segment is ready.");
  return updated;
}

async function findXLink(view, { suppliedLink = "", probe = false } = {}) {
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
  const sources = probe ? checks.slice(0, ownThread ? 2 : 1) : checks;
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
      args: [{ ...options, page: openedPage, candidate }, probe ? 2500 : ownThread || exact ? 11000 : 6500],
    });
    if (execution?.result?.accountMismatch) throw new Error(`Switch X to @${account} before continuing.`);
    return execution?.result;
  };

  show("notice", "Looking for the published draft on X…");
  let link;
  let parentUnconfirmed = false;
  let readable = false;
  let ambiguous = false;
  try {
    for (const [index, [page, delay]] of sources.entries()) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (index) await navigate(page);
      const result = await lookup(exact?.url);
      readable ||= Boolean(result?.readable);
      if (result?.ambiguous) {
        ambiguous = true;
        break;
      }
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
    if (ambiguous) throw new Error("X showed multiple matches. Verify the exact published link before continuing.");
    if (exact) throw new Error("X did not verify this link against the draft and its reply target.");
    if (parentUnconfirmed) throw new Error("X showed matching text, but the reply page did not confirm the exact parent. Try verifying the published link directly.");
    if (probe && readable) return null;
    if (readable) views.set(view.id, { ...view, xChecked: true });
    throw new Error("X did not show one matching publication. Paste the published link to verify that exact post.");
  }
  return link;
}

async function verifyOnX(group, view, suppliedLink = "") {
  const link = await findXLink(view, { suppliedLink });
  return recordLink(group, view, link);
}

async function submitInX(group, view, signal) {
  const destination = xDestination(view);
  if (!destination) throw new Error("The X draft has missing text or an invalid reply target.");
  const key = submissionKey(view);
  return navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("This X submission is already running in another panel.");
    const digest = await fingerprint(view);
    if (sameSubmission((await chrome.storage.local.get(key))[key], digest)) {
      views.set(view.id, { ...view, attempted: true });
      throw new Error("X may already have received this draft. Verify on X before trying again.");
    }

    const tab = await chrome.tabs.create({ url: destination });
    await waitForXTab(tab.id);
    if (signal?.aborted) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      return view;
    }
    const startedAt = Date.now();
    await chrome.storage.local.set({ [key]: { digest, startedAt } });
    if (signal?.aborted) {
      await chrome.storage.local.remove(key);
      await chrome.tabs.remove(tab.id).catch(() => {});
      return view;
    }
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
    return verifyOnX(group, attempt);
  });
}

function slackState(view) {
  if (view.pending) return "Receipt pending";
  if (view.receiptUnconfirmed) return "Receipt unconfirmed";
  return labels[view.state];
}

function setQueueTime(element, timestamp, now = Date.now()) {
  const date = new Date(Number(timestamp) * 1000);
  element.classList.add("queue-age");
  element.dateTime = date.toISOString();
  element.dataset.queuedAt = timestamp;
  element.title = date.toLocaleString();
  element.textContent = queueAge(timestamp, now);
}

function queueUi() {
  const list = ui("drafts");
  const scrollTop = list.scrollTop;
  const now = Date.now();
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
    label.textContent = kind;
    const age = document.createElement("time");
    setQueueTime(age, item.ts, now);
    const heading = document.createElement("span");
    heading.className = "draft-heading";
    heading.append(label, age);
    const text = document.createElement("span");
    text.className = "excerpt";
    text.textContent = item.text;
    const state = document.createElement("span");
    state.className = "draft-label timing";
    state.textContent = [`Slack · ${slackState(view)}`, xEvidenceLabel(view)].filter(Boolean).join("  |  ");
    if (view.xChecked) state.title = "No matching publication was visible during the X check.";
    button.append(heading, text, state);
    if (item.waitMs > 0 || item.availableAt > Date.now()) {
      const timing = document.createElement("span");
      timing.className = "draft-label timing";
      timing.textContent = [item.availableAt > Date.now() ? new Date(item.availableAt).toLocaleString() : "",
        item.waitMs > 0 ? `${item.waitMs / 60000} min after previous job` : ""].filter(Boolean).join(" · ");
      button.append(timing);
    }
    button.addEventListener("click", () => {
      selected = item.id;
      ui("receipt").reset();
      show("error", "");
      show("notice", "");
      render();
    });
    const selectedForBatch = document.createElement("input");
    selectedForBatch.type = "checkbox";
    selectedForBatch.className = "batch-choice";
    selectedForBatch.setAttribute("aria-label", `Select ${kind.toLowerCase()} ${item.text}`);
    selectedForBatch.checked = batchSelection.has(item.id);
    selectedForBatch.disabled = busy;
    selectedForBatch.addEventListener("change", () => {
      if (selectedForBatch.checked) batchSelection.add(item.id);
      else batchSelection.delete(item.id);
      renderBatchActions();
    });
    node.className = "queue-row";
    node.append(selectedForBatch, button);
    list.append(node);
  }
  list.scrollTop = scrollTop;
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
  ui("draft-state").textContent = `Slack · ${slackState(view)}`;
  show("draft-x-state", xEvidenceLabel(view));
  setQueueTime(ui("draft-age"), item.group[0].draft.ts);
  ui("review-title").textContent = view.total > 1
    ? `Thread · post ${Math.min((view.step ?? 0) + 1, view.total)} of ${view.total}`
    : view.target ? "Review reply" : "Review post";
  ui("draft-text").textContent = view.text ?? item.group[0].draft.texts[0];
  const target = ui("target");
  const publishedUrl = view.publishedUrl || view.matchedX;
  target.hidden = !view.target && !publishedUrl;
  target.href = publishedUrl || view.target?.url || "#";
  target.textContent = publishedUrl ? "View published post" : view.target ? `Open target post by @${view.target.handle}` : "";
  ui("claim").hidden = !canClaim;
  ui("check").hidden = canClaim || view.state === "posted";
  ui("verify").hidden = view.state !== "claimed" || view.pending || (view.signature && !view.attempted);
  ui("publish").hidden = !canPublish;
  ui("copy-draft").hidden = !canPublish;
  const destination = canPublish ? xDestination(view) : null;
  ui("open-x").hidden = busy || !destination;
  ui("open-x").href = destination || "#";
  ui("receipt").hidden = !canSave;
  ui("release").hidden = !canSave || Boolean(view.step) || view.duplicateClaim || Boolean(view.matchedX);
  ui("more-actions").hidden = !canPublish && ui("release").hidden;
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
  ui("load").textContent = loaded ? "Refresh queue" : "Load queue";
  queueUi();
  reviewUi();
  const count = ui("drafts").children.length;
  ui("empty").hidden = Boolean(count);
  ui("empty").textContent = !usable() ? "Connect Slack to get started."
    : loaded ? "No active drafts in Slack." : "Load your approved drafts from Slack.";
  for (const button of document.querySelectorAll("button")) button.disabled = busy;
  ui("load").disabled = busy || !usable();
  renderBatchActions();
}

function renderBatchActions() {
  ui("batch-actions").hidden = !usable() || !loaded;
  ui("batch-count").textContent = `${batchSelection.size} selected`;
  ui("batch-publish").disabled = busy || !batchSelection.size;
  ui("batch-verify").disabled = busy || !batchSelection.size;
  ui("batch-stop").hidden = !batch;
  ui("batch-stop").disabled = !batch || batch.signal.aborted;
}

async function refreshSelection() {
  if (!selected) throw new Error("Select a draft.");
  const latest = await loadQueue(api, settings, { includeScheduled: true });
  const group = latest.find(([{ draft }]) => draft.id === selected);
  if (!group) {
    groups = groups.filter(([{ draft }]) => draft.id !== selected);
    throw new Error("This draft no longer appears in the Slack queue.");
  }
  groups = groups.map((entry) => entry[0].draft.id === selected ? group : entry);
  return current();
}

async function processBatchItem(entry, publish, signal) {
  selected = entry.id;
  let { group } = await refreshSelection();
  if (first(group).approval !== entry.approval) throw new Error("The selected Slack draft changed. Review it before continuing.");
  let view = await recoverLocalClaim(await inspectGroup(api, settings, group));
  views.set(view.id, view);
  if (view.state === "posted") return true;
  if (view.pending || view.state === "conflict") throw new Error("Resolve this item’s Slack state before continuing.");

  while (view.state !== "posted" && !signal.aborted) {
    if (publish && !view.attempted && !["ready", "claimed"].includes(view.state)) {
      throw new Error(`${labels[view.state]}. Check this draft before continuing the batch.`);
    }
    if (publish && view.state === "claimed" && !view.openedHere) {
      throw new Error("This draft is held by another device. Check X and Slack before continuing.");
    }

    const link = await findXLink(view, { suppliedLink: view.matchedX || "", probe: !view.attempted });
    if (signal.aborted) return false;
    if (link) {
      if (view.state === "ready") {
        view = await claimLocally(group);
        if (view.state === "posted") break;
        if (!view.openedHere) {
          views.set(view.id, { ...view, matchedX: link });
          throw new Error("This draft was claimed elsewhere while checking X.");
        }
      }
      if (!["claimed", "review"].includes(view.state) || (view.state === "claimed" && !view.openedHere)) {
        views.set(view.id, { ...view, matchedX: link });
        return false;
      }
      view = await recordLink(group, view, link);
    } else if (!publish) {
      views.set(view.id, { ...view, xChecked: true });
      return false;
    } else {
      if (view.state === "ready") {
        view = await claimLocally(group);
        if (view.state === "posted") break;
      } else {
        const latest = await recoverLocalClaim(await inspectGroup(api, settings, group));
        if (latest.state === "posted") {
          view = latest;
          break;
        }
        if (latest.ts !== view.ts || latest.step !== view.step) throw new Error("The Slack claim or receipt changed. Check the draft before continuing.");
        view = latest;
      }
      if (signal.aborted) return false;
      if (entry.expiresAt !== null && entry.expiresAt < Date.now()) throw new Error("This reply expired before it could be published.");
      if (!publishable(view)) throw new Error("The Slack claim changed. Check the draft before continuing.");
      view = await submitInX(group, view, signal);
    }
    if (view.pending || view.state === "review") throw new Error("Check the Slack receipt before continuing.");
    if (!publish || signal.aborted || view.state === "posted") break;
    ({ group } = await refreshSelection());
    if (first(group).approval !== entry.approval) throw new Error("The thread changed in Slack. Review the remaining draft.");
    const next = await recoverLocalClaim(await inspectGroup(api, settings, group));
    if (next.state !== "posted" && next.step !== view.step) throw new Error("The thread receipt changed. Check Slack before continuing.");
    view = next;
  }
  views.set(view.id, view);
  return view.state === "posted";
}

async function runBatch(publish) {
  const entries = groups.map(first).filter((item) => batchSelection.has(item.id));
  if (!entries.length) return;
  await requestXAccess();
  const controller = new AbortController();
  batch = controller;
  renderBatchActions();
  try {
    await withWorkspaceLock(async () => {
      let finished = 0;
      for (const [index, entry] of entries.entries()) {
        if (controller.signal.aborted) break;
        const prefix = `${index + 1} of ${entries.length}`;
        if (publish) {
          const previous = (await chrome.storage.local.get(pacingKey()))[pacingKey()];
          const readyAt = earliestBatchTime(entry, previous);
          if (!await waitUntil(readyAt, controller.signal, (seconds) => {
            show("batch-status", `${prefix} · Waiting ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
          })) break;
        }
        show("batch-status", `${prefix} · ${publish ? "Checking and publishing" : "Checking X"}`);
        if (await processBatchItem(entry, publish, controller.signal)) {
          finished += 1;
          batchSelection.delete(entry.id);
        }
        render();
      }
      show("batch-status", controller.signal.aborted ? `Batch stopped · ${finished} jobs complete`
        : `${publish ? "Batch complete" : "X check complete"} · ${finished} jobs complete`);
    });
  } catch (error) {
    show("batch-status", "Batch paused. Review the selected item.");
    throw error;
  } finally {
    batch = undefined;
  }
}

ui("settings-button").addEventListener("click", () => openSettings(ui("settings").hidden));
ui("settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void run(async () => {
    const entered = parseSettings();
    settings = { ...entered, publisher: entered.publisher || session?.userId || "" };
    await chrome.storage.local.set({ settings });
    groups = [];
    loaded = false;
    batchSelection.clear();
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
  loaded = false;
  batchSelection.clear();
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
  loaded = false;
  batchSelection.clear();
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
  const history = await loadQueue(api, settings, { includeScheduled: true });
  const cached = await chrome.storage.local.get(history.flatMap((group) => group.map(({ draft }) => completionKey(draft))));
  const unchecked = history.filter((group) => !group.some(({ draft }) => cached[completionKey(draft)]));
  groups = await activeQueue(api, settings, unchecked);
  loaded = true;
  const active = new Set(groups);
  await chrome.storage.local.set(completionEntries(unchecked.filter((group) => !active.has(group))));
  views.clear();
  const available = new Set(groups.map(([{ draft }]) => draft.id));
  for (const id of batchSelection) if (!available.has(id)) batchSelection.delete(id);
  selected = undefined;
  ui("receipt").reset();
  show("batch-status", "");
  if (!groups.length) show("notice", "Slack returned no eligible drafts.");
}));
ui("batch-publish").addEventListener("click", () => void run(() => runBatch(true)));
ui("batch-verify").addEventListener("click", () => void run(() => runBatch(false)));
ui("batch-stop").addEventListener("click", () => {
  batch?.abort();
  renderBatchActions();
  show("batch-status", "Stopping after the current check or receipt…");
});
ui("claim").addEventListener("click", () => void runPublishing(async () => {
  const before = current()?.group[0].message;
  const { group } = await refreshSelection();
  if (group[0].message.ts !== before?.ts || group[0].message.text !== before?.text) {
    views.delete(selected);
    throw new Error("The Slack draft changed. Review the updated draft before publishing.");
  }
  const view = await claimLocally(group);
  if (publishable(view)) await submitInX(group, view);
}));
ui("check").addEventListener("click", () => void run(async () => {
  const { group } = await refreshSelection();
  views.set(selected, await recoverLocalClaim(await inspectGroup(api, settings, group)));
}));
ui("verify").addEventListener("click", () => void runPublishing(async () => {
  const suppliedLink = ui("published-link").value.trim();
  const { group } = await refreshSelection();
  const view = await recoverLocalClaim(await inspectGroup(api, settings, group));
  views.set(view.id, view);
  if (!view.openedHere || !view.attempted || view.pending) return;
  await navigator.locks.request(submissionKey(view), { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("This X submission is already being checked in another panel.");
    await verifyOnX(group, view, suppliedLink || view.matchedX || "");
  });
}));
ui("publish").addEventListener("click", () => void runPublishing(async () => {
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
  void runPublishing(async () => {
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
setInterval(() => {
  const now = Date.now();
  for (const time of document.querySelectorAll("time.queue-age")) time.textContent = queueAge(time.dataset.queuedAt, now);
}, 60000);

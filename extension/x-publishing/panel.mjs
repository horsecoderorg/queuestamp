import { memberPattern } from "../slack.mjs";
import { handlePattern, xLink } from "./publishing-queue.mjs";
import { cancelDraft, claimDraft, inspectGroup, loadQueue, previewGroup, queueStates, releaseAfterVerification, saveDraftReview, saveLink, saveParentReview, xDestination } from "./queue.mjs";
import { clickComposer } from "./x-composer.mjs";
import { inspectXSession } from "./x-session.mjs";
import { findPublication } from "./x-verification.mjs";
import { draftAvailableAt, earliestBatchTime, waitUntil } from "./batch.mjs";
import { interruptBatchReport, renderBatchReport } from "./batch-report.mjs";
import { queueAge, xEvidenceLabel } from "./queue-display.mjs";

export const defaults = { account: "", senders: [], receiptSenders: [] };

export function createXPublishingPanel(channel) {
  const { ui, show, api, saveSettings, run } = channel;

  const labels = {
    unchecked: "Unchecked", ready: "Ready", claimed: "Claimed", review: "Needs review",
    posted: "Receipt recorded", canceled: "Canceled", expired: "Expired", conflict: "Conflicting drafts",
    scheduled: "Scheduled", invalidTiming: "Invalid wait time", slackUnread: "Check incomplete",
  };
  let groups = [];
  let selected;
  let views = new Map();
  let loaded = false;
  let queueCheckedAt;
  let xSignIn;
  let showCanceled = false;
  const batchSelection = new Set();
  let batch;
  let batchReport;
  let presence;
  let presenceStopping = Promise.resolve();
  let queuePublishDrafts = [];

  function openSettings(open) {
    ui("x-settings").hidden = !open;
    ui("x-settings-button").setAttribute("aria-expanded", String(open));
  }

  function fillSettings() {
    for (const input of ui("x-settings-form").querySelectorAll("input[name]")) {
      const value = channel.settings[input.name];
      input.value = Array.isArray(value) ? value.join(", ") : value;
    }
  }

  function readSettings() {
    const entries = Object.fromEntries(new FormData(ui("x-settings-form")));
    const handle = entries.account.trim();
    const account = handle.replace(/^@/, "");
    const split = (value) => [...new Set(value.split(/[\s,]+/).filter(Boolean))];
    const senders = split(entries.senders);
    const receiptSenders = split(entries.receiptSenders);
    if (handle && !handlePattern.test(account)) throw new Error("Enter a valid X account handle.");
    if ([...senders, ...receiptSenders].some((id) => !memberPattern.test(id))) {
      throw new Error("Use Slack member or bot IDs in the sender fields.");
    }
    return { account, senders, receiptSenders };
  }

  function usable() {
    return channel.usable() && Boolean(channel.settings.account);
  }

  function postPresence({ channelId, send, instance }, event, line, { keepalive = false } = {}) {
    const envelope = { type: "queue_event", instance, ...event };
    const text = [line, "```", JSON.stringify(envelope), "```"].join("\n");
    return send("chat.postMessage", { channel: channelId, text }, false, { keepalive });
  }

  async function startPresence() {
    if (!usable() || !loaded || presence) return;
    const scope = `queue-presence:${channel.workspaceId}:${channel.settings.channel}:${channel.settings.publisher}`;
    const state = { channelId: channel.settings.channel, send: channel.snapshotApi(), controller: new AbortController() };
    presence = state;
    const pendingCount = groups.filter(([{ draft }]) => views.get(draft.id)?.state !== "canceled").length;
    try {
      await presenceStopping;
      await navigator.locks.request(scope, { signal: state.controller.signal }, async () => {
        if (presence !== state) return;
        const instance = await navigator.locks.request("queue-presence-instance", async () => {
          const { presenceInstance } = await chrome.storage.local.get("presenceInstance");
          if (presenceInstance) return presenceInstance;
          const created = crypto.randomUUID();
          await chrome.storage.local.set({ presenceInstance: created });
          return created;
        });
        if (presence !== state) return;
        state.instance = instance;
        const stopped = new Promise((resolve) => { state.release = resolve; });
        state.online = postPresence(state, { event: "queue-online", started_at: new Date().toISOString(),
          version: chrome.runtime.getManifest().version, pending_count: pendingCount }, "QueueStamp is online");
        await state.online;
        if (presence === state) show("presence-status", "");
        await stopped;
      });
    } catch (error) {
      if (presence === state) show("presence-status", `Slack presence could not be updated. ${error.message}`);
    } finally {
      if (presence === state) presence = undefined;
    }
  }

  function stopPresence(reason) {
    const state = presence;
    presence = undefined;
    state?.controller.abort();
    if (!state?.instance) return;
    const send = () => postPresence(state, { event: "queue-offline", at: new Date().toISOString(), reason },
      "QueueStamp is offline", { keepalive: reason === "panel_closed" });
    // Start the keepalive request before the browser unloads the panel.
    const offline = reason === "panel_closed" ? send() : state.online.then(send);
    presenceStopping = offline.catch((error) => {
      if (reason !== "panel_closed") show("presence-status", `Slack presence could not be updated. ${error.message}`);
    }).finally(state.release);
  }

  window.addEventListener("pagehide", () => stopPresence("panel_closed"));

  function first(group) {
    return previewGroup(group, channel.settings);
  }

  function claimKey(view) {
    return `claim:${channel.workspaceId}:${channel.settings.channel}:${channel.settings.publisher}:${view.sourceId ?? view.id}`;
  }

  function submissionKey(view) {
    return `${claimKey(view)}:submission:${view.step}`;
  }

  function completionKey(draft) {
    return `${claimKey(draft)}:published:${channel.settings.account.toLowerCase()}:${draft.ts}`;
  }

  function completionEntries(groups) {
    return Object.fromEntries(groups.flatMap((group) => group.map(({ draft }) => [completionKey(draft), true])));
  }

  function cancellationKey(draft) {
    return `${claimKey(draft)}:canceled:${draft.ts}`;
  }

  function cancellationEntries(group, view) {
    const receipt = { approval: first(group).approval, cancelReason: view.cancelReason ?? null };
    return Object.fromEntries(group.map(({ draft }) => [cancellationKey(draft), receipt]));
  }

  function pacingKey() {
    return `last-publication:${channel.workspaceId}:${channel.settings.channel}:${channel.settings.account.toLowerCase()}`;
  }

  async function waitForSingleDraft({ group, view }) {
    const draft = first(group);
    if (draft.availableAt > Date.now()) throw new Error("This Slack draft is still scheduled.");
    if (view.step) return;
    const key = pacingKey();
    const previous = (await chrome.storage.local.get(key))[key];
    await waitUntil(earliestBatchTime(draft, previous), undefined, (seconds) => {
      show("notice", `Waiting ${seconds}s for the publication interval…`);
    });
  }

  function batchReportKey() {
    return usable() ? `${pacingKey()}:${channel.settings.publisher}:report` : null;
  }

  function setBatchReportCollapsed(collapsed) {
    const toggle = ui("batch-report-toggle");
    const action = collapsed ? "Expand" : "Collapse";
    ui("batch-report-body").hidden = collapsed;
    toggle.textContent = action;
    toggle.setAttribute("aria-label", `${action} batch report`);
    toggle.setAttribute("aria-expanded", String(!collapsed));
  }

  async function reloadBatchReport() {
    const key = batchReportKey();
    batchReport = key ? (await chrome.storage.local.get(key))[key] : undefined;
    if (batchReport && ["running", "stopping"].includes(batchReport.state)) {
      const { held } = await navigator.locks.query();
      if (!held.some(({ name }) => name === `${pacingKey()}:batch`)) batchReport = interruptBatchReport(batchReport);
    }
    ui("batch-results").open = Boolean(batchReport?.items.some(({ status }) => ["review", "failed", "scheduled"].includes(status)));
  }

  async function saveBatchReport() {
    const key = batchReportKey();
    if (key) await chrome.storage.local.set({ [key]: batchReport }).catch(() => {});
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
    if (view.state !== "claimed" && !(view.state === "review" && (view.claimed || view.parentReview || view.reviewReason))) return view;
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

  async function rememberClaim(view) {
    await chrome.storage.local.set({ [claimKey(view)]: await fingerprint(view) });
  }

  async function claimLocally(group, options) {
    const view = await claimDraft(api, channel.settings, group, options);
    if (view.openedHere) await rememberClaim(view);
    views.set(view.id, view);
    return view;
  }

  async function requestXAccess() {
    if (!await chrome.permissions.request({ origins: ["https://x.com/*"] })) {
      throw new Error("Allow QueueStamp to access x.com to check your account or publish.");
    }
  }

  function signInToX() {
    xSignIn = { needsCheck: true };
    const account = channel.settings.account ? ` as @${channel.settings.account}` : "";
    return Object.assign(new Error(`Sign in to X${account} in this Chrome profile, then try again.`), { xSignInRequired: true });
  }

  async function waitForXTab(tabId, expectedPath) {
    const deadline = Date.now() + 15000;
    do {
      const tab = await chrome.tabs.get(tabId);
      if (tab.url?.startsWith("https://x.com/")) {
        const path = new URL(tab.url).pathname;
        if (!tab.pendingUrl && /^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path)) throw signInToX();
        if (expectedPath && !tab.pendingUrl && path.toLowerCase() === expectedPath.toLowerCase()) return;
        if (!expectedPath && tab.status === "complete") return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    throw new Error("The X tab did not finish loading. Make sure you are signed in to X.");
  }

  async function checkXSignIn() {
    xSignIn = undefined;
    renderXConnection();
    const tab = await chrome.tabs.create({ url: "https://x.com/home", active: false });
    try {
      await waitForXTab(tab.id);
      const [execution] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: inspectXSession });
      const status = execution?.result;
      if (status?.signedOut) throw signInToX();
      if (!status?.handle) throw new Error("QueueStamp couldn’t confirm your X sign-in. Open X in this Chrome profile and try again.");
      if (channel.settings.account && status.handle.toLowerCase() !== channel.settings.account.toLowerCase()) {
        throw new Error(`X is signed in as @${status.handle}. Switch to @${channel.settings.account} and try again.`);
      }
      xSignIn = { handle: status.handle };
      return status.handle;
    } catch (error) {
      xSignIn = { needsCheck: true };
      throw error;
    } finally {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }

  async function recordLink(group, view, link, options) {
    views.set(view.id, { ...view, matchedX: link, receiptUnconfirmed: true });
    ui("published-link").value = link;
    if (view.openedHere) {
      await chrome.storage.local.set({
        [submissionKey(view)]: { digest: await fingerprint(view), startedAt: view.startedAt ?? null, matchedX: link },
      });
    }
    const updated = await saveLink(api, channel.settings, group, view, link, options);
    views.set(view.id, updated);
    ui("receipt").reset();
    if (updated.state === "posted") {
      batchSelection.delete(view.id);
      await chrome.storage.local.set({ ...completionEntries([group]), [pacingKey()]: Date.now() });
      await chrome.storage.local.remove(claimKey(updated));
      show("notice", "Publication recorded in the original Slack thread.");
    } else if (updated.step === view.step) show("notice", "Slack already has this segment’s receipt.");
    else if (updated.state === "canceled") show("notice", "Segment recorded in Slack. The remaining thread stays canceled.");
    else if (updated.state === "review" || updated.pending) show("notice", "Segment saved. Check the Slack thread before continuing.");
    else show("notice", "Segment saved. The next segment is ready.");
    return updated;
  }

  async function findXLink(view, { suppliedLink = "", probe = false, checkParent = false, preferParent = false } = {}) {
    const quoting = Boolean(view.quoteOf);
    const targetId = view.target?.id ?? "";
    const replyTargetId = quoting ? "" : targetId;
    const account = channel.settings.account;
    const posts = `https://x.com/${account}`;
    const profile = replyTargetId ? `${posts}/with_replies` : posts;
    const ownThread = !quoting && view.target?.handle.toLowerCase() === account.toLowerCase();
    const parentFirst = !quoting && (ownThread || (preferParent && Boolean(view.target)));
    const exact = suppliedLink ? xLink(suppliedLink) : null;
    if (suppliedLink && (!exact || exact.handle.toLowerCase() !== account.toLowerCase() || exact.id === targetId)) {
      throw new Error(`Enter the published draft’s link from @${account}.`);
    }
    const checks = exact ? [[exact.url, 0]] : parentFirst
      ? [[view.target.url, 0], [posts, 1250], [view.target.url, 3500], [profile, 0]] : [[profile, 0], [profile, 2500], [profile, 7000]];
    const sources = probe && !exact ? [...checks.slice(0, ownThread ? 2 : 1), [profile, 0]] : checks;
    const notBefore = Math.floor(Math.max(Number(view.ts) * 1000, view.startedAt || 0) / 1000) * 1000;
    const options = { account, text: view.text, notBefore, targetId: replyTargetId, quoteId: quoting ? view.quoteOf : "" };
    let openedPage = checks[0][0];
    const tab = await chrome.tabs.create({ url: openedPage, active: parentFirst || Boolean(exact) });
    const navigate = async (page, { foreground = false, reload = true } = {}) => {
      if (foreground) await chrome.tabs.update(tab.id, { active: true });
      if (openedPage !== page) await chrome.tabs.update(tab.id, { url: page });
      else if (reload) await chrome.tabs.reload(tab.id);
      openedPage = page;
    };
    const lookup = async (candidate, inspectParent = false, timeout = candidate || ownThread ? 11000 : probe ? 2500 : 6500) => {
      await waitForXTab(tab.id, new URL(openedPage).pathname);
      const [execution] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: findPublication, injectImmediately: true,
        args: [{ ...options, page: openedPage, candidate, inspectParent }, timeout],
      });
      if (execution?.result?.accountMismatch) throw new Error(`Switch X to @${account} before continuing.`);
      return execution?.result;
    };

    show("notice", probe ? "Checking X for a copy of this draft…" : "Looking for the published draft on X…");
    let link;
    let reviewCandidate;
    let readable = false;
    let ambiguous = false;
    try {
      for (const [index, [page, delay]] of sources.entries()) {
        const lastCheck = index > 0 && index === sources.length - 1;
        if (probe && lastCheck && (readable || reviewCandidate)) break;
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        if (index) await navigate(page, { foreground: lastCheck, reload: !probe });
        const result = await lookup(exact?.url, false, lastCheck && probe ? 6500 : undefined);
        readable ||= Boolean(result?.readable);
        if (result?.ambiguous) {
          ambiguous = true;
          break;
        }
        if (result?.quoteMissing) {
          reviewCandidate = result.url;
          continue;
        }
        if (!result?.url) continue;
        reviewCandidate = undefined;
        if (!replyTargetId || exact) {
          link = result.url;
          break;
        }
        // X can omit the reply's conversation in a background tab.
        await navigate(result.url, { foreground: true });
        link = (await lookup(result.url))?.url;
        if (link) break;
        reviewCandidate = result.url;
      }
      if (!quoting && checkParent && probe && readable && !link && !reviewCandidate && !ambiguous && view.target) {
        if (openedPage !== view.target.url) await navigate(view.target.url, { foreground: true });
        else await chrome.tabs.update(tab.id, { active: true });
        const { parentState } = await lookup(undefined, true) ?? {};
        const reason = missingParentReason(parentState);
        if (reason) {
          throw Object.assign(new Error(reason), { parentDeleted: true });
        }
        if (parentState === "unavailable") {
          throw Object.assign(new Error("X says the reply target is unavailable. Check the target before publishing."), { itemReview: true });
        }
      }
    } finally {
      await chrome.tabs.remove(tab.id).catch(() => {});
      show("notice", "");
    }
    if (!link) {
      if (ambiguous) throw Object.assign(new Error("X showed multiple matches. Verify the exact published link."), { itemReview: true });
      if (exact) {
        throw new Error(quoting
          ? "X did not verify this link as a quote of the named post."
          : "X did not verify this link against the draft and its reply target.");
      }
      if (reviewCandidate) {
        const message = quoting
          ? "X showed matching text, but the published post did not quote the named post."
          : "X showed matching text, but the reply page did not confirm the exact parent.";
        throw Object.assign(new Error(message), { reviewCandidate, quoteMissing: quoting });
      }
      if (probe && readable) return null;
      if (probe) {
        throw Object.assign(new Error(`X didn’t finish loading @${account} for the duplicate check. Open X, make sure you’re signed in, and try again.`),
          { profileUnread: true });
      }
      if (readable) views.set(view.id, { ...view, xChecked: true });
      const message = view.attempted
        ? "X hasn’t confirmed the submission yet. Verify on X or paste the published link before retrying."
        : "X did not show one matching publication. Paste the published link to verify that exact post.";
      throw Object.assign(new Error(message), { itemReview: readable });
    }
    return link;
  }

  function missingParentReason(state) {
    if (state === "deleted") return "X says the reply target was deleted.";
    if (state === "missing") return "X says the reply target no longer exists.";
  }

  async function missingReviewParent(view) {
    const page = view.target.url;
    const tab = await chrome.tabs.create({ url: page, active: true });
    try {
      await waitForXTab(tab.id, new URL(page).pathname);
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: findPublication, injectImmediately: true,
        args: [{ account: channel.settings.account, text: view.text, page, targetId: view.target.id, inspectParent: true }, 2500],
      });
      return missingParentReason(result?.result?.parentState);
    } finally {
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }

  async function checkXPublication(group, view, options) {
    try {
      return { link: await findXLink(view, options) };
    } catch (error) {
      if (!error.reviewCandidate) throw error;
      let updated;
      try {
        updated = error.quoteMissing
          ? await saveDraftReview(api, channel.settings, group, view, error.message, rememberClaim, options)
          : await saveParentReview(api, channel.settings, group, view, error.reviewCandidate, rememberClaim, options);
      } catch (slackError) {
        throw new Error(`${error.message} Slack did not confirm a review note. ${slackError.message}`);
      }
      views.set(view.id, updated);
      if (updated.state === "posted") return { completed: updated };
      if (updated.state === "canceled") throw new Error("This draft was canceled in Slack.");
      throw Object.assign(new Error(`${error.message} Needs review was recorded in Slack.`), { reviewRecorded: true });
    }
  }

  async function verifyOnX(group, view, suppliedLink = "", onPublication) {
    const { link, completed } = await checkXPublication(group, view, { suppliedLink });
    if (link) onPublication?.();
    return completed ?? recordLink(group, view, link);
  }

  async function submitInX(group, view, signal, onPublication, options) {
    const draft = first(group);
    if (draftAvailableAt(draft, options) > Date.now()) throw new Error("This Slack draft is still scheduled.");
    if (draft.expiresAt !== null && draft.expiresAt < Date.now()) throw new Error("This reply expired before publication.");
    const destination = xDestination(view);
    if (!destination) {
      throw new Error(view.quoteOf
        ? "The X draft has missing text or an invalid quoted post."
        : "The X draft has missing text or an invalid reply target.");
    }
    const key = submissionKey(view);
    return navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("This X submission is already running in another panel.");
      const digest = await fingerprint(view);
      if (sameSubmission((await chrome.storage.local.get(key))[key], digest)) {
        views.set(view.id, { ...view, attempted: true });
        throw new Error("X may already have received this draft. Verify on X before trying again.");
      }

      const tab = await chrome.tabs.create({ url: destination });
      try {
        await waitForXTab(tab.id);
        if (signal?.aborted) return view;
        const startedAt = Date.now();
        const composerWaitMs = 15000;
        // Reserve the composer window in case the panel closes while the click is pending.
        await chrome.storage.local.set({ [key]: { digest, startedAt }, [pacingKey()]: startedAt + composerWaitMs });
        if (signal?.aborted) {
          await chrome.storage.local.remove(key);
          return view;
        }
        const attempt = { ...view, attempted: true, startedAt };
        views.set(view.id, attempt);
        const [execution] = await chrome.scripting.executeScript({
          target: { tabId: tab.id }, func: clickComposer,
          args: [{
            account: channel.settings.account,
            text: view.text,
            targetId: view.quoteOf ? "" : (view.target?.id ?? ""),
            quoteUrl: view.quoteOf ? (view.target?.url ?? "") : "",
          }, composerWaitMs],
        }).catch(() => []);
        await chrome.storage.local.set({ [pacingKey()]: Date.now() }).catch(() => {});
        if (execution?.result?.error || execution?.result?.signedOut) {
          await chrome.storage.local.remove(key);
          views.set(view.id, view);
          if (execution.result.signedOut) throw signInToX();
          throw Object.assign(new Error(execution.result.error), { itemReview: execution.result.itemReview });
        }
        // Give X time to finish sending the submission while we verify it.
        return await verifyOnX(group, attempt, "", execution?.result?.clicked ? onPublication : undefined);
      } finally {
        await chrome.tabs.remove(tab.id).catch(() => {});
      }
    });
  }

  function slackState(view) {
    if (view.state === "canceled") return labels.canceled;
    if (view.pending) return "Receipt pending";
    if (view.receiptUnconfirmed) return "Receipt unconfirmed";
    if (view.batchIssue) return "Needs review";
    return labels[view.state];
  }

  function badgeState(view) {
    return view.pending || view.receiptUnconfirmed || view.batchIssue ? "review" : view.state;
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
      if (view.state === "posted" || (view.state === "canceled" && !showCanceled)) continue;
      const node = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "draft-item";
      button.dataset.draft = item.id;
      button.disabled = channel.busy;
      button.setAttribute("aria-pressed", String(selected === item.id));
      const label = document.createElement("span");
      label.className = "draft-label";
      const kind = item.total > 1 ? `Thread · ${item.total} posts`
        : item.quoteOf ? `Quote of @${item.target.handle}`
        : item.target ? `Reply to @${item.target.handle}` : "Original post";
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
      state.className = "tag";
      state.dataset.state = badgeState(view);
      state.textContent = `Slack · ${slackState(view)}`;
      const evidence = document.createElement("span");
      evidence.className = "draft-label";
      evidence.textContent = xEvidenceLabel(view);
      if (view.xChecked) evidence.title = "No matching publication was visible during the X check.";
      const status = document.createElement("span");
      status.className = "draft-evidence";
      status.append(state);
      if (evidence.textContent) status.append(evidence);
      button.append(heading, text, status);
      if (item.waitMs > 0 || item.availableAt > now) {
        const timing = document.createElement("span");
        timing.className = "draft-label timing";
        timing.textContent = [item.availableAt > now ? new Date(item.availableAt).toLocaleString() : "",
          item.waitMs > 0 ? `${item.waitMs / 60000} min after previous job` : ""].filter(Boolean).join(" · ");
        button.append(timing);
      }
      button.addEventListener("click", () => {
        selected = item.id;
        ui("receipt").reset();
        show("error", "");
        show("notice", "");
        render();
        focusReview();
      });
      const selectedForBatch = document.createElement("input");
      selectedForBatch.type = "checkbox";
      selectedForBatch.className = "batch-choice";
      selectedForBatch.setAttribute("aria-label", `Select ${kind.toLowerCase()} ${item.text}`);
      selectedForBatch.checked = batchSelection.has(item.id);
      selectedForBatch.disabled = channel.busy || !canSelectDraft(view);
      selectedForBatch.addEventListener("change", () => {
        if (selectedForBatch.checked) batchSelection.add(item.id);
        else batchSelection.delete(item.id);
        show("batch-feedback", "");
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

  function focusReview() {
    const title = ui("review-title");
    title.focus({ preventScroll: true });
    title.scrollIntoView({ block: "nearest" });
  }

  function reviewUi() {
    const item = current();
    ui("review").hidden = !item;
    if (!item) return;
    const { view } = item;
    const canClaim = ["unchecked", "ready"].includes(view.state) && !view.pending;
    const canPublish = publishable(view);
    const canSave = Boolean(view.signature) && ["claimed", "review"].includes(view.state) && !view.pending;
    const canceled = view.state === "canceled";
    ui("draft-state").textContent = `Slack · ${slackState(view)}`;
    ui("draft-state").dataset.state = badgeState(view);
    show("draft-x-state", xEvidenceLabel(view));
    setQueueTime(ui("draft-age"), item.group[0].draft.ts);
    ui("review-title").textContent = view.total > 1
      ? `Thread · post ${Math.min((view.step ?? 0) + 1, view.total)} of ${view.total}`
      : view.quoteOf ? "Review quote" : view.target ? "Review reply" : "Review post";
    ui("draft-text").textContent = view.text ?? item.group[0].draft.texts[0];
    const target = ui("target");
    const publishedUrl = view.publishedUrl || view.matchedX;
    const candidate = view.parentReview?.candidate;
    target.hidden = !view.target && !publishedUrl && !candidate;
    target.href = publishedUrl || candidate || view.target?.url || "#";
    target.textContent = publishedUrl ? "View published post" : candidate ? "View possible match on X"
      : view.quoteOf ? `Open quoted post by @${view.target.handle}`
      : view.target ? `Open target post by @${view.target.handle}` : "";
    ui("claim").hidden = !canClaim;
    ui("check").hidden = canClaim || view.state === "posted" || canceled;
    ui("verify").hidden = canceled || view.pending || (!view.parentReview && !view.reviewReason &&
      (view.state !== "claimed" || (view.signature && !view.attempted)));
    ui("verify-canceled").hidden = !canceled || view.pending;
    ui("cancel-draft").hidden = !usable() || view.pending || ["posted", "canceled", "conflict", "slackUnread"].includes(view.state);
    ui("publish").hidden = !canPublish;
    ui("copy-draft").hidden = !canPublish;
    const destination = canPublish ? xDestination(view) : null;
    ui("open-x").hidden = channel.busy || !destination;
    ui("open-x").href = destination || "#";
    ui("receipt").hidden = !canSave && !(canceled && !view.pending);
    ui("release").hidden = !canSave || Boolean(view.step) || view.duplicateClaim || Boolean(view.matchedX || view.parentReview || view.reviewReason);
    ui("more-actions").hidden = !canPublish && ui("release").hidden;
    let hint = "";
    if (canceled) hint = view.cancelReason || "Recheck X to record an existing publication in Slack.";
    else if (view.state === "slackUnread") hint = view.checkIssue;
    else if (view.pending) hint = "A Slack receipt may be pending. Check its thread before clearing the 📝 reaction.";
    else if (view.batchIssue) hint = view.batchIssue;
    else if (view.parentReview) hint = "Publishing is paused for this draft and its copies. Verify the exact reply on X or cancel the draft.";
    else if (view.reviewReason) hint = view.reviewReason;
    else if (view.duplicateClaim) hint = "Multiple Slack copies have publishing activity. Check X and save the published link, or resolve the claims in Slack.";
    else if (view.attempted) hint = "Verify on X and save checks for a matching publication. You can also paste the published link.";
    else if (view.state === "conflict") hint = "This queue ID has inconsistent source messages. Resolve the drafts in Slack before publishing.";
    else if (view.state === "review") hint = "Check X for an earlier attempt. Save the published link, or return the draft after verifying it was never published.";
    else if (view.state === "claimed" && !view.openedHere) hint = "This draft is claimed. Continue on the device that started it, or check X before returning it.";
    show("draft-hint", hint);
  }

  function renderXConnection() {
    ui("x-service").dataset.status = xSignIn?.handle ? "ready" : xSignIn?.needsCheck ? "attention" : "";
    ui("x-status").textContent = xSignIn?.handle ? `Last verified @${xSignIn.handle}`
      : xSignIn?.needsCheck ? "Sign-in needs attention" : channel.settings.account ? `@${channel.settings.account} · unchecked` : "Sign-in unchecked";
  }

  function renderQueueSummary() {
    const active = groups.map(first).filter((item) => !["posted", "canceled"].includes((views.get(item.id) ?? item).state));
    const scheduled = scheduledDrafts(active).length;
    show("queue-summary", loaded ? `${active.length} active${scheduled ? ` · ${scheduled} scheduled` : ""}` : "");
    const updated = ui("queue-updated");
    updated.hidden = !queueCheckedAt;
    if (queueCheckedAt) {
      const checked = new Date(queueCheckedAt);
      updated.dateTime = checked.toISOString();
      updated.textContent = `Checked ${checked.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    }
  }

  function render() {
    renderXConnection();
    ui("load").textContent = loaded ? "Refresh queue" : "Load queue";
    ui("canceled-filter").hidden = !groups.some(([{ draft }]) => views.get(draft.id)?.state === "canceled");
    ui("show-canceled").checked = showCanceled;
    ui("show-canceled").disabled = channel.busy;
    queueUi();
    renderQueueSummary();
    reviewUi();
    renderBatchReport(batchReport, (id) => {
      selected = id;
      ui("receipt").reset();
      ui("published-link").value = views.get(id)?.matchedX ?? "";
      render();
      focusReview();
    }, ({ id, status }) => ["review", "failed", "scheduled", "waiting"].includes(status) &&
      groups.some(([{ draft }]) => draft.id === id));
    const count = ui("drafts").children.length;
    ui("empty").hidden = Boolean(count);
    ui("empty").textContent = !channel.usable() ? "Connect Slack to get started."
      : !channel.settings.account ? "Add an account in X settings to load drafts."
      : loaded ? "No active drafts in Slack." : "Load your approved drafts from Slack.";
    for (const button of ui("x-feature").querySelectorAll("button")) button.disabled = channel.busy;
    ui("load").disabled = channel.busy || !usable();
    ui("batch-report-toggle").disabled = false;
    renderBatchActions();
  }

  function canSelectDraft(view) {
    return !["posted", "canceled", "slackUnread"].includes(view.state);
  }

  function selectableDrafts() {
    return groups.map(first).filter((item) => canSelectDraft(views.get(item.id) ?? item));
  }

  function scheduledDrafts(drafts, now = Date.now()) {
    return drafts.filter((item) => item.availableAt > now);
  }

  function queuePublishEntries(now = Date.now()) {
    return selectableDrafts().filter((entry) => {
      const view = views.get(entry.id) ?? entry;
      return ["unchecked", "ready", "scheduled"].includes(view.state) && view.waitMs !== null &&
        !view.pending && !view.batchIssue && !view.receiptUnconfirmed &&
        (entry.approvedAt === undefined || entry.approvedAt <= now) &&
        (entry.expiresAt === null || entry.expiresAt >= now);
    });
  }

  function setBatchSelection(drafts) {
    batchSelection.clear();
    for (const { id } of drafts) batchSelection.add(id);
    show("batch-feedback", "");
    queueUi();
    renderBatchActions();
  }

  function batchEntries(mode, drafts = selectableDrafts()) {
    return drafts.filter((item) => {
      if (!batchSelection.has(item.id)) return false;
      const view = views.get(item.id) ?? item;
      if (mode === "verify" || mode === "cancel") return true;
      if (item.waitMs === null || ["expired", "invalidTiming", "conflict"].includes(view.state)) return false;
      return mode === "retry" || !(view.state === "review" || view.batchIssue) || Boolean(view.target);
    });
  }

  function canPublishEarly(entry, now) {
    return entry.availableAt > now && draftAvailableAt(entry, { publishEarly: true }) <= now;
  }

  function renderBatchActions() {
    ui("batch-actions").hidden = !usable() || !loaded;
    const count = batchSelection.size;
    const drafts = selectableDrafts();
    const publishEntries = batchEntries("publish", drafts);
    const publishCount = publishEntries.length;
    const retryCount = batchEntries("retry", drafts).length;
    const now = Date.now();
    const scheduled = scheduledDrafts(drafts, now);
    const canPublishQueue = count === 0 && queuePublishEntries(now).length > 0;
    ui("queue-publish").hidden = !canPublishQueue;
    ui("queue-publish").disabled = channel.busy;
    ui("batch-publish").hidden = canPublishQueue;
    ui("batch-utilities").hidden = count === 0;
    ui("batch-select-all").disabled = channel.busy || drafts.every(({ id }) => batchSelection.has(id));
    ui("batch-select-scheduled").disabled = channel.busy || scheduled.length === 0 ||
      (count === scheduled.length && scheduled.every(({ id }) => batchSelection.has(id)));
    ui("batch-clear-selection").disabled = channel.busy || count === 0;
    const canStartEarly = publishEntries.some((entry) => canPublishEarly(entry, now));
    ui("batch-publish-now").hidden = !canStartEarly;
    ui("batch-publish-now").disabled = channel.busy || !canStartEarly;
    ui("batch-count").textContent = `${count} selected`;
    const hint = count === 0 ? "Check the boxes beside the drafts you want to publish."
      : canStartEarly ? "Publish now skips scheduled start times for selected drafts. Waits between drafts still apply."
      : publishCount === count ? ""
      : publishCount ? `${publishCount} of ${count} selected drafts are eligible to publish.`
      : retryCount ? "Use Retry selected to recheck drafts on hold."
      : "Open a selected draft to see its queue status.";
    show("batch-hint", hint);
    for (const mode of ["publish", "retry", "cancel", "verify"]) {
      const eligible = mode === "publish" ? publishCount : mode === "retry" ? retryCount : batchEntries(mode, drafts).length;
      ui(`batch-${mode}`).disabled = channel.busy || eligible === 0;
    }
    ui("batch-stop").hidden = !batch;
    ui("batch-stop").disabled = !batch || batch.signal.aborted;
  }

  async function refreshSelection({ allowMissing = false } = {}) {
    if (!selected) throw new Error("Select a draft.");
    const latest = await loadQueue(api, channel.settings, { includeScheduled: true });
    const group = latest.find(([{ draft }]) => draft.id === selected);
    if (!group) {
      groups = groups.filter(([{ draft }]) => draft.id !== selected);
      batchSelection.delete(selected);
      if (allowMissing) return null;
      throw new Error("This draft no longer appears in the Slack queue.");
    }
    groups = groups.map((entry) => entry[0].draft.id === selected ? group : entry);
    return current();
  }

  async function processBatchItem(entry, mode, signal, onPublication) {
    selected = entry.id;
    const item = await refreshSelection({ allowMissing: true });
    if (!item) return "review";
    let { group } = item;
    if (first(group).approval !== entry.approval) {
      views.delete(entry.id);
      return "review";
    }
    const options = { publishEarly: entry.publishEarly };
    let view = await recoverLocalClaim(await inspectGroup(api, channel.settings, group, options));
    views.set(view.id, view);
    if (["posted", "canceled"].includes(view.state)) return view.state;
    if (signal.aborted) return;
    if (mode === "cancel") return cancelBatchItem(group, view);
    const publish = mode !== "verify";
    if (view.pending || view.state === "conflict") return "review";

    while (view.state !== "posted" && !signal.aborted) {
      const step = view.step;
      const held = view.state === "review" || (mode === "publish" && item.view.batchIssue);
      if (publish && held && mode !== "retry") {
        const reason = !view.quoteOf && view.target && !view.matchedX && !view.attempted && !view.parentReview?.candidate &&
          await missingReviewParent(view);
        if (reason && !signal.aborted) return cancelBatchItem(group, view, reason);
        views.set(view.id, { ...view, batchIssue: item.view.batchIssue });
        return "review";
      }
      if (publish && !["ready", "claimed", "review"].includes(view.state)) {
        return "review";
      }
      if (publish && view.state === "claimed" && !view.openedHere) {
        return "review";
      }

      let result;
      try {
        result = await checkXPublication(group, view, {
          ...options, suppliedLink: view.matchedX || "", probe: !view.attempted, checkParent: publish,
        });
      } catch (error) {
        if (!publish || signal.aborted) {
          if (signal.aborted) return;
          throw error;
        }
        if (error.parentDeleted) {
          return cancelBatchItem(group, view, error.message);
        }
        return deferBatchReview(group, view, error, options);
      }
      const { link, completed } = result;
      if (completed) return "posted";
      if (signal.aborted) return;
      if (link) {
        if (view.state === "ready") {
          view = await claimLocally(group, options);
          if (view.state === "posted") break;
          if (!view.openedHere) {
            views.set(view.id, { ...view, matchedX: link });
            return "review";
          }
        }
        if (!["claimed", "review"].includes(view.state) || (view.state === "claimed" && !view.openedHere)) {
          views.set(view.id, { ...view, matchedX: link });
          return "review";
        }
        view = await recordLink(group, view, link);
      } else if (!publish) {
        views.set(view.id, { ...view, xChecked: true });
        return;
      } else {
        if (view.state === "ready") {
          view = await claimLocally(group, options);
          if (view.state === "posted") break;
        } else {
          const latest = await recoverLocalClaim(await inspectGroup(api, channel.settings, group, options));
          if (latest.state === "posted") {
            view = latest;
            break;
          }
          if (latest.ts !== view.ts || latest.step !== view.step) {
            views.set(view.id, latest);
            return "review";
          }
          view = latest;
        }
        if (signal.aborted) return;
        if (view.state === "canceled") return "canceled";
        if (entry.expiresAt !== null && entry.expiresAt < Date.now()) {
          return deferBatchReview(group, view, Object.assign(new Error("This reply expired before it could be published."), { itemReview: true }), options);
        }
        const reviewedWithoutSubmission = mode === "retry" && view.state === "review" && view.openedHere &&
          !view.pending && !view.attempted && !view.claimElsewhere && !view.duplicateClaim && (view.reviewReason || view.parentReview);
        if (!publishable(view) && !reviewedWithoutSubmission) return "review";
        try {
          view = await submitInX(group, view, signal, onPublication, options);
        } catch (error) {
          return deferBatchReview(group, view, error, options);
        }
      }
      if (view.pending || (view.state === "review" && view.step === step)) return view.state === "posted" ? "posted" : "review";
      if (!publish || signal.aborted || view.state === "posted") break;
      const nextItem = await refreshSelection({ allowMissing: true });
      if (!nextItem) return "review";
      ({ group } = nextItem);
      if (first(group).approval !== entry.approval) return "review";
      const next = await recoverLocalClaim(await inspectGroup(api, channel.settings, group, options));
      if (next.state === "canceled") return "canceled";
      if (next.state !== "posted" && next.step !== view.step) {
        views.set(view.id, next);
        return "review";
      }
      view = next;
    }
    views.set(view.id, view);
    if (view.state === "posted") return "posted";
  }

  async function deferBatchReview(group, view, error, options) {
    if (error.reviewRecorded) return "review";
    if (!error.itemReview) throw error;
    const held = await saveDraftReview(api, channel.settings, group, view, error.message, rememberClaim, options);
    views.set(view.id, held);
    return held.state;
  }

  async function cancelInSlack(group, view, reason) {
    const canceled = await cancelDraft(api, channel.settings, group, view, rememberClaim, reason);
    views.set(view.id, canceled);
    if (canceled.state === "canceled") {
      await chrome.storage.local.set(cancellationEntries(group, canceled)).catch(() => {});
    }
    return canceled;
  }

  async function cancelBatchItem(group, view, reason) {
    return (await cancelInSlack(group, view, reason)).state;
  }

  function summarizeBatchItem(entry, outcome, error, stopped) {
    const view = views.get(entry.id);
    if (outcome === "posted" || view?.state === "posted") {
      return { status: "success", detail: "Publication recorded in Slack.", url: view?.publishedUrl };
    }
    if (outcome === "canceled" || view?.state === "canceled") {
      return { status: "canceled", detail: view?.cancelReason ?? "Cancellation recorded in Slack." };
    }
    if (error && !(view?.matchedX || view?.attempted || view?.pending || error.reviewRecorded)) {
      return { status: "failed", detail: error.message };
    }
    if (stopped && !outcome && !error && !view?.attempted) return { status: "waiting" };
    const detail = error?.message ?? view?.reviewReason ?? view?.batchIssue ??
      (view?.parentReview ? "X showed matching text. The exact reply parent still needs verification."
        : view?.pending ? "A Slack receipt is pending."
        : view?.xChecked ? "No matching publication was visible on X."
        : view?.state === "claimed" && !view.openedHere ? "This draft has an active claim on another device."
        : "Check the draft’s Slack and X status.");
    return { status: "review", detail: view?.matchedX ? `Verified on X. ${detail}` : detail };
  }

  async function runBatch(mode, { publishEarly = false, drafts = batchEntries(mode) } = {}) {
    const now = Date.now();
    const entries = drafts.map((entry) => publishEarly && canPublishEarly(entry, now)
      ? { ...entry, availableAt: draftAvailableAt(entry, { publishEarly }), publishEarly } : entry);
    const publishes = mode === "publish" || mode === "retry";
    const controller = new AbortController();
    let report;
    try {
      if (!entries.length) throw new Error("Select drafts eligible for this batch action.");
      show("batch-feedback", mode === "cancel" ? "Starting cancellation…" : "Starting batch. Checking access to X…");
      if (mode !== "cancel") await requestXAccess();
      await withWorkspaceLock(async () => {
        if (publishes) {
          show("batch-feedback", "Checking your X sign-in…");
          await checkXSignIn();
          startPresence();
        }
        const items = entries.map((entry) => {
          const title = entry.text.trim().split("\n", 1)[0];
          return { id: entry.id, title: title.length > 110 ? `${title.slice(0, 107)}…` : title, status: "waiting" };
        });
        const results = new Map(items.map((item) => [item.id, item]));
        report = { mode: publishEarly ? "publishNow" : mode, state: "running", startedAt: Date.now(), activity: "", items };
        if (publishes) report.newPosts = 0;
        batch = controller;
        batchReport = report;
        show("batch-feedback", "");
        ui("batch-results").open = false;
        render();
        ui("batch-report").scrollIntoView({ block: "start" });
        await saveBatchReport();
        while (entries.length && !controller.signal.aborted) {
          let index = 0;
          if (publishes) {
            const previous = (await chrome.storage.local.get(pacingKey()))[pacingKey()];
            const needsReview = ({ id }) => mode === "publish" && (views.get(id)?.state === "review" || views.get(id)?.batchIssue);
            const now = Date.now();
            const readyTimes = entries.map((entry) => publishEarly && entry.availableAt > now ? Infinity
              : needsReview(entry) ? entry.availableAt : earliestBatchTime(entry, previous));
            index = entries.findIndex((entry, position) => !needsReview(entry) && readyTimes[position] <= now);
            if (index < 0) index = readyTimes.findIndex((time) => time <= now);
            if (index < 0) {
              const nextTime = Math.min(...readyTimes);
              if (nextTime === Infinity) {
                for (const entry of entries) {
                  Object.assign(results.get(entry.id), {
                    status: "scheduled", availableAt: entry.availableAt,
                    detail: `Still queued. Available ${new Date(entry.availableAt).toLocaleString()}.`,
                  });
                }
                break;
              }
              const wakeAt = Math.min(nextTime, ...entries.filter(({ availableAt }) => availableAt > now).map(({ availableAt }) => availableAt));
              if (!await waitUntil(wakeAt, controller.signal, (seconds) => {
                show("batch-current", `Waiting ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} for the next scheduled draft.`);
              })) break;
              continue;
            }
          }
          const [entry] = entries.splice(index, 1);
          const result = results.get(entry.id);
          result.status = "working";
          report.activity = `${publishes ? "Checking and publishing" : mode === "cancel" ? "Canceling in Slack" : "Checking X"} · ${result.title}`;
          render();
          await saveBatchReport();
          let outcome;
          let failure;
          try {
            outcome = await processBatchItem(entry, mode, controller.signal, () => { report.newPosts += 1; });
          } catch (error) {
            if (publishes && error.xSignInRequired) {
              const view = views.get(entry.id);
              if (!(view?.attempted || view?.matchedX || view?.pending)) result.status = "waiting";
              throw error;
            }
            failure = error;
            if (!error.profileUnread) {
              const view = views.get(entry.id) ?? entry;
              views.set(entry.id, { ...view, batchIssue: error.message });
            }
          }
          Object.assign(result, summarizeBatchItem(entry, outcome, failure, controller.signal.aborted));
          if (result.status === "success" || result.status === "canceled") {
            batchSelection.delete(entry.id);
          }
          report.activity = "";
          render();
          await saveBatchReport();
        }
        const attention = items.filter(({ status }) => status === "review" || status === "failed");
        if (attention.length) {
          selected = attention[0].id;
          ui("published-link").value = views.get(selected)?.matchedX ?? "";
        }
        else if (!showCanceled && views.get(selected)?.state === "canceled") selected = undefined;
        ui("batch-results").open = Boolean(attention.length || items.some(({ status }) => status === "scheduled"));
        report.state = controller.signal.aborted ? "stopped" : "complete";
        report.finishedAt = Date.now();
        report.activity = "";
        await saveBatchReport();
        if (controller.signal.aborted) stopPresence("stopped");
      });
    } catch (error) {
      if (!report) {
        show("batch-feedback", error.message);
        return;
      }
      batchReport = { ...interruptBatchReport(report), state: "failed", finishedAt: Date.now(), activity: error.message };
      await saveBatchReport();
      stopPresence("paused");
      throw error;
    } finally {
      batch = undefined;
    }
  }

  ui("x-settings-button").addEventListener("click", () => openSettings(ui("x-settings").hidden));
  ui("x-settings-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void run(async () => {
      const previous = await saveSettings(readSettings());
      stopPresence("paused");
      await reset(previous);
      fillSettings();
      openSettings(false);
      show("notice", "X settings saved.");
      await refreshQueue();
    });
  });
  ui("check-x-sign-in").addEventListener("click", () => void run(async () => {
    await requestXAccess();
    show("notice", "Checking your X sign-in…");
    try {
      show("notice", `Signed in to X as @${await checkXSignIn()}.`);
    } catch (error) {
      show("notice", "");
      throw error;
    }
  }));
  async function refreshQueue({ announce = false } = {}) {
    if (!usable()) return;
    show("notice", "Checking Slack for drafts and receipts…");
    let history, cached, unchecked;
    try {
      history = await loadQueue(api, channel.settings, { includeScheduled: true });
      const keys = history.flatMap((group) => group.flatMap(({ draft }) => [completionKey(draft), cancellationKey(draft)]));
      cached = await chrome.storage.local.get(keys);
      unchecked = history.filter((group) => !group.some(({ draft }) => cached[completionKey(draft)]));
      views = await queueStates(api, channel.settings, unchecked);
    } finally {
      show("notice", "");
    }
    const posted = unchecked.filter(([{ draft }]) => views.get(draft.id).state === "posted");
    const canceledReceipts = {};
    for (const group of unchecked) {
      const id = group[0].draft.id;
      const view = views.get(id);
      if (view.state === "posted") continue;
      if (view.state === "canceled") {
        Object.assign(canceledReceipts, cancellationEntries(group, view));
        continue;
      }
      const receipt = group.map(({ draft }) => cached[cancellationKey(draft)])
        .find((entry) => entry?.approval === view.approval);
      if (receipt) views.set(id, { ...view, state: "canceled", cancelReason: receipt.cancelReason });
    }
    groups = unchecked.filter(([{ draft }]) => views.get(draft.id).state !== "posted");
    loaded = true;
    await chrome.storage.local.set(completionEntries(posted));
    if (Object.keys(canceledReceipts).length) await chrome.storage.local.set(canceledReceipts).catch(() => {});
    for (const id of batchSelection) {
      if (!views.has(id) || !canSelectDraft(views.get(id))) batchSelection.delete(id);
    }
    selected = undefined;
    ui("receipt").reset();
    await reloadBatchReport();
    queueCheckedAt = Date.now();
    const blocked = [...views.values()].filter((view) => view.state === "slackUnread").length;
    if (blocked) {
      show("notice", `Queue loaded. Slack checks are incomplete for ${blocked} ${blocked === 1 ? "draft" : "drafts"}. Open an affected row for details.`);
    } else if (!history.length && !channel.settings.senders.length) {
      show("notice", "No approved drafts found. Add ✅ to a plain-text draft or configure Trusted queue senders for drafts from an integration.");
    } else if (!unchecked.length) {
      show("notice", "No active drafts found.");
    }
    if (announce) startPresence();
  }
  ui("load").addEventListener("click", () => void run(() => refreshQueue({ announce: true })));
  ui("show-canceled").addEventListener("change", (event) => {
    showCanceled = event.target.checked;
    if (!showCanceled && current()?.view.state === "canceled") selected = undefined;
    render();
  });
  ui("close-review").addEventListener("click", () => {
    const previous = selected;
    selected = undefined;
    render();
    const row = [...ui("drafts").querySelectorAll(".draft-item")].find((button) => button.dataset.draft === previous);
    (row ?? ui("load")).focus();
  });
  ui("queue-publish").addEventListener("click", () => {
    queuePublishDrafts = queuePublishEntries();
    const count = queuePublishDrafts.length;
    if (!count) return;
    const scheduled = scheduledDrafts(queuePublishDrafts).length;
    const suffix = scheduled ? ` ${scheduled} will wait until their scheduled start.` : "";
    show("queue-publish-detail", `Publish ${count} approved ${count === 1 ? "draft" : "drafts"} from this queue.${suffix} Keep QueueStamp open until the batch finishes.`);
    ui("queue-publish-confirm").showModal();
  });
  ui("queue-publish-form").addEventListener("submit", (event) => {
    if (event.submitter?.value !== "publish") return;
    event.preventDefault();
    ui("queue-publish-confirm").close();
    const drafts = queuePublishDrafts;
    void run(() => runBatch("publish", { drafts }));
  });
  ui("batch-select-all").addEventListener("click", () => setBatchSelection(selectableDrafts()));
  ui("batch-select-scheduled").addEventListener("click", () => setBatchSelection(scheduledDrafts(selectableDrafts())));
  ui("batch-clear-selection").addEventListener("click", () => setBatchSelection([]));
  for (const mode of ["publish", "retry", "verify"]) {
    ui(`batch-${mode}`).addEventListener("click", () => void run(() => runBatch(mode)));
  }
  ui("batch-publish-now").addEventListener("click", () => {
    const now = Date.now();
    const earlyCount = batchEntries("publish").filter((draft) => canPublishEarly(draft, now)).length;
    if (!earlyCount) return;
    show("batch-early-detail", `Publish ${earlyCount} selected ${earlyCount === 1 ? "draft" : "drafts"} before the scheduled start time? The minimum interval and longer Slack waits still apply.`);
    ui("batch-early-confirm").showModal();
  });
  ui("batch-early-form").addEventListener("submit", (event) => {
    if (event.submitter?.value !== "publish") return;
    event.preventDefault();
    ui("batch-early-confirm").close();
    void run(() => runBatch("publish", { publishEarly: true }));
  });
  ui("batch-cancel").addEventListener("click", () => {
    const dialog = ui("batch-cancel-confirm");
    dialog.returnValue = "";
    show("batch-cancel-detail", `Cancel ${batchEntries("cancel").length} selected drafts in Slack? Existing posts on X stay published.`);
    dialog.showModal();
  });
  ui("batch-cancel-confirm").addEventListener("close", (event) => {
    if (event.target.returnValue === "cancel") void run(() => runBatch("cancel"));
  });
  ui("batch-report-toggle").addEventListener("click", () => {
    const collapsed = !ui("batch-report-body").hidden;
    setBatchReportCollapsed(collapsed);
    void chrome.storage.local.set({ batchReportCollapsed: collapsed }).catch(() => {});
  });
  ui("batch-stop").addEventListener("click", () => {
    if (!batch || !batchReport) return;
    batch?.abort();
    batchReport.state = "stopping";
    batchReport.activity = "Finishing the current check or Slack receipt.";
    render();
    void saveBatchReport();
  });
  ui("claim").addEventListener("click", () => void runPublishing(async () => {
    const before = current()?.group[0].message;
    await waitForSingleDraft(current());
    await checkXSignIn();
    const { group } = await refreshSelection();
    if (group[0].message.ts !== before?.ts || group[0].message.text !== before?.text) {
      views.delete(selected);
      throw new Error("The Slack draft changed. Review the updated draft before publishing.");
    }
    const view = await claimLocally(group);
    if (publishable(view)) {
      startPresence();
      await submitInX(group, view);
    }
  }));
  ui("check").addEventListener("click", () => void run(async () => {
    const { group } = await refreshSelection();
    views.set(selected, await recoverLocalClaim(await inspectGroup(api, channel.settings, group)));
  }));
  ui("cancel-draft").addEventListener("click", () => {
    const dialog = ui("cancel-confirm");
    dialog.returnValue = "";
    dialog.showModal();
  });
  ui("cancel-confirm").addEventListener("close", (event) => {
    if (event.target.returnValue !== "cancel") return;
    const before = current();
    if (!before) return;
    void run(() => withWorkspaceLock(async () => {
      const { group } = await refreshSelection();
      if (first(group).approval !== first(before.group).approval || first(group).ts !== first(before.group).ts) {
        throw new Error("The Slack draft changed. Review the updated draft before canceling.");
      }
      const view = await recoverLocalClaim(await inspectGroup(api, channel.settings, group));
      views.set(view.id, view);
      if (before.view.signature && (before.view.ts !== view.ts || before.view.step !== view.step || before.view.signature !== view.signature)) {
        throw new Error("The Slack state changed. Check the thread before canceling.");
      }
      await cancelInSlack(group, view);
      batchSelection.delete(view.id);
      if (!showCanceled) selected = undefined;
      show("notice", "Draft canceled in its original Slack thread.");
    }));
  });
  ui("verify").addEventListener("click", () => void runPublishing(async () => {
    const suppliedLink = ui("published-link").value.trim();
    const { group } = await refreshSelection();
    const view = await recoverLocalClaim(await inspectGroup(api, channel.settings, group));
    views.set(view.id, view);
    if (view.pending || (!view.parentReview && !view.reviewReason && (!view.openedHere || !view.attempted))) return;
    await navigator.locks.request(submissionKey(view), { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error("This X submission is already being checked in another panel.");
      await verifyOnX(group, view, suppliedLink || view.matchedX || view.parentReview?.candidate || "");
    });
  }));

  async function recheckCanceled(group, view, suppliedLink = "") {
    const link = await findXLink(view, { suppliedLink: suppliedLink || view.parentReview?.candidate || "", preferParent: true });
    await recordLink(group, view, link, { reconcileCanceled: true });
  }

  ui("verify-canceled").addEventListener("click", () => void runPublishing(async () => {
    const approval = first(current().group).approval;
    const { group } = await refreshSelection();
    if (first(group).approval !== approval) throw new Error("The Slack draft changed. Check the updated draft first.");
    const view = await inspectGroup(api, channel.settings, group);
    views.set(view.id, view);
    if (view.state === "canceled" && !view.pending) await recheckCanceled(group, view, ui("published-link").value.trim());
  }));

  ui("publish").addEventListener("click", () => void runPublishing(async () => {
    await waitForSingleDraft(current());
    await checkXSignIn();
    const { group, view: before } = await refreshSelection();
    const view = await recoverLocalClaim(await inspectGroup(api, channel.settings, group));
    views.set(selected, view);
    if (before.ts !== view.ts || before.signature !== view.signature || before.step !== view.step) {
      throw new Error("The Slack draft changed. Review the updated draft before publishing.");
    }
    if (publishable(view)) {
      startPresence();
      await submitInX(group, view);
    }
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
      const approval = first(current().group).approval;
      const { group, view: before } = await refreshSelection();
      const view = await recoverLocalClaim(await inspectGroup(api, channel.settings, group));
      views.set(view.id, view);
      if (view.state === "posted") {
        show("notice", "Publication is already recorded in Slack.");
        return;
      }
      if (view.state === "canceled" && !view.pending) {
        if (first(group).approval !== approval) throw new Error("The Slack draft changed. Check the updated draft first.");
        await recheckCanceled(group, view, link);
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
        const released = await releaseAfterVerification(api, channel.settings, group);
        views.set(selected, released);
        await chrome.storage.local.remove([claimKey(view), key]);
        show("notice", "Draft returned after verification.");
      });
    });
  });

  async function reset(previousSettings) {
    if (previousSettings.account !== channel.settings.account) xSignIn = undefined;
    groups = [];
    loaded = false;
    queueCheckedAt = undefined;
    batchSelection.clear();
    views = new Map();
    selected = undefined;
    await reloadBatchReport();
  }

  async function initialize() {
    fillSettings();
    const { batchReportCollapsed } = await chrome.storage.local.get("batchReportCollapsed");
    setBatchReportCollapsed(batchReportCollapsed === true);
    await reloadBatchReport();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    const key = batchReportKey();
    if (area !== "local" || !key || !changes[key] || batch) return;
    batchReport = changes[key].newValue;
    render();
  });
  setInterval(() => {
    const now = Date.now();
    for (const time of ui("x-feature").querySelectorAll("time[data-queued-at]")) time.textContent = queueAge(time.dataset.queuedAt, now);
  }, 60000);

  return {
    initialize, reset, render, refresh: refreshQueue, stopPresence,
    clearFeedback: () => show("batch-feedback", ""),
  };
}

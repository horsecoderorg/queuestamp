import { authorizeSlack, callbackUrl, channelPattern, clientIdPattern, memberPattern, slack, slackManifest } from "./slack.mjs";
import { createCloudStoragePanel, defaults as cloudDefaults } from "./cloud-storage/panel.mjs";
import { createXPublishingPanel, defaults as xDefaults } from "./x-publishing/panel.mjs";

const ui = (id) => document.getElementById(id);
let session;
const channel = {
  settings: { clientId: "", channel: "", publisher: "", ...xDefaults, ...cloudDefaults },
  get workspaceId() { return session?.teamId; },
  busy: false,
  ui, show, usable, api, snapshotApi, saveSettings, run,
};
const xPublishing = createXPublishingPanel(channel);
const cloudStorage = createCloudStoragePanel(channel);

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
  for (const input of ui("settings-form").querySelectorAll("input[name]")) {
    input.value = channel.settings[input.name];
  }
}

function readSlackSettings() {
  const entries = Object.fromEntries(new FormData(ui("settings-form")));
  const channelId = entries.channel.trim();
  const clientId = entries.clientId.trim();
  const publisher = entries.publisher.trim();
  if (!clientIdPattern.test(clientId)) throw new Error("Enter the Slack app’s OAuth Client ID.");
  if (!channelPattern.test(channelId)) throw new Error("Enter the Slack channel ID.");
  if (publisher && !memberPattern.test(publisher)) throw new Error("Use a Slack member ID for the connected account.");
  return { clientId, channel: channelId, publisher };
}

function usable() {
  const { settings } = channel;
  return Boolean(session && session.clientId === settings.clientId && session.userId === settings.publisher &&
    (!session.expires || session.expires > Date.now()));
}

function connectedToken() {
  if (!usable()) throw new Error("Connect Slack with the configured account to continue.");
  return session.token;
}

function api(method, params, read = false) {
  return slack(method, params, connectedToken(), read);
}

// An in-flight presence announcement must close on its original connection.
function snapshotApi() {
  const token = connectedToken();
  return (method, params, read, options) => slack(method, params, token, read, options);
}

async function saveSettings(changes, authorization) {
  const previous = channel.settings;
  const settings = { ...previous, ...changes };
  await chrome.storage.local.set(authorization ? { settings, session: authorization } : { settings });
  channel.settings = settings;
  if (authorization) session = authorization;
  return previous;
}

function render() {
  const connected = usable();
  ui("connection").textContent = connected ? `Connected to ${session.teamName}` : "Connect Slack to load your channel.";
  ui("slack-service").dataset.status = connected ? "ready" : "attention";
  const channelLink = ui("slack-channel-link");
  channelLink.hidden = !connected;
  if (connected) {
    channelLink.href = `https://app.slack.com/client/${encodeURIComponent(session.teamId)}/${encodeURIComponent(channel.settings.channel)}`;
  }
  ui("disconnect").hidden = !session;
  for (const button of ui("slack-service").querySelectorAll("button")) button.disabled = channel.busy;
  xPublishing.render();
  cloudStorage.render();
}

async function run(action, scope = "") {
  if (channel.busy) return;
  channel.busy = true;
  for (const id of ["error", "notice", "slack-error", "slack-notice", "cloud-error", "cloud-notice"]) show(id, "");
  xPublishing.clearFeedback();
  render();
  try {
    await action();
  } catch (error) {
    show(`${scope}error`, error.message || "Something went wrong.");
  } finally {
    channel.busy = false;
    render();
  }
}

const runSlack = (action) => run(action, "slack-");

ui("settings-button").addEventListener("click", () => openSettings(ui("settings").hidden));
ui("settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void runSlack(async () => {
    const entered = readSlackSettings();
    const previous = await saveSettings({ ...entered, publisher: entered.publisher || session?.userId || "" });
    xPublishing.stopPresence("paused");
    cloudStorage.reset();
    await xPublishing.reset(previous);
    fillSettings();
    show("slack-notice", "Slack settings saved.");
    if (usable()) {
      openSettings(false);
      await xPublishing.refresh();
    }
  });
});
ui("connect").addEventListener("click", () => void runSlack(async () => {
  const entered = readSlackSettings();
  const authorized = await authorizeSlack(entered.clientId);
  if (entered.publisher && entered.publisher !== authorized.userId) {
    throw new Error("Sign in with the configured Slack account.");
  }
  const previous = await saveSettings({ ...entered, publisher: authorized.userId }, authorized);
  xPublishing.stopPresence("disconnected");
  cloudStorage.reset();
  await xPublishing.reset(previous);
  fillSettings();
  openSettings(false);
  await xPublishing.refresh();
}));
ui("disconnect").addEventListener("click", () => void runSlack(async () => {
  xPublishing.stopPresence("disconnected");
  await chrome.storage.local.remove("session");
  session = undefined;
  cloudStorage.reset();
  await xPublishing.reset(channel.settings);
  openSettings(true);
}));
ui("copy-redirect").addEventListener("click", () => void runSlack(async () => {
  await navigator.clipboard.writeText(callbackUrl());
  show("slack-notice", "Redirect URL copied.");
}));
ui("copy-manifest").addEventListener("click", () => void runSlack(async () => {
  await navigator.clipboard.writeText(JSON.stringify(slackManifest(), null, 2));
  show("slack-notice", "Slack manifest copied.");
}));

ui("redirect").textContent = callbackUrl();
const stored = await chrome.storage.local.get(["settings", "session"]);
channel.settings = { ...channel.settings, ...stored.settings };
session = stored.session;
await xPublishing.initialize();
await cloudStorage.initialize();
fillSettings();
openSettings(!usable());
render();
if (usable()) void run(xPublishing.refresh);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.session && !changes.session.newValue) xPublishing.stopPresence("disconnected");
});

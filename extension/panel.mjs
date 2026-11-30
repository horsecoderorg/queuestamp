import { authorizeSlack, callbackUrl, channelPattern, clientIdPattern, memberPattern, slack, slackManifest } from "./slack.mjs";
import { createXPublishingPanel, defaults as xDefaults } from "./x-publishing/panel.mjs";

const ui = (id) => document.getElementById(id);
let session;
const channel = {
  settings: { clientId: "", channel: "", publisher: "", ...xDefaults },
  get workspaceId() { return session?.teamId; },
  busy: false,
  ui, show, usable, api, snapshotApi, run,
};
const xPublishing = createXPublishingPanel(channel);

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
    const value = channel.settings[input.name];
    input.value = Array.isArray(value) ? value.join(", ") : value;
  }
}

function parseSettings() {
  const entries = Object.fromEntries(new FormData(ui("settings-form")));
  const channelId = entries.channel.trim();
  const clientId = entries.clientId.trim();
  const publisher = entries.publisher.trim();
  if (!clientIdPattern.test(clientId)) throw new Error("Enter the Slack app’s OAuth Client ID.");
  if (!channelPattern.test(channelId)) throw new Error("Enter the Slack queue channel ID.");
  const xSettings = xPublishing.readSettings(entries);
  if (publisher && !memberPattern.test(publisher)) throw new Error("Use a Slack member ID for the connected account.");
  return { clientId, channel: channelId, publisher, ...xSettings };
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

function render() {
  const connected = usable();
  ui("connection").textContent = connected ? `Connected to ${session.teamName}` : "Connect Slack to load your channel.";
  ui("slack-service").dataset.status = connected ? "ready" : "attention";
  ui("disconnect").hidden = !session;
  for (const button of document.querySelectorAll("#settings-button, #settings button")) button.disabled = channel.busy;
  xPublishing.render();
}

async function run(action) {
  if (channel.busy) return;
  channel.busy = true;
  show("error", "");
  show("notice", "");
  xPublishing.clearFeedback();
  render();
  try {
    await action();
  } catch (error) {
    show("error", error.message || "Something went wrong.");
  } finally {
    channel.busy = false;
    render();
  }
}

ui("settings-button").addEventListener("click", () => openSettings(ui("settings").hidden));
ui("settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void run(async () => {
    const entered = parseSettings();
    const previousSettings = channel.settings;
    xPublishing.stopPresence("paused");
    channel.settings = { ...entered, publisher: entered.publisher || session?.userId || "" };
    await chrome.storage.local.set({ settings: channel.settings });
    await xPublishing.reset(previousSettings);
    show("notice", "Settings saved.");
    if (usable()) {
      openSettings(false);
      await xPublishing.refresh();
    }
  });
});
ui("connect").addEventListener("click", () => void run(async () => {
  const entered = parseSettings();
  const authorized = await authorizeSlack(entered.clientId);
  if (entered.publisher && entered.publisher !== authorized.userId) {
    throw new Error("Sign in with the configured Slack account.");
  }
  const previousSettings = channel.settings;
  xPublishing.stopPresence("disconnected");
  channel.settings = { ...entered, publisher: authorized.userId };
  session = authorized;
  await chrome.storage.local.set({ settings: channel.settings, session });
  await xPublishing.reset(previousSettings);
  fillSettings();
  openSettings(false);
  await xPublishing.refresh();
}));
ui("disconnect").addEventListener("click", () => void run(async () => {
  xPublishing.stopPresence("disconnected");
  await chrome.storage.local.remove("session");
  session = undefined;
  await xPublishing.reset(channel.settings);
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

ui("redirect").textContent = callbackUrl();
const stored = await chrome.storage.local.get(["settings", "session"]);
channel.settings = { ...channel.settings, ...stored.settings };
session = stored.session;
await xPublishing.initialize();
fillSettings();
openSettings(!usable());
render();
if (usable()) void run(xPublishing.refresh);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.session && !changes.session.newValue) xPublishing.stopPresence("disconnected");
});

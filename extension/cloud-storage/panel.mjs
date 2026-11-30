import { channelMessages } from "../slack.mjs";
import { copySource, executeCopy, reviewCopy } from "./copy.mjs";
import {
  connectDropbox, disconnectDropbox, driveConnection, dropboxConnection, dropboxRedirect, hasDriveClient, normalizeFolder,
} from "./providers.mjs";

export const defaults = { dropboxAppKey: "", dropboxFolderPath: "" };

export function createCloudStoragePanel(channel) {
  const { ui, show } = channel;
  const run = (action) => channel.run(action, "cloud-");
  const number = new Intl.NumberFormat();
  let driveLabel = "";
  let dropbox;
  let queue = [];
  let reviewed;

  function setup(open) {
    const form = ui("cloud-settings-form");
    form.elements.dropboxAppKey.value = channel.settings.dropboxAppKey;
    form.elements.dropboxFolderPath.value = channel.settings.dropboxFolderPath;
    ui("cloud-settings").hidden = !open;
    ui("cloud-settings-button").setAttribute("aria-expanded", String(open));
  }

  function render() {
    for (const control of ui("cloud-feature").querySelectorAll("button")) control.disabled = channel.busy;
    ui("cloud-connect-drive").disabled = channel.busy || !hasDriveClient();
    ui("cloud-connect-dropbox").disabled = channel.busy || !channel.settings.dropboxAppKey;
    ui("cloud-disconnect-dropbox").hidden = !dropbox;
    ui("cloud-load").disabled = channel.busy || !channel.usable();
    const driveStatus = driveLabel || (hasDriveClient() ? "Sign-in unchecked" : "OAuth setup required");
    ui("cloud-drive-status").textContent = driveStatus;
    ui("cloud-dropbox-status").textContent = dropbox?.account.label || "Sign-in required";
    ui("cloud-review").hidden = !reviewed;
  }

  function renderQueue() {
    const requestList = ui("cloud-requests");
    requestList.replaceChildren();
    for (const job of queue) {
      const item = document.createElement("li");
      const time = document.createElement("time");
      const posted = new Date(Number(job.ts) * 1000);
      time.dateTime = posted.toISOString();
      time.textContent = posted.toLocaleString();
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary";
      button.textContent = "Review copy";
      button.addEventListener("click", () => void run(async () => {
        reviewed = undefined;
        const approval = await reviewCopy(channel.api, job, getDrive, requireDropbox, channel.settings.dropboxFolderPath);
        if (approval.receipt) {
          finish(job, approval.receipt);
          return;
        }
        reviewed = { job, approval };
        ui("cloud-review-name").textContent = approval.file.name;
        ui("cloud-review-size").textContent = `${number.format(approval.file.size)} bytes`;
        ui("cloud-review-source").textContent = approval.driveLabel;
        ui("cloud-review-destination").textContent = `${approval.dropboxLabel} · ${approval.path}`;
        ui("cloud-copy").textContent = approval.recovering ? "Recover copy" : "Approve and copy";
        ui("cloud-review").hidden = false;
        ui("cloud-review-title").focus();
      }));
      item.append(time, button);
      requestList.append(item);
    }
  }

  function reset() {
    reviewed = undefined;
    queue = [];
    renderQueue();
    show("cloud-empty", channel.usable() ? "Load copy requests from Slack." : "Connect Slack to load copy requests.");
  }

  async function initialize() {
    ui("cloud-dropbox-redirect").textContent = dropboxRedirect();
    dropbox = await dropboxConnection(channel.settings.dropboxAppKey);
    setup(false);
    reset();
  }

  async function requireDropbox() {
    dropbox = await dropboxConnection(channel.settings.dropboxAppKey);
    if (!dropbox) {
      setup(true);
      throw new Error("Connect Dropbox in Cloud storage settings.");
    }
    return dropbox;
  }

  async function getDrive() {
    const drive = await driveConnection();
    driveLabel = drive.label;
    return drive;
  }

  function finish(job, receipt) {
    queue = queue.filter((item) => item !== job);
    reviewed = undefined;
    renderQueue();
    show("cloud-empty", queue.length ? "" : "No more requests in this view.");
    show("cloud-notice", `Verified in Dropbox and recorded in Slack · ${receipt}`);
  }

  ui("cloud-settings-button").addEventListener("click", () => setup(ui("cloud-settings").hidden));
  ui("cloud-settings-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void run(async () => {
      const entries = new FormData(ui("cloud-settings-form"));
      const appKey = entries.get("dropboxAppKey").trim();
      if (!/^[a-z0-9]+$/i.test(appKey)) throw new Error("Enter the app key from the Dropbox App Console.");
      const folderPath = normalizeFolder(entries.get("dropboxFolderPath"));
      const previous = await channel.saveSettings({ dropboxAppKey: appKey, dropboxFolderPath: folderPath });
      if (previous.dropboxAppKey !== appKey) {
        dropbox = undefined;
        await disconnectDropbox();
      }
      reviewed = undefined;
      show("cloud-notice", "Cloud storage settings saved.");
    });
  });
  ui("cloud-connect-drive").addEventListener("click", () => void run(async () => {
    reviewed = undefined;
    driveLabel = "";
    driveLabel = (await driveConnection(true)).label;
  }));
  ui("cloud-connect-dropbox").addEventListener("click", () => void run(async () => {
    reviewed = undefined;
    await connectDropbox(channel.settings.dropboxAppKey);
    await requireDropbox();
  }));
  ui("cloud-disconnect-dropbox").addEventListener("click", () => void run(async () => {
    await disconnectDropbox();
    reviewed = undefined;
    dropbox = undefined;
  }));
  ui("cloud-load").addEventListener("click", () => void run(async () => {
    reset();
    const { channel: channelId, publisher } = channel.settings;
    const requests = [];
    for await (const message of channelMessages(channel.api, channelId)) {
      const source = copySource(message);
      if (source) requests.push({
        workspace: channel.workspaceId, channel: channelId, publisher, ts: message.ts, sender: message.user, source,
      });
    }
    queue = requests;
    renderQueue();
    show("cloud-empty", queue.length ? "" : "No supported copy requests found in this channel.");
  }));
  ui("cloud-close-review").addEventListener("click", () => {
    reviewed = undefined;
    render();
  });
  ui("cloud-copy").addEventListener("click", () => void run(async () => {
    if (!reviewed) return;
    const { job, approval } = reviewed;
    reviewed = undefined;
    const receipt = await executeCopy(channel.api, job, approval, getDrive, await requireDropbox());
    finish(job, receipt);
  }));

  return { render, reset, initialize };
}

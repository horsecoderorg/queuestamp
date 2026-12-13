import { readGradeReport } from "./report.mjs";
import { collectDashboard, joinDashboardRows } from "./activity.mjs";
import { createSpreadsheet, saveSnapshot } from "./sheets.mjs";

const origin = "https://app.schoology.com/*";
const sheetKey = "schoologySpreadsheetId";
const setup = document.querySelector("#schoology-setup");
const connected = document.querySelector("#schoology-connected");
const connection = document.querySelector("#schoology-connection");
const connect = document.querySelector("#schoology-connect");
const reconnect = document.querySelector("#schoology-reconnect");
const sync = document.querySelector("#schoology-sync");
const sheet = document.querySelector("#schoology-sheet");
const status = document.querySelector("#schoology-status");

const { [sheetKey]: initialSpreadsheetId } = await chrome.storage.local.get(sheetKey);
let spreadsheetId = initialSpreadsheetId;
let busy = false;

function render() {
  sync.disabled = busy || !spreadsheetId;
  connect.disabled = busy;
  reconnect.disabled = busy;
  setup.hidden = Boolean(spreadsheetId);
  connected.hidden = !spreadsheetId;
  connection.hidden = !spreadsheetId;
  if (spreadsheetId) {
    sheet.href = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`;
  }
}

async function run(message, action) {
  if (busy) return;
  busy = true;
  status.hidden = false;
  status.classList.remove("error");
  status.textContent = message;
  render();
  try {
    status.textContent = await action();
  } catch (error) {
    status.classList.add("error");
    status.textContent = error.message || "The Schoology action failed.";
  } finally {
    busy = false;
    render();
  }
}

const connectSheets = () => run("Connecting to Google Sheets…", async () => {
  const { token } = await chrome.identity.getAuthToken({ interactive: true });
  if (!token) throw new Error("Google did not authorize the connection.");

  await navigator.locks.request(sheetKey, async () => {
    ({ [sheetKey]: spreadsheetId } = await chrome.storage.local.get(sheetKey));
    if (!spreadsheetId) {
      spreadsheetId = await createSpreadsheet(token);
      await chrome.storage.local.set({ [sheetKey]: spreadsheetId });
    }
  });
  return "Google Sheets connected.";
});
connect.addEventListener("click", connectSheets);
reconnect.addEventListener("click", connectSheets);

sync.addEventListener("click", () => run("Reading the Schoology Grade Report…", async () => {
  if (!await chrome.permissions.request({ origins: [origin] })) {
    throw new Error("Allow QueueStamp to read Schoology when Chrome asks.");
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = new URL(tab?.url ?? "about:blank");
  if (url.origin !== "https://app.schoology.com" || !/^\/parent\/grades_attendance\/grades\/?$/.test(url.pathname)) {
    throw new Error("Open the Schoology parent Grade Report in the active tab.");
  }

  let token;
  try {
    ({ token } = await chrome.identity.getAuthToken({ interactive: false }));
  } catch {
    throw new Error("Reconnect Google Sheets and try again.");
  }
  if (!token) throw new Error("Reconnect Google Sheets and try again.");

  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: readGradeReport,
  });
  if (!result) throw new Error("The Grade Report could not be read. Reload it and try again.");
  status.textContent = "Reading student activity and upcoming work…";
  const source = await collectDashboard();
  const dashboard = joinDashboardRows(source, result);
  await navigator.locks.request(sheetKey, () => saveSnapshot(token, spreadsheetId, { ...result, ...dashboard }));
  const counts = `Saved ${result.courseCount} courses, ${result.assignments.length} assignments, ${dashboard.submissions.length} activity items, and ${dashboard.dueItems.length} due items.`;
  return source.activityIncomplete ? `${counts} The submission feed did not finish loading. Activity includes only Recently Completed items.` : counts;
}));

render();

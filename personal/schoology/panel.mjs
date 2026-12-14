import { readGradeReport } from "./report.mjs";
import { collectDashboard, joinDashboardRows } from "./activity.mjs";
import { collectAssignmentSubmissions, summarizeAssignmentSubmissions } from "./submissions.mjs";
import { createSpreadsheet, getLastSnapshotTime, saveSnapshot } from "./sheets.mjs";
import { checkSchoologySession, formatLastSync, isGradeReport, openSchoologyGradeReport, schoologyOrigin } from "./status.mjs";

const sheetKey = "schoologySpreadsheetId";
const lastSyncKey = "schoologyLastSync";
const setup = document.querySelector("#schoology-setup");
const connected = document.querySelector("#schoology-connected");
const connection = document.querySelector("#schoology-connection");
const connect = document.querySelector("#schoology-connect");
const reconnect = document.querySelector("#schoology-reconnect");
const sync = document.querySelector("#schoology-sync");
const sheet = document.querySelector("#schoology-sheet");
const status = document.querySelector("#schoology-status");
const panel = document.querySelector("#schoology-panel");
const check = document.querySelector("#schoology-check");
const lastSync = document.querySelector("#schoology-last-sync");

const { [sheetKey]: initialSpreadsheetId, [lastSyncKey]: cachedSync } =
  await chrome.storage.local.get([sheetKey, lastSyncKey]);
let spreadsheetId = initialSpreadsheetId;
let busy = false;
let checking = false;
let schoologyCheck = 0;
let sheetsCheck = 0;
let lastSavedAt = cachedSync?.sheetId === initialSpreadsheetId ? cachedSync?.timestamp : undefined;

function connectionStatus(service, state, message) {
  document.querySelector(`#${service}-service`).dataset.status = state;
  document.querySelector(`#${service}-session`).textContent = message;
}

function showLastSync() {
  if (lastSavedAt) {
    lastSync.dateTime = lastSavedAt;
    lastSync.textContent = formatLastSync(lastSavedAt);
  } else {
    lastSync.removeAttribute("datetime");
    lastSync.textContent = lastSavedAt === null ? "No snapshot yet" : "Unavailable";
  }
}

async function rememberSnapshot(timestamp, cache = true) {
  if (lastSavedAt === undefined || (timestamp && (!lastSavedAt || Date.parse(timestamp) > Date.parse(lastSavedAt)))) {
    lastSavedAt = timestamp;
    if (cache && timestamp && spreadsheetId) {
      const sheetId = spreadsheetId;
      await navigator.locks.request(lastSyncKey, async () => {
        const { [lastSyncKey]: previous } = await chrome.storage.local.get(lastSyncKey);
        if (previous?.sheetId !== sheetId || Date.parse(previous.timestamp) < Date.parse(timestamp)) {
          await chrome.storage.local.set({ [lastSyncKey]: { sheetId, timestamp } });
        }
      }).catch(() => {});
    }
  }
  showLastSync();
}

async function refreshSchoology(verify = false) {
  const request = ++schoologyCheck;
  let result;
  try {
    result = await checkSchoologySession({ verify });
  } catch {
    result = { state: "attention", message: "Could not check Schoology" };
  }
  if (request === schoologyCheck) connectionStatus("schoology", result.state, result.message);
}

function showSheetsError(error) {
  const message = [401, 403].includes(error.httpStatus) ? "Reconnect Google Sheets"
    : error.httpStatus === 404 ? "Snapshot sheet unavailable" : "Could not verify Sheets access";
  connectionStatus("schoology-sheets", "attention", message);
}

async function refreshSheets(authorizedToken) {
  const request = ++sheetsCheck;
  if (!spreadsheetId) {
    connectionStatus("schoology-sheets", "attention", "Not connected");
    await rememberSnapshot(null);
    return false;
  }

  let token = authorizedToken;
  if (!token) {
    try {
      ({ token } = await chrome.identity.getAuthToken({ interactive: false }));
    } catch {}
  }
  if (request !== sheetsCheck) return false;
  if (!token) {
    connectionStatus("schoology-sheets", "attention", "Reconnect Google Sheets");
    showLastSync();
    return false;
  }

  try {
    const timestamp = await getLastSnapshotTime(token, spreadsheetId);
    if (request !== sheetsCheck) return false;
    await rememberSnapshot(timestamp);
    if (request !== sheetsCheck) return false;
    connectionStatus("schoology-sheets", "ready", "Connected");
    return true;
  } catch (error) {
    if (request === sheetsCheck) {
      showSheetsError(error);
      showLastSync();
    }
    return false;
  }
}

async function checkConnections() {
  if (busy || checking || panel.hidden) return;
  checking = true;
  render();
  try {
    await Promise.all([refreshSchoology(true), refreshSheets()]);
  } finally {
    checking = false;
    render();
  }
}

function render() {
  sync.disabled = busy || !spreadsheetId;
  connect.disabled = busy;
  reconnect.disabled = busy;
  check.disabled = busy || checking;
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
    if (error.code === "schoology-sign-in") {
      ++schoologyCheck;
      connectionStatus("schoology", "attention", "Sign in to Schoology");
    }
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
  if (!await refreshSheets(token)) throw new Error("Google authorized QueueStamp, but the snapshot sheet could not be checked.");
  return "Google Sheets connected.";
});
connect.addEventListener("click", connectSheets);
reconnect.addEventListener("click", connectSheets);

sync.addEventListener("click", () => run("Opening the Schoology Grade Report…", async () => {
  if (!await chrome.permissions.request({ origins: [schoologyOrigin] })) {
    throw new Error("Allow QueueStamp to read Schoology when Chrome asks.");
  }
  return navigator.locks.request(sheetKey, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("Another QueueStamp panel is already using the snapshot sheet.");

    let token;
    try {
      ({ token } = await chrome.identity.getAuthToken({ interactive: false }));
    } catch {}
    if (!token) {
      ++sheetsCheck;
      connectionStatus("schoology-sheets", "attention", "Reconnect Google Sheets");
      throw new Error("Reconnect Google Sheets and try again.");
    }

    ++schoologyCheck;
    const tab = await openSchoologyGradeReport((step) => {
      const signIn = step === "sign-in";
      connectionStatus("schoology", "attention", signIn ? "Sign in to Schoology" : "Select your child");
      status.textContent = signIn
        ? "Finish signing in in the Schoology tab. Sync will resume when your Grade Report opens."
        : "Select your child in Schoology. Sync will resume when your Grade Report opens.";
    });
    connectionStatus("schoology", "ready", "Signed in · Grade Report active");
    status.textContent = "Reading the Schoology Grade Report…";
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: readGradeReport,
    });
    if (!result) throw new Error("The Grade Report could not be read. Reload it and try again.");
    status.textContent = "Reading student activity and upcoming work…";
    const source = await collectDashboard();
    const dashboard = joinDashboardRows(source, result);
    status.textContent = "Checking submission details for recent and due work…";
    const assignmentSubmissions = await collectAssignmentSubmissions(dashboard, result.student, tab.id, result);
    const assignments = summarizeAssignmentSubmissions(result.assignments, dashboard.submissions, assignmentSubmissions);
    const syncStatus = [...dashboard.syncStatus,
      { source: "grade_report_assignments", state: "observed", rowCount: assignments.length },
      { source: "course_grades", state: "observed", rowCount: result.grades.length,
        note: `${result.grades.filter(({ grade }) => grade).length} grade values shown` },
      { source: "assignment_details", state: assignmentSubmissions.length ? "sampled" : "not_observed",
        rowCount: assignmentSubmissions.length,
        note: `${assignments.filter(({ submissionStatus }) => submissionStatus === "submitted").length} Grade Report assignments with positive submission evidence` },
    ];
    ++sheetsCheck;
    try {
      await saveSnapshot(token, spreadsheetId, { ...result, ...dashboard, assignments, assignmentSubmissions, syncStatus });
    } catch (error) {
      showSheetsError(error);
      throw error;
    }
    connectionStatus("schoology-sheets", "ready", "Connected");
    await rememberSnapshot(result.capturedAt);
    const counts = `Saved ${result.courseCount} courses, ${result.assignments.length} assignments, ${dashboard.submissions.length} activity items, ${dashboard.dueItems.length} due items, and ${assignmentSubmissions.length} assignment submission observations.`;
    return syncStatus.some(({ state }) => state === "not_observed" || state === "empty_unconfirmed")
      ? `${counts} Check Sync Status for sources that could not be confirmed.` : counts;
  });
}));

render();
if (lastSavedAt !== undefined) showLastSync();

chrome.storage.onChanged.addListener((changes, area) => {
  const last = changes[lastSyncKey]?.newValue;
  if (area === "local" && last?.sheetId === spreadsheetId && last?.timestamp) {
    void rememberSnapshot(last.timestamp, false);
  }
});
check.addEventListener("click", () => void checkConnections());
new MutationObserver(() => void checkConnections()).observe(panel, { attributeFilter: ["hidden"] });
chrome.tabs.onActivated.addListener(() => {
  if (!panel.hidden && !busy) void refreshSchoology();
});
chrome.tabs.onUpdated.addListener((_, change, tab) => {
  if (!panel.hidden && !busy && change.status === "complete" && (tab.active || isGradeReport(tab.url))) {
    void refreshSchoology();
  }
});
setInterval(() => {
  if (!panel.hidden && lastSavedAt !== undefined) showLastSync();
}, 30000);
void checkConnections();

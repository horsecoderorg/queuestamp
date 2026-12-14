import { isSchoologySignIn } from "./status.mjs";

const host = "https://app.schoology.com";

function assignmentTarget(rawUrl) {
  if (!rawUrl) return null;
  const url = new URL(rawUrl);
  if (url.origin !== host) return null;
  const path = url.searchParams.get("url") ?? url.pathname;
  const item = path.match(/(?:^|\/)(?:assignment|assessments)\/(\d+)(?:\/info)?\/?$/)?.[1];
  return item ? { item, url: url.href } : null;
}

export function submissionCandidates(dashboard, report) {
  const items = new Map();
  for (const row of [...dashboard.submissions, ...dashboard.dueItems]) {
    if (row.status === "event") continue;
    const target = assignmentTarget(row.sourceUrl);
    if (!target) continue;
    const candidate = { courseId: row.courseId, courseName: row.courseName,
      assignmentId: row.assignmentId, title: row.title, sourceUrl: target.url,
      hasActivity: row.kind === "submitted" || row.kind === "recently_completed" };
    const existing = items.get(target.item);
    if (!existing || (!existing.assignmentId && candidate.assignmentId)) {
      items.set(target.item, { ...candidate, hasActivity: candidate.hasActivity || Boolean(existing?.hasActivity) });
    } else if (candidate.hasActivity) {
      existing.hasActivity = true;
    }
  }
  if (report) {
    const captured = Date.parse(report.capturedAt);
    const day = 86400000;
    for (const row of report.assignments) {
      const item = row.assignmentId.match(/^I-(\d+)$/)?.[1];
      const dueDate = row.due.match(/^\d{1,2}\/\d{1,2}\/\d{2,4}(?=\s|$)/)?.[0];
      const due = Date.parse(dueDate);
      if (!item || items.has(item) || !(due >= captured - 15 * day && due <= captured + 7 * day)) continue;
      if (row.score != null && row.status !== "Missing") continue;
      items.set(item, {
        courseId: row.courseId, courseName: row.courseName, assignmentId: row.assignmentId,
        title: row.assignment, sourceUrl: `${host}/assignment/${item}`, hasActivity: false,
      });
    }
  }
  return [...items.values()];
}

export function readAssignmentSubmission(student) {
  const text = (el) => (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
  const banner = document.querySelector("#child-session-banner");
  if (!banner) return { pending: true };
  if (text(banner) !== student) return { wrongStudent: true };

  const panel = document.querySelector(".drop-item-display-own");
  if (panel) {
    const records = [...panel.querySelectorAll("li")].flatMap((row) => {
      const link = row.querySelector(".dropbox-view-link");
      if (!link?.querySelector(".revision-num")) return [];
      const timestamp = [...row.querySelectorAll("span.visually-hidden")]
        .map(text).find((label) => /^[A-Z][a-z]+ \d{1,2}, \d{4} at \d/i.test(label)) ?? "";
      return [{
        evidence: "assignment_submission", status: "Submitted",
        timeliness: text(link.querySelector(".submission-status")), submittedAt: timestamp,
      }];
    });
    if (records.length) return { records };
    const explicit = /^not submitted[.!]?$/i.test(text(panel.querySelector(".submission-status")));
    return { records: [explicit
      ? { evidence: "explicit_submission_status", status: "Not submitted" }
      : { evidence: "no_submission_shown" }] };
  }

  const tables = new Set([...document.querySelectorAll(".attempt-table-column-header")]
    .map((header) => header.closest("article")).filter(Boolean));
  if (tables.size) {
    const records = [];
    for (const table of tables) {
      const fields = new Map([...table.querySelectorAll(".attempt-table-column-header")]
        .map((header) => [text(header).toLowerCase(), text(header.parentElement?.parentElement?.querySelector(".attempt-table-cell"))]));
      if (fields.get("status")) {
        records.push({
          evidence: "assessment_attempt", status: fields.get("status"),
          attempt: fields.get("attempt") ?? "", modifiedAt: fields.get("last modified") ?? "",
        });
      }
    }
    if (records.length) return { records };
  }

  return { pending: true };
}

async function readPage(item, student, foregroundFrom) {
  const tab = await chrome.tabs.create({ url: item.sourceUrl, active: false });
  let broughtForward = false;
  try {
    if (foregroundFrom !== undefined) {
      if (!(await chrome.tabs.get(foregroundFrom)).active) return null;
      await chrome.tabs.update(tab.id, { active: true });
      broughtForward = true;
    }
    const deadline = Date.now() + 8500;
    let reachedAssignment = false;
    do {
      const current = await chrome.tabs.get(tab.id);
      if (isSchoologySignIn(current.pendingUrl || current.url)) return { signedOut: true };
      if (current.status === "complete" && !current.pendingUrl && assignmentTarget(current.url)) {
        reachedAssignment = true;
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId: tab.id }, func: readAssignmentSubmission, args: [student],
        });
        if (result?.wrongStudent) return result;
        if (result?.records) return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    } while (Date.now() < deadline);
    return { records: [{ evidence: reachedAssignment ? "no_submission_fields_shown" : "page_unavailable" }] };
  } finally {
    if (broughtForward && (await chrome.tabs.get(tab.id).catch(() => null))?.active) {
      await chrome.tabs.update(foregroundFrom, { active: true }).catch(() => {});
    }
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

function sessionError(result) {
  if (result.signedOut) {
    return Object.assign(
      new Error("Your Schoology session expired. Sign in again and retry. No snapshot was saved."),
      { code: "schoology-sign-in" }
    );
  }
  if (result.wrongStudent) return new Error("An assignment page showed a different student. No snapshot was saved.");
  return null;
}

export async function collectAssignmentSubmissions(dashboard, student, sourceTabId, report) {
  const candidates = submissionCandidates(dashboard, report);
  const results = new Array(candidates.length);
  let next = 0;
  let fatal;
  async function worker() {
    while (!fatal && next < candidates.length) {
      const index = next++;
      const result = await readPage(candidates[index], student)
        .catch(() => ({ records: [{ evidence: "page_unavailable" }] }));
      fatal = sessionError(result) ?? fatal;
      results[index] = result;
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, candidates.length) }, worker));
  if (fatal) throw fatal;

  for (const [index, result] of results.entries()) {
    const item = candidates[index];
    if (!item.hasActivity || sourceTabId === undefined ||
        result.records[0]?.evidence !== "no_submission_fields_shown") continue;
    const retry = await readPage(item, student, sourceTabId).catch(() => null);
    if (!retry) continue;
    const error = sessionError(retry);
    if (error) throw error;
    if (retry.records.some((record) => record.evidence === "assessment_attempt")) results[index] = retry;
  }

  return results.flatMap(({ records }, index) => {
    const { hasActivity, ...item } = candidates[index];
    return records.map((record) => ({ ...item, ...record }));
  });
}


export function summarizeAssignmentSubmissions(assignments, activity, details) {
  const key = ({ courseId, assignmentId }) => `${courseId}:${assignmentId}`;
  const signals = new Map();
  const recordSignal = (row, rank, submissionStatus, submittedAt, submissionEvidence) => {
    if (!row.assignmentId) return;
    const id = key(row);
    if ((signals.get(id)?.rank ?? -1) >= rank) return;
    signals.set(id, { rank, submissionStatus, submittedAt, submissionEvidence });
  };
  for (const row of details) {
    if (row.evidence === "assignment_submission") {
      recordSignal(row, row.submittedAt ? 4 : 2, "submitted", row.submittedAt, row.evidence);
    } else if (row.evidence === "assessment_attempt" && /^(submitted|graded)$/i.test(row.status)) {
      recordSignal(row, 2, "submitted", "", row.evidence);
    } else if (/^not submitted$/i.test(row.status)) {
      recordSignal(row, 1, "not_submitted", "", row.evidence);
    }
  }
  for (const row of activity) {
    if (row.kind === "submitted") recordSignal(row, 3, "submitted", row.occurred, "submission_feed");
  }
  for (const row of activity) {
    const signal = signals.get(key(row));
    if (row.kind === "recently_completed" && signal?.submissionEvidence === "assignment_submission") {
      row.receiptSubmittedAt = signal.submittedAt;
    }
  }
  return assignments.map((row) => {
    const { submissionStatus = "unknown", submittedAt, submissionEvidence } = signals.get(key(row)) ?? {};
    return { ...row, submissionStatus, submittedAt, submissionEvidence };
  });
}

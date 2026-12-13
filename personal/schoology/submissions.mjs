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

export function submissionCandidates(dashboard) {
  const items = new Map();
  for (const row of [...dashboard.submissions, ...dashboard.dueItems]) {
    if (row.status === "event") continue;
    const target = assignmentTarget(row.sourceUrl);
    if (!target) continue;
    const candidate = { courseId: row.courseId, courseName: row.courseName,
      assignmentId: row.assignmentId, title: row.title, sourceUrl: target.url };
    const existing = items.get(target.item);
    if (!existing || (!existing.assignmentId && candidate.assignmentId)) items.set(target.item, candidate);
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
      const label = link?.querySelector(".revision-num")?.textContent ?? "";
      if (!/\bAssignment submitted\b/i.test(label)) return [];
      const timestamp = [...row.querySelectorAll("span.visually-hidden")]
        .map(text).find((label) => /^[A-Z][a-z]+ \d{1,2}, \d{4} at \d/i.test(label)) ?? "";
      return [{
        evidence: "assignment_submission", status: "Submitted",
        timeliness: text(link.querySelector(".submission-status")), submittedAt: timestamp,
      }];
    });
    return { records: records.length ? records : [{ evidence: "no_submission_shown" }] };
  }

  const tables = new Set([...document.querySelectorAll(".attempt-table-column-header")]
    .map((header) => header.closest("article")).filter(Boolean));
  if (tables.size) {
    const records = [];
    for (const table of tables) {
      const fields = new Map([...table.querySelectorAll(".attempt-table-column-header")]
        .map((header) => [text(header), text(header.parentElement?.parentElement?.querySelector(".attempt-table-cell"))]));
      if (fields.get("Status")) {
        records.push({
          evidence: "assessment_attempt", status: fields.get("Status"),
          attempt: fields.get("Attempt") ?? "", modifiedAt: fields.get("Last Modified") ?? "",
        });
      }
    }
    if (records.length) return { records };
  }

  return { pending: true };
}

async function readPage(item, student) {
  const tab = await chrome.tabs.create({ url: item.sourceUrl, active: false });
  try {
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
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

export async function collectAssignmentSubmissions(dashboard, student) {
  const candidates = submissionCandidates(dashboard);
  const rows = new Array(candidates.length);
  let next = 0;
  let fatal;
  async function worker() {
    while (!fatal && next < candidates.length) {
      const index = next++;
      const item = candidates[index];
      let result;
      try {
        result = await readPage(item, student);
      } catch {
        result = { records: [{ evidence: "page_unavailable" }] };
      }
      if (result.signedOut || result.wrongStudent) {
        fatal = result.signedOut
          ? Object.assign(new Error("Your Schoology session expired. Sign in again and retry. No snapshot was saved."), { code: "schoology-sign-in" })
          : new Error("An assignment page showed a different student. No snapshot was saved.");
        return;
      }
      rows[index] = result.records.map((record) => ({ ...item, ...record }));
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, candidates.length) }, worker));
  if (fatal) throw fatal;
  return rows.flat();
}

import { isSchoologySignIn } from "./status.mjs";

// Runs in the background Schoology tab. Only visible-parent dashboard data is read.
export function readParentActivity() {
  if (location.origin !== "https://app.schoology.com" || !/^\/(?:parent\/)?home\/?$/.test(location.pathname)) {
    return { error: "Schoology did not open the parent dashboard. Check that you are still signed in." };
  }

  const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? "";
  const student = text(document.querySelector("#child-session-banner"));
  const activity = document.querySelector(".s-js-parent-activity-content");
  const todo = document.querySelector("#todo aside");
  if (!student || !todo) return { pending: "the signed-in parent dashboard" };

  const emptyText = /^no (?:upcoming|overdue|recently completed|recent|activity|events|submissions|messages|items)\b/i;
  const coverage = (source, root, rowCount, empty = false) => ({
    source, rowCount, state: rowCount ? "observed" : empty ? "explicit_empty" :
      root ? "empty_unconfirmed" : "not_observed",
  });
  const syncStatus = [];

  function itemLink(anchor) {
    if (!anchor) return null;
    const url = new URL(anchor.getAttribute("href"), location.origin);
    if (url.origin !== location.origin) return null;
    const target = url.searchParams.get("url");
    const query = target && /^\/?[a-z-]+\/\d+\/?$/.test(target)
      ? `?${new URLSearchParams({ url: target })}` : "";
    return {
      courseId: url.pathname.match(/^\/course\/(\d+)\//)?.[1] ?? "",
      sourceUrl: url.origin + url.pathname + query,
      title: text(anchor),
    };
  }

  const submissions = [];
  const feedRows = [...activity?.querySelectorAll(".s-edge-feed > li[id^='edge-assoc-']") ?? []];
  for (const row of feedRows) {
    if (!row.querySelector(".s-edge-type-grade-item-submit-parent")) continue;
    const link = itemLink(row.querySelector(".edge-sentence a[href*='/preview/'], .edge-sentence a[href^='/assignment/']"));
    if (!link?.title) continue;
    submissions.push({
      ...link, eventId: row.id, kind: "submitted", occurred: text(row.querySelector(".edge-time")),
    });
  }

  const feedEmpty = [...activity?.querySelectorAll(".empty, .no-messages") ?? []].some((el) => emptyText.test(text(el)));
  const feedStatus = coverage("submission_feed", feedRows.length || feedEmpty ? activity : null,
    submissions.length, feedEmpty);
  if (feedRows.length) feedStatus.state = "observed";
  const times = submissions.map(({ occurred }) => occurred).filter(Boolean);
  feedStatus.note = `${feedRows.length} total feed rows. Visible submission times (newest to oldest): ${times[0] || "none"}${times.length > 1 ? ` through ${times.at(-1)}` : ""}. No published history window.`;
  syncStatus.push(feedStatus);
  const dueItems = [];
  for (const [selector, status] of [
    [".upcoming-submissions-wrapper", "upcoming"],
    [".overdue-submissions, .overdue-submissions-wrapper, .s-parent-overdue-submissions", "overdue"],
    ["#upcoming-events", "event"],
  ]) {
    const root = document.querySelector(selector);
    const before = dueItems.length;
    for (const row of root?.querySelectorAll(".upcoming-event-block") ?? []) {
      const eventTitle = row.querySelector(".event-title");
      const link = itemLink(eventTitle?.querySelector("a[href]"));
      const title = link?.title || text(eventTitle?.firstElementChild) || text(eventTitle);
      if (!title) continue;
      const seconds = Number(row.dataset.start);
      const date = new Date(seconds * 1000);
      dueItems.push({
        courseId: link?.courseId ?? "", sourceUrl: link?.sourceUrl ?? "", title, status,
        courseName: text(row.querySelector(".realm-main-titles")) ||
          text([...row.querySelectorAll(".event-subtitle")].at(1)),
        dueAt: seconds > 0 && Number.isFinite(date.getTime()) ? date.toISOString() : "",
        dueText: text(row.querySelector(".event-subtitle")),
        overdueDueLabel: status === "overdue"
          ? row.querySelector("img[alt*='Overdue Warning']")?.getAttribute("alt")?.replace(/^Overdue Warning\s*/i, "") ?? ""
          : "",
      });
    }
    const empty = [...root?.querySelectorAll(".empty, .no-messages, .upcoming-list-empty, .ng-binding") ?? []]
      .some((el) => emptyText.test(text(el)));
    syncStatus.push(coverage(status, root, dueItems.length - before, empty));
  }

  const completedRoot = document.querySelector(".recently-completed-wrapper");
  const completedLinks = new Set();
  const beforeCompleted = submissions.length;
  for (const row of document.querySelectorAll(".recently-completed-title")) {
    const link = itemLink(row.querySelector("a[href]"));
    if (!link?.title || completedLinks.has(link.sourceUrl)) continue;
    completedLinks.add(link.sourceUrl);
    submissions.push({ ...link, eventId: "", kind: "recently_completed", occurred: "" });
  }
  const completedEmpty = [...completedRoot?.querySelectorAll(".empty, .no-messages") ?? []]
    .some((el) => emptyText.test(text(el)));
  syncStatus.push(coverage("recently_completed", completedRoot, submissions.length - beforeCompleted, completedEmpty));
  return {
    student, submissions, dueItems, syncStatus,
    activityLoaded: Boolean(feedRows.length || feedEmpty),
    activeView: text(document.querySelector(".s-js-parent-page-select.active")),
  };
}

export function joinDashboardRows(dashboard, report) {
  if (dashboard.student !== report.student) {
    throw new Error("The Grade Report and dashboard show different students. No snapshot was saved.");
  }
  const names = new Map(report.grades.map(({ courseId, courseName }) => [courseId, courseName]));
  function linkAssignment(row) {
    const url = row.sourceUrl ? new URL(row.sourceUrl) : null;
    const destination = url?.searchParams.get("url") ?? url?.pathname ?? "";
    const directItem = destination.match(/(?:^|\/)(?:assignment|assessments)\/(\d+)(?:\/info)?\/?$/)?.[1];
    const candidates = report.assignments.filter((a) => directItem
      ? (!row.courseId || a.courseId === row.courseId) && a.assignmentId === `I-${directItem}`
      : Boolean(row.courseId) && a.courseId === row.courseId && a.assignment === row.title);
    const match = candidates.length === 1 ? candidates[0] : null;
    const courseId = match?.courseId || row.courseId;
    return {
      ...row, courseId, courseName: names.get(courseId) || row.courseName || "",
      assignmentId: match?.assignmentId ?? (directItem ? `I-${directItem}` : ""),
      assignmentIdSource: match ? "grade_report" : directItem ? "schoology_url" : "",
    };
  }

  const dueItems = dashboard.dueItems.map(linkAssignment);
  const key = (row) => row.assignmentId ? `${row.courseId}:${row.assignmentId}` : null;
  const upcoming = new Set(dueItems.filter((row) => row.status === "upcoming").map(key).filter(Boolean));
  const overdue = new Set(dueItems.filter((row) => row.status === "overdue").map(key).filter(Boolean));
  for (const row of dueItems) {
    if (row.status === "event") continue;
    row.onBothLists = upcoming.has(key(row)) && overdue.has(key(row)) ? "yes" : "";
    row.dueConflict = row.status === "overdue" && Date.parse(row.dueAt) > Date.parse(report.capturedAt)
      ? "future_due_overdue" : "";
  }
  return { submissions: dashboard.submissions.map(linkAssignment), dueItems, syncStatus: dashboard.syncStatus };
}

async function selectDashboardView(label) {
  const options = [...document.querySelectorAll(".s-js-parent-page-select")];
  const control = options.find((option) => option.textContent.trim() === label);
  if (!control) return false;
  if (control.classList.contains("active")) return true;
  control.click();
  const deadline = Date.now() + 2000;
  while (!control.classList.contains("active") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

export async function collectDashboard() {
  const url = "https://app.schoology.com/parent/home";
  const tab = await chrome.tabs.create({ url, active: false });
  const target = { tabId: tab.id };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 250));
  let restoreView = false;
  try {
    const deadline = Date.now() + 20000;
    let waitingFor = "the Schoology dashboard tab";
    let startedActivity = null;
    do {
      const current = await chrome.tabs.get(tab.id);
      if (isSchoologySignIn(current.pendingUrl || current.url)) {
        const error = new Error("Your Schoology session expired. Sign in again, reopen the Grade Report, and retry. No snapshot was saved.");
        error.code = "schoology-sign-in";
        throw error;
      }
      if (current.status === "complete" && !current.pendingUrl &&
          /^https:\/\/app\.schoology\.com\/(?:parent\/)?home\/?(?:[?#]|$)/.test(current.url ?? "")) {
        const [{ result } = {}] = await chrome.scripting.executeScript({ target, func: readParentActivity });
        if (result?.error) throw new Error(result.error);
        if (!result) throw new Error("Chrome could not run the dashboard reader. No snapshot was saved.");
        if (result.pending) {
          waitingFor = result.pending;
        } else {
          const dueReady = result.syncStatus?.filter(({ source }) => ["upcoming", "overdue"].includes(source))
            .every(({ state }) => state === "observed" || state === "explicit_empty") ?? true;
          if (result.activityLoaded && dueReady) return result;
          if (startedActivity === null) {
            startedActivity = Date.now();
            if (result.activeView === "Enrollments") {
              const [{ result: switched } = {}] = await chrome.scripting.executeScript({
                target, func: selectDashboardView, args: ["Student Activity"],
              });
              restoreView = Boolean(switched);
            }
          }
          if (Date.now() >= Math.min(startedActivity + 5000, deadline - 250)) {
            return result;
          }
        }
      }
      await pause();
    } while (Date.now() < deadline);
    throw new Error(`Still waiting for ${waitingFor}. No snapshot was saved.`);
  } finally {
    if (restoreView) {
      await chrome.scripting.executeScript({
        target, func: selectDashboardView, args: ["Enrollments"],
      }).catch(() => {});
    }
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

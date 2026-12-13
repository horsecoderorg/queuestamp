// Runs in the background Schoology tab. Only visible-parent dashboard data is read.
export async function readParentActivity() {
  if (location.origin !== "https://app.schoology.com" || location.pathname !== "/home") {
    throw new Error("The Schoology parent dashboard did not open. Check that you are still signed in.");
  }

  const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? "";
  const student = text(document.querySelector("#child-session-banner"));
  if (!student) throw new Error("Schoology did not open the student's parent dashboard.");

  async function waitFor(read) {
    const stop = Date.now() + 12000;
    do {
      const value = read();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 200));
    } while (Date.now() < stop);
    throw new Error("Schoology did not finish loading the parent dashboard. No snapshot was saved.");
  }

  function itemLink(anchor) {
    if (!anchor) return null;
    const url = new URL(anchor.getAttribute("href"), location.origin);
    if (url.origin !== location.origin) return null;
    return {
      courseId: url.pathname.match(/^\/course\/(\d+)\//)?.[1] ?? "",
      sourceUrl: url.origin + url.pathname,
      title: text(anchor),
    };
  }

  const activity = await waitFor(() => document.querySelector(".s-js-parent-activity-content"));
  const filter = await waitFor(() => document.querySelector("#edge-filters.sEdgeFilterProcessed .edge-filter-type-child-submissions"));
  if (!filter.classList.contains("active")) filter.click();
  await waitFor(() => document.querySelector(".edge-filter-type-child-submissions.active") &&
    activity.querySelector(".s-edge-feed, .empty, .no-messages"));

  const submissions = [];
  for (const row of activity.querySelectorAll(".s-edge-feed > li[id^='edge-assoc-']")) {
    if (!row.querySelector(".s-edge-type-grade-item-submit-parent")) continue;
    const link = itemLink(row.querySelector(".edge-sentence a[href*='/preview/'], .edge-sentence a[href^='/assignment/']"));
    if (!link?.title) continue;
    submissions.push({
      ...link, eventId: row.id, kind: "submitted", occurred: text(row.querySelector(".edge-time")),
    });
  }

  const todo = await waitFor(() => document.querySelector("#todo aside"));
  await waitFor(() => !todo.querySelector(".s-parent-overdue-submissions:not(:has(.ng-binding))"));
  const dueItems = [];
  for (const [selector, status] of [
    [".upcoming-submissions-wrapper", "upcoming"],
    [".overdue-submissions-wrapper", "overdue"],
    ["#upcoming-events", "event"],
  ]) {
    for (const row of document.querySelectorAll(`${selector} .upcoming-event-block`)) {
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
      });
    }
  }

  const submittedLinks = new Set(submissions.map((row) => row.sourceUrl));
  for (const row of document.querySelectorAll(".recently-completed-title")) {
    const link = itemLink(row.querySelector("a[href]"));
    if (!link?.title || submittedLinks.has(link.sourceUrl)) continue;
    submittedLinks.add(link.sourceUrl);
    submissions.push({ ...link, eventId: "", kind: "recently_completed", occurred: "" });
  }
  return { student, submissions, dueItems };
}

export function joinDashboardRows(dashboard, report) {
  if (dashboard.student !== report.student) {
    throw new Error("The Grade Report and dashboard show different students. No snapshot was saved.");
  }
  const names = new Map(report.grades.map(({ courseId, courseName }) => [courseId, courseName]));
  function linkAssignment(row) {
    const directItem = row.sourceUrl.match(/\/assignment\/(\d+)\/?$/)?.[1];
    const candidates = report.assignments.filter((a) => directItem
      ? a.assignmentId === `I-${directItem}`
      : Boolean(row.courseId) && a.courseId === row.courseId && a.assignment === row.title);
    const match = candidates.length === 1 ? candidates[0] : null;
    const courseId = match?.courseId || row.courseId;
    return {
      ...row, courseId, courseName: names.get(courseId) || row.courseName || "",
      assignmentId: match?.assignmentId ?? "",
    };
  }

  return {
    submissions: dashboard.submissions.map(linkAssignment),
    dueItems: dashboard.dueItems.map(linkAssignment),
  };
}

export async function collectDashboard() {
  const tab = await chrome.tabs.create({ url: "https://app.schoology.com/home", active: false });
  try {
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        if (error) reject(error);
        else resolve();
      };
      const onUpdated = (id, { status }) => {
        if (id === tab.id && status === "complete") finish();
      };
      const timeout = setTimeout(() => finish(new Error("Schoology's dashboard did not open.")), 20000);
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.get(tab.id).then(({ status }) => {
        if (status === "complete") finish();
      }, finish);
    });

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: readParentActivity,
    });
    if (!result) throw new Error("The Schoology dashboard could not be read. No snapshot was saved.");
    return result;
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

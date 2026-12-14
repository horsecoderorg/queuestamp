import assert from "node:assert/strict";
import test from "node:test";
import { collectDashboard, joinDashboardRows, readParentActivity } from "../personal/schoology/activity.mjs";
import { saveSnapshot } from "../personal/schoology/sheets.mjs";
import { collectAssignmentSubmissions, readAssignmentSubmission, submissionCandidates, summarizeAssignmentSubmissions } from "../personal/schoology/submissions.mjs";

test("dashboard rows link only to a unique assignment for the same student", () => {
  const report = {
    student: "Student",
    capturedAt: "2026-12-12T00:00:00Z",
    grades: [{ courseId: "11", courseName: "Sample class" }],
    assignments: [
      { courseId: "11", assignmentId: "I-1", assignment: "Task" },
      { courseId: "11", assignmentId: "I-2", assignment: "Duplicate title" },
      { courseId: "11", assignmentId: "I-3", assignment: "Duplicate title" },
    ],
  };
  const dashboard = {
    student: "Student",
    submissions: [{ courseId: "11", sourceUrl: "https://app.schoology.com/course/11/preview/99/parent", title: "Task" }],
    dueItems: [
      { courseId: "", sourceUrl: "https://app.schoology.com/assignment/1", title: "Different label" },
      { courseId: "11", sourceUrl: "https://app.schoology.com/course/11/preview/98/parent", title: "Duplicate title" },
      { courseId: "11", sourceUrl: "https://app.schoology.com/course/11/preview/98/parent?url=assignment%2F3", title: "Duplicate title" },
      { courseId: "11", sourceUrl: "https://app.schoology.com/course/11/preview/98/parent?url=assignment%2F4", title: "Dashboard-only", status: "upcoming", dueAt: "2027-01-01T00:00:00Z" },
      { courseId: "11", sourceUrl: "https://app.schoology.com/assignment/4", title: "Dashboard-only", status: "overdue", dueAt: "2027-01-01T00:00:00Z" },
    ],
  };
  const joined = joinDashboardRows(dashboard, report);
  assert.equal(joined.submissions[0].assignmentId, "I-1");
  assert.deepEqual(joined.dueItems.map(({ courseId, assignmentId }) => [courseId, assignmentId]), [
    ["11", "I-1"], ["11", ""], ["11", "I-3"], ["11", "I-4"], ["11", "I-4"],
  ]);
  assert.equal(joined.dueItems[3].assignmentIdSource, "schoology_url");
  assert.ok(joined.dueItems.slice(3).every((row) => row.onBothLists === "yes"));
  assert.equal(joined.dueItems[4].dueConflict, "future_due_overdue");
  assert.throws(() => joinDashboardRows({ ...dashboard, student: "Other student" }, report), /different students/);
});

test("the first dashboard sync adds its new tabs and all rows in an atomic request", async (t) => {
  const calls = [];
  const existing = { sheets: [
    { properties: { title: "Course Grades", sheetId: 1 } },
    { properties: { title: "Assignments", sheetId: 2 } },
    { properties: { title: "Notes", sheetId: 3 } },
  ] };
  t.mock.method(globalThis, "fetch", async (url, request) => {
    calls.push(request);
    if (url.includes("/values:batchGet")) return new Response(JSON.stringify({ valueRanges: [{ values: [[
      "snapshot_id", "captured_at_utc", "course_id", "course", "grading_period_id", "grading_period", "category",
      "assignment_id", "assignment", "due_as_shown", "points_earned", "points_possible", "status_as_shown", "grade_as_shown",
    ]] }] }));
    return new Response(JSON.stringify(request.method === "GET" ? existing : {}));
  });

  await saveSnapshot("mock-token", "mock-sheet", {
    capturedAt: "2026-12-12T00:00:00Z",
    grades: [{ courseId: "11", courseName: "Sample class", grade: "A" }],
    assignments: [{ courseId: "11", assignmentId: "I-1", assignment: "Task" }],
    submissions: [{ courseId: "11", assignmentId: "I-1", kind: "submitted", title: "Task" }],
    dueItems: [],
    assignmentSubmissions: [{ courseId: "11", assignmentId: "I-1", evidence: "assignment_submission", submittedAt: "Dec 12, 2026 at 8:15 am" }],
  });

  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "POST"]);
  const { requests } = JSON.parse(calls[2].body);
  const tabs = requests.filter((r) => r.addSheet).map((r) => r.addSheet.properties);
  assert.deepEqual(tabs.map(({ title, sheetId }) => [title, sheetId]), [["Submission Activity", 4], ["Upcoming and Overdue", 5], ["Assignment Submissions", 6], ["Sync Status", 7]]);
  assert.equal(requests.find((r) => r.updateCells).updateCells.start.columnIndex, 14);
  const writes = requests.filter((r) => r.appendCells).map((r) => r.appendCells);
  assert.deepEqual(writes.map(({ sheetId, rows }) => [sheetId, rows.length]), [[1, 1], [2, 1], [4, 2], [5, 1], [6, 2], [7, 1]]);
  const first = (row) => row.values[0].userEnteredValue.stringValue;
  assert.equal(first(writes[2].rows[0]), "snapshot_id");
  assert.equal(first(writes[3].rows[0]), "snapshot_id");
  const ids = [first(writes[0].rows[0]), first(writes[1].rows[0]), first(writes[2].rows[1]), first(writes[4].rows[1])];
  assert.equal(new Set(ids).size, 1);
});

test("the dashboard collector waits for the committed URL and Schoology's rendered lists", async (t) => {
  const observed = [
    { status: "complete", url: "about:blank", pendingUrl: "https://app.schoology.com/parent/home" },
    { status: "complete", url: "https://app.schoology.com/parent/home" },
    { status: "complete", url: "https://app.schoology.com/parent/home" },
  ];
  const results = [
    { pending: "Schoology's overdue list" },
    { student: "Student", submissions: [], dueItems: [], activityLoaded: true },
  ];
  const calls = [];
  const chrome = {
    tabs: {
      create: async (opts) => {
        assert.equal(opts.active, false);
        return { id: 42 };
      },
      get: async () => {
        calls.push("get");
        return observed.shift();
      },
      remove: async (id) => {
        assert.equal(id, 42);
        calls.push("remove");
      },
    },
    scripting: {
      executeScript: async ({ target, func }) => {
        assert.equal(target.tabId, 42);
        assert.equal(func, readParentActivity);
        calls.push("read");
        return [{ result: results.shift() }];
      },
    },
  };
  t.mock.method(globalThis, "setTimeout", (callback) => queueMicrotask(callback));
  globalThis.chrome = chrome;
  try {
    assert.deepEqual(await collectDashboard(), { student: "Student", submissions: [], dueItems: [], activityLoaded: true });
    assert.deepEqual(calls, ["get", "get", "read", "get", "read", "remove"]);
  } finally {
    delete globalThis.chrome;
  }
});

test("last sync is the latest saved capture time, ignoring blanks and non-timestamps", async (t) => {
  const { getLastSnapshotTime } = await import("../personal/schoology/sheets.mjs");
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.match(decodeURIComponent(url), /\/values\/'Course Grades'!B2:B\?majorDimension=COLUMNS$/);
    assert.equal(request.method, "GET");
    return new Response(JSON.stringify({ values: [[
      "", "2026-12-13T01:23:45.123Z", "2026-12-13T01:23:45.123Z",
      "invalid", "2026-12-12T22:00:00.000Z",
    ]] }));
  });
  assert.equal(await getLastSnapshotTime("mock", "mock-sheet"), "2026-12-13T01:23:45.123Z");
});

test("Schoology status does not infer a login from an open tab", async () => {
  const { checkSchoologySession, formatLastSync, isGradeReport } = await import("../personal/schoology/status.mjs");
  let granted = false;
  let page = "signed-out";
  globalThis.chrome = {
    permissions: { contains: async () => granted },
    tabs: { query: async () => [{
      id: 21, active: true, url: "https://app.schoology.com/parent/grades_attendance/grades",
    }] },
    scripting: { executeScript: async () => [{ result: page }] },
  };
  try {
    assert.match((await checkSchoologySession()).message, /Access needed/);
    granted = true;
    assert.equal((await checkSchoologySession()).state, "attention");
    page = "parent";
    assert.equal((await checkSchoologySession()).state, "ready");
    assert.equal(isGradeReport("https://example.com/parent/grades_attendance/grades"), false);
    assert.match(formatLastSync("2026-12-13T01:00:00Z", Date.parse("2026-12-13T01:05:00Z")), /^5 min ago/);
  } finally {
    delete globalThis.chrome;
  }
});

test("an expired dashboard session exits immediately and closes its temporary tab", async () => {
  let closed = false;
  globalThis.chrome = {
    tabs: {
      create: async () => ({ id: 42 }),
      get: async () => ({ status: "loading", pendingUrl: "https://app.schoology.com/login?destination=parent/home" }),
      remove: async (id) => {
        assert.equal(id, 42);
        closed = true;
      },
    },
    scripting: { executeScript: () => assert.fail("Must not read the dashboard after a login redirect") },
  };
  try {
    await assert.rejects(collectDashboard(), { code: "schoology-sign-in", message: /session expired/ });
    assert.equal(closed, true);
  } finally {
    delete globalThis.chrome;
  }
});

test("assignment detail candidates dedupe preview and direct URLs without including calendar events", () => {
  assert.deepEqual(submissionCandidates({
    submissions: [
      { title: "Task", sourceUrl: "https://app.schoology.com/course/11/preview/9/parent?url=assignment%2F334" },
      { title: "Foreign host", sourceUrl: "https://example.org/assignment/8" },
    ],
    dueItems: [
      { title: "Task", sourceUrl: "https://app.schoology.com/assignment/334", assignmentId: "I-334", status: "overdue" },
      { title: "Calendar", sourceUrl: "https://app.schoology.com/assignment/8", status: "event" },
    ],
  }, {
    capturedAt: "2026-12-13T21:00:00Z",
    assignments: [{ courseId: "11", assignmentId: "I-335", assignment: "Off the dashboard", due: "12/14/26 3:00pm" }],
  }).map(({ assignmentId }) => assignmentId), ["I-334", "I-335"]);
});

test("assessment last-modified time is separate from the submission timestamp", () => {
  const fields = [["ATTEMPT", "1"], ["STATUS", "Submitted"], ["LAST MODIFIED", "Dec 12, 2026 8:15 am"]];
  const article = { querySelectorAll: () => headers };
  const headers = fields.map(([label, value]) => ({
    textContent: label, closest: () => article,
    parentElement: { parentElement: { querySelector: () => ({ textContent: value }) } },
  }));
  globalThis.document = {
    querySelector: (selector) => selector === "#child-session-banner" ? { textContent: "Student" } : null,
    querySelectorAll: () => headers,
  };
  try {
    assert.deepEqual(readAssignmentSubmission("Student"), { records: [{
      evidence: "assessment_attempt", status: "Submitted", attempt: "1", modifiedAt: "Dec 12, 2026 8:15 am",
    }] });
    assert.deepEqual(readAssignmentSubmission("Other"), { wrongStudent: true });
  } finally {
    delete globalThis.document;
  }
});

test("the classic receipt keeps its timestamp when the label and dialog text run together", () => {
  const revision = { textContent: "Assignment submittedOpens a dialog" };
  const link = { querySelector: (name) => name === ".revision-num" ? revision : { textContent: "Late" } };
  const row = {
    querySelector: () => link,
    querySelectorAll: () => [{ textContent: "Dec 12, 2026 at 8:15 am" }],
  };
  globalThis.document = {
    querySelector: (selector) => selector === "#child-session-banner"
      ? { textContent: "Student" } : { querySelectorAll: () => [row] },
  };
  try {
    assert.deepEqual(readAssignmentSubmission("Student"), { records: [{
      evidence: "assignment_submission", status: "Submitted",
      timeliness: "Late", submittedAt: "Dec 12, 2026 at 8:15 am",
    }] });
  } finally {
    delete globalThis.document;
  }
});

test("a recent assessment that stays blank in the background is retried and returns to the Grade Report", async (t) => {
  let clock = 0;
  t.mock.method(Date, "now", () => { clock += 9000; return clock; });
  t.mock.method(globalThis, "setTimeout", (callback) => queueMicrotask(callback));
  const events = [];
  let created = 40;
  let active = 10;
  globalThis.chrome = {
    tabs: {
      create: async () => ({ id: ++created }),
      get: async (id) => ({ url: "https://app.schoology.com/course/12/assessments/4", status: "complete", active: active === id }),
      update: async (id) => { active = id; events.push(`activate:${id}`); },
      remove: async (id) => { events.push(`remove:${id}`); },
    },
    scripting: {
      executeScript: async ({ target }) => [{ result: target.tabId === 41 ? { pending: true }
        : { records: [{ evidence: "assessment_attempt", status: "Submitted", modifiedAt: "Dec 12, 2026 9:00 am" }] } }],
    },
  };
  try {
    const rows = await collectAssignmentSubmissions({
      submissions: [{ kind: "submitted", sourceUrl: "https://app.schoology.com/course/12/assessments/4", title: "Quiz" }],
      dueItems: [],
    }, "Student", 10);
    assert.equal(rows[0].evidence, "assessment_attempt");
    assert.deepEqual(events, ["remove:41", "activate:42", "activate:10", "remove:42"]);
  } finally {
    delete globalThis.chrome;
  }
});

test("assignment summaries prefer receipts and preserve unknown when dashboard evidence is absent", () => {
  const item = { courseId: "11", assignmentId: "I-1" };
  const unknown = { ...item, assignmentId: "I-2" };
  const activity = [
    { ...item, kind: "submitted", occurred: "Dec 12 at 12:30 pm" },
    { ...item, kind: "recently_completed" },
    { ...unknown, kind: "recently_completed" },
  ];
  const submittedAt = "Dec 12, 2026 at 12:28 pm";
  const rows = summarizeAssignmentSubmissions([item, unknown], activity, [
    { ...item, evidence: "assignment_submission", submittedAt },
    { ...unknown, evidence: "no_submission_shown" },
  ]);
  assert.equal(rows[0].submittedAt, submittedAt);
  assert.equal(rows[0].submissionStatus, "submitted");
  assert.equal(rows[1].submissionStatus, "unknown");
  assert.equal(activity[1].receiptSubmittedAt, submittedAt);
  assert.equal(activity[1].occurred, undefined);
  assert.equal(activity[2].receiptSubmittedAt, undefined);
});

test("dashboard coverage distinguishes a missing overdue widget from an explicit empty list", () => {
  const oldLocation = globalThis.location;
  const oldDocument = globalThis.document;
  globalThis.location = { origin: "https://app.schoology.com", pathname: "/parent/home" };
  const roots = new Map([
    ["#child-session-banner", { textContent: "Student" }],
    ["#todo aside", {}],
    ["#upcoming-events", { querySelectorAll: (selector) =>
      selector.startsWith(".empty") ? [{ textContent: "No upcoming events" }] : [] }],
  ]);
  globalThis.document = { querySelector: (selector) => roots.get(selector), querySelectorAll: () => [] };
  try {
    const { syncStatus } = readParentActivity();
    assert.equal(syncStatus.find(({ source }) => source === "overdue").state, "not_observed");
    assert.equal(syncStatus.find(({ source }) => source === "event").state, "explicit_empty");
  } finally {
    globalThis.location = oldLocation;
    globalThis.document = oldDocument;
  }
});

test("sync opens a visible Grade Report when no Schoology tab is available", async () => {
  const { openSchoologyGradeReport } = await import("../personal/schoology/status.mjs");
  const url = "https://app.schoology.com/parent/grades_attendance/grades";
  const tab = { id: 51, url, status: "complete" };
  globalThis.chrome = {
    tabs: {
      query: async () => [],
      create: async (options) => {
        assert.deepEqual(options, { url, active: true });
        return tab;
      },
      get: async (id) => {
        assert.equal(id, tab.id);
        return tab;
      },
    },
    scripting: { executeScript: async () => [{ result: "ready" }] },
  };
  try {
    assert.equal(await openSchoologyGradeReport(assert.fail), tab);
  } finally {
    delete globalThis.chrome;
  }
});

test("sync reuses the sign-in tab and resumes after the Schoology session returns", async (t) => {
  const { openSchoologyGradeReport } = await import("../personal/schoology/status.mjs");
  const home = "https://app.schoology.com";
  const report = home + "/parent/grades_attendance/grades";
  const login = { id: 52, url: home + "/login", status: "complete" };
  const states = [
    login,
    { id: 52, status: "complete" }, // The external identity provider is outside extension access.
    { id: 52, url: home + "/home", status: "complete" },
    { id: 52, url: home + "/home", status: "complete" },
    { id: 52, url: report, status: "complete" },
  ];
  const statesOnSchoology = ["select-student", "parent", "ready"];
  const actions = [];
  const notices = [];
  t.mock.method(globalThis, "setTimeout", (callback) => queueMicrotask(callback));
  globalThis.chrome = {
    tabs: {
      query: async () => [login],
      update: async (id, change) => {
        assert.equal(id, login.id);
        actions.push(change);
        return login;
      },
      create: async () => assert.fail("The current sign-in tab should be reused"),
      get: async () => states.shift(),
    },
    scripting: { executeScript: async () => [{ result: statesOnSchoology.shift() }] },
  };
  try {
    assert.equal((await openSchoologyGradeReport((step) => notices.push(step))).url, report);
    assert.deepEqual(actions, [{ active: true }, { url: report }]);
    assert.deepEqual(notices, ["sign-in", "select-student"]);
    assert.deepEqual(statesOnSchoology, []);
  } finally {
    delete globalThis.chrome;
  }
});

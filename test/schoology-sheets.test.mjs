import assert from "node:assert/strict";
import test from "node:test";
import { joinDashboardRows } from "../personal/schoology/activity.mjs";
import { saveSnapshot } from "../personal/schoology/sheets.mjs";

test("dashboard rows link only to a unique assignment for the same student", () => {
  const report = {
    student: "Student",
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
    ],
  };
  const joined = joinDashboardRows(dashboard, report);
  assert.equal(joined.submissions[0].assignmentId, "I-1");
  assert.deepEqual(joined.dueItems.map(({ courseId, assignmentId }) => [courseId, assignmentId]), [
    ["11", "I-1"], ["11", ""],
  ]);
  assert.throws(() => joinDashboardRows({ ...dashboard, student: "Other student" }, report), /different students/);
});

test("the first dashboard sync adds both tabs and all rows in an atomic request", async (t) => {
  const calls = [];
  const existing = { sheets: [
    { properties: { title: "Course Grades", sheetId: 1 } },
    { properties: { title: "Assignments", sheetId: 2 } },
    { properties: { title: "Notes", sheetId: 3 } },
  ] };
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    calls.push(request);
    return new Response(JSON.stringify(request.method === "GET" ? existing : {}));
  });

  await saveSnapshot("mock-token", "mock-sheet", {
    capturedAt: "2026-12-12T00:00:00Z",
    grades: [{ courseId: "11", courseName: "Sample class", grade: "A" }],
    assignments: [{ courseId: "11", assignmentId: "I-1", assignment: "Task" }],
    submissions: [{ courseId: "11", assignmentId: "I-1", kind: "submitted", title: "Task" }],
    dueItems: [],
  });

  assert.deepEqual(calls.map((call) => call.method), ["GET", "POST"]);
  const { requests } = JSON.parse(calls[1].body);
  const tabs = requests.filter((r) => r.addSheet).map((r) => r.addSheet.properties);
  assert.deepEqual(tabs.map(({ title, sheetId }) => [title, sheetId]), [["Submission Activity", 4], ["Upcoming and Overdue", 5]]);
  const writes = requests.filter((r) => r.appendCells).map((r) => r.appendCells);
  assert.deepEqual(writes.map(({ sheetId, rows }) => [sheetId, rows.length]), [[1, 1], [2, 1], [4, 2], [5, 1]]);
  const first = (row) => row.values[0].userEnteredValue.stringValue;
  assert.equal(first(writes[2].rows[0]), "snapshot_id");
  assert.equal(first(writes[3].rows[0]), "snapshot_id");
  const ids = [first(writes[0].rows[0]), first(writes[1].rows[0]), first(writes[2].rows[1])];
  assert.equal(new Set(ids).size, 1);
});

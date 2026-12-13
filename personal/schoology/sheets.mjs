const api = "https://sheets.googleapis.com/v4/spreadsheets";
const tabs = [
  {
    title: "Course Grades", id: 1,
    columns: [
      ["course_id", "courseId"], ["course", "courseName"], ["grading_period_id", "periodId"],
      ["grading_period", "period"], ["grade", "grade"],
    ],
    source: "grades",
  },
  {
    title: "Assignments", id: 2,
    columns: [
      ["course_id", "courseId"], ["course", "courseName"], ["grading_period_id", "periodId"],
      ["grading_period", "period"], ["category", "category"], ["assignment_id", "assignmentId"],
      ["assignment", "assignment"], ["due_as_shown", "due"], ["points_earned", "score"],
      ["points_possible", "pointsPossible"], ["status_as_shown", "status"], ["grade_as_shown", "grade"],
      ["submission_status", "submissionStatus"], ["submitted_at_as_shown", "submittedAt"],
      ["submission_evidence", "submissionEvidence"], ["points_earned_as_shown", "scoreAsShown"],
      ["points_possible_as_shown", "pointsPossibleAsShown"],
    ],
    priorWidth: 14,
    source: "assignments",
  },
  {
    title: "Submission Activity", id: 3,
    columns: [
      ["course_id", "courseId"], ["course", "courseName"], ["assignment_id", "assignmentId"],
      ["item", "title"], ["activity_type", "kind"], ["activity_id", "eventId"],
      ["occurred_as_shown", "occurred"], ["schoology_url", "sourceUrl"],
      ["assignment_id_source", "assignmentIdSource"], ["receipt_submitted_at_as_shown", "receiptSubmittedAt"],
    ],
    priorWidth: 10,
    source: "submissions",
  },
  {
    title: "Upcoming and Overdue", id: 4,
    columns: [
      ["course_id", "courseId"], ["course", "courseName"], ["assignment_id", "assignmentId"],
      ["item", "title"], ["schoology_status", "status"], ["due_at_utc", "dueAt"],
      ["due_as_shown", "dueText"], ["schoology_url", "sourceUrl"],
      ["assignment_id_source", "assignmentIdSource"], ["on_both_lists", "onBothLists"],
      ["due_conflict", "dueConflict"], ["overdue_due_label_as_shown", "overdueDueLabel"],
    ],
    priorWidth: 10,
    source: "dueItems",
  },
  {
    title: "Assignment Submissions", id: 5,
    columns: [
      ["course_id", "courseId"], ["course", "courseName"], ["assignment_id", "assignmentId"],
      ["item", "title"], ["evidence", "evidence"], ["submission_status_as_shown", "status"],
      ["timeliness_as_shown", "timeliness"], ["submitted_as_shown", "submittedAt"],
      ["attempt", "attempt"], ["last_modified_as_shown", "modifiedAt"], ["schoology_url", "sourceUrl"],
    ],
    source: "assignmentSubmissions",
  },
  {
    title: "Sync Status", id: 6,
    columns: [["source", "source"], ["state", "state"], ["row_count", "rowCount"], ["note", "note"]],
    source: "syncStatus",
  },
];

async function sheetsRequest(token, path, body) {
  const response = await fetch(api + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) {
    const error = new Error(`Google Sheets returned HTTP ${response.status}. Check the spreadsheet and reconnect Google Sheets if needed.`);
    error.httpStatus = response.status;
    throw error;
  }
  return response.json();
}

function cells(values) {
  return {
    values: values.map((value) => {
      if (value == null || value === "") return {};
      return { userEnteredValue: typeof value === "number" ? { numberValue: value } : { stringValue: value } };
    }),
  };
}

function header(columns) {
  return cells(["snapshot_id", "captured_at_utc", ...columns.map(([heading]) => heading)]);
}

export async function getLastSnapshotTime(token, spreadsheetId) {
  const range = encodeURIComponent("'Course Grades'!B2:B");
  const path = `/${encodeURIComponent(spreadsheetId)}/values/${range}?majorDimension=COLUMNS`;
  const { values } = await sheetsRequest(token, path);
  let latest = null;
  for (const value of values?.[0] ?? []) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(value) || !Number.isFinite(Date.parse(value))) continue;
    if (!latest || Date.parse(value) > Date.parse(latest)) latest = value;
  }
  return latest;
}

export async function createSpreadsheet(token) {
  const spreadsheet = await sheetsRequest(token, "?fields=spreadsheetId", {
    properties: { title: "Schoology Snapshots" },
    sheets: tabs.map(({ id, title, columns }) => ({
      properties: { sheetId: id, title, gridProperties: { frozenRowCount: 1 } },
      data: [{ rowData: [header(columns)] }],
    })),
  });
  if (!spreadsheet.spreadsheetId) throw new Error("Google Sheets did not return the new spreadsheet ID.");
  return spreadsheet.spreadsheetId;
}

export async function saveSnapshot(token, spreadsheetId, snapshot) {
  const path = `/${encodeURIComponent(spreadsheetId)}`;
  const { sheets } = await sheetsRequest(token, `${path}?fields=sheets(properties(sheetId,title))`);
  const existing = new Map(sheets.map(({ properties }) => [properties.title, properties.sheetId]));
  const usedIds = new Set(existing.values());
  const snapshotId = crypto.randomUUID();
  const requests = [];

  const migrating = tabs.filter(({ priorWidth, title }) => priorWidth && existing.has(title));
  let headers = [];
  if (migrating.length) {
    const query = migrating.map(({ title }) => `ranges=${encodeURIComponent(`'${title}'!1:1`)}`).join("&");
    ({ valueRanges: headers = [] } = await sheetsRequest(token, `${path}/values:batchGet?${query}`));
  }

  for (const { id, title, source, columns, priorWidth } of tabs) {
    let sheetId = existing.get(title);
    const rows = [];
    if (sheetId === undefined) {
      if (id <= 2) throw new Error(`The "${title}" tab is missing from the snapshot spreadsheet.`);
      sheetId = id;
      while (usedIds.has(sheetId)) sheetId++;
      usedIds.add(sheetId);
      requests.push({ addSheet: { properties: { sheetId, title, gridProperties: { frozenRowCount: 1 } } } });
      rows.push(header(columns));
    } else if (priorWidth) {
      const expected = ["snapshot_id", "captured_at_utc", ...columns.map(([name]) => name)];
      const actual = headers[migrating.findIndex((tab) => tab.title === title)]?.values?.[0] ?? [];
      if (actual.length < priorWidth || expected.some((name, i) =>
        i < priorWidth ? actual[i] !== name : actual[i] && actual[i] !== name)) {
        throw new Error(`The "${title}" headers changed. No snapshot was saved.`);
      }
      if (expected.some((name, i) => actual[i] !== name)) {
        requests.push({ updateCells: {
          start: { sheetId, rowIndex: 0, columnIndex: priorWidth },
          rows: [cells(expected.slice(priorWidth))], fields: "userEnteredValue",
        } });
      }
    }

    for (const row of snapshot[source] ?? []) {
      rows.push(cells([snapshotId, snapshot.capturedAt, ...columns.map(([, key]) => row[key])]));
    }
    if (rows.length) requests.push({ appendCells: { sheetId, rows, fields: "userEnteredValue" } });
  }
  await sheetsRequest(token, `${path}:batchUpdate`, { requests });
}

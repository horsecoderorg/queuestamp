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
    ],
    source: "assignments",
  },
];

async function sheetsRequest(token, path, body) {
  const response = await fetch(api + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) {
    throw new Error(`Google Sheets returned HTTP ${response.status}. Check the Google connection in extension options.`);
  }
  return response.json();
}

function cells(values) {
  return {
    values: values.map((value) => {
      if (value === null || value === "") return {};
      return { userEnteredValue: typeof value === "number" ? { numberValue: value } : { stringValue: value } };
    }),
  };
}

export async function createSpreadsheet(token) {
  const spreadsheet = await sheetsRequest(token, "?fields=spreadsheetId", {
    properties: { title: "Schoology Snapshots" },
    sheets: tabs.map(({ id, title, columns }) => ({
      properties: { sheetId: id, title, gridProperties: { frozenRowCount: 1 } },
      data: [{ rowData: [cells(["snapshot_id", "captured_at_utc", ...columns.map(([heading]) => heading)])] }],
    })),
  });
  if (!spreadsheet.spreadsheetId) throw new Error("Google Sheets did not return the new spreadsheet ID.");
  return spreadsheet.spreadsheetId;
}

export async function saveSnapshot(token, spreadsheetId, snapshot) {
  const snapshotId = crypto.randomUUID();
  const requests = tabs.filter(({ source }) => snapshot[source].length).map(({ id, source, columns }) => ({
    appendCells: {
      sheetId: id,
      rows: snapshot[source].map((row) => cells([
        snapshotId, snapshot.capturedAt, ...columns.map(([, key]) => row[key]),
      ])),
      fields: "userEnteredValue",
    },
  }));
  await sheetsRequest(token, `/${encodeURIComponent(spreadsheetId)}:batchUpdate`, { requests });
}

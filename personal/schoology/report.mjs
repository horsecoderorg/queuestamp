export function readGradeReport() {
  const reportPath = /^\/parent\/grades_attendance\/grades\/?$/;
  if (location.origin !== "https://app.schoology.com" || !reportPath.test(location.pathname)) {
    throw new Error("Open the Schoology parent Grade Report and click Sync Schoology again.");
  }

  function text(element) {
    if (!element) return "";
    const copy = element.cloneNode(true);
    copy.querySelectorAll(".visually-hidden").forEach((node) => node.remove());
    return copy.textContent.replace(/\s+/g, " ").trim();
  }

  function points(element) {
    const value = element.replace(/^\/\s*/, "");
    return /^-?(?:\d+\.?\d*|\.\d+)$/.test(value) ? Number(value) : null;
  }

  const courses = [...document.querySelectorAll(".gradebook-course[id^='s-js-gradebook-course-']")];
  const banner = document.querySelector("#child-session-banner");
  if (!banner || !courses.length) {
    throw new Error("Open a student's Grade Report in the signed-in parent view.");
  }

  const grades = [];
  const assignments = [];
  for (const course of courses) {
    const courseId = course.id.slice("s-js-gradebook-course-".length);
    const courseName = text(course.querySelector(".gradebook-course-title > a"));
    const rows = [...course.querySelectorAll(".gradebook-course-grades .report-row")];
    const byId = new Map(rows.map((row) => [row.dataset.id, row]));
    if (!courseId || !courseName || byId.size !== rows.length ||
        rows.filter((row) => row.matches(".course-row")).length !== 1) {
      throw new Error("The Schoology report layout changed. No snapshot was saved.");
    }

    for (const row of rows) {
      if (row.matches(".category-row")) continue;
      const title = text(row.querySelector(".title-column .title"));
      const gradeCell = row.querySelector(".grade-column");
      if (!title || !gradeCell || !row.dataset.id ||
          !row.matches(".course-row, .period-row, .item-row")) {
        throw new Error("The Schoology report layout changed. No snapshot was saved.");
      }

      const grade = text(gradeCell.querySelector(".no-grade") ? null : gradeCell);
      if (row.matches(".course-row, .period-row")) {
        grades.push({
          courseId, courseName,
          periodId: row.matches(".period-row") ? row.dataset.id : "",
          period: row.matches(".period-row") ? title : "",
          grade,
        });
        continue;
      }

      const parents = [];
      for (let id = row.dataset.parentId; id; id = byId.get(id).dataset.parentId) {
        if (!byId.has(id) || parents.includes(id)) {
          throw new Error("An assignment's grading period could not be read. No snapshot was saved.");
        }
        parents.push(id);
      }
      const period = parents.map((id) => byId.get(id)).find((parent) => parent.matches(".period-row"));
      const category = parents.map((id) => byId.get(id)).find((parent) => parent.matches(".category-row"));
      const scoreAsShown = text(gradeCell.querySelector(".rounded-grade") ?? gradeCell.querySelector(".awarded-grade"));
      const pointsPossibleAsShown = text(gradeCell.querySelector(".max-grade"));
      assignments.push({
        courseId, courseName,
        periodId: period?.dataset.id ?? "",
        period: text(period?.querySelector(".title-column .title")),
        category: text(category?.querySelector(".title-column .title")),
        assignmentId: row.dataset.id,
        assignment: title,
        due: text(row.querySelector(".title-column .due-date")).replace(/^Due\s+/i, ""),
        score: points(scoreAsShown),
        pointsPossible: points(pointsPossibleAsShown),
        scoreAsShown, pointsPossibleAsShown,
        status: text(gradeCell.querySelector(".exception-text")),
        grade: text(gradeCell.querySelector(".awarded-grade")),
      });
    }
  }
  return { student: text(banner), capturedAt: new Date().toISOString(), courseCount: courses.length, grades, assignments };
}

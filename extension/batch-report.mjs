const operations = { publish: "Publish", publishNow: "Publish now", retry: "Retry", verify: "Verify on X", cancel: "Cancel in Slack", return: "Return claims" };
const states = {
  running: "Batch running", stopping: "Stopping batch", complete: "Batch complete",
  stopped: "Batch stopped", interrupted: "Batch interrupted", failed: "Batch paused",
};
const outcomes = {
  success: "Succeeded", review: "Needs review", failed: "Failed", canceled: "Canceled",
  scheduled: "Scheduled", waiting: "Not processed", working: "In progress",
};
const attentionOrder = { working: 0, failed: 1, review: 2, success: 3, canceled: 4, scheduled: 5, waiting: 6 };

export function interruptBatchReport(report) {
  if (!["running", "stopping"].includes(report.state)) return report;
  return {
    ...report, state: "interrupted", activity: "The workspace closed before the batch finished.",
    items: report.items.map((item) => item.status === "working" ? {
      ...item, status: "review", detail: "Check X and Slack for this draft before retrying.",
    } : item),
  };
}

export function renderBatchReport(report, openDraft, canOpenDraft) {
  const element = (id) => document.getElementById(id);
  element("batch-report").hidden = !report;
  if (!report) return;

  const counts = { success: 0, review: 0, failed: 0, canceled: 0, scheduled: 0, waiting: 0 };
  for (const item of report.items) counts[item.status === "working" ? "waiting" : item.status] += 1;
  const processed = report.items.length - counts.waiting - counts.scheduled;
  const running = report.state === "running" || report.state === "stopping";
  const success = report.mode === "verify" ? "Verified" : report.mode === "cancel" ? "Already published"
    : report.mode === "return" ? "Resolved" : "Recorded in Slack";
  element("batch-success-label").textContent = success;
  element("batch-waiting-label").textContent = running ? "Remaining" : "Not processed";
  const time = new Date(report.finishedAt ?? report.startedAt);
  element("batch-report-time").textContent = `${operations[report.mode]} · ${time.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
  const scheduledOnly = report.state === "complete" && counts.scheduled === report.items.length;
  const noneVerified = report.state === "complete" && !scheduledOnly && report.newPosts === 0;
  const status = scheduledOnly ? "No drafts due" : noneVerified ? "No new X posts verified" : states[report.state];
  const publications = report.newPosts === undefined || noneVerified ? ""
    : ` · ${report.newPosts} new X ${report.newPosts === 1 ? "post" : "posts"} verified`;
  element("batch-status").textContent = `${status} · ${processed} of ${report.items.length} processed${publications}`;
  const progress = element("batch-progress");
  progress.max = report.items.length;
  progress.value = processed;
  for (const [outcome, value] of Object.entries(counts)) element(`batch-${outcome}`).textContent = value;
  const current = element("batch-current");
  const next = Math.min(...report.items.filter(({ status }) => status === "scheduled").map(({ availableAt }) => availableAt ?? Infinity));
  current.textContent = report.activity || (Number.isFinite(next) ? `Next draft due ${new Date(next).toLocaleString()}.` : "");
  current.hidden = !current.textContent;

  const list = element("batch-result-list");
  const scroll = list.scrollTop;
  list.replaceChildren();
  const items = [...report.items].sort((left, right) => attentionOrder[left.status] - attentionOrder[right.status]);
  for (const item of items) {
    const row = document.createElement("li");
    row.className = "batch-result";
    const title = document.createElement("strong");
    title.textContent = item.title;
    const status = document.createElement("span");
    status.className = "outcome-label";
    status.dataset.outcome = item.status;
    status.textContent = item.status === "success" ? success : outcomes[item.status];
    row.append(title, status);
    if (item.detail) {
      const detail = document.createElement("p");
      detail.className = "small";
      detail.textContent = item.detail;
      row.append(detail);
    }
    if (item.url) {
      const link = document.createElement("a");
      link.href = item.url;
      link.target = "_blank";
      link.rel = "noreferrer";
      link.textContent = "View on X";
      row.append(link);
    } else if (!running && canOpenDraft(item)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "secondary";
      button.textContent = "Open draft";
      button.addEventListener("click", () => openDraft(item.id));
      row.append(button);
    }
    list.append(row);
  }
  list.scrollTop = scroll;
}

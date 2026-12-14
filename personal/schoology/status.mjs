export const schoologyOrigin = "https://app.schoology.com/*";
const schoologyHost = "https://app.schoology.com";
const gradeReportUrl = `${schoologyHost}/parent/grades_attendance/grades`;

export function isGradeReport(url) {
  if (!url) return false;
  const page = new URL(url);
  return page.origin === schoologyHost && /^\/parent\/grades_attendance\/grades\/?$/.test(page.pathname);
}

export function isSchoologySignIn(url) {
  if (!url) return false;
  const page = new URL(url);
  return page.origin === schoologyHost && /^\/(?:login|auth)(?:\/|$)/i.test(page.pathname);
}

async function readSchoologySession(verify) {
  if (document.querySelector("#child-session-banner")) {
    if (verify) {
      const response = await fetch("/parent/home", {
        cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(6000),
      });
      const page = new URL(response.url);
      if (page.origin === location.origin && /^\/(?:login|auth)(?:\/|$)/i.test(page.pathname)) return "signed-out";
      if (!response.ok || page.origin !== location.origin) return "unknown";
    }
    return "parent";
  }
  if (document.querySelector('input[type="password"]') || /\/(?:login|auth)(?:\/|$)/i.test(location.pathname)) {
    return "signed-out";
  }
  return "unknown";
}

export async function checkSchoologySession({ verify = false } = {}) {
  if (!await chrome.permissions.contains({ origins: [schoologyOrigin] })) {
    return { state: "attention", message: "Access needed on first sync" };
  }
  const tabs = await chrome.tabs.query({ currentWindow: true, url: schoologyOrigin });
  if (tabs.some((item) => item.active && isSchoologySignIn(item.url))) {
    return { state: "attention", message: "Sign in to Schoology" };
  }
  const tab = tabs.find((item) => isGradeReport(item.url) && item.active) ??
    tabs.find((item) => isGradeReport(item.url)) ?? tabs.find((item) => item.active) ?? tabs[0];
  if (!tab) return { state: "attention", message: "Sync will open Schoology" };

  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, func: readSchoologySession, args: [verify],
  });
  if (result === "signed-out") return { state: "attention", message: "Sign in to Schoology" };
  if (result === "parent") {
    if (tab.active && isGradeReport(tab.url)) return { state: "ready", message: "Signed in · Grade Report active" };
    return { state: "ready", message: "Signed in · Grade Report available" };
  }
  return { state: "attention", message: "Open the parent Grade Report to check" };
}

function readGradeReportState() {
  if (document.querySelector("#child-session-banner")) {
    return document.querySelector(".gradebook-course") ? "ready" : "parent";
  }
  return document.querySelector('input[type="password"]') ? "sign-in" : "select-student";
}

export async function openSchoologyGradeReport(onProgress) {
  const tabs = await chrome.tabs.query({ currentWindow: true, url: schoologyOrigin });
  const existing = tabs.find((tab) => tab.active && isGradeReport(tab.pendingUrl || tab.url)) ??
    tabs.find((tab) => isGradeReport(tab.pendingUrl || tab.url)) ??
    tabs.find((tab) => isSchoologySignIn(tab.pendingUrl || tab.url));
  const opened = existing ? await chrome.tabs.update(existing.id, { active: true })
    : await chrome.tabs.create({ url: gradeReportUrl, active: true });

  let deadline = Date.now() + 20000;
  let waitingForParent = false;
  let reportRequested = false;
  let progress = "";

  do {
    const tab = await chrome.tabs.get(opened.id).catch(() => null);
    if (!tab) throw new Error("The Schoology tab was closed. Click Sync Schoology to try again.");

    if (tab.status === "complete" && !tab.pendingUrl) {
      const report = isGradeReport(tab.url);
      const onSchoology = tab.url?.startsWith(schoologyHost + "/");
      let state;
      if (onSchoology && !isSchoologySignIn(tab.url)) {
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId: opened.id }, func: readGradeReportState,
        }).catch(() => []);
        state = result;
      }
      if (report && state === "ready") return tab;

      if (!report && !reportRequested && (state === "parent" || state === "ready")) {
        reportRequested = true;
        await chrome.tabs.update(opened.id, { url: gradeReportUrl });
      } else if (!onSchoology || isSchoologySignIn(tab.url) || ["sign-in", "select-student"].includes(state)) {
        const next = state === "select-student" ? "select-student" : "sign-in";
        if (!waitingForParent) {
          deadline = Date.now() + 120000;
          waitingForParent = true;
        }
        if (next !== progress) {
          onProgress(next);
          progress = next;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  } while (Date.now() < deadline);

  if (waitingForParent) {
    const message = "Finish signing in or selecting your child in Schoology, then click Sync Schoology again.";
    throw Object.assign(new Error(message), { code: "schoology-sign-in" });
  }
  throw new Error("The Schoology Grade Report did not finish loading. Open the parent Grade Report and try again.");
}

export function formatLastSync(timestamp, now = Date.now()) {
  const date = new Date(timestamp);
  const elapsedMinutes = Math.floor(Math.max(0, now - date.getTime()) / 60000);
  const relative = elapsedMinutes < 1 ? "Just now"
    : elapsedMinutes < 60 ? `${elapsedMinutes} min ago` : "";
  const absolute = new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    ...(date.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}),
  }).format(date);
  return relative ? `${relative} · ${absolute}` : absolute;
}

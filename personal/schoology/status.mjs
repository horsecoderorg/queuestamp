export const schoologyOrigin = "https://app.schoology.com/*";
const schoologyHost = "https://app.schoology.com";

export function isGradeReport(url) {
  if (!url) return false;
  const page = new URL(url);
  return page.origin === schoologyHost && /^\/parent\/grades_attendance\/grades\/?$/.test(page.pathname);
}

function readSchoologySession() {
  if (document.querySelector("#child-session-banner")) return "parent";
  if (document.querySelector('input[type="password"]') || /\/(?:login|auth)(?:\/|$)/i.test(location.pathname)) {
    return "signed-out";
  }
  return "unknown";
}

export async function checkSchoologySession() {
  if (!await chrome.permissions.contains({ origins: [schoologyOrigin] })) {
    return { state: "attention", message: "Access needed on first sync" };
  }
  const tabs = await chrome.tabs.query({ currentWindow: true, url: schoologyOrigin });
  const tab = tabs.find((item) => isGradeReport(item.url) && item.active) ??
    tabs.find((item) => isGradeReport(item.url)) ?? tabs.find((item) => item.active) ?? tabs[0];
  if (!tab) return { state: "attention", message: "Open Schoology to check" };

  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, func: readSchoologySession,
  });
  if (result === "signed-out") return { state: "attention", message: "Sign in to Schoology" };
  if (result === "parent") {
    if (tab.active && isGradeReport(tab.url)) return { state: "ready", message: "Signed in · Grade Report active" };
    return { state: "ready", message: "Signed in · switch to Grade Report" };
  }
  return { state: "attention", message: "Open the parent Grade Report to check" };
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

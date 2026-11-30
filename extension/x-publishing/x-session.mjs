export async function inspectXSession(timeout = 8000) {
  // Chrome executes this function in an isolated world on the X tab.
  const deadline = Date.now() + timeout;
  do {
    if (location.origin !== "https://x.com") return {};
    if (/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(location.pathname)) return { signedOut: true };

    const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"][href]');
    if (profile?.getAttribute("href")) {
      const url = new URL(profile.href);
      const handle = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/)?.[1];
      if (url.origin === location.origin && handle) return { handle };
    }

    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (true);
  const loginLinks = document.querySelectorAll('a[data-testid="loginButton"], a[href="/login"], a[href="/i/flow/login"]');
  return [...loginLinks].some((link) => link.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
    ? { signedOut: true } : {};
}

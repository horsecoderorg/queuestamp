export async function clickComposer({ account, text, targetId = "" }, timeout = 15000) {
  // Chrome executes this function in the isolated world of the new X tab.
  const visible = (element) => !element.closest('[aria-hidden="true"], [inert]') &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const label = targetId ? "Reply" : "Post";
  const deadline = Date.now() + timeout;
  let scrolledButton;
  let error;
  let itemReview;

  do {
    const url = new URL(location.href);
    if (url.origin === "https://x.com" && /^\/(?:login|i\/flow\/login)(?:\/|$)/.test(url.pathname)) return { signedOut: true };
    if (url.origin !== "https://x.com" || !["/intent/tweet", "/intent/post"].includes(url.pathname) ||
        (url.searchParams.get("in_reply_to") ?? "") !== targetId) {
      return { error: "X left the expected compose page or changed the reply target.", itemReview: url.origin === "https://x.com" && !url.pathname.startsWith("/i/flow/") && url.pathname !== "/login" };
    }
    const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    if (profile && new URL(profile.href).pathname.toLowerCase() !== `/${account.toLowerCase()}`) {
      return { error: `Switch X to @${account} before publishing.` };
    }
    const editors = [...document.querySelectorAll('[role="dialog"] [data-testid="tweetTextarea_0"][contenteditable="true"]')]
      .filter(visible);
    if (!profile) {
      error = "X did not expose the signed-in profile. Check the X tab before trying again.";
      itemReview = false;
    } else if (editors.length !== 1) {
      error = "X did not show a single active composer. Check the X tab before trying again.";
      itemReview = true;
    } else {
      itemReview = true;
      const [editor] = editors;
      const dialog = editor.closest('[role="dialog"]');
      const buttons = [...dialog.querySelectorAll('button[data-testid="tweetButton"]')].filter(visible);
      const button = buttons.length === 1 ? buttons[0] : null;
      if (editor.innerText !== text && editor.innerText !== `${text} `) {
        error = "The X composer text differs from the Slack draft. Review the X tab.";
      } else if (button?.innerText.trim() !== label || button.disabled || button.getAttribute("aria-disabled") === "true") {
        error = `The X composer is open, but its ${label} button is unavailable. Check the X tab.`;
      } else {
        const { x, y, width, height } = button.getBoundingClientRect();
        if (button.contains(document.elementFromPoint(x + width / 2, y + height / 2))) {
          button.click();
          return { clicked: true };
        }
        error = `The X composer is open, but its ${label} button is covered or offscreen. Check the X tab.`;
        if (scrolledButton !== button) {
          scrolledButton = button;
          button.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        }
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (true);

  return { error, itemReview };
}

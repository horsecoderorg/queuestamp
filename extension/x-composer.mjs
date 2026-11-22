export async function clickComposer({ account, text, targetId = "" }, timeout = 15000) {
  // Chrome executes this function in the isolated world of the new X tab.
  const visible = (element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const deadline = Date.now() + timeout;
  let error = "X did not show the expected composer. Check the X tab before trying again.";

  do {
    const url = new URL(location.href);
    if (url.origin !== "https://x.com" || !["/intent/tweet", "/intent/post"].includes(url.pathname) ||
        (url.searchParams.get("in_reply_to") ?? "") !== targetId) {
      return { error: "X left the expected compose page or changed the reply target." };
    }
    const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    if (profile && new URL(profile.href).pathname.toLowerCase() !== `/${account.toLowerCase()}`) {
      return { error: `Switch X to @${account} before publishing.` };
    }
    const editors = [...document.querySelectorAll('[role="dialog"] [data-testid="tweetTextarea_0"][contenteditable="true"]')]
      .filter(visible);
    const editor = editors.length === 1 ? editors[0] : null;
    const dialog = editor?.closest('[role="dialog"]');
    if (profile && dialog) {
      const buttons = [...dialog.querySelectorAll('button[data-testid="tweetButton"]')].filter(visible);
      const button = buttons.length === 1 ? buttons[0] : null;
      if (editor.innerText !== text && editor.innerText !== `${text} `) {
        error = "The X composer text differs from the Slack draft. Review the X tab.";
      } else if (button?.innerText.trim() === (targetId ? "Reply" : "Post") &&
                 !button.disabled && button.getAttribute("aria-disabled") !== "true") {
        const { x, y, width, height } = button.getBoundingClientRect();
        if (button.contains(document.elementFromPoint(x + width / 2, y + height / 2))) {
          button.click();
          return { clicked: true };
        }
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  } while (true);

  return { error };
}

export async function clickComposer({ account, text, targetId = "" }, timeout = 15000) {
  // Chrome executes this function in the isolated world of the new X tab.
  const visible = (element) => !element.closest('[aria-hidden="true"], [inert]') &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const dialogSelector = '[role="dialog"], dialog';
  const avatarPrefix = "UserAvatar-Container-";
  const expectedAccount = account.toLowerCase();
  const label = targetId ? "Reply" : "Post";
  const deadline = Date.now() + timeout;
  let scrolledButton;
  let error;
  let itemReview;

  do {
    const url = new URL(location.href);
    if (url.origin !== "https://x.com" || !["/intent/tweet", "/intent/post"].includes(url.pathname) ||
        (url.searchParams.get("in_reply_to") ?? "") !== targetId) {
      return { error: "X left the expected compose page or changed the reply target.", itemReview: url.origin === "https://x.com" && !url.pathname.startsWith("/i/flow/") && url.pathname !== "/login" };
    }
    const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    if (profile && new URL(profile.href).pathname.toLowerCase() !== `/${expectedAccount}`) {
      return { error: `Switch X to @${account} before publishing.` };
    }
    const editors = [...document.querySelectorAll('[data-testid="tweetTextarea_0"][contenteditable="true"]')]
      .filter(visible);
    const dialogEditors = editors.filter((editor) => editor.closest(dialogSelector));
    const candidates = dialogEditors.length ? dialogEditors : editors;
    const [editor] = candidates;
    const dialog = editor?.closest(dialogSelector) ?? null;
    const composer = dialog ?? editor?.closest('main, [role="main"]');
    if (candidates.length !== 1 || !composer) {
      error = "X did not show a single active composer. Check the X tab before trying again.";
      itemReview = Boolean(profile);
    } else {
      // The standalone composer uses an unlinked avatar for the sender. Reply
      // previews can also contain unlinked avatars, inside the post article.
      const outsideComposer = `${dialogSelector}, article, [role="article"], a[href], [role="link"]`;
      const avatars = dialog ? [] : [...composer.querySelectorAll(`[data-testid^="${avatarPrefix}"]`)]
        .filter((avatar) => visible(avatar) && !avatar.closest(outsideComposer) &&
          avatar.querySelector('[role="presentation"]') && !avatar.querySelector('a[href], [role="link"]'));
      const avatarAccount = avatars.length === 1 ? avatars[0].dataset.testid.slice(avatarPrefix.length).toLowerCase() : "";
      if (avatarAccount && avatarAccount !== expectedAccount) {
        return { error: `Switch X to @${account} before publishing.` };
      }
      const accountConfirmed = avatars.length < 2 && Boolean(profile || avatarAccount);
      const buttons = [...composer.querySelectorAll('button[data-testid="tweetButton"]')]
        .filter((button) => visible(button) && button.closest(dialogSelector) === dialog);
      const button = buttons.length === 1 ? buttons[0] : null;
      itemReview = accountConfirmed;
      if (!accountConfirmed) {
        error = "QueueStamp could not confirm the signed-in account from the X composer. Check the X tab before trying again.";
      } else if (editor.innerText !== text && editor.innerText !== `${text} `) {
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

export async function clickComposer({ account, text, targetId = "", quoteUrl = "" }, timeout = 15000) {
  // Chrome executes this function in the isolated world of the new X tab.
  const visible = (element) => !element.closest('[aria-hidden="true"], [inert]') &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const label = quoteUrl ? "Post" : targetId ? "Reply" : "Post";
  const expectedAccount = account.toLowerCase();
  const editorSelector = '[data-testid="tweetTextarea_0"][contenteditable="true"]';
  const deadline = Date.now() + timeout;
  let scrolledButton;
  let error;
  let itemReview;

  do {
    const url = new URL(location.href);
    if (url.origin === "https://x.com" && /^\/(?:login|i\/flow\/login)(?:\/|$)/.test(url.pathname)) return { signedOut: true };
    const replyTo = url.searchParams.get("in_reply_to") ?? "";
    const attached = url.searchParams.get("url") ?? "";
    const onComposer = url.origin === "https://x.com" && ["/intent/tweet", "/intent/post"].includes(url.pathname);
    const quoteComposer = Boolean(quoteUrl) && onComposer && !replyTo && attached === quoteUrl;
    const replyOrPostComposer = !quoteUrl && onComposer && replyTo === targetId;
    if (!quoteComposer && !replyOrPostComposer) {
      const message = quoteUrl
        ? "X left the quote composer or changed the quoted post."
        : "X left the expected compose page or changed the reply target.";
      return { error: message, itemReview: url.origin === "https://x.com" && !url.pathname.startsWith("/i/flow/") && url.pathname !== "/login" };
    }
    const profileLink = document.querySelector('a[data-testid="AppTabBar_Profile_Link"][href]');
    const profile = profileLink?.getAttribute("href") ? new URL(profileLink.href) : null;
    if (profile && (profile.origin !== url.origin || profile.pathname.replace(/\/$/, "").toLowerCase() !== `/${expectedAccount}`)) {
      return { error: `Switch X to @${account} before publishing.` };
    }
    const dialogEditors = [...document.querySelectorAll(`[role="dialog"] ${editorSelector}`)].filter(visible);
    const editors = dialogEditors.length ? dialogEditors : [...document.querySelectorAll(`main ${editorSelector}`)].filter(visible);
    const editor = editors.length === 1 ? editors[0] : null;
    const composer = editor?.closest('[role="dialog"]') ?? editor?.closest("main");
    // The standalone composer shows its account avatar alongside the editor. A reply target has its own avatar inside the post.
    const avatars = composer?.querySelectorAll('[data-testid^="UserAvatar-Container-"]') ?? [];
    const handles = new Set([...avatars]
      .filter((avatar) => visible(avatar) && !avatar.closest('article, [data-testid="tweet"], [data-testid="quoteTweet"]'))
      .map((avatar) => avatar.getAttribute("data-testid").match(/^UserAvatar-Container-([A-Za-z0-9_]{1,15})$/)?.[1]?.toLowerCase())
      .filter(Boolean));
    if (handles.size === 1 && !handles.has(expectedAccount)) {
      return { error: `Switch X to @${account} before publishing.` };
    }
    if (handles.size > 1 || (!profile && !handles.has(expectedAccount))) {
      error = "X did not expose the signed-in profile. Check your account in X before trying again.";
      itemReview = false;
    } else if (!composer) {
      error = "X did not show a single active composer. Open the draft in X to review it.";
      itemReview = true;
    } else {
      itemReview = true;
      const buttons = [...composer.querySelectorAll('button[data-testid="tweetButton"]')].filter(visible);
      const button = buttons.length === 1 ? buttons[0] : null;
      if (editor.innerText !== text && editor.innerText !== `${text} `) {
        error = "The X composer text differs from the Slack draft. Open the draft in X to review it.";
      } else if (button?.innerText.trim() !== label || button.disabled || button.getAttribute("aria-disabled") === "true") {
        error = `The X ${label} button was unavailable. Open the draft in X to review it.`;
      } else {
        const { x, y, width, height } = button.getBoundingClientRect();
        if (button.contains(document.elementFromPoint(x + width / 2, y + height / 2))) {
          button.click();
          return { clicked: true };
        }
        error = `The X ${label} button was covered or offscreen. Open the draft in X to review it.`;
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

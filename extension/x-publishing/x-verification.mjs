export async function findPublication({ account, text, notBefore, targetId, page, candidate, inspectParent, quoteId = "" }, timeout = 6500) {
  // This function runs in an isolated world on an X profile or permalink page.
  const normalize = (value) => value.replace(/\r\n/g, "\n").trim();
  const expectedText = normalize(text);
  const owner = `/${account.toLowerCase()}`;
  const path = new URL(page).pathname;
  const profilePage = [owner, `${owner}/with_replies`].includes(path.toLowerCase());
  const lookingAtParent = !candidate && targetId && path.endsWith(`/status/${targetId}`);
  const articleSelector = 'article[data-testid="tweet"]';
  const stamp = (article) => {
    const time = article?.querySelector('a[href] time[datetime]');
    const href = time?.closest('a[href]')?.href;
    if (!href) return null;
    const url = new URL(href);
    const [, handle, id] = url.pathname.match(/^\/([a-z0-9_]{1,15})\/status\/(\d{5,30})$/i) ?? [];
    if (url.origin !== "https://x.com" || !id) return null;
    return { url: url.origin + url.pathname, id, handle, time: Date.parse(time.getAttribute("datetime")) };
  };
  const rendered = (element) => {
    if (element.nodeType === Node.TEXT_NODE) return element.textContent;
    if (element.nodeName === "BR") return "\n";
    if (element.nodeName === "IMG") return element.alt;
    if (element.nodeName === "A" && /^https?:\/\//i.test(element.title)) return element.title;
    return [...element.childNodes].map(rendered).join("");
  };
  const statusId = (href) => {
    try {
      const card = new URL(href, "https://x.com");
      if (card.origin !== "https://x.com") return "";
      return card.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/(\d{5,30})$/i)?.[1] ?? "";
    } catch {
      return "";
    }
  };
  // A quote card linking to quoteId is the page equivalent of referenced_tweets type "quoted".
  const quotesNamedPost = (article) => [...article.querySelectorAll('[data-testid="quoteTweet"] a[href], [data-testid="quote"] a[href]')]
    .some((node) => statusId(node.href || node.getAttribute("href") || "") === String(quoteId));
  const deadline = Date.now() + timeout;
  let readable = false;
  let quoteMisses = new Set();

  do {
    quoteMisses = new Set();
    if (location.origin !== "https://x.com" || location.pathname.toLowerCase() !== path.toLowerCase()) return {};
    const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    if (profile && new URL(profile.href).pathname.toLowerCase() !== owner) return { accountMismatch: true };
    const articles = profile ? [...document.querySelectorAll(articleSelector)] : [];
    if (profile && !readable) {
      const empty = profilePage && document.querySelector('[data-testid="primaryColumn"] [data-testid="emptyState"]');
      const emptyTimeline = empty && empty.checkVisibility({ checkVisibilityCSS: true }) &&
        /\b(?:(?:hasn|haven)['’]t posted|no (?:posts|replies) yet)\b/i.test(empty.innerText);
      readable = !profilePage || Boolean(emptyTimeline) ||
        articles.some((article) => article.querySelector('a[href] time[datetime]'));
    }
    const parent = lookingAtParent ? articles.find((article) => stamp(article)?.id === targetId) : null;
    if (inspectParent && profile && lookingAtParent) {
      if (parent) return { parentState: "present" };
      const notices = articles.length ? [] : document.querySelectorAll(
        '[data-testid="primaryColumn"] :is([data-testid="error-detail"],[data-testid="tweetUnavailable"],[data-testid="tweetTombstone"],[data-testid="tombstone"])',
      );
      for (const notice of notices) {
        if (notice.closest(articleSelector) || !notice.checkVisibility({ checkVisibilityCSS: true })) continue;
        const text = notice.innerText.trim();
        if (/^this (post|tweet) (?:was|has been) deleted(?: by (?:the (?:post |tweet )?author|its author))?\.?$/i.test(text)) {
          return { parentState: "deleted" };
        }
        if (/^(?:hmm\s*[.…]+\s*)?this (?:page|post|tweet) (?:doesn['’]t|does not) exist\.?(?:\s+try searching for something else\.?)?$/i.test(text)) {
          return { parentState: "missing" };
        }
        if (/^this (post|tweet) is unavailable\.?$/i.test(text)) return { parentState: "unavailable" };
      }
    }
    const parentCell = parent?.closest('[data-testid="cellInnerDiv"]');
    const matches = new Set();
    for (const article of articles) {
      const item = stamp(article);
      if (!item || `/${item.handle.toLowerCase()}` !== owner || !(item.time >= notBefore) || item.id === targetId) continue;
      if (lookingAtParent) {
        const cell = article.closest('[data-testid="cellInnerDiv"]');
        if (!parentCell || !cell || cell.parentElement !== parentCell.parentElement ||
            !(parentCell.compareDocumentPosition(cell) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      }
      const author = article.querySelector('[data-testid="User-Name"] a[href]');
      if (!author || new URL(author.href).pathname.toLowerCase() !== owner) continue;
      const body = article.querySelector('[data-testid="tweetText"]');
      if (!body || (normalize(body.innerText) !== expectedText && normalize(rendered(body)) !== expectedText)) continue;
      if (candidate && item.url.toLowerCase() !== candidate.toLowerCase()) continue;
      if (candidate && targetId) {
        const cell = article.closest('[data-testid="cellInnerDiv"]');
        const prior = cell?.previousElementSibling;
        if (prior?.getAttribute("data-testid") !== "cellInnerDiv" ||
            stamp(prior.querySelector(articleSelector))?.id !== targetId) continue;
      }
      if (quoteId && !quotesNamedPost(article)) {
        quoteMisses.add(item.url);
        continue;
      }
      matches.add(item.url);
    }
    if (matches.size > 1) return { ambiguous: true };
    if (matches.size === 1) return { url: [...matches][0] };
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (true);
  if (quoteId && quoteMisses.size === 1) return { quoteMissing: true, url: [...quoteMisses][0], readable };
  if (quoteId && quoteMisses.size > 1) return { ambiguous: true, readable };
  return { readable };
}

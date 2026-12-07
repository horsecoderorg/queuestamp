import { test } from "node:test";
import assert from "node:assert/strict";
import { clickComposer } from "../extension/x-publishing/x-composer.mjs";
import { findPublication } from "../extension/x-publishing/x-verification.mjs";

const text = "Quoted thought.";
const quoteId = "1963000000000000000";
const quoteUrl = `https://x.com/target/status/${quoteId}`;
const published = "https://x.com/author/status/1964000000000000000";

function installLocation(href) {
  const url = new URL(href);
  globalThis.location = { href, origin: url.origin, pathname: url.pathname };
}

function installComposer({ buttonLabel, editorText, quoteCard = false }) {
  let submitted = false;
  const button = {
    innerText: buttonLabel,
    disabled: false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
    contains: () => true,
    click() { submitted = true; },
    closest: (selector) => selector.includes("aria-hidden") ? null : null,
    scrollIntoView() {},
    checkVisibility: () => true,
  };
  const avatar = (handle, inQuote) => ({
    getAttribute: () => `UserAvatar-Container-${handle}`,
    closest: (selector) => {
      if (selector.includes("aria-hidden")) return null;
      return inQuote && selector.includes("quoteTweet") ? {} : null;
    },
    checkVisibility: () => true,
  });
  const composer = {
    querySelectorAll(selector) {
      if (selector.includes("tweetButton")) return [button];
      if (selector.includes("UserAvatar")) {
        return quoteCard ? [avatar("author", false), avatar("target", true)] : [avatar("author", false)];
      }
      return [];
    },
  };
  const editor = {
    innerText: editorText,
    closest(selector) {
      if (selector.includes("aria-hidden")) return null;
      if (selector === '[role="dialog"]') return null;
      if (selector === "main") return composer;
      return null;
    },
    checkVisibility: () => true,
  };
  globalThis.document = {
    querySelector(selector) {
      if (selector.includes("AppTabBar_Profile_Link")) {
        return { href: "https://x.com/author", getAttribute: (name) => name === "href" ? "/author" : null };
      }
      return null;
    },
    querySelectorAll(selector) {
      return selector.includes("tweetTextarea") ? [editor] : [];
    },
    elementFromPoint: () => button,
  };
  return { submitted: () => submitted };
}

function installPublication({ quoteCardId = "", body = text } = {}) {
  const time = {
    closest: () => ({ href: published }),
    getAttribute: () => "2026-12-01T00:00:00.000Z",
  };
  const article = {
    querySelector(selector) {
      if (selector === 'a[href] time[datetime]') return time;
      if (selector.includes("User-Name")) return { href: "https://x.com/author" };
      if (selector.includes("tweetText")) return { innerText: body, childNodes: [] };
      return null;
    },
    querySelectorAll(selector) {
      if (!quoteCardId || !selector.includes("quoteTweet")) return [];
      return [{ href: `https://x.com/target/status/${quoteCardId}`, getAttribute: () => "" }];
    },
  };
  globalThis.location = { origin: "https://x.com", pathname: "/author" };
  globalThis.document = {
    querySelector(selector) {
      if (selector.includes("AppTabBar_Profile_Link")) return { href: "https://x.com/author" };
      return null;
    },
    querySelectorAll(selector) {
      return selector === 'article[data-testid="tweet"]' ? [article] : [];
    },
  };
  globalThis.Node = { TEXT_NODE: 3, DOCUMENT_POSITION_FOLLOWING: 4 };
}

test("quote publishing clicks the quote composer and refuses reply or bare compose", async () => {
  const quotePage = `https://x.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(quoteUrl)}`;
  installLocation(quotePage);
  const quote = installComposer({ buttonLabel: "Post", editorText: text, quoteCard: true });
  assert.deepEqual(await clickComposer({ account: "author", text, quoteUrl }, 0), { clicked: true });
  assert.equal(quote.submitted(), true);

  installLocation(`https://x.com/intent/tweet?text=${encodeURIComponent(text)}`);
  const bare = installComposer({ buttonLabel: "Post", editorText: text });
  const bareResult = await clickComposer({ account: "author", text, quoteUrl }, 0);
  assert.equal(bare.submitted(), false);
  assert.match(bareResult.error, /quote composer/);

  installLocation(`https://x.com/intent/post?in_reply_to=${quoteId}&text=${encodeURIComponent(text)}`);
  const replyPage = installComposer({ buttonLabel: "Reply", editorText: text });
  const replyResult = await clickComposer({ account: "author", text, quoteUrl }, 0);
  assert.equal(replyPage.submitted(), false);
  assert.match(replyResult.error, /quote composer/);

  installLocation(`https://x.com/intent/tweet?in_reply_to=${quoteId}&text=${encodeURIComponent(text)}`);
  const reply = installComposer({ buttonLabel: "Reply", editorText: text });
  assert.deepEqual(await clickComposer({ account: "author", text, targetId: quoteId }, 0), { clicked: true });
  assert.equal(reply.submitted(), true);

  installLocation(`https://x.com/intent/tweet?text=${encodeURIComponent(text)}`);
  const post = installComposer({ buttonLabel: "Post", editorText: text });
  assert.deepEqual(await clickComposer({ account: "author", text }, 0), { clicked: true });
  assert.equal(post.submitted(), true);
});

test("a quote receipt requires the quoted post and a text-only match stays unconfirmed", async () => {
  const input = {
    account: "author", text, notBefore: Date.parse("2026-01-01T00:00:00.000Z"),
    page: "https://x.com/author", targetId: "", quoteId,
  };
  installPublication({ quoteCardId: quoteId });
  assert.deepEqual(await findPublication(input, 0), { url: published });

  installPublication({ quoteCardId: "1963000000000000001" });
  const missing = await findPublication(input, 0);
  assert.equal(missing.quoteMissing, true);
  assert.equal(missing.url, published);
  assert.equal(missing.url === published && missing.quoteMissing, true);

  installPublication();
  assert.deepEqual(await findPublication({ ...input, quoteId: "" }, 0), { url: published });
});

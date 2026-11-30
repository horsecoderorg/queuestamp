import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const script = await readFile(new URL("../extension/x-publishing/x-composer.mjs", import.meta.url), "utf8");
const targetId = "1963000000000000000";
const draft = { account: "author", text: "Fixture reply", targetId };
const reply = `https://x.com/intent/post?in_reply_to=${targetId}`;
const avatar = (handle) => `<div data-testid="UserAvatar-Container-${handle}">Avatar</div>`;
const editor = '<div data-testid="tweetTextarea_0" contenteditable="true">Fixture reply</div>';
const button = '<button data-testid="tweetButton" onclick="window.submitted = true">Reply</button>';
const profile = '<a href="/author" data-testid="AppTabBar_Profile_Link">Profile</a>';
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  let markup;
  await page.route("**/*", (route) => {
    if (route.request().url() === reply) return route.fulfill({ contentType: "text/html", body: markup });
    if (route.request().url() === "https://x.com/composer-fixture.mjs") {
      return route.fulfill({ contentType: "text/javascript", body: script });
    }
    return route.abort();
  });
  async function check({ parent, composer, nav = "", dialog = false }) {
    const content = `${composer ? avatar(composer) : ""}${editor}${button}`;
    markup = `<!doctype html>${nav}<main><article data-testid="tweet">${avatar(parent)}</article>
      ${dialog ? `<div role="dialog">${content}</div>` : content}</main>`;
    await page.goto(reply);
    return page.evaluate(async (input) => {
      const { clickComposer } = await import("/composer-fixture.mjs");
      const result = await clickComposer(input, 0);
      return { result, submitted: window.submitted === true };
    }, draft);
  }

  assert.deepEqual(await check({ parent: "target", composer: "author" }), {
    result: { clicked: true }, submitted: true,
  });
  const other = await check({ parent: "author", composer: "other_account", nav: profile });
  assert.equal(other.submitted, false);
  assert.match(other.result.error, /Switch X to @author/);

  const parentOnly = await check({ parent: "author" });
  assert.equal(parentOnly.submitted, false);
  assert.match(parentOnly.result.error, /X did not expose the signed-in/);

  assert.deepEqual(await check({ parent: "target", nav: profile, dialog: true }), {
    result: { clicked: true }, submitted: true,
  });
  console.log("Passed: standalone and dialog X composers verify the submitting account, separate from the reply target.");
} finally {
  await browser.close();
}

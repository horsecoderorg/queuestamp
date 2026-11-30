import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectXSession } from "../extension/x-publishing/x-session.mjs";

function xPage(test, page, { profile, loginVisible } = {}) {
  globalThis.location = new URL(page);
  globalThis.document = {
    querySelector: () => profile ? { href: profile, getAttribute: () => profile } : null,
    querySelectorAll: () => loginVisible === undefined ? [] : [{ checkVisibility: () => loginVisible }],
  };
  test.after(() => {
    delete globalThis.location;
    delete globalThis.document;
  });
}

test("reads the handle from the signed-in X profile navigation", async (t) => {
  xPage(t, "https://x.com/home", { profile: "https://x.com/Some_Author" });
  assert.deepEqual(await inspectXSession(0), { handle: "Some_Author" });
});

test("recognizes the X login redirect and the visible signed-out prompt", async (t) => {
  xPage(t, "https://x.com/i/flow/login?redirect_after_login=%2Fhome");
  assert.deepEqual(await inspectXSession(0), { signedOut: true });

  xPage(t, "https://x.com/home", { loginVisible: true });
  assert.deepEqual(await inspectXSession(0), { signedOut: true });
});

test("leaves sign-in unconfirmed if the profile or login evidence is invalid", async (t) => {
  xPage(t, "https://x.com/home", { profile: "https://example.org/author", loginVisible: false });
  assert.deepEqual(await inspectXSession(0), {});

  xPage(t, "https://x.com/home", { profile: "https://x.com/author/with_replies" });
  assert.deepEqual(await inspectXSession(0), {});
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { authorizeSlack, slackManifest } from "../extension/slack.mjs";

const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url)));
const publicKey = Buffer.from(manifest.key,"base64");
const extensionId = [...createHash("sha256").update(publicKey).digest("hex").slice(0,32)]
  .map((digit) => "abcdefghijklmnop"[parseInt(digit,16)]).join("");
const callback = "https://" + extensionId + ".chromiumapp.org/slack-oauth";

test("uses a stable Chrome callback and exchanges OAuth directly with Slack using PKCE", async () => {
  const beforeFetch = globalThis.fetch;
  const beforeChrome = globalThis.chrome;
  let challenge;
  try {
    globalThis.chrome = { identity: {
      getRedirectURL: (path) => { assert.equal(path, "slack-oauth"); return callback; },
      launchWebAuthFlow: async ({ url, interactive }) => {
        assert.equal(interactive, true);
        const authorize = new URL(url);
        assert.equal(authorize.origin, "https://slack.com");
        assert.equal(authorize.searchParams.get("redirect_uri"), callback);
        assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
        challenge = authorize.searchParams.get("code_challenge");
        return callback + "?" + new URLSearchParams({ code:"fake-code",state:authorize.searchParams.get("state") });
      },
    } };
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      assert.equal(url.origin, "https://slack.com");
      assert.equal(options.credentials, "omit");
      if (url.pathname === "/api/oauth.v2.access") {
        const body = new URLSearchParams(options.body);
        assert.equal(body.get("redirect_uri"),callback);
        assert.equal(body.get("code"),"fake-code");
        assert.equal(body.has("client_secret"),false);
        assert.equal(createHash("sha256").update(body.get("code_verifier")).digest("base64url"),challenge);
        return Response.json({ok:true,authed_user:{id:"U1",access_token:"test-token"}});
      }
      assert.equal(url.pathname,"/api/auth.test");
      assert.equal(options.headers.Authorization,"Bearer test-token");
      return Response.json({ok:true,user_id:"U1",team_id:"T1",team:"Workspace"});
    };
    assert.equal(slackManifest().oauth_config.redirect_urls[0],callback);
    const session = await authorizeSlack("123456789.123456789");
    assert.equal(session.userId,"U1");
    assert.equal(session.teamName,"Workspace");
  } finally {
    globalThis.fetch = beforeFetch;
    globalThis.chrome = beforeChrome;
  }
});

test("rejects a mismatched OAuth callback before exchanging a code", async () => {
  const beforeFetch = globalThis.fetch;
  const beforeChrome = globalThis.chrome;
  try {
    globalThis.chrome = {identity:{
      getRedirectURL: () => callback,
      launchWebAuthFlow: async () => callback + "?state=wrong&code=fake",
    }};
    globalThis.fetch = () => { throw new Error("Unexpected token request"); };
    await assert.rejects(authorizeSlack("123456789.123456789"), /invalid sign-in response/);
  } finally {
    globalThis.fetch = beforeFetch;
    globalThis.chrome = beforeChrome;
  }
});

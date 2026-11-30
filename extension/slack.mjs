const scopes = [
  "channels:history", "groups:history", "reactions:read", "reactions:write", "chat:write",
];
export const channelPattern = /^[CG][A-Z0-9]{8,}$/;
export const timestampPattern = /^\d{10,12}\.\d{6}$/;
export const clientIdPattern = /^\d{3,24}\.\d{3,24}$/;
export const memberPattern = /^[UBWA][A-Z0-9]+$/;

export class SlackError extends Error {
  constructor(message, code = "") {
    super(message);
    this.code = code;
  }
}

const knownErrors = {
  already_reacted: "This draft was already started or saved in another tab or device.",
  no_reaction: "This reaction is already gone. Refresh the draft.",
  missing_scope: "Slack denied a required permission. Reconnect with the publishing scopes.",
  invalid_auth: "Reconnect Slack to continue.",
  token_expired: "Your Slack session expired. Reconnect to continue.",
  token_revoked: "Slack revoked the session. Reconnect to continue.",
  no_permission: "Slack denied access to this channel or message.",
  not_in_channel: "Join this Slack channel with the connected account.",
  channel_not_found: "Check the Slack channel ID and confirm that your Slack account can read it.",
  thread_not_found: "Slack couldn’t open this draft’s thread. Check the source message in Slack.",
  access_denied: "Slack denied access to this draft’s thread.",
  service_unavailable: "Slack is temporarily unavailable. Check the thread again later.",
  ratelimited: "Slack is rate limiting requests. Wait briefly and retry.",
  bad_redirect_uri: "The Slack app must list this extension’s exact redirect URL.",
  invalid_code: "The Slack authorization code expired. Start again from Connect Slack.",
  invalid_client_id: "Use the Client ID from your Slack app’s Basic Information page.",
  invalid_code_verifier: "Slack rejected the sign-in verification. Start a fresh connection.",
  pkce_not_allowed: "Enable PKCE for this Slack app.",
  bad_client_secret: "Slack requires this app to be configured as a PKCE public client.",
};

export async function slack(method, params = {}, token = "", read = false, { keepalive = false } = {}) {
  const url = new URL(`https://slack.com/api/${method}`);
  const body = new URLSearchParams(params);
  if (read) url.search = body.toString();
  const headers = { Accept: "application/json" };
  if (!read) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response = await fetch(url, {
      method: read ? "GET" : "POST", headers, body: read ? undefined : body.toString(),
      credentials: "omit", redirect: "error", cache: "no-store", keepalive,
      signal: keepalive ? undefined : AbortSignal.timeout(15000),
    });
  } catch {
    throw new SlackError("Slack didn’t confirm the request. Check Slack before retrying a write.", "transport");
  }
  if (response.status === 429) {
    const delay = Number(response.headers.get("Retry-After")) || 60;
    throw new SlackError(`Slack is rate limiting requests. Wait ${delay} seconds before retrying.`, "ratelimited");
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw new SlackError("Slack returned an unexpected response.", "transport");
  }
  if (response.ok && result?.ok) return result;
  const code = typeof result?.error === "string" ? result.error : "transport";
  throw new SlackError(knownErrors[code] ?? "Slack couldn’t complete this request.", code);
}

export function slackText(value) {
  return value
    .replace(/<(https?:\/\/[^>|\s]+)(?:\|[^>]+)?>/g, "$1")
    .replace(/&(?:amp|lt|gt);/g, (entity) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">" })[entity]);
}

export function hasReaction(message, name) {
  return message.reactions?.some((reaction) => reaction.name === name && reaction.count > 0) ?? false;
}

export function reactedBy(message, name, member) {
  return message.reactions?.some((reaction) => reaction.name === name && reaction.users?.includes(member));
}

export async function* channelMessages(api, channel) {
  const seen = new Set();
  let cursor = "";
  let latest = "";
  for (let page = 0; page < 15; page += 1) {
    const result = await api("conversations.history", {
      channel, limit: 100, ...(cursor ? { cursor } : {}), ...(latest ? { latest } : {}),
    }, true);
    const messages = result.messages ?? [];
    for (const message of messages) {
      if (seen.has(message.ts)) continue;
      seen.add(message.ts);
      yield message;
    }
    cursor = result.response_metadata?.next_cursor?.trim() ?? "";
    if (!cursor && result.has_more && messages.length) latest = messages.at(-1).ts;
    else if (!cursor && !result.has_more) return;
    else if (!cursor) break;
  }
  throw new SlackError("Slack history could not be scanned completely. Queue actions are paused until the channel can be checked.",
    "incomplete_history");
}

export async function* threadReplies(api, channel, ts) {
  let cursor = "";
  for (let page = 0; page < 6; page += 1) {
    const result = await api("conversations.replies", {
      channel, ts, limit: 200, ...(cursor ? { cursor } : {}),
    }, true);
    if (!Array.isArray(result.messages)) break;
    yield* result.messages;
    const next = result.response_metadata?.next_cursor?.trim() ?? "";
    if (!next && !result.has_more) return;
    if (!next || next === cursor) break;
    cursor = next;
  }
  throw new SlackError("The Slack thread could not be checked completely. Review it in Slack before continuing.",
    "incomplete_thread");
}

export function changeReaction(api, channel, timestamp, name, operation = "add") {
  return api(`reactions.${operation}`, { channel, timestamp, name });
}

export function postThreadReply(api, channel, threadTs, text) {
  return api("chat.postMessage", { channel, thread_ts: threadTs, text, unfurl_links: false, unfurl_media: false });
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function callbackUrl() {
  return chrome.identity.getRedirectURL("slack-oauth");
}

export function slackManifest() {
  return {
    display_information: { name: "QueueStamp" },
    oauth_config: { redirect_urls: [callbackUrl()], scopes: { user: scopes }, pkce_enabled: true },
    settings: { token_rotation_enabled: false },
  };
}

export async function authorizeSlack(clientId) {
  if (!clientIdPattern.test(clientId)) throw new Error("Enter the Slack app Client ID.");
  const redirect = callbackUrl();
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.search = new URLSearchParams({
    client_id: clientId, scope: "", user_scope: scopes.join(","), redirect_uri: redirect,
    state, code_challenge: base64url(new Uint8Array(digest)), code_challenge_method: "S256",
  }).toString();
  const returned = await chrome.identity.launchWebAuthFlow({ url: url.href, interactive: true });
  if (!returned) throw new Error("Slack sign-in didn’t complete.");
  const callback = new URL(returned);
  const expected = new URL(redirect);
  if (callback.origin !== expected.origin || callback.pathname !== expected.pathname ||
      callback.searchParams.get("state") !== state) {
    throw new Error("Slack returned an invalid sign-in response. Start again from Connect Slack.");
  }
  const code = callback.searchParams.get("code");
  if (!code || callback.searchParams.has("error")) throw new Error("Slack authorization was canceled or denied.");
  const exchange = await slack("oauth.v2.access", {
    client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect, grant_type: "authorization_code",
  });
  const user = exchange.authed_user;
  if (!user?.access_token) throw new Error("Slack returned no user token. Check the Slack app’s user scopes and reinstall it if the scopes changed.");
  const identity = await slack("auth.test", {}, user.access_token);
  if (identity.bot_id || !identity.user_id || !identity.team_id) {
    throw new Error("Slack did not return a workspace user. Authorize the extension with your own Slack account.");
  }
  return {
    clientId, token: user.access_token, teamId: identity.team_id, userId: identity.user_id,
    teamName: identity.team || identity.team_id,
    expires: user.expires_in ? Date.now() + user.expires_in * 1000 : null,
  };
}

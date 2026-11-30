export const driveScope = "https://www.googleapis.com/auth/drive.readonly";
export const driveOrigins = ["https://www.googleapis.com/*"];
export const dropboxOrigins = ["https://api.dropboxapi.com/*", "https://content.dropboxapi.com/*"];
const dropboxScopes = ["account_info.read", "files.metadata.read", "files.content.write"];
const dropboxSessionKey = "cloudDropboxSession";
const maxBytes = 150_000_000;

async function request(url, options, service, timeout = 15_000) {
  try {
    return await fetch(url, {
      ...options, credentials: "omit", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new Error(`${service} didn’t confirm the request. Try again from Cloud storage.`);
  }
}

function checkResponse(response, service) {
  if (response.ok) return;
  if (response.status === 401) throw new Error(`Reconnect ${service} in Cloud storage settings.`);
  throw new Error(`${service} couldn’t complete the request (HTTP ${response.status}). Check account access and try again.`);
}

export function dropboxRedirect() {
  return chrome.identity.getRedirectURL("dropbox-oauth");
}

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function connectDropbox(appKey) {
  if (!/^[a-z0-9]+$/i.test(appKey)) throw new Error("Save your Dropbox app key first.");
  if (!(await chrome.permissions.request({ origins: dropboxOrigins }))) {
    throw new Error("Allow access to the Dropbox APIs to connect Dropbox.");
  }
  const redirect = new URL(dropboxRedirect());
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const url = new URL("https://www.dropbox.com/oauth2/authorize");
  url.search = new URLSearchParams({
    client_id: appKey, response_type: "code", token_access_type: "online", redirect_uri: redirect.href,
    scope: dropboxScopes.join(" "), state, code_challenge_method: "S256",
    code_challenge: base64url(new Uint8Array(digest)),
  }).toString();
  const result = await chrome.identity.launchWebAuthFlow({ url: url.href, interactive: true });
  if (!result) throw new Error("Dropbox sign-in didn’t complete.");
  const callback = new URL(result);
  const code = callback.searchParams.get("code");
  if (!code || callback.origin !== redirect.origin || callback.pathname !== redirect.pathname ||
      callback.searchParams.get("state") !== state || callback.searchParams.has("error")) {
    throw new Error("Dropbox authorization didn’t complete. Start again from Connect Dropbox.");
  }
  const response = await request("https://api.dropboxapi.com/oauth2/token", {
    method: "POST", body: new URLSearchParams({
      code, grant_type: "authorization_code", client_id: appKey, code_verifier: verifier, redirect_uri: redirect.href,
    }),
  }, "Dropbox");
  checkResponse(response, "Dropbox");
  const grant = await response.json();
  if (!grant.access_token || !Number.isFinite(grant.expires_in) || grant.expires_in <= 0) {
    throw new Error("Dropbox didn’t return a usable access token.");
  }
  const expires = Date.now() + grant.expires_in * 1000;
  const account = await dropboxAccount(grant.access_token);
  await chrome.storage.session.set({ [dropboxSessionKey]: { appKey, token: grant.access_token, expires, account } });
  return account.label;
}

export async function disconnectDropbox() {
  await chrome.storage.session.remove(dropboxSessionKey);
}

export async function dropboxConnection(appKey) {
  const stored = await chrome.storage.session.get(dropboxSessionKey);
  const connection = stored[dropboxSessionKey];
  return connection?.appKey === appKey && connection.expires > Date.now() ? connection : undefined;
}

async function dropboxRpc(token, method, data) {
  return request(`https://api.dropboxapi.com/2/${method}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  }, "Dropbox");
}

async function dropboxAccount(token) {
  const response = await dropboxRpc(token, "users/get_current_account", null);
  checkResponse(response, "Dropbox");
  const account = await response.json();
  if (!account.account_id || !account.email) throw new Error("Dropbox didn’t identify the connected account.");
  return { id: account.account_id, label: account.email };
}

export async function dropboxMetadata(token, path) {
  const response = await dropboxRpc(token, "files/get_metadata", { path });
  if (response.status === 409) {
    const { error } = await response.json();
    if (error?.[".tag"] === "path" && error.path?.[".tag"] === "not_found") return undefined;
  }
  checkResponse(response, "Dropbox");
  return response.json();
}

export async function dropboxFolder(token, path) {
  if (!path) throw new Error("Save a Dropbox destination folder in Cloud storage settings.");
  const folder = await dropboxMetadata(token, path);
  if (folder?.[".tag"] !== "folder" || !folder.id || !folder.path_display ||
      normalizeFolder(folder.path_display) !== folder.path_display) {
    throw new Error("The Dropbox destination folder could not be found in the connected account.");
  }
  return { id: folder.id, path: folder.path_display };
}

export class DropboxUploadRejected extends Error {}

export async function dropboxUpload(token, path, bytes, hash) {
  const args = JSON.stringify({
    path, mode: "add", autorename: false, strict_conflict: true, content_hash: hash,
  }).replace(/[\u007f-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const response = await request("https://content.dropboxapi.com/2/files/upload", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream", "Dropbox-API-Arg": args },
    body: bytes,
  }, "Dropbox", 120_000);
  if ([400, 401, 403, 409, 429].includes(response.status)) {
    const message = response.status === 409
      ? "Dropbox rejected the upload. Check for an existing file and confirm the folder is writable."
      : `Dropbox rejected the upload (HTTP ${response.status}). Check the connection and folder access, then review it again.`;
    throw new DropboxUploadRejected(message);
  }
  checkResponse(response, "Dropbox");
  return response.json();
}

export async function dropboxHash(bytes) {
  const chunkSize = 4 * 1024 * 1024;
  const hashes = new Uint8Array(Math.ceil(bytes.length / chunkSize) * 32);
  for (let start = 0; start < bytes.length; start += chunkSize) {
    const digest = await crypto.subtle.digest("SHA-256", bytes.subarray(start, start + chunkSize));
    hashes.set(new Uint8Array(digest), start / chunkSize * 32);
  }
  const digest = await crypto.subtle.digest("SHA-256", hashes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function hasDriveClient() {
  return Boolean(chrome.runtime.getManifest().oauth2?.client_id);
}

export async function driveConnection(interactive = false) {
  if (!hasDriveClient()) throw new Error("Set up a Google Drive OAuth client for this extension. See Cloud storage setup.");
  if (interactive && !(await chrome.permissions.request({ origins: driveOrigins }))) {
    throw new Error("Allow access to the Google Drive API to connect Google Drive.");
  }
  let grant;
  try {
    grant = await chrome.identity.getAuthToken({ interactive, scopes: [driveScope] });
  } catch {
    throw new Error("Connect Google Drive in Cloud storage settings, then try again.");
  }
  if (!grant?.token || (grant.grantedScopes && !grant.grantedScopes.includes(driveScope))) {
    throw new Error("Grant Google Drive read access in Cloud storage settings.");
  }
  const response = await driveRequest(grant.token, "about", { fields: "user(emailAddress,permissionId)" });
  const { user } = await response.json();
  if (!user?.permissionId || !user.emailAddress) throw new Error("Google Drive didn’t identify the connected account.");
  return { token: grant.token, id: user.permissionId, label: user.emailAddress };
}

async function driveRequest(token, endpoint, params, resourceKeyHeader, timeout) {
  const url = new URL(`https://www.googleapis.com/drive/v3/${endpoint}`);
  url.search = new URLSearchParams(params).toString();
  const response = await request(url, {
    headers: { Authorization: `Bearer ${token}`, ...(resourceKeyHeader ? { "X-Goog-Drive-Resource-Keys": resourceKeyHeader } : {}) },
  }, "Google Drive", timeout);
  if (response.status === 401) await chrome.identity.removeCachedAuthToken({ token });
  checkResponse(response, "Google Drive");
  return response;
}

function driveFile(token, { id, key }, params, timeout) {
  return driveRequest(token, `files/${encodeURIComponent(id)}`, { supportsAllDrives: true, ...params },
    key ? `${id}/${key}` : "", timeout);
}

export function validPathPart(part) {
  return Boolean(part && part.trim() === part && !/^[.]{1,2}$/.test(part) && !/[\\/:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(part));
}

export function normalizeFolder(value) {
  const path = value.trim().replace(/\/$/, "");
  if (!path.startsWith("/") || !path.slice(1).split("/").every(validPathPart)) {
    throw new Error("Enter an existing Dropbox folder path, such as /Incoming.");
  }
  return path;
}

export async function driveMetadata(token, source) {
  const response = await driveFile(token, source, {
    fields: "id,name,mimeType,version,size,trashed,capabilities(canDownload)",
  });
  const file = await response.json();
  if (file.mimeType?.startsWith("application/vnd.google-apps.")) {
    throw new Error("Use an uploaded file such as a PDF or image. Drive folders, shortcuts and Google Workspace documents need separate operations.");
  }
  if (file.id !== source.id || file.trashed || !file.capabilities?.canDownload || !/^\d+$/.test(file.version ?? "")) {
    throw new Error("The connected Google account can’t download this file.");
  }
  if (!validPathPart(file.name)) throw new Error("Rename the Drive file before copying it to Dropbox.");
  const size = Number(file.size);
  if (!/^\d+$/.test(file.size ?? "") || !Number.isSafeInteger(size) || size > maxBytes) {
    throw new Error("Use a file no larger than 150 MB with a size reported by Google Drive.");
  }
  return { name: file.name, size, version: file.version };
}

export async function driveBytes(token, source, size) {
  const response = await driveFile(token, source, { alt: "media" }, 120_000);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) {
        await reader.cancel();
        throw new Error("The Drive download exceeded the approved size.");
      }
      bytes.set(value, offset);
      offset += value.length;
    }
  } catch {
    throw new Error("The Drive download didn’t finish. Review the file and try again.");
  } finally {
    reader.releaseLock();
  }
  if (offset !== size) throw new Error("The Drive download size changed. Review the request again.");
  return bytes;
}

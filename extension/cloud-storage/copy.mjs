import { changeReaction, postThreadReply, reactedBy, slackText, threadReplies, timestampPattern } from "../slack.mjs";
import { driveBytes, driveMetadata, dropboxFolder, dropboxHash, dropboxMetadata, dropboxUpload, DropboxUploadRejected } from "./providers.mjs";

const claim = "hourglass_flowing_sand";
const receiptPrefix = "QueueStamp copied and verified in Dropbox: ";
const linkPart = /^[a-z0-9_-]+$/i;

export function copySource(message) {
  if (typeof message.text !== "string" || !timestampPattern.test(message.ts) ||
      (message.thread_ts && message.thread_ts !== message.ts)) return;
  const match = /^Copy to Dropbox[ \t]*\r?\n[ \t]*(\S+)$/i.exec(slackText(message.text).trim());
  if (!match || !/^https:\/\//i.test(match[1])) return;
  let url;
  try {
    url = new URL(match[1]);
  } catch {
    return;
  }
  if (url.origin !== "https://drive.google.com" || url.username || url.password) return;
  const id = url.pathname === "/open"
    ? url.searchParams.get("id")
    : /^\/file\/d\/([^/]+)(?:\/(?:view|edit|preview))?\/?$/.exec(url.pathname)?.[1];
  const key = url.searchParams.get("resourcekey") ?? "";
  if (linkPart.test(id ?? "") && (!key || linkPart.test(key))) return { id, key };
}

function sameSource(left, right) {
  return left?.id === right.id && left.key === right.key;
}

async function readThread(api, job) {
  let parent;
  let receipt;
  for await (const message of threadReplies(api, job.channel, job.ts)) {
    if (message.ts === job.ts) parent = message;
    else if (message.user === job.publisher && !message.bot_id && message.text?.startsWith(receiptPrefix)) {
      receipt = slackText(message.text.slice(receiptPrefix.length));
    }
  }
  if (!parent) throw new Error("The original Slack message is unavailable.");
  return { parent, receipt };
}

function checkRequest(parent, job) {
  if (parent.user !== job.sender || !sameSource(copySource(parent), job.source)) {
    throw new Error("The Slack request changed. Reload copy requests and review it again.");
  }
}

function pathFor(folder, name) {
  return `${folder.path}/${name}`;
}

function checkpointKey(job) {
  return `cloudCopy:${job.workspace}:${job.channel}:${job.ts}`;
}

async function checkpointFor(job) {
  const key = checkpointKey(job);
  const data = await chrome.storage.local.get(key);
  return data[key];
}

export async function reviewCopy(api, job, getDrive, getDropbox, folderPath) {
  const { parent, receipt } = await readThread(api, job);
  if (receipt) {
    const key = checkpointKey(job);
    await navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
      if (lock && (await checkpointFor(job))?.publisher === job.publisher) {
        await chrome.storage.local.remove(key);
        await releaseClaim(api, job);
      }
    });
    return { receipt };
  }
  const pending = await checkpointFor(job);
  const dropbox = await getDropbox();
  if (pending) {
    if (dropbox.account.id !== pending.dropboxAccount || job.publisher !== pending.publisher) {
      throw new Error("Reconnect the original Slack and Dropbox accounts to recover this copy.");
    }
    return { ...pending, recovering: true };
  }
  checkRequest(parent, job);
  const drive = await getDrive();
  const [file, folder] = await Promise.all([
    driveMetadata(drive.token, job.source), dropboxFolder(dropbox.token, folderPath),
  ]);
  const path = pathFor(folder, file.name);
  if (await dropboxMetadata(dropbox.token, path)) throw new Error("That Dropbox path already exists. No file was copied.");
  return {
    source: job.source, file, folder, path, driveAccount: drive.id, driveLabel: drive.label,
    dropboxAccount: dropbox.account.id, dropboxLabel: dropbox.account.label, publisher: job.publisher,
  };
}

function checkClaim(parent, job, allowOwn) {
  const held = parent.reactions?.find(({ name }) => name === claim);
  const own = reactedBy(parent, claim, job.publisher) === true;
  if ((held?.count ?? 0) > (own && allowOwn ? 1 : 0)) {
    throw new Error("This copy request is already claimed in Slack.");
  }
  return own;
}

function verifyFile(metadata, approval, hash) {
  return metadata?.[".tag"] === "file" && metadata.id &&
    metadata.size === approval.file.size && metadata.content_hash === hash;
}

async function checkDestination(dropbox, approval) {
  const folder = await dropboxFolder(dropbox.token, approval.folder.path);
  if (folder.id !== approval.folder.id || folder.path !== approval.folder.path) {
    throw new Error("The approved Dropbox folder changed. Review the destination again.");
  }
}

async function releaseClaim(api, job) {
  try {
    await changeReaction(api, job.channel, job.ts, claim, "remove");
  } catch {
    // The receipt remains authoritative even if Slack can’t remove the reaction.
  }
}

async function saveReceipt(api, job, path) {
  const existing = (await readThread(api, job)).receipt;
  if (existing) return existing;
  const escaped = path.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  await postThreadReply(api, job.channel, job.ts, receiptPrefix + escaped);
  return path;
}

export function executeCopy(api, job, approval, getDrive, dropbox) {
  const key = checkpointKey(job);
  return navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error("This copy is already running in another QueueStamp panel.");
    const original = await readThread(api, job);
    if (original.receipt) {
      if ((await checkpointFor(job))?.publisher === job.publisher) {
        await chrome.storage.local.remove(key);
        await releaseClaim(api, job);
      }
      return original.receipt;
    }
    if (dropbox.account.id !== approval.dropboxAccount || job.publisher !== approval.publisher) {
      throw new Error("The Dropbox or Slack account changed. Review the request again.");
    }
    const pending = await checkpointFor(job);
    if (Boolean(pending) !== Boolean(approval.recovering) ||
        (pending && (pending.hash !== approval.hash || pending.path !== approval.path))) {
      throw new Error("This copy’s status changed. Review it again.");
    }
    await checkDestination(dropbox, approval);
    const existing = await dropboxMetadata(dropbox.token, approval.path);
    if (existing && (!pending || !verifyFile(existing, approval, pending.hash))) {
      throw new Error("The Dropbox path already exists and can’t be verified for this copy. No file was overwritten.");
    }

    let owned = false;
    let keepClaim = Boolean(pending);
    try {
      let bytes;
      let hash = pending?.hash;
      if (!existing) {
        checkRequest(original.parent, job);
        if (!sameSource(job.source, approval.source)) throw new Error("The request changed since it was approved.");
        const drive = await getDrive();
        if (drive.id !== approval.driveAccount) throw new Error("The Google account changed. Review the request again.");
        const checkVersion = async () => {
          const file = await driveMetadata(drive.token, job.source);
          if (file.version !== approval.file.version || file.size !== approval.file.size || file.name !== approval.file.name) {
            throw new Error("The Drive file changed since approval. Review the request again.");
          }
        };
        await checkVersion();
        bytes = await driveBytes(drive.token, job.source, approval.file.size);
        await checkVersion();
        const downloadedHash = await dropboxHash(bytes);
        if (hash && downloadedHash !== hash) throw new Error("The Drive contents changed since the earlier copy attempt.");
        hash = downloadedHash;
      }

      const latest = await readThread(api, job);
      if (latest.receipt) return latest.receipt;
      if (!existing) checkRequest(latest.parent, job);
      owned = checkClaim(latest.parent, job, Boolean(pending));
      if (!owned) {
        await changeReaction(api, job.channel, job.ts, claim);
        owned = true;
      }
      const claimed = await readThread(api, job);
      if (claimed.receipt) return claimed.receipt;
      if (!checkClaim(claimed.parent, job, true)) throw new Error("Slack didn’t confirm the copy claim.");
      if (!existing) {
        checkRequest(claimed.parent, job);
        await checkDestination(dropbox, approval);
        if (await dropboxMetadata(dropbox.token, approval.path)) throw new Error("The Dropbox path already exists.");
        if (!pending) await chrome.storage.local.set({ [key]: { ...approval, hash } });
        keepClaim = true;
        const created = await dropboxUpload(dropbox.token, approval.path, bytes, hash);
        const uploaded = await dropboxMetadata(dropbox.token, approval.path);
        if (created.id !== uploaded?.id || !verifyFile(uploaded, approval, hash)) {
          throw new Error("Dropbox hasn’t confirmed the copied file’s size and checksum.");
        }
      }
      const receipt = await saveReceipt(api, job, approval.path);
      keepClaim = false;
      await chrome.storage.local.remove(key);
      return receipt;
    } catch (error) {
      if (!pending && error instanceof DropboxUploadRejected) {
        await chrome.storage.local.remove(key);
        keepClaim = false;
      }
      if (keepClaim) throw new Error(`${error.message} Review this request again to check Dropbox and recover the Slack receipt.`);
      throw error;
    } finally {
      if (owned && !keepClaim) await releaseClaim(api, job);
    }
  });
}

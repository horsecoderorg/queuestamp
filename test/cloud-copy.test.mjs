import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { copySource } from "../extension/cloud-storage/copy.mjs";
import { driveBytes, dropboxHash, normalizeFolder } from "../extension/cloud-storage/providers.mjs";

const ts = "1763630000.000001";
const command = (link) => ({ ts, text: `Copy to Dropbox\n${link}` });

test("accepts a single Drive file URL from a top-level Slack copy request", () => {
  assert.deepEqual(copySource(command("<https://drive.google.com/file/d/Ab_c-1/view?resourcekey=0-secret&amp;usp=sharing|Report>")),
    { id: "Ab_c-1", key: "0-secret" });
  assert.deepEqual(copySource(command("https://drive.google.com/open?id=Ab_c-1")), { id: "Ab_c-1", key: "" });
  for (const link of [
    "https://drive.google.com.evil.invalid/file/d/id/view",
    "https://user@drive.google.com/file/d/id/view",
    "https://drive.google.com/drive/folders/id",
    "https://drive.google.com/file/d/id/view?resourcekey=key%2Cother",
    "https://drive.google.com/file/d/id/view https://drive.google.com/file/d/other/view",
    "http://drive.google.com/file/d/id/view",
  ]) assert.equal(copySource(command(link)), undefined, link);
  assert.equal(copySource({ ...command("https://drive.google.com/file/d/id/view"), thread_ts: "1763630000.000002" }), undefined);
});

test("validates destination folder components", () => {
  assert.equal(normalizeFolder(" /Shared/Résumés/ "), "/Shared/Résumés");
  for (const path of ["/", "incoming", "/a/../b", "/a//b", "/a/b\\c", "/a/\u202Ename"]) {
    assert.throws(() => normalizeFolder(path), /existing Dropbox folder/);
  }
});

test("computes the Dropbox content hash for empty, single-block, and multiple-block files", async () => {
  const sha256 = (data) => createHash("sha256").update(data).digest();
  const chunk = new Uint8Array(4 * 1024 * 1024).fill(17);
  const tail = new Uint8Array([31, 47]);
  assert.equal(await dropboxHash(new Uint8Array()), sha256("").toString("hex"));
  assert.equal(await dropboxHash(tail), sha256(sha256(tail)).toString("hex"));
  assert.equal(await dropboxHash(Buffer.concat([chunk, tail])),
    sha256(Buffer.concat([sha256(chunk), sha256(tail)])).toString("hex"));
});

test("rejects an oversized Drive stream even when its first chunk filled the approved size", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.hostname, "www.googleapis.com");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers["X-Goog-Drive-Resource-Keys"], "id/key");
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3]));
        controller.close();
      },
    });
    return new Response(body);
  });
  await assert.rejects(driveBytes("token", { id: "id", key: "key" }, 2), /download didn’t finish/);
});

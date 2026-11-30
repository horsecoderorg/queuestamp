import assert from "node:assert/strict";
import { test } from "node:test";
import { queueAge, xEvidenceLabel } from "../extension/x-publishing/queue-display.mjs";

test("shows elapsed time from the Slack message timestamp", () => {
  const timestamp = "1763630000.250000";
  const start = 1763630000250;
  assert.equal(queueAge(timestamp, start - 100), "Queued just now");
  assert.equal(queueAge(timestamp, start + 60000), "Queued 1m ago");
  assert.equal(queueAge(timestamp, start + 3600000), "Queued 1h ago");
  assert.equal(queueAge(timestamp, start + 2 * 86400000), "Queued 2d ago");
});

test("distinguishes an X match, a search with no match, and a pending check", () => {
  assert.equal(xEvidenceLabel({ pending: true }), "");
  assert.equal(xEvidenceLabel({ attempted: true }), "Needs X verification");
  assert.equal(xEvidenceLabel({ attempted: true, xChecked: true }), "No match on X");
  assert.equal(xEvidenceLabel({ matchedX: "https://x.com/author/status/12345", pending: true }), "Verified on X");
});

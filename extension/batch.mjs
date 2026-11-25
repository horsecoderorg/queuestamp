export const minimumBatchSpacingMs = 2 * 60_000;

export function draftAvailableAt(draft, { publishEarly = false } = {}) {
  return publishEarly ? draft.approvedAt ?? draft.availableAt : draft.availableAt;
}

export function earliestBatchTime(draft, previousCompletion) {
  if (draft.waitMs === null) throw new Error("The draft has an invalid wait time. Correct wait_after_previous_minutes in Slack.");
  const interval = Math.max(minimumBatchSpacingMs, draft.waitMs);
  return Math.max(draft.availableAt, previousCompletion ? previousCompletion + interval : 0);
}

export async function waitUntil(timestamp, signal, onWait) {
  while (!signal?.aborted && Date.now() < timestamp) {
    const remaining = timestamp - Date.now();
    onWait(Math.ceil(remaining / 1000));
    await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 1000)));
  }
  return !signal?.aborted;
}

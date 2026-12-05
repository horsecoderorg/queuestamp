# QueueStamp X publishing Slack protocol

QueueStamp’s X publishing feature reads approved drafts from a configured Slack channel and posts verification, review, and cancellation receipts in the original draft’s thread. Use the [Settings guide](../README.md#settings-fields) to configure the channel, publishing Slack user, and trusted integrations.

## Enqueue a draft

Post a top-level Slack message. QueueStamp reads structured messages only from the configured **Trusted queue senders**, matched against Slack’s `user` or `bot_id`.

The message contains a JSON object with `type: "monitor_command"`, `command: "x-persona-enqueue"`, and an `args` object. A Markdown code fence and a trailing Slack connector `Sent using` footer are accepted. QueueStamp ignores `actor`, `command_id`, and other unrecognized fields. Slack URL markup such as `<https://x.com/example/status/1000000000000000000|Target>` is decoded.

| Argument | Rule |
| --- | --- |
| `id` | Required string matching `^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$`. Use a stable ID for the draft. |
| `kind` | Required. Use `post` for an original post or thread, `reply` for a reply, or `quote` for a quote post. |
| `text` or `texts` | One string in `text` or an ordered array of one to twenty strings in `texts`. Each string must be nonblank and at most 280 Unicode code points. `texts` takes precedence when supplied. A reply or quote has exactly one body. |
| `approved_at` | Required ISO 8601 timestamp with a time zone, such as `Z` or `-08:00`. |
| `not_before` | Optional absolute timestamp with a time zone. **Publish selected** requires both this timestamp and `approved_at` to have passed. An operator can explicitly confirm **Publish now** to skip this timestamp for selected drafts whose approval time has arrived. |
| `wait_after_previous_minutes` | Optional nonnegative number. Defaults to zero. Fractional minutes are allowed when the conversion to milliseconds yields a safe integer. Invalid values appear as **Invalid wait time**. |
| `post_url` | Required for a reply or quote. An X or Twitter URL in the form `https://x.com/<handle>/status/<id>`. |
| `in_reply_to_post_id` | Required for a reply. Decimal status ID that matches `post_url`. Rejected on a quote. |
| `conversation_id` | Required for a reply. Decimal conversation ID. Rejected on a quote. |
| `target_author` | Required for a reply or quote. The handle from `post_url`, without `@`. The comparison is case-insensitive. |
| `quote_post_id` | Required for a quote. Decimal status ID that matches the ID in `post_url`. Rejected on `post` and `reply`. |
| `mode` | Optional `manual` or `auto` on a reply. Use `auto` only for replies that should expire 90 minutes after `target_created_at`. Rejected on a quote. |
| `target_created_at` | Required for an `auto` reply. ISO 8601 timestamp with a time zone. Rejected on a quote. |
| `via` | Optional `browser` or `api` for compatibility. QueueStamp publishes through Chrome. An enqueue with `via: "api"` is rejected for replies. |

Omit all four reply-target fields for original posts and threads. A quote uses `post_url`, `quote_post_id`, and `target_author`, and it rejects `in_reply_to_post_id`, `conversation_id`, `mode`, and `target_created_at`. Optional `not_before` and `wait_after_previous_minutes` follow the same rules as an original post. Encode X IDs as JSON strings to preserve their digits.

### Original post or thread

```json
{
  "type": "monitor_command",
  "command": "x-persona-enqueue",
  "args": {
    "id": "thread-example-001",
    "kind": "post",
    "texts": ["First post in the example thread.", "Second post in the example thread."],
    "approved_at": "2026-01-15T16:00:00Z",
    "wait_after_previous_minutes": 15
  }
}
```

Use `text` for a single post. QueueStamp verifies each thread segment before publishing the next one as its reply.

### Quote

```json
{
  "type": "monitor_command",
  "command": "x-persona-enqueue",
  "args": {
    "id": "quote-example-001",
    "kind": "quote",
    "text": "An example quote of an approved post.",
    "approved_at": "2026-01-15T16:00:00Z",
    "post_url": "https://x.com/example/status/1000000000000000000",
    "quote_post_id": "1000000000000000000",
    "target_author": "example",
    "wait_after_previous_minutes": 15
  }
}
```

QueueStamp opens X’s quote composer for that post, pastes this text, and publishes it as a quote. The quote composer is not the bare composer and not the reply composer. A quote is one body, at most 280 Unicode code points.

### Reply

```json
{
  "type": "monitor_command",
  "command": "x-persona-enqueue",
  "args": {
    "id": "reply-example-001",
    "kind": "reply",
    "text": "An example reply to an approved target.",
    "approved_at": "2026-01-15T16:00:00Z",
    "post_url": "https://x.com/example/status/1000000000000000000",
    "in_reply_to_post_id": "1000000000000000000",
    "conversation_id": "1000000000000000000",
    "target_author": "example"
  }
}
```

### Plain-text drafts

For a single post, put `Post` on the first line and the draft below it. For a reply, put `Reply to: <target URL>` on the first line using the actual X status URL, then put the draft below it. The publishing Slack user approves the message with ✅ (`white_check_mark`). This path uses the Slack message timestamp as the draft’s identity.

## Draft identity, scheduling, and cancellation

- Use a new ID and a new approval timestamp for an intentionally new draft. QueueStamp groups structured copies with the same text, normalized target, quote id, conversation ID, approval time, effective availability, expiry, and relative wait, even when the copies have different IDs. A publication or cancellation receipt on any copy applies to the group.
- **Publish selected** waits for future-dated drafts in the selected batch while the QueueStamp panel stays open. QueueStamp measures `wait_after_previous_minutes` from the latest final publication receipt saved by that Chrome profile. A profile without a previous final receipt applies the absolute availability time.
- Use **Cancel draft** or **Cancel selected** in the panel. A cancel closes the current approval and its remaining segments. Any existing X posts stay published and can be reconciled from **Show canceled**.
- QueueStamp reads `x-persona-enqueue` as its structured input. Slack commands named `x-persona-cancel` or `x-persona-status` belong to older integrations. QueueStamp uses its own panel for cancellation and status.

## Read a receipt

QueueStamp writes plain text with `chat.postMessage` as the connected publishing Slack user. Match the receipt’s `thread_ts` to the source message’s `ts`, then read `args.id` from that source. Check all known copies of an approval. Anyone who can post to the configured queue channel can record a final publication or cancellation receipt. The receipt header must carry the source timestamp, and the publication link must belong to the configured X account. Segment and review receipts use the connected publishing Slack user.

The following examples show raw Slack message text. Some receipt prefixes retain the original **Publishing Queue** name for compatibility.

### Published

```text
Published on X · 1700000000.000100
<https://x.com/example/status/1000000000000000001|https://x.com/example/status/1000000000000000001>
<https://x.com/example/status/1000000000000000002|https://x.com/example/status/1000000000000000002>
```

This is terminal success. The header carries the source timestamp and the following lines carry one permalink per segment in order. A single post, reply, or quote has one URL line. Obtain the item ID from the source message. A valid publication receipt takes precedence over cancellation, including when **Recheck canceled draft on X** saves the receipt later.

A quote is terminal success only when the published post includes a quote card for `quote_post_id`. That card is the page equivalent of `referenced_tweets` with type `quoted`. If the text posted but the quote card is missing, QueueStamp records a review hold instead of a successful quote.

### Thread segment

```text
Publishing Queue segment 1/2 · thread-example-001
<https://x.com/example/status/1000000000000000001|https://x.com/example/status/1000000000000000001>
```

This records one nonfinal segment using its one-based position, segment count, and source item ID. Treat the job as in progress until the final publication receipt arrives.

### Reply parent needs verification

```text
unconfirmed reply_parent_unconfirmed · 1700000000.000100 · 1
<https://x.com/example/status/1000000000000000003|Matching text on X>
Needs review. X showed matching text, but the exact reply parent could not be verified. Expected parent: <https://x.com/example/status/1000000000000000000|X post>.
Hold queue item reply-example-001. Do not retry this draft or queue a copy. Verify the existing X post or prepare a corrected draft for review.
```

The header contains the source timestamp and one-based position. The next lines identify a candidate publication and the expected parent. Keep the approval held while verifying the exact reply.

### Other review hold

```text
unconfirmed publishing_queue_review · 1700000000.000100 · 1
X says the reply target is unavailable. Check the target before publishing.
Hold queue item reply-example-001. Do not retry this draft or queue a copy.
```

Use the header to recognize the hold and display the second line as its reason. Reasons include a target that could not be viewed, multiple matches on X, an unverified submission, an expired reply, composer problems, and a quote whose text matched without the named quote card (`X showed matching text, but the published post did not quote the named post.`). A later verified segment or publication receipt can resolve the review. A missing match alone is insufficient evidence to submit a replacement.

### Canceled

```text
Canceled in Publishing Queue · 1700000000.000100
Canceled queue item reply-example-001 and its copies. Stop publishing this draft and its remaining segments.
Any posts already on X remain published.
```

Automatic cancellation adds a reason and target link before the final line:

```text
Reason: X says the reply target was deleted.
<https://x.com/example/status/1000000000000000000|Reply target on X>
```

The other automatic cancellation reason is `X says the reply target no longer exists.` A generic unavailable notice or evidence of a possible existing publication is handled as review. Close canceled approvals and their copies, and accept a later verified publication receipt if one appears.

## Slack reactions and panel-only state

| Slack reaction | Meaning |
| --- | --- |
| ✅ `white_check_mark` | Approval of a plain-text draft by the publishing Slack user. |
| ⏳ `hourglass_flowing_sand` | Claim on the source message. The same publishing Slack user can add it once per source. Claims have no automatic expiry. |
| 📝 `memo` | A receipt write is in progress or needs reconciliation. QueueStamp keeps it when Slack fails to confirm a write. |
| 🚀 `rocket` | Best-effort completion marker. Read the publication receipt for URLs. |
| 🔓 `unlock` | A verified return of an unpublished item that was held for review and can be released. |

Use the same publishing Slack user across Chrome profiles so they share the Slack claim and receipt state. QueueStamp stores submission markers, pacing, and the latest batch report in each Chrome profile. **Failed**, **Slack · Check incomplete**, and a locally verified publication with an unconfirmed Slack receipt can appear in the panel without a corresponding Slack failure message. An incomplete source check blocks actions on the affected draft while other drafts stay visible.

## Queue presence events

QueueStamp sends presence as top-level messages in the configured Slack queue channel from the connected publishing Slack user. Consumers should trust only that member ID. Publication, review, and cancellation receipts remain replies in the draft’s original thread.

Each message begins with a short human-readable line, followed by a fenced JSON object. The first line is for people. Read the JSON for the event and ignore unrecognized fields. Timestamp values use ISO 8601 with `Z` or an explicit UTC offset.

### Online

The first active panel for this profile and queue sends `queue-online` after an explicit **Refresh queue** or publishing action. Opening the connected panel or completing setup only reads the queue; it does not announce availability. Once paused or stopped, an explicit refresh or publishing action starts a new session.

QueueStamp is online

```json
{
  "type": "queue_event",
  "event": "queue-online",
  "instance": "2f329669-4522-4f85-ac25-c75507ddef66",
  "started_at": "2026-11-24T09:00:00-08:00",
  "version": "1.15.13",
  "pending_count": 4
}
```

- `type` and `event` are required and identify the presence envelope and transition.
- `instance` is a required stable string for the Chrome profile. It persists across restarts.
- `started_at` is the required start timestamp, and `version` is the required extension manifest version.
- `pending_count` is a required nonnegative integer for queued drafts visible at the start, including scheduled drafts and excluding posted and canceled drafts.
- `expected_until` is an optional timestamp for the expected end of the session. QueueStamp omits it when the end is unknown.

### Offline

The panel that announced availability sends `queue-offline` when it stops accepting work. Another panel for the same queue that requested availability through an explicit refresh or publishing action can then announce a new session.

QueueStamp is offline

```json
{
  "type": "queue_event",
  "event": "queue-offline",
  "instance": "2f329669-4522-4f85-ac25-c75507ddef66",
  "at": "2026-11-24T17:02:00-08:00",
  "reason": "panel_closed"
}
```

- `type`, `event`, and `instance` are required. Use `instance` to match the online event in the same channel.
- `at` is the required transition timestamp.
- `reason` is required. The values are `panel_closed` for a clean panel close, `paused` for a pause or settings change, `disconnected` for a Slack disconnect, and `stopped` for **Stop batch** after the current submission check finishes.

Presence is best effort, and a browser crash or failed Slack request can prevent an offline event. Periodic Slack heartbeats are deferred. Integrations should enqueue only work that fits a known active window, use `expected_until` when provided, and treat old online signals conservatively. Once offline arrives, wait for the next online event before enqueueing for that instance.

Presence messages are ignored by draft parsing. Approved drafts still use `x-persona-enqueue` or the approved plain-text format.

## Older Slack integrations

QueueStamp honors legacy lines only from configured **Trusted legacy receipt senders**, matched by Slack member or bot ID. A line starting with `posted` followed by a valid X URL for the configured account is a success receipt. A `posted` line without a verifiable link, or a line starting with `unconfirmed`, `failed`, or `verification blocked`, is review evidence. Older `queued position N` and `retrying` lines do not describe QueueStamp state.

For implementation details, see `extension/x-publishing/monitord-command.mjs` for structured input, `extension/x-publishing/publishing-queue.mjs` for plain-text input and publication receipts, and `extension/x-publishing/queue.mjs` for claims, review, cancellation, and receipt recovery.

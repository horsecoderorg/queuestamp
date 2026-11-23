# Publishing Queue in Chrome

A Chrome side panel that connects directly to Slack through OAuth with PKCE. Chrome runs all application code. Slack holds claim reactions and receipts. At your instruction, the extension opens an approved draft in the signed-in X web app and clicks **Post** or **Reply**.

## Install on a device

1. Unzip the package. In Chrome, open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**. Choose the folder containing `manifest.json`.
2. Open **Publishing Queue** from the extensions menu. The personal package includes your queue settings. You can change them under **Settings**.
3. In your existing Publishing Queue app in [Slack Your Apps](https://api.slack.com/apps), add the redirect URL from the extension under **OAuth & Permissions** and save it. Do this once for the Slack app. If you use a new app, **Copy Slack manifest** provides the matching user scopes and PKCE setting.
4. Click **Connect Slack** in the Chrome panel. Use the same publishing Slack account on every device. Each Chrome profile authorizes Slack separately.

The package has a fixed Chrome extension ID, so the same redirect works on a different desktop Chrome profile or network. It requires Chrome 116 or later. To upgrade an unpacked install, replace the files in the same folder and click **Reload** for Publishing Queue in `chrome://extensions`.

## Work the queue

- **Load queue** reads the configured Slack channel and checks indicated threads for publication receipts. Copies of a trusted `x-persona-enqueue` command with the same approved text, target, approval time, and schedule share a single row, even when they have different queue IDs. A receipt on any copy completes the whole group. Previously approved plain text drafts still use a ✅ reaction.
- Select approved rows and click **Publish selected** to publish ready drafts. Each verified publication with a saved Slack receipt leaves the active queue as it completes. Item failures and unconfirmed Slack receipts stay in the queue while the batch tries the remaining drafts.
- Use **Retry selected** to recheck existing X publications and retry safe claims, or **Cancel selected** to write cancellations back to Slack in one batch. When an earlier click may have reached X, retry checks for a publication and preserves the hold if the result remains uncertain.
- The **Batch report** shows live progress and the outcome of every draft in the latest batch. Open **Item results** for reasons, published links, and shortcuts to drafts that still need attention. The report stays in this Chrome profile across queue refreshes and panel reopen. A batch that lost its panel appears as **Interrupted**.
- The batch keeps processing ready drafts around a future Slack `not_before`. If only future drafts remain, the batch ends and leaves them queued. A draft’s `wait_after_previous_minutes` still starts when the preceding job’s receipt is recorded in this Chrome profile. **Stop batch** stops before the next publication and lets an already-submitted post finish verification and writeback.
- **Verify selected on X** searches for the approved text and exact reply parent and records verified matches when the Slack claim permits it. Rows show Slack’s receipt or claim state separately from the X result. **No match on X** means the check found no visible match. Queue age starts at the first copy of the Slack message.
- If X shows matching reply text and the exact parent cannot be confirmed, the extension records an `unconfirmed reply_parent_unconfirmed` review note in the original Slack thread. The row shows **Needs review** after refresh and is skipped by publish batches. You can still verify the exact link or cancel the draft. A verified publication receipt resolves the review for that segment.
- Open a row and choose **Cancel draft** to record the decision in its original Slack thread and remove its copies and remaining thread segments from the active queue. Use **Show canceled** to see those rows after refresh. Any segments already on X stay published. An active publishing claim must be canceled from the Chrome profile holding it.
- If X explicitly says the reply target was deleted or does not exist, a publish batch can cancel the draft in Slack with the reason and target link. Evidence of a possible existing submission keeps the draft available for review.
- Under **Show canceled**, open a draft and choose **Recheck canceled draft on X**, or paste a known published link. The extension verifies the existing publication and saves the receipt in the original Slack thread. It never submits the canceled draft again.
- **Claim and publish on X** checks the source threads, claims the earliest copy of the queue item, then clicks the X composer button after verifying the account, draft text, and reply target. Chrome asks for access to `x.com` the first time you publish.
- After the X click, Publishing Queue looks for the published draft and retries while X updates its timelines. When you reply to your own post, the extension starts on the parent’s page and checks your profile as a fallback. Every reply is checked against its exact parent before the link is recorded in Slack. For a thread, publish each next segment from the panel after its predecessor is recorded.
- If X has yet to show a matching publication, the claim stays in place. Select the draft and click **Verify on X and save** to check an earlier attempt from this Chrome profile without publishing again. To verify a particular result, paste its permalink into **Published X link** and click **Save X link to Slack**. The extension checks the link before recording the receipt.
- An ambiguous older attempt is held for review. Check X and record the published link, or return the draft after verifying that it was never published.
- Finish or reconcile any draft started in the former hosted queue before switching. Claims from that version that never reached Slack are visible only in that version. Keep the old publisher paused during the cutover.

X prohibits scripted website automation and may suspend accounts that use it. [X automation rules](https://help.x.com/en/rules-and-policies/x-automation)

## Verify

Run `npm test` for the unit suite. The [verification guide](verification/README.md) covers the browser test and the TLA+/TLC model for a standalone post, a reply to another account, and a three-post thread.

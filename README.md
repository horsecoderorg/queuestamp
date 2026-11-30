# QueueStamp

QueueStamp is a Chrome side panel for workflows based in a Slack channel. It connects directly to Slack through OAuth with PKCE. Cloud storage copies approved files from Google Drive to Dropbox. X publishing uses the Slack connection to load approved drafts, publish them in the signed-in X web app at your direction, and record verified results in the original Slack threads.

## Install and connect Slack

1. Unzip the extension package, or use the `extension/` folder in a source checkout. In Chrome 116 or later, open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**. Select the folder that contains `manifest.json`.
2. Open **QueueStamp** from Chrome’s extensions menu. In **Slack settings**, choose **Set up Slack authorization** and click **Copy Slack manifest**.
3. In [Slack Your Apps](https://api.slack.com/apps), create an app **From a manifest** in your workspace and paste the JSON. For an existing Slack app, use the copied scopes and PKCE setting, and add the extension’s exact redirect URL under **OAuth & Permissions**.
4. Fill in the Slack app Client ID and channel ID, then click **Connect Slack** and authorize the Slack user. Each Chrome profile authorizes separately.
5. To use **X publishing**, open **X settings**, enter the X account, and save. To try a plain-text draft, send a message in the queue channel with `Post` on the first line and your draft on subsequent lines. Add ✅ as the publishing Slack user, then click **Load queue**. For a reply, use `Reply to: https://x.com/example/status/1234567890` on the first line with the actual target link.

### Settings fields

**Slack settings** hold the shared connection. Enter the Slack app Client ID and channel ID there. **Connect Slack** fills the member ID. **X settings** hold the X account and the optional trusted senders for integrations.

| Field | Where to find it |
| --- | --- |
| **Slack app Client ID** | Open your app in Slack Your Apps. Under **Basic Information → App Credentials**, copy **Client ID**. It looks like `123456789.987654321`. QueueStamp’s PKCE sign-in uses this ID and the scopes in the copied manifest. [Slack app credentials](https://docs.slack.dev/authentication/authorizing-with-postman) |
| **Slack channel ID** | Open the queue channel in Slack, click its name at the top, and scroll to the bottom of the channel details. Copy **Channel ID**, such as `C0123456789`. In Slack on the web, you can also copy the channel segment after the workspace ID in `https://app.slack.com/client/T0123456789/C0123456789`. [Slack channel ID](https://docs.slack.dev/tools/python-slack-sdk/tutorials/uploading-files/#sharing-a-file-within-a-channel) |
| **X account** | In the intended signed-in X account, open **Profile** and enter the **@handle** shown beneath the display name. QueueStamp accepts it with or without `@`. [X usernames](https://help.x.com/en/managing-your-account/change-x-handle) |
| **Slack member ID** | QueueStamp fills this after **Connect Slack** with the member ID of the Slack account you authorized. To find it ahead of time, open your own Slack profile, choose **More** (the three dots), and select **Copy member ID**. This Slack user approves plain-text drafts and writes the extension’s receipts. [Slack member IDs](https://slack.com/help/articles/360003827751-Create-a-link-to-a-members-profile) |
| **Trusted queue senders** (optional) | Add the IDs of the Slack users or bots that send structured draft messages. For a person, use their Slack profile’s **More → Copy member ID**. For a bot, use the `bot_id` from one of its queue messages in your integration’s Slack message payload. Separate multiple IDs with commas. [Slack bot message fields](https://docs.slack.dev/reference/events/message/bot_message/) |
| **Trusted legacy receipt senders** (optional) | Add the member IDs or bot IDs that wrote older Monitord publication or failure lines. Obtain the IDs the same way as trusted queue senders. |

Use the same publishing Slack user and queue channel across devices. Anyone who can post to the queue channel can record a final publication or cancellation receipt in a draft’s thread. Use Slack channel membership to control that access. If Slack reports a redirect mismatch, copy the exact URL again from **Set up Slack authorization** and save it under the Slack app’s **OAuth & Permissions → Redirect URLs**. [Slack PKCE setup](https://docs.slack.dev/authentication/using-pkce/)

QueueStamp stores setup, Slack authorization, and its latest batch report in the local Chrome profile. The source and package start with blank account and workspace settings. The fixed Chrome extension ID keeps the Slack redirect URL stable across unpacked installs. To upgrade, replace the files in the current install folder and click **Reload** in `chrome://extensions`.

## X publishing

Use **Check X sign-in** to confirm the active X account in this Chrome profile. QueueStamp checks the configured account before it claims a draft for publishing or starts a publishing batch.

The [Slack publishing protocol](docs/slack-protocol.md) documents how integrations enqueue posts and replies and interpret publication, review, and cancellation receipts.

- With an X account configured, QueueStamp reads X drafts from the Slack channel when you open the connected panel. Use **Refresh queue** to check for newer drafts and receipts. Copies of a trusted `x-persona-enqueue` command with the same approved text, target, approval time, and schedule share a single row, even when they have different queue IDs. A receipt on any copy completes the whole group. Previously approved plain text drafts still use a ✅ reaction.
- **Slack · Check incomplete** means a draft’s thread could not be read completely. Other drafts still load. Open the affected row to see the Slack error, then use **Check Slack thread** or refresh once the issue is resolved.
- Choose **Publish queue** and confirm to run the eligible, already-approved drafts currently displayed in Slack order, as each becomes due. The batch skips drafts that need review and uses the existing schedule, duplicate checks, and pacing. Choose **Publish selected** for a specific subset. Each verified publication with a saved Slack receipt leaves the active queue as it completes.
- Use **Retry selected** to recheck existing X publications and retry safe claims, or **Cancel selected** to write cancellations back to Slack in one batch. When an earlier click may have reached X, retry checks for a publication and preserves the hold if the result remains uncertain.
- The **Batch report** shows live progress and the outcome of every draft in the latest batch. Open **Item results** for reasons, published links, and shortcuts to drafts that still need attention. The report stays in this Chrome profile across queue refreshes and panel reopen. A batch that lost its panel appears as **Interrupted**.
- **Publish selected** follows the Slack `not_before` schedule. Keep the QueueStamp panel open while the batch waits for selected drafts to become due. **Publish now** asks for confirmation before skipping the start time for selected, already-approved drafts. Both actions wait at least two minutes between drafts in this Chrome profile, or longer when Slack sets `wait_after_previous_minutes`. The interval starts at the preceding submission attempt and restarts when its verified receipt is recorded. **Stop batch** stops before the next publication and lets an already-submitted post finish verification and writeback.
- Manually refreshing the queue or starting a publishing batch announces availability through [Slack presence events](docs/slack-protocol.md#queue-presence-events). Opening the panel reads the queue. Publishing starts when you choose a publish action.
- **Verify selected on X** searches for the approved text and exact reply parent and records verified matches when the Slack claim permits it. Rows show Slack’s receipt or claim state separately from the X result. **No match on X** means the check found no visible match. Queue age starts at the first copy of the Slack message.
- If X shows matching reply text and the exact parent cannot be confirmed, the extension records an `unconfirmed reply_parent_unconfirmed` review note in the original Slack thread. The row shows **Needs review** after refresh and is skipped by publish batches. You can still verify the exact link or cancel the draft. A verified publication receipt resolves the review for that segment.
- Open a row and choose **Cancel draft** to record the decision in its original Slack thread and remove its copies and remaining thread segments from the active queue. Use **Show canceled** to see those rows after refresh. Any segments already on X stay published. An active publishing claim must be canceled from the Chrome profile holding it.
- If X explicitly says the reply target was deleted or does not exist, a publish batch can cancel the draft in Slack with the reason and target link. Evidence of a possible existing submission keeps the draft available for review.
- Under **Show canceled**, open a draft and choose **Recheck canceled draft on X**, or paste a known published link. The extension verifies the existing publication and saves the receipt in the original Slack thread. It never submits the canceled draft again.
- **Claim and publish on X** checks the source threads, claims the earliest copy of the queue item, then clicks the X composer button after verifying the account, draft text, and reply target. QueueStamp closes the composer tab it opens when the attempt finishes. Chrome asks for access to `x.com` the first time you publish.
- After the X click, QueueStamp looks for the published draft and retries while X updates its timelines. When you reply to your own post, the extension starts on the parent’s page and checks your profile as a fallback. Every reply is checked against its exact parent before the link is recorded in Slack. For a thread, publish each next segment from the panel after its predecessor is recorded.
- If X has yet to show a matching publication, the claim stays in place. Select the draft and click **Verify on X and save** to check an earlier attempt from this Chrome profile without publishing again. To verify a particular result, paste its permalink into **Published X link** and click **Save X link to Slack**. The extension checks the link before recording the receipt.
- An ambiguous older attempt is held for review. Check X and record the published link, or return the draft after verifying that it was never published.

X prohibits scripted website automation and may suspend accounts that use it. [X automation rules](https://help.x.com/en/rules-and-policies/x-automation)

## Cloud storage

Send a top-level message in the configured Slack channel, using a shared link to one uploaded Google Drive file:

```text
Copy to Dropbox
https://drive.google.com/file/d/FILE_ID/view
```

Open **Cloud storage → Load copy requests → Review copy**. Check the filename, file size, Google account, and exact Dropbox account and path. Click **Approve and copy** and keep the panel open. The copy uses the Dropbox folder’s existing access permissions. QueueStamp verifies the file’s size and content hash and records the Dropbox path in a reply on the original Slack message. Existing Dropbox items are protected from overwrite.

This operation supports downloadable PDFs, images, and other uploaded files up to 150 MB. It requires access to the Drive file from the connected Google account and write access to the configured Dropbox folder. Drive folders, shortcuts, and native Google Workspace documents are outside the supported file types.

If an upload or the Slack receipt was interrupted, open the same request on the Chrome profile that started it and select **Recover copy**. QueueStamp checks Dropbox for the expected contents before it attempts another upload or saves a missing Slack receipt.

### Cloud storage setup

1. For an unpacked install, enable the Drive API in a Google Cloud project and register a **Chrome Extension** OAuth client using the extension ID from `chrome://extensions`. Add this field to your local install’s `manifest.json`, using your own client ID, then reload the extension. If the Google project is in testing mode, add the account as a test user. Google classifies Drive read-only access as a restricted scope. [Chrome OAuth setup](https://developer.chrome.com/docs/extensions/how-to/integrate/oauth) · [Drive authorization scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)

   ```json
   "oauth2": {
     "client_id": "YOUR_CLIENT_ID.apps.googleusercontent.com",
     "scopes": ["https://www.googleapis.com/auth/drive.readonly"]
   }
   ```

2. In the Dropbox App Console, create a scoped app with **Full Dropbox** access for use with an existing folder. Enable `account_info.read`, `files.metadata.read`, and `files.content.write`. Add the exact redirect URL shown under **Cloud settings → Cloud storage setup** and copy the Dropbox app key. [Dropbox OAuth setup](https://developers.dropbox.com/oauth-guide)
3. In **Cloud settings**, save the Dropbox app key and an existing folder path such as `/Incoming`. Click **Connect Google Drive** and **Connect Dropbox**. The Dropbox connection expires with its access token or when Chrome restarts. Connect Dropbox again to resume.

## Verify

Run `npm test` for the unit suite. The [verification guide](verification/README.md) covers the browser test and the TLA+/TLC model for a standalone post, a reply to another account, and a three-post thread.

## Build the ZIP files

From a Git checkout, run `python3 scripts/package_extension.py`. It writes an unpacked-install ZIP and a source snapshot to `dist/`. Both are built from tracked files. The source snapshot omits Git history and local setup files. The unpacked ZIP wraps files in a `QueueStamp/` directory for **Load unpacked**. Chrome Web Store uploads use the separate zip in [Publish an unlisted Chrome Web Store item](#publish-an-unlisted-chrome-web-store-item).

## Release from a version tag

Bump `extension/manifest.json` and commit the version change. Push an annotated tag that matches the manifest exactly, such as `v1.15.21` for version `1.15.21`.

```bash
git tag -a v1.15.21 -m "QueueStamp 1.15.21"
git push origin v1.15.21
```

The Release workflow tests the tagged commit and publishes a GitHub release with two packages:

- `queuestamp-unpacked-<version>.zip` for **Load unpacked** in Chrome.
- `queuestamp-chrome-<version>.zip` for upload to the Chrome Web Store Developer Dashboard.

Rerun a failed workflow to finish an interrupted draft release.

## Publish an unlisted Chrome Web Store item

`npm run package` builds a store zip directly from `extension/`. `manifest.json` is at the root of the archive, and the file is written to `dist/queuestamp-chrome-<version>.zip` using the `version` in `extension/manifest.json`.

The Store signs the package and assigns its own extension ID. The packager removes the unpacked development key from the ZIP. For a Store install, copy the redirect URL from QueueStamp’s settings and add it to the Slack app before connecting.

1. Run `git fetch --tags`, then bump `version` in `extension/manifest.json` so it is strictly greater than the latest `v*` Git tag. `npm run package` stops until the manifest version changes.
2. From the repository root, run `npm run package`.
3. Open the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole), create or update the item, and upload `dist/queuestamp-chrome-<version>.zip`. Set the visibility to **Unlisted**, then submit the item.

The packager leaves out tests, source maps, dotfiles, `node_modules`, and local config or secret files such as `profile.local.mjs` and `.profile.local.json`. Continuous integration runs `npm test`, builds this zip, and fails when the archive is larger than 128 KB (131,072 bytes) or contains more than 25 files. `--skip-version-check` is only for that budget build on a commit that is already tagged. A release upload keeps the version bump check.

## Extension structure

`extension/panel.mjs` owns the Slack connection, settings, and shared panel status. `extension/slack.mjs` provides channel history, thread replies, and reaction operations. The X publishing feature lives under `extension/x-publishing/` and owns draft parsing, approval and receipt rules, review controls, and browser interaction with X.

The cloud storage feature lives under `extension/cloud-storage/` and keeps its copy requests, provider authorization, review, and receipts separate from X publishing.

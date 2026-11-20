# Publishing Queue in Chrome

A Chrome side panel that connects directly to Slack through OAuth with PKCE. Chrome runs all application code. Slack holds claim reactions and receipts. X receives posts and replies through its signed-in tab when you click Post or Reply.

## Install on a device

1. Unzip the package. In Chrome, open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**. Choose the folder containing `manifest.json`.
2. Open **Publishing Queue** from the extensions menu. The personal package includes your queue settings. You can change them under **Settings**.
3. In your existing Publishing Queue app in [Slack Your Apps](https://api.slack.com/apps), add the redirect URL from the extension under **OAuth & Permissions** and save it. Do this once for the Slack app. If you use a new app, **Copy Slack manifest** provides the matching user scopes and PKCE setting.
4. Click **Connect Slack** in the Chrome panel. Use the same publishing Slack account on every device. Each Chrome profile authorizes Slack separately.

The package has a fixed Chrome extension ID, so the same redirect works on a different desktop Chrome profile or network. It requires Chrome 116 or later.

## Work the queue

- **Load queue** reads the configured Slack channel. Trusted `x-persona-enqueue` commands retain their existing approval and scheduling fields. Previously approved plain text drafts still use a ✅ reaction.
- **Check and claim** checks the source threads for publication receipts, then adds a claim reaction to the earliest Slack message with that queue ID. Slack rejects a second claim from the same publishing account. Keep the source Slack message so the claim stays visible.
- Copy the draft, open X, and publish in X. Paste its link back into the panel to write the Slack receipt. For a thread, record each link before continuing to the next segment.
- An ambiguous older attempt is held for review. Check X and record the published link, or return the draft after verifying that it was never published.
- Finish or reconcile any draft started in the former hosted queue before switching. Claims from that version that never reached Slack are visible only in that version. Keep the old publisher paused during the cutover.

## Verify

Run `npm test` from the source checkout to test the OAuth exchange, canonical claims, receipt handling, and thread progress with simulated Slack responses.

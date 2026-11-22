# Publishing Queue verification

## Browser test

The test loads the unpacked extension in a fresh Chromium profile. It runs the side panel’s UI and Chrome extension APIs against a local X site and intercepted Slack Web API calls. It checks the exact target for each reply, the order of a three-post thread, the Slack receipt on the original source, and that completed items stay out of the queue after a reload. It also checks duplicate source messages, a claim from another device, recovery from a verified link, and rejection of a wrong parent.

The browser suite also checks selected-only batch publishing, both Slack pacing fields, an X-only verification pass, and stopping before the next submission. The TLC model covers the publication and receipt protocol for each job.

From the repository root, with Node.js and OpenSSL installed, run:

```sh
npm ci
npx playwright install chromium
npm run test:browser
npm test
```

Set `PUBLISHING_TEST_CHROMIUM` to an absolute executable path to use a compatible Chromium build already installed. The test generates its own local certificate and pregrants the isolated extension access to the fixture. It never uses the local publishing profile or connects to live X or Slack.

## TLC model

[PublishingQueue.tla](PublishingQueue.tla) models all three patterns together, with two Chrome profiles and two copies of each Slack draft. A canonical claim comes before an attempt is armed. After an ambiguous X result the claim stays held, even when publication may have succeeded. A Slack receipt can be written only after verification provides that segment’s X link, account, approved text, and exact reply parent. The next segment can start after the previous receipt is recorded. An ambiguous Slack write can be reconciled without a new X submission.

Run the configurations sequentially from `verification/` with Java and the official `tla2tools.jar`:

```sh
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC -config safety.cfg PublishingQueue.tla
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC -config progress.cfg PublishingQueue.tla
```

| Configuration | Checked behavior |
| --- | --- |
| `safety.cfg` | One claim on the canonical Slack source, at most one X publication per segment, exact publication evidence before writeback, ordered receipts, correct parents, one unrecorded segment at a time, and completion only after every receipt. |
| `progress.cfg` | All three drafts eventually complete when the services respond successfully and eligible workflow actions eventually run. |

TLC checks the bounded workflow model. It assumes Slack atomically grants the canonical claim, each X click creates at most one publication, recovery reads authoritative service state, and a person returning an uncertain claim has confirmed it cannot still publish. Live timing, the X page layout, and the JavaScript implementation are checked separately. An ambiguous or unavailable service can leave a live draft held for review.

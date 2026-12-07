import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {chromium} from "playwright";

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const files = new Set(["gamesheet.html","gamesheet.mjs","gamesheet-page.mjs","panel.css"]);
  const requests = [];
  await page.addInitScript(() => {
    window.chrome = {permissions:{request:async ({origins}) => origins.join() === "https://gamesheetstats.com/*"}};
  });
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(1);
    if (url.origin === "https://extension.test" && files.has(name)) {
      return route.fulfill({contentType:name.endsWith(".mjs")?"text/javascript":name.endsWith(".css")?"text/css":"text/html",
        body:await readFile(new URL("../extension/"+name,import.meta.url))});
    }
    requests.push(url.origin+url.pathname);
    if (url.origin !== "https://gamesheetstats.com") return route.abort();
    return route.fulfill({headers:{"access-control-allow-origin":"*"},json:{data:[{games:[{id:7,
      scheduleStartTime:"2026-12-07T12:00:00Z",homeTeam:{name:"Demo Home",score:0},visitorTeam:{name:"Demo Away",score:1}}]}]}});
  });
  await page.goto("https://extension.test/gamesheet.html");
  assert.deepEqual(requests,[]);
  await page.getByLabel("Public GameSheet season ID").fill("42");
  const [download] = await Promise.all([page.waitForEvent("download"),page.getByRole("button").click()]);
  assert.equal(download.suggestedFilename(),"gamesheet-42.json");
  assert.deepEqual(requests,["https://gamesheetstats.com/api/useSchedule/getSeasonSchedule/42"]);
  assert.equal(JSON.parse(await readFile(await download.path(),"utf8")).games[0].away.score,1);
  if (process.argv[2]) await download.saveAs(process.argv[2]);
} finally { await browser.close(); }

import assert from "node:assert/strict";
import test from "node:test";
import {fetchExport, makeExport, limit} from "../extension/gamesheet.mjs";

const game = {id:7, scheduleStartTime:"2026-12-07T12:00:00Z", homeTeam:{name:"Home",score:0}, visitorTeam:{name:"Away",score:2}};
const response = {data:[{games:[game]}]};
test("public schedule exports only schedule fields", () => {
  const data = makeExport("42",{data:[{games:[{...game,roster:["private"],link:"https://example.invalid"}]}]});
  assert.equal(data.games[0].home.score,0);
  assert.deepEqual(Object.keys(data.games[0]).sort(),["away","division","home","id","start","type","venue"]);
  for (const id of ["0","42/other","42?x","-1"]) assert.throws(() => makeExport(id,response));
  for (const data of [{},{data:[{games:[{...game,seasonId:41}]}]},{data:[{games:[game,game]}]},
    {data:[{games:Array(1000).fill(game)}]}]) assert.throws(() => makeExport("42",data));
});
test("fixed host, anonymous bounded read, fail closed on provider blocks", async t => {
  let next = () => Response.json(response);
  const fetcher=t.mock.method(globalThis,"fetch",(url,options) => {
    assert.equal(url.origin,"https://gamesheetstats.com");
    assert.equal(url.pathname,"/api/useSchedule/getSeasonSchedule/42");
    assert.equal(options.credentials,"omit"); assert.equal(options.redirect,"error");
    return next();
  });
  assert.equal((await fetchExport("42")).seasonId,"42");
  for(const bad of [() => new Response("blocked",{status:403}),() => new Response("<html>"),
    () => new Response(new Uint8Array(limit+1),{headers:{"content-type":"application/json"}})]) {
    next=bad; await assert.rejects(fetchExport("42"));
  }
  assert.equal(fetcher.mock.callCount(),4);
});

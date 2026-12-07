export const origin = "https://gamesheetstats.com";
export const limit = 2 * 1024 * 1024;

function text(value, fallback) {
  const result = value ?? fallback;
  if (typeof result !== "string" || !result.trim() || result.length > 160 || /[\u0000-\u001f]/u.test(result)) {
    throw new Error("Invalid schedule field");
  }
  return result;
}

function team(value) {
  const score = value?.score ?? value?.finalScore ?? null;
  if (score !== null && (!["string", "number"].includes(typeof score) || !/^\d{1,3}$/.test(String(score)))) throw new Error("Invalid score");
  return {name: text(value?.name), score: score === null ? null : Number(score)};
}

export function makeExport(seasonId, payload) {
  if (typeof seasonId !== "string" || !/^[1-9]\d{0,9}$/.test(seasonId)) throw new Error("Invalid season");
  if (!Array.isArray(payload?.data) || payload.data.length > 1000) throw new Error("Invalid schedule");
  const games = [];
  for (const group of payload.data) {
    if (!Array.isArray(group?.games)) throw new Error("Missing games");
    for (const row of group.games) {
      if (games.length >= 999) throw new Error("Schedule exceeds single-page export");
      for (const record of [payload, group, row]) {
        if (record.seasonId != null && String(record.seasonId) !== seasonId) throw new Error("Season mismatch");
      }
      if (!["number", "string"].includes(typeof row.id) ||
          (typeof row.id === "number" && !Number.isSafeInteger(row.id))) throw new Error("Invalid game ID");
      const id = String(row.id);
      if (!/^[1-9]\d{0,15}$/.test(id) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(row.scheduleStartTime) ||
          !Number.isFinite(Date.parse(row.scheduleStartTime))) throw new Error("Invalid game");
      const division = row.homeTeam?.division ?? row.visitorTeam?.division;
      games.push({id, start: text(row.scheduleStartTime), venue: text(row.location, "Unknown"),
        type: text(row.type, "Tournament"), division: text(typeof division === "object" ? division?.name ?? division?.title : division, "Tournament"),
        home: team(row.homeTeam), away: team(row.visitorTeam)});
    }
  }
  if (!games.length || new Set(games.map(game => game.id)).size !== games.length) throw new Error("Empty or duplicate schedule");
  return {format: "queuestamp-gamesheet-v1", seasonId, games};
}

export async function fetchExport(seasonId) {
  if (typeof seasonId !== "string" || !/^[1-9]\d{0,9}$/.test(seasonId)) throw new Error("Invalid season");
  const url = new URL("/api/useSchedule/getSeasonSchedule/" + seasonId, origin);
  url.search = "filter[limit]=1000&filter[offset]=0&filter[gametype]=overall";
  const response = await fetch(url, {credentials:"omit", redirect:"error", referrerPolicy:"no-referrer",
    cache:"no-store", signal:AbortSignal.timeout(15000)});
  if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) {
    throw new Error("Public schedule unavailable or access blocked");
  }
  const reader = response.body.getReader(), bytes = new Uint8Array(limit);
  let used = 0;
  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    if (value.length > limit - used) { await reader.cancel(); throw new Error("Schedule too large"); }
    bytes.set(value, used); used += value.length;
  }
  return makeExport(seasonId, JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,used))));
}

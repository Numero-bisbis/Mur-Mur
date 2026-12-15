// Builds the Sports tab: standings, results and fixtures from ESPN's public
// scoreboard data, plus top scorers and assisters found by Claude with web search.
import Anthropic from "@anthropic-ai/sdk";
import { parseJSONText, getJSON, setJSON } from "./_lib.js";
import { anthropicKey } from "./ai.js";

export const TEAMS = [
  { key: "monaco", name: "AS Monaco", match: /monaco/i, sport: "soccer", league: "fra.1", leagueName: "Ligue 1", kind: "football" },
  { key: "sociedad", name: "Real Sociedad", match: /real sociedad/i, sport: "soccer", league: "esp.1", leagueName: "LaLiga", kind: "football" },
  { key: "knicks", name: "New York Knicks", match: /knicks/i, sport: "basketball", league: "nba", leagueName: "NBA", kind: "basketball" },
  { key: "toulon", name: "RC Toulon", match: /toulon/i, sport: "rugby", league: "270559", leagueName: "Top 14", kind: "rugby" },
];
const SITE = "https://site.api.espn.com/apis/site/v2/sports";
// ESPN serves standings from two hosts; try the second if the first fails or comes back empty.
const STANDINGS = ["https://site.api.espn.com/apis/v2/sports", "https://site.web.api.espn.com/apis/v2/sports"];

async function get(url) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Murmur personal app)", Accept: "application/json" } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
const stat = (entry, ...names) => {
  for (const n of names) {
    const s = (entry.stats || []).find((x) => x.name === n || x.type === n || x.abbreviation === n);
    if (s) return s.value ?? Number(s.displayValue);
  }
  return null;
};
const scoreOf = (c) => {
  const s = c?.score;
  if (s == null) return null;
  if (typeof s === "object") return Number(s.value ?? s.displayValue);
  return Number(s);
};

function groupsFrom(standings) {
  const out = [];
  const walk = (node) => {
    if (node?.standings?.entries) out.push({ name: node.name || node.abbreviation || "", entries: node.standings.entries });
    for (const c of node?.children || []) walk(c);
  };
  walk(standings);
  return out;
}

async function teamData(t) {
  const teams = await get(`${SITE}/${t.sport}/${t.league}/teams`);
  const list = (teams.sports?.[0]?.leagues?.[0]?.teams || []).map((x) => x.team);
  const team = list.find((x) => t.match.test(x.displayName || "") || t.match.test(x.name || ""));
  if (!team) throw new Error("team not found " + t.key);
  const logo = team.logos?.[0]?.href || null;

  // standings
  let table = [], position = null, groupName = t.leagueName, points = null, record = null, tableError = null;
  try {
    let groups = [], lastErr = null;
    for (const host of STANDINGS) {
      try { groups = groupsFrom(await get(`${host}/${t.sport}/${t.league}/standings`)); if (groups.length) break; }
      catch (e) { lastErr = e; }
    }
    if (!groups.length) throw lastErr || new Error("ESPN returned no table");
    const g = groups.find((gr) => gr.entries.some((e) => String(e.team?.id) === String(team.id))) || groups[0];
    if (g) {
      groupName = g.name || t.leagueName;
      const rows = g.entries.map((e) => ({
        id: String(e.team?.id),
        team: e.team?.shortDisplayName || e.team?.displayName || "",
        played: stat(e, "gamesPlayed"),
        w: stat(e, "wins"), d: stat(e, "ties", "draws"), l: stat(e, "losses"),
        pts: stat(e, "points"),
        pct: stat(e, "winPercent"),
        gb: stat(e, "gamesBehind"),
        diff: stat(e, "pointDifferential", "pointsDiff"),
        rank: stat(e, "rank", "playoffSeed"),
      }));
      if (t.kind === "basketball") rows.sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0));
      else rows.sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999) || (b.pts ?? 0) - (a.pts ?? 0));
      rows.forEach((r, i) => (r.pos = i + 1));
      table = rows;
      const me = rows.find((r) => r.id === String(team.id));
      if (me) { position = me.pos; points = me.pts; record = t.kind === "basketball" ? `${me.w}-${me.l}` : `${me.w}W ${me.d ?? 0}D ${me.l}L`; }
    }
    if (!table.length) throw new Error("ESPN returned an empty table");
  } catch (e) { console.warn("standings", t.key, e.message); tableError = "Couldn't load the table from ESPN (" + String(e.message).replace(/https?:\S+/g, "").trim() + ")."; }

  // schedule: results + fixtures
  const evs = [];
  for (const q of t.sport === "soccer" ? ["", "?fixture=true"] : [""]) {
    try { const s = await get(`${SITE}/${t.sport}/${t.league}/teams/${team.id}/schedule${q}`); evs.push(...(s.events || [])); } catch (e) { console.warn("schedule", t.key, e.message); }
  }
  const seen = new Set();
  const games = evs.filter((e) => e?.id && !seen.has(e.id) && seen.add(e.id)).map((e) => {
    const comp = e.competitions?.[0] || {};
    const cs = comp.competitors || [];
    const us = cs.find((c) => String(c.team?.id) === String(team.id)) || cs[0];
    const them = cs.find((c) => c !== us) || {};
    const done = !!(comp.status?.type?.completed ?? e.status?.type?.completed);
    const a = scoreOf(us), b = scoreOf(them);
    let res = null;
    if (done && a != null && b != null) res = us.winner === true ? "W" : them.winner === true ? "L" : a > b ? "W" : a < b ? "L" : "D";
    return {
      date: e.date, done, home: us?.homeAway === "home",
      opponent: them.team?.shortDisplayName || them.team?.displayName || "TBC",
      opponentLogo: them.team?.logos?.[0]?.href || them.team?.logo || null,
      us: a, them: b, result: res,
      comp: e.season?.slug || comp.type?.abbreviation || t.leagueName,
    };
  }).sort((x, y) => Date.parse(x.date) - Date.parse(y.date));
  const past = games.filter((g) => g.done && g.result);
  const next = games.find((g) => !g.done && Date.parse(g.date) > Date.now() - 3 * 3600e3) || null;
  return {
    key: t.key, name: team.displayName || t.name, logo, league: t.leagueName, group: groupName, kind: t.kind,
    position, points, record, table, tableError,
    last: past[past.length - 1] || null,
    form: past.slice(-6).map((g) => g.result),
    recent: past.slice(-6).reverse(),
    next,
  };
}

async function leaders() {
  if (!anthropicKey()) throw new Error("Top players need the AI key (ANTHROPIC_API_KEY in Vercel).");
  const client = new Anthropic({ apiKey: anthropicKey() });
  const prompt = `Today is ${new Date().toISOString().slice(0, 10)}. Using web search, find this season's statistical leaders for each team below, in its domestic league (season in progress).
- AS Monaco (Ligue 1): top 3 goal scorers and top 3 assist providers.
- Real Sociedad (LaLiga): top 3 goal scorers and top 3 assist providers.
- New York Knicks (NBA): top 3 in points per game and top 3 in assists per game.
- RC Toulon (Top 14 rugby): top 3 points scorers and top 3 try scorers.
Return ONLY JSON: {"monaco":{"scorers":[{"name":"","value":""}],"assists":[...]},"sociedad":{...},"knicks":{...},"toulon":{"scorers":[...],"assists":[...]}} where value is a short string like "9 goals", "27.4 ppg", "6 tries". For Toulon put try scorers in "assists". Use [] when you cannot find reliable figures.`;
  const messages = [{ role: "user", content: prompt }];
  for (let i = 0; i < 4; i++) {
    const msg = await client.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      output_config: { effort: "low" },
      tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 8 }],
      messages,
    });
    if (msg.stop_reason === "pause_turn") { messages.push({ role: "assistant", content: msg.content }); continue; }
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    return parseJSONText(text) || {};
  }
  return {};
}

export async function buildSports({ withLeaders = true } = {}) {
  const prev = await getJSON("sports:latest", null);
  const teams = await Promise.all(TEAMS.map(async (t) => {
    try { return await teamData(t); }
    catch (e) {
      console.warn("team", t.key, e.message);
      const old = prev?.teams?.find((x) => x.key === t.key);
      return old ? { ...old, stale: true } : { key: t.key, name: t.name, league: t.leagueName, kind: t.kind, error: "Couldn't load right now" };
    }
  }));
  let lead = prev?.leaders || {};
  let leadersAt = prev?.leadersAt || null;
  let leadersError = prev?.leadersError || null;
  if (withLeaders) {
    try {
      const l = await leaders();
      if (l && Object.keys(l).length) { lead = l; leadersAt = Date.now(); leadersError = null; }
      else leadersError = "Couldn't find this season's top players. Try Refresh later.";
    } catch (e) {
      console.warn("leaders", e.message);
      leadersError = e instanceof Anthropic.AuthenticationError ? "Top players need a working AI key. Anthropic rejected ANTHROPIC_API_KEY."
        : e instanceof Anthropic.APIError ? "Couldn't look up top players (" + e.message + ")." : e.message;
    }
  }
  const out = { updatedAt: Date.now(), leadersAt, leadersError, teams, leaders: lead };
  await setJSON("sports:latest", out);
  return out;
}

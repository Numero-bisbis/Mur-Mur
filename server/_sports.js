// Builds the Sports tab: standings, results and fixtures from ESPN's public
// scoreboard data, plus top scorers and assisters found by Claude with web search.
import Anthropic from "@anthropic-ai/sdk";
import { parseJSONText, getJSON, setJSON, redis } from "./_lib.js";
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
// ESPN gives scores as a number, a string or {value, displayValue}; rugby sometimes only has per-half linescores.
const num = (v) => { const n = typeof v === "string" ? parseFloat(v) : Number(v); return Number.isFinite(n) ? n : null; };
const scoreOf = (c) => {
  const s = c?.score;
  let n = null;
  if (s != null) n = typeof s === "object" ? (num(s.value) ?? num(s.displayValue)) : num(s);
  if (n == null && Array.isArray(c?.linescores) && c.linescores.length) {
    const parts = c.linescores.map((l) => num(l?.value ?? l?.displayValue));
    if (parts.every((x) => x != null)) n = parts.reduce((a, b) => a + b, 0);
  }
  return n;
};
const isDone = (e, comp) => {
  const st = comp.status?.type || e.status?.type || {};
  if (st.completed === true) return true;
  return st.state === "post" || /FINAL|FULL_TIME|FT|END/i.test(st.name || "") || /^(FT|Final|Full Time)/i.test(st.shortDetail || st.detail || "");
};
const ymdCompact = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");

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
  // Rugby (and sometimes others): the team schedule can list only fixtures, or results without scores.
  // Fill in from the league scoreboard for the last ~10 weeks.
  const hasScored = (list) => list.some((e) => { const c = e.competitions?.[0] || {}; return isDone(e, c) && (c.competitors || []).every((x) => scoreOf(x) != null); });
  if (t.kind === "rugby" || !hasScored(evs)) {
    try {
      const to = new Date(), from = new Date(Date.now() - 70 * 864e5);
      const sb = await get(`${SITE}/${t.sport}/${t.league}/scoreboard?dates=${ymdCompact(from)}-${ymdCompact(to)}&limit=400`);
      const mine = (sb.events || []).filter((e) => (e.competitions?.[0]?.competitors || []).some((c) => String(c.team?.id) === String(team.id)));
      // Scoreboard copies carry scores, so they replace schedule copies of the same game.
      const ids = new Set(mine.map((e) => e.id));
      for (let i = evs.length - 1; i >= 0; i--) if (ids.has(evs[i]?.id)) evs.splice(i, 1);
      evs.push(...mine);
    } catch (e) { console.warn("scoreboard", t.key, e.message); }
  }
  const seen = new Set();
  const games = evs.filter((e) => e?.id && !seen.has(e.id) && seen.add(e.id)).map((e) => {
    const comp = e.competitions?.[0] || {};
    const cs = comp.competitors || [];
    const us = cs.find((c) => String(c.team?.id) === String(team.id)) || cs[0];
    const them = cs.find((c) => c !== us) || {};
    const done = isDone(e, comp);
    const a = scoreOf(us), b = scoreOf(them);
    let res = null;
    if (done && a != null && b != null) res = a > b ? "W" : a < b ? "L" : us.winner === true ? "W" : them.winner === true ? "L" : "D";
    else if (done && (us.winner === true || them.winner === true)) res = us.winner === true ? "W" : "L";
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

// Top players for one team, found by Claude with web search. Each team is looked up on its own,
// in parallel, so one slow search can't hold up the others.
const LEAD_ASK = {
  football: "top 3 goal scorers (value like \"9 goals\") and top 3 assist providers (value like \"5 assists\")",
  basketball: "top 3 in points per game (value like \"27.4 ppg\") and top 3 in assists per game (value like \"7.1 apg\")",
  rugby: "top 3 points scorers (value like \"84 pts\") and top 3 try scorers (value like \"6 tries\"); put the try scorers in \"assists\"",
};
function leadErrorText(e) {
  if (e instanceof Anthropic.AuthenticationError) return "Top players need a working AI key. Anthropic rejected ANTHROPIC_API_KEY.";
  if (e instanceof Anthropic.BadRequestError && /web.?search/i.test(e.message)) return "Web search is turned off for your Anthropic account. Turn it on in the Anthropic Console (Settings, then Privacy), then tap Refresh.";
  if (e instanceof Anthropic.RateLimitError) return "The AI is busy. Tap Refresh in a minute.";
  if (e instanceof Anthropic.APIError) return "Couldn't look up top players (" + e.message + ").";
  return e?.message || "Couldn't look up top players.";
}
async function leadersFor(t) {
  const client = new Anthropic({ apiKey: anthropicKey(), timeout: 55_000, maxRetries: 1 });
  const prompt = `Today is ${new Date().toISOString().slice(0, 10)}. Search the web for ${t.name}'s statistical leaders this season in ${t.leagueName} (the season in progress): ${LEAD_ASK[t.kind]}.
Use a reliable stats source (the league's site, ESPN, FBref, Transfermarkt, Basketball-Reference, or similar). Only include figures you found.
Reply with ONLY this JSON and nothing else: {"scorers":[{"name":"Player Name","value":"..."}],"assists":[{"name":"","value":""}],"source":"site name"}. Use [] for a list you couldn't find.`;
  const messages = [{ role: "user", content: prompt }];
  for (let i = 0; i < 3; i++) {
    const msg = await client.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 4000,
      output_config: { effort: "low" },
      tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 4 }],
      messages,
    });
    if (msg.stop_reason === "pause_turn") { messages.push({ role: "assistant", content: msg.content }); continue; }
    if (msg.stop_reason === "refusal") throw new Error("The AI declined this lookup.");
    // Only the last text after the final search holds the answer.
    const texts = msg.content.filter((b) => b.type === "text").map((b) => b.text);
    const j = parseJSONText(texts.join("")) || parseJSONText(texts[texts.length - 1] || "");
    const clean = (a) => (Array.isArray(a) ? a : []).filter((x) => x && x.name).slice(0, 3).map((x) => ({ name: String(x.name).slice(0, 40), value: String(x.value ?? "").slice(0, 20) }));
    return { scorers: clean(j?.scorers), assists: clean(j?.assists), source: typeof j?.source === "string" ? j.source.slice(0, 40) : "" };
  }
  throw new Error("The search took too long. Tap Refresh to try again.");
}

// Looks up every team's top players and saves them with the cached sports data.
export async function refreshLeaders() {
  if (!anthropicKey()) throw new Error("Top players need the AI key (ANTHROPIC_API_KEY in Vercel).");
  const got = await redis("SET", "sports:leaders:lock", "1", "NX", "EX", "90");
  if (got !== "OK") return { busy: true };
  try {
    const results = await Promise.all(TEAMS.map(async (t) => {
      try { return [t.key, await leadersFor(t), null]; } catch (e) { console.warn("leaders", t.key, e.message); return [t.key, null, leadErrorText(e)]; }
    }));
    const data = (await getJSON("sports:latest", null)) || { teams: [], leaders: {} };
    const leaders = { ...(data.leaders || {}) };
    const errors = {};
    for (const [k, v, err] of results) { if (v && (v.scorers.length || v.assists.length)) leaders[k] = { ...v, at: Date.now() }; else errors[k] = err || "No figures found this time. Tap Refresh later."; }
    const ok = results.some(([, v]) => v && (v.scorers.length || v.assists.length));
    const out = { ...data, leaders, leadersErrors: errors, leadersError: ok ? null : Object.values(errors)[0] || null, leadersAt: ok ? Date.now() : data.leadersAt || null, leadersTriedAt: Date.now() };
    await setJSON("sports:latest", out);
    return out;
  } finally { await redis("DEL", "sports:leaders:lock").catch(() => {}); }
}

export async function buildSports() {
  const prev = await getJSON("sports:latest", null);
  const teams = await Promise.all(TEAMS.map(async (t) => {
    try { return await teamData(t); }
    catch (e) {
      console.warn("team", t.key, e.message);
      const old = prev?.teams?.find((x) => x.key === t.key);
      return old ? { ...old, stale: true } : { key: t.key, name: t.name, league: t.leagueName, kind: t.kind, error: "Couldn't load right now" };
    }
  }));
  // Re-read so top players saved meanwhile aren't lost.
  const latest = (await getJSON("sports:latest", null)) || prev || {};
  const out = { ...latest, updatedAt: Date.now(), teams };
  await setJSON("sports:latest", out);
  return out;
}

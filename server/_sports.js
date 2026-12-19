// Builds the Sports tab: standings, results and fixtures from ESPN's public
// scoreboard data, plus top scorers and assisters found by Claude with web search.
import Anthropic from "@anthropic-ai/sdk";
import { parseJSONText, getJSON, setJSON, redis } from "./_lib.js";
import { anthropicKey } from "./ai.js";

// Each team lists every competition it can play in. The first one is its league (shown in the header);
// the others only show up when ESPN has games for the team in them this season.
const UEFA = [
  { slug: "uefa.champions", name: "Champions League", table: true, days: [2, 3, 4] },
  { slug: "uefa.europa", name: "Europa League", table: true, days: [2, 3, 4] },
  { slug: "uefa.europa.conf", name: "Conference League", table: true, days: [2, 3, 4] },
];
export const TEAMS = [
  { key: "monaco", name: "AS Monaco", match: /monaco/i, sport: "soccer", league: "fra.1", leagueName: "Ligue 1", kind: "football",
    comps: [{ slug: "fra.1", name: "Ligue 1", table: true }, ...UEFA, { slug: "fra.coupe_de_france", name: "Coupe de France" }, { slug: "fra.super_cup", name: "Trophée des Champions" }] },
  { key: "sociedad", name: "Real Sociedad", match: /real sociedad/i, sport: "soccer", league: "esp.1", leagueName: "LaLiga", kind: "football",
    comps: [{ slug: "esp.1", name: "LaLiga", table: true }, ...UEFA, { slug: "esp.copa_del_rey", name: "Copa del Rey" }, { slug: "esp.super_cup", name: "Supercopa" }] },
  { key: "knicks", name: "New York Knicks", match: /knicks/i, sport: "basketball", league: "nba", leagueName: "NBA", kind: "basketball",
    comps: [{ slug: "nba", name: "NBA", table: true }] },
  { key: "toulon", name: "RC Toulon", match: /toulon/i, sport: "rugby", league: "270559", leagueName: "Top 14", kind: "rugby",
    comps: [{ slug: "270559", name: "Top 14", table: true, days: [0, 5, 6] }, { slug: "271937", name: "Champions Cup", table: true, days: [0, 5, 6] }, { slug: "272073", name: "Challenge Cup", table: true, days: [0, 4, 5, 6] }] },
];
// Bump when the shape of the saved sports data changes, so old copies are rebuilt.
export const DATA_V = 3;
const SITE = "https://site.api.espn.com/apis/site/v2/sports";
// ESPN serves standings from two hosts; try the second if the first fails or comes back empty.
const STANDINGS = ["https://site.api.espn.com/apis/v2/sports", "https://site.web.api.espn.com/apis/v2/sports"];

// At most 12 ESPN calls at once, so a full rebuild (a few hundred small calls) doesn't get throttled.
let inFlight = 0;
const waiting = [];
async function get(url) {
  if (inFlight >= 12) await new Promise((r) => waiting.push(r));
  inFlight++;
  try {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (Murmur personal app)", Accept: "application/json" }, signal: AbortSignal.timeout(12_000) });
    if (!r.ok) throw new Error(`${r.status} ${url}`);
    return await r.json();
  } finally { inFlight--; waiting.shift()?.(); }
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

// One competition's table, or null when the team isn't in it (a cup, or a European table it isn't part of).
async function tableFor(t, comp, team, main) {
  let groups = [], lastErr = null;
  for (const host of STANDINGS) {
    try { groups = groupsFrom(await get(`${host}/${t.sport}/${comp.slug}/standings`)); if (groups.length) break; }
    catch (e) { lastErr = e; }
  }
  if (!groups.length) throw lastErr || new Error("ESPN returned no table");
  const g = groups.find((gr) => gr.entries.some((e) => String(e.team?.id) === String(team.id))) || (main ? groups[0] : null);
  if (!g) return null;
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
  if (!rows.length) throw new Error("ESPN returned an empty table");
  const me = rows.find((r) => r.id === String(team.id));
  // Group names like "League Phase" or "Pool 2" read better after the competition's name.
  const group = !g.name || g.name === comp.name ? comp.name : /^(pool|group|conference|league phase|eastern|western)/i.test(g.name) && !g.name.includes(comp.name) ? `${comp.name} · ${g.name}` : g.name;
  return {
    comp: comp.name, group, rows,
    position: me?.pos ?? null, points: me?.pts ?? null,
    record: me ? (t.kind === "basketball" ? `${me.w}-${me.l}` : `${me.w}W ${me.d ?? 0}D ${me.l}L`) : null,
  };
}

// Every game the team has in one competition this season (results and fixtures), tagged with its name.
async function eventsFor(t, comp, team, main) {
  const evs = [];
  const qs = t.sport === "soccer" ? ["", "?fixture=true"] : t.sport === "basketball" ? ["", "?seasontype=3"] : [""];
  await Promise.all(qs.map(async (q) => {
    try { const s = await get(`${SITE}/${t.sport}/${comp.slug}/teams/${team.id}/schedule${q}`); evs.push(...(s.events || [])); }
    catch (e) { console.warn("schedule", t.key, comp.slug, e.message); }
  }));
  // Rugby (and sometimes others): the team schedule can list only fixtures, or results without scores.
  // Fill in from the competition scoreboard for the last ~10 weeks.
  const hasScored = (list) => list.some((e) => { const c = e.competitions?.[0] || {}; return isDone(e, c) && (c.competitors || []).every((x) => scoreOf(x) != null); });
  // ESPN's team schedule can lag a round or two behind (Monaco's Conference League list stopped weeks
  // before its last game), and rugby schedules lack scores. So also read the competition's scoreboard:
  // its latest round, plus each recent match day. ESPN rejects date ranges here, so it's one day per call.
  if (t.kind === "rugby" || !main || (evs.length && !hasScored(evs))) {
    const isMine = (e) => (e.competitions?.[0]?.competitors || []).some((c) => String(c.team?.id) === String(team.id));
    const lastScored = Math.max(0, ...evs.filter((e) => { const c = e.competitions?.[0] || {}; return isDone(e, c) && (c.competitors || []).every((x) => scoreOf(x) != null); }).map((e) => Date.parse(e.date) || 0));
    const urls = [`${SITE}/${t.sport}/${comp.slug}/scoreboard`];
    // Day by day back from today: to just after the last scored game we have, at most 35 days
    // (70 for rugby, whose schedules have no scores at all). Skip days a competition never plays on.
    const back = t.kind === "rugby" ? 70 : comp.days ? 35 : 21;
    const days = comp.days || null;
    if (evs.length || t.kind === "rugby" || main) {
      for (let i = 0; i <= back && urls.length < 32; i++) {
        const d = new Date(Date.now() - i * 864e5);
        if (d.getTime() < lastScored - 864e5) break;
        if (days && !days.includes(d.getUTCDay())) continue;
        urls.push(`${SITE}/${t.sport}/${comp.slug}/scoreboard?dates=${ymdCompact(d)}`);
      }
    }
    const boards = await Promise.all(urls.map((u) => get(u).catch((e) => { console.warn("scoreboard", t.key, comp.slug, e.message); return null; })));
    const mine = boards.flatMap((sb) => (sb?.events || []).filter(isMine));
    // Scoreboard copies carry scores, so they replace schedule copies of the same game.
    const ids = new Set(mine.map((e) => e.id));
    for (let i = evs.length - 1; i >= 0; i--) if (ids.has(evs[i]?.id)) evs.splice(i, 1);
    evs.push(...mine);
  }
  // Keep only games this team actually plays in (ESPN can return an unrelated list for a competition it isn't in).
  return evs.filter((e) => (e?.competitions?.[0]?.competitors || []).some((c) => String(c.team?.id) === String(team.id))).map((e) => ({ e, comp }));
}

async function teamData(t) {
  const teams = await get(`${SITE}/${t.sport}/${t.league}/teams`);
  const list = (teams.sports?.[0]?.leagues?.[0]?.teams || []).map((x) => x.team);
  const team = list.find((x) => t.match.test(x.displayName || "") || t.match.test(x.name || ""));
  if (!team) throw new Error("team not found " + t.key);
  const logo = team.logos?.[0]?.href || null;
  const comps = t.comps || [{ slug: t.league, name: t.leagueName, table: true }];

  // Games from every competition, fetched side by side. The league goes last, so when ESPN lists a cup
  // game under the league too, the game keeps the cup's name.
  const perComp = await Promise.all(comps.map((c, i) => eventsFor(t, c, team, i === 0)));
  const tagged = [];
  for (let i = perComp.length - 1; i >= 0; i--) tagged.push(...perComp[i]);
  const seen = new Set();
  const games = tagged.filter(({ e }) => e?.id && !seen.has(e.id) && seen.add(e.id)).map(({ e, comp: c }) => {
    const comp = e.competitions?.[0] || {};
    const cs = comp.competitors || [];
    const us = cs.find((x) => String(x.team?.id) === String(team.id)) || cs[0];
    const them = cs.find((x) => x !== us) || {};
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
      comp: c.name,
    };
  }).sort((x, y) => Date.parse(x.date) - Date.parse(y.date));

  // A table for the league, and for each other competition the team has games in and that has a table.
  const active = new Set(games.map((g) => g.comp));
  const tables = (await Promise.all(comps.map(async (c, i) => {
    if (!c.table || (i > 0 && !active.has(c.name))) return null;
    try { return await tableFor(t, c, team, i === 0); }
    catch (e) {
      console.warn("standings", t.key, c.slug, e.message);
      return { comp: c.name, group: c.name, rows: [], error: "Couldn't load the table from ESPN (" + String(e.message).replace(/https?:\S+/g, "").trim() + ")." };
    }
  }))).filter(Boolean);
  const main = tables[0]?.comp === comps[0].name ? tables[0] : null;

  const past = games.filter((g) => g.done && g.result);
  const upcoming = games.filter((g) => !g.done && Date.parse(g.date) > Date.now() - 3 * 3600e3);
  return {
    key: t.key, name: team.displayName || t.name, logo, league: t.leagueName, group: main?.group || t.leagueName, kind: t.kind,
    position: main?.position ?? null, points: main?.points ?? null, record: main?.record ?? null,
    table: main?.rows || [], tableError: main ? main.error || null : "Couldn't load the table from ESPN.",
    tables,
    comps: [...new Set(comps.map((c) => c.name).filter((n) => active.has(n)))],
    last: past[past.length - 1] || null,
    form: past.slice(-6).map((g) => g.result),
    recent: past.slice(-6).reverse(),
    next: upcoming[0] || null,
    upcoming: upcoming.slice(0, 4),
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
  const prompt = `Today is ${new Date().toISOString().slice(0, 10)}. Search the web for ${t.name}'s statistical leaders this season across all competitions (${(t.comps||[]).map((c) => c.name).join(", ") || t.leagueName}; the season in progress): ${LEAD_ASK[t.kind]}.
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
  const out = { ...latest, v: DATA_V, updatedAt: Date.now(), teams };
  await setJSON("sports:latest", out);
  return out;
}

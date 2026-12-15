// Outside apps send habit check-ins here with "Authorization: Bearer <key from Murmur Settings>".
// POST body: one event or {events:[...]} (max 100). Event:
//   {habit:"gym", date:"YYYY-MM-DD", done?:bool, planned?:bool, value?:number, unit?:string, source?:string, note?:string}
// "planned" marks a day you're meant to do it (e.g. a Gym Bro training day); "done" marks that you did it.
// GET -> {habits:[{key,name}]} so an app can see which habit keys exist.
import { handler, redis, readBody, userKey, httpError } from "../_lib.js";
import { hashToken, okKey, okDate } from "../_ingest.js";

async function userFromToken(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || "");
  if (!m) throw httpError(401, "Missing key. Send Authorization: Bearer <key>.");
  const hash = hashToken(m[1]);
  const email = await redis("GET", "ingest:tok:" + hash);
  if (!email) throw httpError(401, "This key isn't valid. Make a new one in Murmur Settings.");
  await redis("SET", "ingest:used:" + hash, String(Date.now()));
  return email;
}
const clip = (s, n) => (typeof s === "string" ? s.trim().slice(0, n) : undefined);

export default handler(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  // Other apps (e.g. a web app on another domain) may call this from the browser. The key, not cookies, is the auth.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  const email = await userFromToken(req);
  if (req.method === "GET") {
    const flat = (await redis("HGETALL", userKey(email, "habits"))) || [];
    const habits = [];
    for (let i = 0; i < flat.length; i += 2) { try { const h = JSON.parse(flat[i + 1]); if (h.key && !h.archived) habits.push({ key: h.key, name: h.name }); } catch {} }
    return res.json({ habits });
  }
  if (req.method !== "POST") throw httpError(405, "Method not allowed");
  const body = await readBody(req);
  const events = Array.isArray(body?.events) ? body.events : [body];
  if (!events.length || events.length > 100) throw httpError(400, "Send between 1 and 100 events.");
  const hkey = userKey(email, "hlog");
  let saved = 0; const errors = [];
  for (const [i, e] of events.entries()) {
    const key = String(e?.habit || "").toLowerCase().trim();
    if (!okKey(key)) { errors.push({ i, error: "habit must be a short key like gym, piano, reading, language" }); continue; }
    if (!okDate(e.date)) { errors.push({ i, error: "date must be YYYY-MM-DD" }); continue; }
    if (!("done" in e) && !("planned" in e) && !("value" in e)) { errors.push({ i, error: "send done, planned or value" }); continue; }
    const id = key + "|" + e.date;
    let cur = {};
    try { cur = JSON.parse((await redis("HGET", hkey, id)) || "{}") || {}; } catch {}
    const next = { ...cur, id, key, date: e.date, at: Date.now() };
    if ("done" in e) next.done = !!e.done;
    if ("planned" in e) next.planned = !!e.planned;
    if ("value" in e) { const v = Number(e.value); if (Number.isFinite(v) && v >= 0 && v < 1e6) { next.value = v; if (!("done" in e) && v > 0) next.done = true; } }
    const unit = clip(e.unit, 20), source = clip(e.source, 40), note = clip(e.note, 300);
    if (unit) next.unit = unit; if (source) next.source = source; if (note) next.note = note;
    await redis("HSET", hkey, id, JSON.stringify(next));
    saved++;
  }
  res.status(errors.length && !saved ? 400 : 200).json({ ok: saved > 0, saved, errors });
});

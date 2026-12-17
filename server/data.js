// Per-user storage: one Redis hash per collection, one JSON value for settings.
import { handler, requireUser, readBody, redis, getJSON, setJSON, userKey, httpError } from "./_lib.js";
const KINDS = ["todos", "journal", "routines", "people", "habits", "goals"];
const okId = (id) => typeof id === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(id);

export default handler(async (req, res) => {
  const email = requireUser(req);
  if (req.method === "GET") {
    const out = {};
    for (const k of KINDS) {
      const flat = (await redis("HGETALL", userKey(email, k))) || [];
      const list = [];
      for (let i = 0; i < flat.length; i += 2) { try { list.push(JSON.parse(flat[i + 1])); } catch {} }
      out[k] = list;
    }
    // Habit check-ins sent by outside apps (see server/ingest). Read-only here.
    const hl = (await redis("HGETALL", userKey(email, "hlog"))) || [];
    out.hlog = [];
    for (let i = 0; i < hl.length; i += 2) { try { out.hlog.push(JSON.parse(hl[i + 1])); } catch {} }
    out.meta = await getJSON(userKey(email, "meta"), {});
    res.setHeader("Cache-Control", "no-store");
    return res.json(out);
  }
  const body = await readBody(req);
  if (req.method === "POST") {
    const { kind, obj } = body;
    if (!KINDS.includes(kind) || !obj || !okId(obj.id)) throw httpError(400, "Bad item");
    const s = JSON.stringify(obj);
    if (s.length > 200_000) throw httpError(413, "Item too large");
    await redis("HSET", userKey(email, kind), obj.id, s);
    return res.json({ ok: true });
  }
  if (req.method === "DELETE") {
    const { kind, id } = req.query;
    if (!KINDS.includes(kind) || !okId(id)) throw httpError(400, "Bad item");
    await redis("HDEL", userKey(email, kind), id);
    return res.json({ ok: true });
  }
  if (req.method === "PUT") {
    if (!body.meta || typeof body.meta !== "object") throw httpError(400, "Bad settings");
    const s = JSON.stringify(body.meta);
    if (s.length > 500_000) throw httpError(413, "Settings too large");
    await setJSON(userKey(email, "meta"), body.meta);
    return res.json({ ok: true });
  }
  throw httpError(405, "Method not allowed");
});

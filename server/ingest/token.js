// Create, check or revoke the private key that outside apps use to send habit data.
// GET -> {connected, createdAt}. POST -> {token} (shown once; replaces any older key). DELETE -> revoke.
import { handler, requireUser, redis, getJSON, setJSON, userKey, httpError } from "../_lib.js";
import { hashToken, newToken } from "../_ingest.js";

export default handler(async (req, res) => {
  const email = requireUser(req);
  res.setHeader("Cache-Control", "no-store");
  const metaKey = userKey(email, "ingest");
  const cur = await getJSON(metaKey, null);
  if (req.method === "GET") return res.json({ connected: !!cur?.hash, createdAt: cur?.createdAt || null, lastUsed: cur?.hash ? await redis("GET", "ingest:used:" + cur.hash) : null });
  if (req.method === "POST" || req.method === "DELETE") {
    if (cur?.hash) { await redis("DEL", "ingest:tok:" + cur.hash); await redis("DEL", "ingest:used:" + cur.hash); }
    if (req.method === "DELETE") { await redis("DEL", metaKey); return res.json({ ok: true }); }
    const token = newToken(), hash = hashToken(token);
    await redis("SET", "ingest:tok:" + hash, email.toLowerCase());
    await setJSON(metaKey, { hash, createdAt: Date.now() });
    return res.json({ token });
  }
  throw httpError(405, "Method not allowed");
});

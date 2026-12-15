import { handler, requireUser, getJSON } from "./_lib.js";
import { buildSports, refreshLeaders } from "./_sports.js";

// GET: scores, tables and fixtures (rebuilt when old). POST: look up top players (slow, up to a minute).
export default handler(async (req, res) => {
  requireUser(req);
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "POST") {
    const out = await refreshLeaders();
    return res.json(out.busy ? { ...((await getJSON("sports:latest", null)) || {}), busy: true } : out);
  }
  let data = await getJSON("sports:latest", null);
  const force = req.query.refresh === "1";
  const missing = !data || data.teams?.some((t) => t.error || t.tableError);
  if (!data || !data.teams || force && (missing || Date.now() - data.updatedAt > 20 * 60e3) || Date.now() - data.updatedAt > 6 * 3600e3) {
    data = await buildSports();
  }
  res.json(data);
});

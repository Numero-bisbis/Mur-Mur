import { handler, requireUser, getJSON } from "./_lib.js";
import { buildSports, refreshLeaders, DATA_V } from "./_sports.js";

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
  // Refresh rebuilds unless the data is under 2 minutes old; otherwise rebuild every 3 hours or when the format changed.
  if (!data || !data.teams || data.v !== DATA_V || force && (missing || Date.now() - data.updatedAt > 2 * 60e3) || Date.now() - data.updatedAt > 3 * 3600e3) {
    data = await buildSports();
  }
  res.json(data);
});

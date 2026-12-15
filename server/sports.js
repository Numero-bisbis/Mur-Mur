import { handler, requireUser, getJSON } from "./_lib.js";
import { buildSports } from "./_sports.js";

export default handler(async (req, res) => {
  requireUser(req);
  let data = await getJSON("sports:latest", null);
  const force = req.query.refresh === "1";
  // Scores refresh at most every 20 minutes on demand; scorers once a day via the cron.
  // Anything missing (a table or the top players) can be retried with Refresh straight away.
  const missing = !data || !data.leadersAt || data.teams?.some((t) => t.error || t.tableError);
  if (!data || force && (missing || Date.now() - data.updatedAt > 20 * 60e3) || Date.now() - data.updatedAt > 6 * 3600e3) {
    data = await buildSports({ withLeaders: !data?.leadersAt || Date.now() - data.leadersAt > 20 * 3600e3 });
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(data);
});

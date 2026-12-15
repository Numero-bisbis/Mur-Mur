import { handler, env, httpError } from "../_lib.js";
import { buildSports, refreshLeaders } from "../_sports.js";

export default handler(async (req, res) => {
  if (env("CRON_SECRET") && req.headers.authorization !== `Bearer ${env("CRON_SECRET")}`) throw httpError(401, "Unauthorized");
  const d = await buildSports();
  let lead = null;
  try { lead = await refreshLeaders(); } catch (e) { lead = { leadersError: e.message }; }
  res.json({ ok: true, teams: d.teams.map((t) => ({ key: t.key, position: t.position, error: t.error || t.tableError || null })), leadersError: lead?.leadersError || null });
});

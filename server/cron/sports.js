import { handler, env, httpError } from "../_lib.js";
import { buildSports } from "../_sports.js";

export default handler(async (req, res) => {
  if (env("CRON_SECRET") && req.headers.authorization !== `Bearer ${env("CRON_SECRET")}`) throw httpError(401, "Unauthorized");
  const d = await buildSports({ withLeaders: true });
  res.json({ ok: true, teams: d.teams.map((t) => ({ key: t.key, position: t.position, error: t.error || null })) });
});

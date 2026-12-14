import { handler, env, httpError, redis } from "../_lib.js";
import { morningSummary, pushTo } from "../_push.js";

export default handler(async (req, res) => {
  if (env("CRON_SECRET") && req.headers.authorization !== `Bearer ${env("CRON_SECRET")}`) throw httpError(401, "Unauthorized");
  const users = (await redis("SMEMBERS", "users")) || [];
  let sent = 0;
  for (const u of users) { try { sent += await pushTo(u, await morningSummary(u)); } catch (e) { console.warn("morning", u, e.message); } }
  res.json({ ok: true, sent });
});

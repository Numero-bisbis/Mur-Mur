import { handler, requireUser, env, httpError } from "../_lib.js";
import { morningSummary, pushTo } from "../_push.js";

export default handler(async (req, res) => {
  const email = requireUser(req);
  if (!env("VAPID_PRIVATE_KEY")) throw httpError(503, "Notifications aren't set up (add the VAPID keys in Vercel).");
  const sent = await pushTo(email, await morningSummary(email));
  res.json({ sent });
});

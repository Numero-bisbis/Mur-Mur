import { handler, requireUser, readBody, redis, userKey, httpError } from "../_lib.js";

export default handler(async (req, res) => {
  const email = requireUser(req);
  const { subscription, remove } = await readBody(req);
  if (!subscription?.endpoint || !/^https:\/\//.test(subscription.endpoint)) throw httpError(400, "Bad subscription");
  const key = userKey(email, "push");
  if (remove) await redis("HDEL", key, subscription.endpoint);
  else await redis("HSET", key, subscription.endpoint, JSON.stringify(subscription));
  res.json({ ok: true });
});

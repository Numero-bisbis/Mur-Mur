import { handler, requireUser, getJSON, userKey, env } from "./_lib.js";
export default handler(async (req, res) => {
  const email = requireUser(req);
  const profile = await getJSON(userKey(email, "profile"), {});
  res.json({ email, name: profile.name || "", picture: profile.picture || "", vapidPublicKey: env("VAPID_PUBLIC_KEY") || null, ai: !!env("ANTHROPIC_API_KEY") });
});

import { handler, requireUser, getJSON, userKey, env, cookies, verify, sign, setCookie } from "./_lib.js";
const DAY = 864e5, KEEP = 365;
export default handler(async (req, res) => {
  const email = requireUser(req);
  // Rolling sign-in: each time the app opens, the session is pushed out to a year again.
  const s = verify(cookies(req).mm_session);
  if (s && s.exp - Date.now() < (KEEP - 1) * DAY) setCookie(res, "mm_session", sign({ email, exp: Date.now() + KEEP * DAY }), KEEP * 86400);
  const profile = await getJSON(userKey(email, "profile"), {});
  res.json({ email, name: profile.name || "", picture: profile.picture || "", vapidPublicKey: env("VAPID_PUBLIC_KEY") || null, ai: !!env("ANTHROPIC_API_KEY") });
});

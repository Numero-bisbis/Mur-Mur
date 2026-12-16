import { handler, env, baseUrl, cookies, setCookie, sign, redis, allowed, userKey } from "../_lib.js";

export default handler(async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.redirect(302, "/?signin=" + encodeURIComponent(error));
  if (!code || !state || state !== cookies(req).mm_state) return res.redirect(302, "/?signin=state");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"), redirect_uri: baseUrl(req) + "/api/auth/callback", grant_type: "authorization_code" }),
  });
  const t = await r.json();
  if (!r.ok) return res.redirect(302, "/?signin=token");
  const info = await (await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${t.access_token}` } })).json();
  if (!info.email || !info.email_verified) return res.redirect(302, "/?signin=email");
  if (!allowed(info.email)) return res.redirect(302, "/?signin=notallowed");
  if (t.scope) await redis("SET", userKey(info.email, "gscopes"), String(t.scope));
  if (t.refresh_token) await redis("SET", userKey(info.email, "grefresh"), t.refresh_token);
  await redis("SET", userKey(info.email, "gtoken"), JSON.stringify({ access_token: t.access_token, expires_at: Date.now() + t.expires_in * 1000 }), "EX", String(t.expires_in));
  await redis("SADD", "users", info.email.toLowerCase());
  await redis("SET", userKey(info.email, "profile"), JSON.stringify({ name: info.given_name || info.name || "", picture: info.picture || "" }));
  setCookie(res, "mm_state", "", 0);
  setCookie(res, "mm_session", sign({ email: info.email.toLowerCase(), exp: Date.now() + 365 * 864e5 }), 365 * 86400);
  res.redirect(302, "/");
});

import crypto from "node:crypto";
import { handler, env, baseUrl, setCookie, GOOGLE_SCOPES } from "../_lib.js";

export default handler(async (req, res) => {
  const state = crypto.randomBytes(16).toString("hex");
  setCookie(res, "mm_state", state, 600);
  const p = new URLSearchParams({
    client_id: env("GOOGLE_CLIENT_ID"),
    redirect_uri: baseUrl(req) + "/api/auth/callback",
    response_type: "code",
    scope: GOOGLE_SCOPES,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  res.redirect(302, "https://accounts.google.com/o/oauth2/v2/auth?" + p);
});

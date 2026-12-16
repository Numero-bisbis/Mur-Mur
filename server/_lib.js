// Shared helpers for Murmur's serverless functions.
import crypto from "node:crypto";

/* ---------- env ---------- */
export const env = (k, d) => process.env[k] ?? d;
const REDIS_URL = () => env("UPSTASH_REDIS_REST_URL") || env("KV_REST_API_URL");
const REDIS_TOKEN = () => env("UPSTASH_REDIS_REST_TOKEN") || env("KV_REST_API_TOKEN");
export const baseUrl = (req) => env("APP_URL") || `https://${req.headers["x-forwarded-host"] || req.headers.host}`;

/* ---------- Redis (Upstash REST) ---------- */
export async function redis(...cmd) {
  const url = REDIS_URL(), token = REDIS_TOKEN();
  if (!url || !token) throw httpError(500, "Database is not configured (add Upstash Redis in Vercel).");
  const r = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw httpError(500, "Database error: " + j.error);
  return j.result;
}
export async function getJSON(key, fallback = null) {
  const v = await redis("GET", key);
  if (v == null) return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}
export const setJSON = (key, val, ttlSec) => ttlSec ? redis("SET", key, JSON.stringify(val), "EX", String(ttlSec)) : redis("SET", key, JSON.stringify(val));

/* ---------- errors & responses ---------- */
export function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
export function handler(fn) {
  return async (req, res) => {
    try { await fn(req, res); }
    catch (e) {
      console.error(e);
      if (!res.headersSent) res.status(e.status || 500).json({ error: e.message || "Server error", code: e.code || null });
    }
  };
}
export async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return {}; } }
  return {};
}

/* ---------- session cookie ---------- */
const secret = () => { const s = env("SESSION_SECRET"); if (!s || s.length < 16) throw httpError(500, "SESSION_SECRET is missing or too short."); return s; };
const b64u = (b) => Buffer.from(b).toString("base64url");
export function sign(obj) {
  const body = b64u(JSON.stringify(obj));
  const mac = crypto.createHmac("sha256", secret()).update(body).digest("base64url");
  return body + "." + mac;
}
export function verify(token) {
  if (!token || !token.includes(".")) return null;
  const [body, mac] = token.split(".");
  const want = crypto.createHmac("sha256", secret()).update(body).digest("base64url");
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
  try { const o = JSON.parse(Buffer.from(body, "base64url").toString()); return o.exp && o.exp < Date.now() ? null : o; } catch { return null; }
}
export function cookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
}
export function setCookie(res, name, value, maxAgeSec) {
  const prev = res.getHeader("Set-Cookie");
  const c = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
  res.setHeader("Set-Cookie", prev ? [].concat(prev, c) : c);
}
export function requireUser(req) {
  const s = verify(cookies(req).mm_session);
  if (!s?.email) throw httpError(401, "Not signed in");
  return s.email;
}
export const allowed = (email) => {
  const list = (env("ALLOWED_EMAILS") || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return !list.length || list.includes(String(email).toLowerCase());
};
export const userKey = (email, part) => `u:${email.toLowerCase()}:${part}`;

/* ---------- Google OAuth ---------- */
export const GOOGLE_SCOPES = [
  "openid", "email", "profile",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
].join(" ");
export async function googleToken(email) {
  const cached = await getJSON(userKey(email, "gtoken"));
  if (cached?.access_token && cached.expires_at > Date.now() + 60_000) return cached.access_token;
  const refresh = await redis("GET", userKey(email, "grefresh"));
  if (!refresh) throw Object.assign(httpError(401, "Google access expired. Sign in again."), { code: "needs_reauth" });
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env("GOOGLE_CLIENT_ID"), client_secret: env("GOOGLE_CLIENT_SECRET"), refresh_token: refresh, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!r.ok) throw Object.assign(httpError(401, "Google access expired. Sign in again."), { code: "needs_reauth" });
  await setJSON(userKey(email, "gtoken"), { access_token: j.access_token, expires_at: Date.now() + j.expires_in * 1000 }, j.expires_in);
  return j.access_token;
}
export async function google(email, url) {
  const tok = await googleToken(email);
  const r = await fetch(url, { headers: { Authorization: `Bearer ${tok}` } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw Object.assign(httpError(401, "Google access expired. Sign in again."), { code: "needs_reauth" });
  if (!r.ok) throw httpError(r.status, j?.error?.message || "Google request failed");
  return j;
}

/* ---------- Claude ---------- */
export function parseJSONText(text) {
  const t = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  return null;
}

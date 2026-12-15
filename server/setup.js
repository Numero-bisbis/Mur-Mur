// Setup helper: shows which settings are still missing and generates fresh keys you can paste into Vercel.
// It never reveals settings that are already saved.
import crypto from "node:crypto";
import * as webpush from "web-push";
import Anthropic from "@anthropic-ai/sdk";
import { env, baseUrl } from "./_lib.js";
import { anthropicKey } from "./ai.js";

// Checks the AI key with a free call (it reads the model's details) and says what Anthropic answered.
async function checkAIKey() {
  if (!anthropicKey()) return "missing";
  try { await new Anthropic({ apiKey: anthropicKey() }).models.retrieve("claude-opus-5-5"); return "✓ works"; }
  catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return "set, but Anthropic rejects it. Paste the full key again (it starts with sk-ant-), then redeploy.";
    if (e instanceof Anthropic.PermissionDeniedError) return "set, but this key can't use Claude Opus 5.5.";
    return "set, but the check failed: " + (e?.message || "unknown error");
  }
}

export default async function (req, res) {
  const need = {
    GOOGLE_CLIENT_ID: !!env("GOOGLE_CLIENT_ID"),
    GOOGLE_CLIENT_SECRET: !!env("GOOGLE_CLIENT_SECRET"),
    SESSION_SECRET: !!env("SESSION_SECRET"),
    ALLOWED_EMAILS: !!env("ALLOWED_EMAILS"),
    ANTHROPIC_API_KEY: await checkAIKey(),
    "Database (Upstash Redis)": !!(env("UPSTASH_REDIS_REST_URL") || env("KV_REST_API_URL")),
    VAPID_PUBLIC_KEY: !!env("VAPID_PUBLIC_KEY"),
    VAPID_PRIVATE_KEY: !!env("VAPID_PRIVATE_KEY"),
    CRON_SECRET: !!env("CRON_SECRET"),
  };
  const fresh = {};
  if (!need.SESSION_SECRET) fresh.SESSION_SECRET = crypto.randomBytes(32).toString("base64url");
  if (!need.CRON_SECRET) fresh.CRON_SECRET = crypto.randomBytes(24).toString("base64url");
  if (!need.VAPID_PUBLIC_KEY || !need.VAPID_PRIVATE_KEY) { const k = webpush.generateVAPIDKeys(); fresh.VAPID_PUBLIC_KEY = k.publicKey; fresh.VAPID_PRIVATE_KEY = k.privateKey; }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const rows = Object.entries(need).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(typeof v === "string" ? v : v ? "✓ set" : "missing")}</td></tr>`).join("");
  const allGood = Object.values(need).every((v) => v === true || v === "✓ works");
  const gen = Object.entries(fresh).map(([k, v]) => `<tr><td>${esc(k)}</td><td><code>${esc(v)}</code></td></tr>`).join("");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Murmur setup</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:720px;margin:32px auto;padding:0 16px}td{padding:6px 10px;border-bottom:1px solid #ddd;vertical-align:top}code{word-break:break-all}</style>
<h1>Murmur setup</h1><p>Google sign-in redirect URL to paste into Google Cloud:<br><code>${esc(baseUrl(req))}/api/auth/callback</code></p>
<h2>Settings</h2><table>${rows}</table>
${gen ? `<h2>Freshly generated values</h2><p>Copy these into Vercel → Project → Settings → Environment Variables, then redeploy. They change every time this page loads, so copy them all in one go.</p><table>${gen}</table>` : allGood ? "<p>Everything is set.</p>" : ""}`);
}

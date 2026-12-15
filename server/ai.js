// Claude for voice commands, planning, email triage, journaling and photos.
import Anthropic from "@anthropic-ai/sdk";
import { handler, requireUser, readBody, httpError, parseJSONText, env } from "./_lib.js";

const MODEL = "claude-opus-5-5";
let client;
// Pasted keys often carry spaces, line breaks or quotes; strip them.
export const anthropicKey = () => String(env("ANTHROPIC_API_KEY") || "").trim().replace(/^["']|["']$/g, "").trim();
const claude = () => (client ??= new Anthropic({ apiKey: anthropicKey() }));

export default handler(async (req, res) => {
  requireUser(req);
  if (req.method !== "POST") throw httpError(405, "POST only");
  if (!anthropicKey()) throw Object.assign(httpError(503, "The AI key isn't set up. Add ANTHROPIC_API_KEY in Vercel, then redeploy."), { code: "ai_not_set_up" });
  const { prompt, tier, image } = await readBody(req);
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 200_000) throw httpError(400, "Bad prompt");
  const content = [];
  if (image?.data && /^image\/(jpeg|png|webp|gif)$/.test(image.media_type || "")) {
    content.push({ type: "image", source: { type: "base64", media_type: image.media_type, data: image.data } });
  }
  content.push({ type: "text", text: prompt });
  let msg;
  try {
    msg = await claude().beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: tier === "quick" ? "low" : "medium" },
      system: "You are the assistant inside Murmur, a personal planner app. Always answer with a single JSON object exactly as the user's instructions describe, with no prose before or after it.",
      messages: [{ role: "user", content }],
    });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) throw Object.assign(httpError(429, "AI is busy. Try again shortly."), { code: "rate_limited" });
    if (e instanceof Anthropic.AuthenticationError) throw Object.assign(httpError(503, "Anthropic rejected the AI key. Check ANTHROPIC_API_KEY in Vercel (it starts with sk-ant-), then redeploy."), { code: "ai_key_invalid" });
    if (e instanceof Anthropic.PermissionDeniedError) throw Object.assign(httpError(503, "The AI key isn't allowed to use this model: " + e.message), { code: "ai_no_access" });
    if (e instanceof Anthropic.BadRequestError && /credit|billing|balance/i.test(e.message)) throw Object.assign(httpError(402, "Your Anthropic account is out of credit. Add credit at console.anthropic.com → Billing."), { code: "ai_no_credit" });
    if (e instanceof Anthropic.APIError) throw httpError(502, "AI request failed: " + e.message);
    throw e;
  }
  if (msg.stop_reason === "refusal") throw Object.assign(httpError(422, "The AI declined this request."), { code: "refusal" });
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const json = parseJSONText(text);
  if (!json) throw Object.assign(httpError(502, "AI answer wasn't readable."), { code: "bad_output" });
  res.json({ json });
});

// Claude for voice commands, planning, email triage, journaling and photos.
import Anthropic from "@anthropic-ai/sdk";
import { handler, requireUser, readBody, httpError, parseJSONText, env } from "./_lib.js";

const MODEL = "claude-opus-5-5";
let client;
const claude = () => (client ??= new Anthropic({ apiKey: env("ANTHROPIC_API_KEY") }));

export default handler(async (req, res) => {
  requireUser(req);
  if (req.method !== "POST") throw httpError(405, "POST only");
  if (!env("ANTHROPIC_API_KEY")) throw Object.assign(httpError(503, "AI is not set up (add ANTHROPIC_API_KEY in Vercel)."), { code: "not_granted" });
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
    if (e instanceof Anthropic.AuthenticationError) throw Object.assign(httpError(503, "The AI key is invalid."), { code: "not_granted" });
    if (e instanceof Anthropic.APIError) throw httpError(502, "AI request failed: " + e.message);
    throw e;
  }
  if (msg.stop_reason === "refusal") throw Object.assign(httpError(422, "The AI declined this request."), { code: "refusal" });
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const json = parseJSONText(text);
  if (!json) throw Object.assign(httpError(502, "AI answer wasn't readable."), { code: "bad_output" });
  res.json({ json });
});

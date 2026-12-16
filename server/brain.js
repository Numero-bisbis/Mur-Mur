// Second brain: your documents and notes, encrypted in the database, read once by Claude,
// and searchable by asking questions across them plus your journal, to-dos, people and habits.
//
// GET                      -> {docs:[meta]}          (meta = everything except the full text and file)
// GET  ?id=X               -> {doc}                  (meta + full text)
// GET  ?id=X&file=1        -> the original file
// POST {file:{name,type,data(base64)}} -> {doc}      (Claude reads it: title, category, summary, key details, dates, text)
// POST {note:{title?,text}}            -> {doc}
// POST {ask:"question"}                 -> {answer, sources:[...]}
// PATCH {id, title?, category?, text?} -> {doc}
// DELETE ?id=X
import crypto from "node:crypto";
import { handler, requireUser, readBody, redis, userKey, httpError, parseJSONText, env } from "./_lib.js";
import { claude, MODEL, aiError, anthropicKey } from "./ai.js";

const MAX_FILE = 3_200_000;          // Vercel accepts ~4.5 MB per request; base64 adds a third.
const CHUNK = 450_000;               // Upstash accepts up to 1 MB per command.
const MAX_DOCS = 300;
const CATS = ["Identity", "Travel", "Home", "Work", "Money", "Health", "Car", "Insurance", "Education", "Family", "Other"];
const TYPES = { "image/jpeg": "image", "image/png": "image", "image/webp": "image", "image/gif": "image", "application/pdf": "pdf", "text/plain": "text", "text/markdown": "text", "text/csv": "text" };

// ---- encryption at rest (AES-256-GCM). The key is derived from SESSION_SECRET, so it never sits in the database.
const KEY = () => {
  const s = env("SESSION_SECRET");
  if (!s || s.length < 16) throw httpError(500, "SESSION_SECRET is missing or too short.");
  return Buffer.from(crypto.hkdfSync("sha256", s, "murmur-brain", "docs-v1", 32));
};
function enc(buf) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", KEY(), iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
function dec(b64) {
  const b = Buffer.from(b64, "base64"), d = crypto.createDecipheriv("aes-256-gcm", KEY(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
const encJSON = (o) => enc(Buffer.from(JSON.stringify(o)));
const decJSON = (s) => { try { return JSON.parse(dec(s).toString("utf8")); } catch { return null; } };

const K = (email, part) => userKey(email, part);
const okId = (id) => typeof id === "string" && /^[a-z0-9]{6,40}$/.test(id);
const newId = () => Date.now().toString(36) + crypto.randomBytes(5).toString("hex");
const metaOf = (d) => { const { text, ...m } = d; return { ...m, chars: (text || "").length }; };

async function allDocs(email) {
  const flat = (await redis("HGETALL", K(email, "brain"))) || [];
  const out = [];
  for (let i = 0; i < flat.length; i += 2) { const d = decJSON(flat[i + 1]); if (d) out.push(d); }
  return out.sort((a, b) => (b.added || 0) - (a.added || 0));
}
const saveDoc = (email, d) => redis("HSET", K(email, "brain"), d.id, encJSON(d));

async function readWithClaude(file) {
  const kind = TYPES[file.type];
  const block = kind === "image" ? { type: "image", source: { type: "base64", media_type: file.type, data: file.data } }
    : kind === "pdf" ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: file.data } }
    : { type: "text", text: "Document text:\n" + Buffer.from(file.data, "base64").toString("utf8").slice(0, 200_000) };
  const prompt = `This is a personal document the user saved to their private "second brain" (file name: ${JSON.stringify(file.name)}). Read it carefully so they can ask questions about it later.
Return ONLY JSON:
{"title":"short clear name, e.g. 'UK passport', 'Flat tenancy agreement'",
 "category":one of ${JSON.stringify(CATS)},
 "summary":"2-3 plain sentences: what it is, who it's for, what matters",
 "fields":[{"label":"e.g. Passport number, Expiry date, Monthly rent, Notice period","value":"exact value as written"}],   (up to 14 of the most useful facts; copy numbers exactly)
 "dates":{"issued":"YYYY-MM-DD"|null,"expires":"YYYY-MM-DD"|null,"renew_by":"YYYY-MM-DD"|null},
 "text":"a faithful plain-text transcription of the document (up to about 12000 characters; for long documents keep every clause heading and all numbers, dates, amounts and names)"}`;
  let msg;
  try {
    msg = await claude().beta.messages.create({
      model: MODEL, max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      output_config: { effort: "low" },
      system: "You read the user's own personal documents for their private archive. Answer with one JSON object only.",
      messages: [{ role: "user", content: [block, { type: "text", text: prompt }] }],
    });
  } catch (e) { throw aiError(e); }
  if (msg.stop_reason === "refusal") throw Object.assign(httpError(422, "Claude couldn't read this document."), { code: "refusal" });
  const j = parseJSONText(msg.content.filter((b) => b.type === "text").map((b) => b.text).join("")) || {};
  const date = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  return {
    title: String(j.title || file.name || "Document").slice(0, 120),
    category: CATS.includes(j.category) ? j.category : "Other",
    summary: String(j.summary || "").slice(0, 800),
    fields: (Array.isArray(j.fields) ? j.fields : []).filter((f) => f && f.label && f.value != null).slice(0, 14).map((f) => ({ label: String(f.label).slice(0, 60), value: String(f.value).slice(0, 200) })),
    dates: { issued: date(j.dates?.issued), expires: date(j.dates?.expires), renew_by: date(j.dates?.renew_by) },
    text: String(j.text || "").slice(0, 30_000),
  };
}

async function lifeContext(email) {
  const read = async (k) => { const f = (await redis("HGETALL", K(email, k))) || []; const o = []; for (let i = 0; i < f.length; i += 2) { try { o.push(JSON.parse(f[i + 1])); } catch {} } return o; };
  const [todos, journal, people, habits, routines] = await Promise.all(["todos", "journal", "people", "habits", "routines"].map(read));
  return {
    todos: todos.slice(0, 400).map((t) => ({ text: t.text, due: t.due || null, done: !!t.done, from: t.from || null })),
    journal: journal.filter((e) => e.text).sort((a, b) => b.id.localeCompare(a.id)).slice(0, 150).map((e) => ({ date: e.id, mood: e.mood || null, text: e.text.slice(0, 1500) })),
    people: people.slice(0, 300).map((p) => ({ name: p.name, birthday: p.birthday || null, tag: p.tag || null, email: p.email || null, phone: p.phone || null, notes: (p.notes || "").slice(0, 400) })),
    habits: habits.filter((h) => !h.archived).map((h) => ({ name: h.name, days: h.days, target: h.target || null, unit: h.unit || null })),
    routines: routines.map((r) => ({ text: r.text, days: r.days, paused: !!r.paused })),
  };
}

async function ask(email, question) {
  const docs = await allDocs(email);
  const life = await lifeContext(email);
  let budget = 600_000;
  const docText = docs.map((d) => {
    const body = `<doc id="${d.id}" title="${d.title}" category="${d.category}" added="${new Date(d.added).toISOString().slice(0, 10)}">\nSummary: ${d.summary || ""}\nKey details: ${(d.fields || []).map((f) => `${f.label}: ${f.value}`).join("; ")}\nDates: ${JSON.stringify(d.dates || {})}\n${(d.text || "").slice(0, Math.max(0, Math.min(30_000, budget)))}\n</doc>`;
    budget -= body.length; return body;
  }).join("\n");
  const today = new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: env("APP_TIMEZONE", "Europe/London") });
  let msg;
  try {
    msg = await claude().beta.messages.create({
      model: MODEL, max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      output_config: { effort: "medium" },
      system: [
        { type: "text", text: "You are the user's private second brain inside their app Murmur. Answer their question using ONLY their documents and app data below. Be direct and specific: give the exact number, date or clause they need, and say which document it came from. If the answer isn't there, say so plainly and suggest which document to add. Never invent details. Reply with ONLY JSON {\"answer\":\"...\",\"sources\":[{\"id\":\"doc id or empty\",\"label\":\"e.g. 'UK passport' or 'Journal, 3 Dec'\"}]}." },
        { type: "text", text: `<documents>\n${docText || "(none yet)"}\n</documents>\n<app_data>\n${JSON.stringify(life)}\n</app_data>`, cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: `Today is ${today}.\nQuestion: ${question}` }],
    });
  } catch (e) { throw aiError(e); }
  if (msg.stop_reason === "refusal") throw Object.assign(httpError(422, "Claude couldn't answer that one."), { code: "refusal" });
  const raw = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const j = parseJSONText(raw) || { answer: raw.trim(), sources: [] };
  const ids = new Set(docs.map((d) => d.id));
  return {
    answer: String(j.answer || "").slice(0, 6000),
    sources: (Array.isArray(j.sources) ? j.sources : []).slice(0, 8).map((s) => ({ id: ids.has(s?.id) ? s.id : null, label: String(s?.label || "").slice(0, 80) })).filter((s) => s.label || s.id),
  };
}

export default handler(async (req, res) => {
  const email = requireUser(req);
  res.setHeader("Cache-Control", "no-store");
  const q = req.query || {};

  if (req.method === "GET") {
    if (q.id) {
      if (!okId(q.id)) throw httpError(400, "Bad id");
      const raw = await redis("HGET", K(email, "brain"), q.id);
      const d = raw && decJSON(raw);
      if (!d) throw httpError(404, "Not found");
      if (!q.file) return res.json({ doc: d });
      if (!d.file) throw httpError(404, "No file for this item");
      const parts = [];
      for (let i = 0; i < d.file.chunks; i++) { const c = await redis("GET", K(email, `brainf:${d.id}:${i}`)); if (!c) throw httpError(404, "File is missing"); parts.push(dec(c)); }
      const buf = Buffer.concat(parts);
      res.setHeader("Content-Type", d.file.type);
      res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(d.file.name)}"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.statusCode = 200;
      return res.end(buf);
    }
    return res.json({ docs: (await allDocs(email)).map(metaOf) });
  }

  if (req.method === "DELETE") {
    if (!okId(q.id)) throw httpError(400, "Bad id");
    const raw = await redis("HGET", K(email, "brain"), q.id);
    const d = raw && decJSON(raw);
    if (d?.file) for (let i = 0; i < d.file.chunks; i++) await redis("DEL", K(email, `brainf:${d.id}:${i}`));
    await redis("HDEL", K(email, "brain"), q.id);
    return res.json({ ok: true });
  }

  const body = await readBody(req);
  if (req.method === "PATCH") {
    if (!okId(body.id)) throw httpError(400, "Bad id");
    const raw = await redis("HGET", K(email, "brain"), body.id);
    const d = raw && decJSON(raw);
    if (!d) throw httpError(404, "Not found");
    if (typeof body.title === "string" && body.title.trim()) d.title = body.title.trim().slice(0, 120);
    if (CATS.includes(body.category)) d.category = body.category;
    if (typeof body.text === "string" && d.kind === "note") { d.text = body.text.slice(0, 30_000); d.summary = d.text.slice(0, 300); }
    d.updated = Date.now();
    await saveDoc(email, d);
    return res.json({ doc: metaOf(d) });
  }
  if (req.method !== "POST") throw httpError(405, "Method not allowed");

  if (typeof body.ask === "string") {
    const question = body.ask.trim().slice(0, 2000);
    if (!question) throw httpError(400, "Ask a question");
    if (!anthropicKey()) throw Object.assign(httpError(503, "The AI key isn't set up."), { code: "ai_not_set_up" });
    return res.json(await ask(email, question));
  }

  const count = Number(await redis("HLEN", K(email, "brain"))) || 0;
  if (count >= MAX_DOCS) throw httpError(400, `You have ${MAX_DOCS} items. Delete some to add more.`);

  if (body.note) {
    const text = String(body.note.text || "").trim().slice(0, 30_000);
    if (!text) throw httpError(400, "Write something first");
    const title = String(body.note.title || text.split("\n")[0]).trim().slice(0, 120);
    const d = { id: newId(), kind: "note", title, category: CATS.includes(body.note.category) ? body.note.category : "Other", summary: text.slice(0, 300), fields: [], dates: {}, text, added: Date.now() };
    await saveDoc(email, d);
    return res.json({ doc: metaOf(d) });
  }

  const f = body.file;
  if (!f || typeof f.data !== "string" || !TYPES[f.type]) throw httpError(400, "Add a photo, a PDF or a text file.");
  const buf = Buffer.from(f.data, "base64");
  if (!buf.length) throw httpError(400, "The file is empty.");
  if (buf.length > MAX_FILE) throw httpError(413, "That file is too big (max about 3 MB). For a long PDF, save only the pages you need.");
  if (!anthropicKey()) throw Object.assign(httpError(503, "The AI key isn't set up."), { code: "ai_not_set_up" });
  const name = String(f.name || "Document").slice(0, 120);
  const read = await readWithClaude({ name, type: f.type, data: f.data });
  const id = newId();
  const chunks = Math.ceil(buf.length / CHUNK);
  for (let i = 0; i < chunks; i++) await redis("SET", K(email, `brainf:${id}:${i}`), enc(buf.subarray(i * CHUNK, (i + 1) * CHUNK)));
  const d = { id, kind: TYPES[f.type], ...read, file: { name, type: f.type, size: buf.length, chunks }, added: Date.now() };
  await saveDoc(email, d);
  res.json({ doc: metaOf(d) });
});

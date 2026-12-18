// Second brain: your documents and notes, encrypted in the database, read once by Claude,
// and searchable by asking questions across them plus your journal, to-dos, people and habits.
//
// GET                      -> {docs:[meta]}          (meta = everything except the full text and file)
// GET  ?id=X               -> {doc}                  (meta + full text)
// GET  ?id=X&file=1        -> the original file
// POST {file:{name,type,data(base64)}} -> {doc}      (Claude reads it: title, category, summary, key details, dates, text)
// POST {note:{title?,text}}            -> {doc}
// POST {link:"https://…"}              -> {doc}      (Google Docs/Sheets/Slides/Drive links read through Drive; other pages fetched)
// POST {ask:"question"}                 -> {answer, sources:[{type:"doc"|"email"|"drive", id, label, link?}], need?}
//                                         (Claude may search Gmail and Google Drive while answering)
// GET  ?drive=ID           -> a Google Drive file's bytes (Google Docs as PDF), to view or share
// POST {fromDrive:ID}      -> {doc}                  (copies a Drive file into the Second brain)
// POST {saveAnswer:{question, answer, sources, replace?}} -> {doc}   (kind "answer"; replace = id of an older saved answer)
// PATCH {id, title?, category?, text?} -> {doc}
// DELETE ?id=X
import crypto from "node:crypto";
import { handler, requireUser, readBody, redis, userKey, httpError, parseJSONText, env } from "./_lib.js";
import { claude, MODEL, aiError, anthropicKey } from "./ai.js";
import { TOOLS, runTool, googleAccess, driveFile, MAX_VIEW } from "./_brainsrc.js";
import { DOCX, readable, parseLink, driveIdFromUrl, fetchPage, htmlText } from "./_brainlink.js";

const MAX_FILE = 3_200_000;          // Vercel accepts ~4.5 MB per request; base64 adds a third.
const CHUNK = 450_000;               // Upstash accepts up to 1 MB per command.
const MAX_DOCS = 300;
const CATS = ["Identity", "Travel", "Home", "Work", "Money", "Health", "Car", "Insurance", "Education", "Family", "Other"];
const TYPES = { "image/jpeg": "image", "image/png": "image", "image/webp": "image", "image/gif": "image", "application/pdf": "pdf", "text/plain": "text", "text/markdown": "text", "text/x-markdown": "text", "text/csv": "text",
  "text/html": "text", "application/json": "text", "application/xml": "text", "text/xml": "text", "text/calendar": "text", "text/vcard": "text", "message/rfc822": "text", "text/rtf": "text", "application/rtf": "text", [DOCX]: "word" };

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
// Saved answers are short, so the list carries their full text (to show them without another request).
const metaOf = (d) => { if (d.kind === "answer") return { ...d, chars: (d.text || "").length }; const { text, ...m } = d; return { ...m, chars: (text || "").length }; };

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

const SYSTEM = `You are the user's private second brain inside their app Murmur. Answer their question from their saved documents and app data below, and, when those don't have it, from their Gmail and Google Drive using your tools.
- Check the saved documents and app data first. Search Gmail or Drive when the answer isn't there, when the question is about emails, bookings, receipts, orders or messages, or when the user wants a file (for example "pull up my passport").
- Gmail and Drive are read-only. Keep searches short and targeted; a few tool calls is usually enough. Open a Drive file when you need what's inside it, or when the user asked for that file.
- <saved_answer> blocks are answers the user saved from earlier questions. When one covers this question, fully or in part, reuse it (you don't need to search again for what it already settles), cite its id as a "doc" source, and mention the date it was saved. If it may be out of date (balances, bookings, anything that changes) or only covers part of the question, check the documents, Gmail or Drive for the rest and say what changed.
- Be direct and specific: give the exact number, date, amount or clause they need, and say where it came from. If it isn't anywhere, say so plainly and suggest what to add. Never invent details.
- When you're done, reply with ONLY JSON: {"answer":"...","sources":[{"type":"doc"|"email"|"drive","id":"saved doc id, Gmail thread_id or Drive file id","label":"e.g. 'UK passport', 'Email from Airbnb, 3 Dec', 'Passport scan.pdf (Drive)', 'Journal, 3 Dec'"}]}. List a Drive file the user asked for first, so they can open it.`;

async function ask(email, question) {
  const t0 = Date.now();
  const [docs, life, access] = await Promise.all([allDocs(email), lifeContext(email), googleAccess(email)]);
  let budget = 600_000;
  const docText = docs.map((d) => {
    const day = new Date(d.updated || d.added).toISOString().slice(0, 10);
    if (d.kind === "answer") {
      const body = `<saved_answer id="${d.id}" asked="${day}">\nQuestion: ${d.question || d.title}\nAnswer: ${(d.text || "").slice(0, 6000)}\nSources then: ${(d.sources || []).map((x) => x.label).filter(Boolean).join("; ") || "none"}\n</saved_answer>`;
      budget -= body.length; return body;
    }
    const body = `<doc id="${d.id}" title="${d.title}" category="${d.category}" added="${day}">\nSummary: ${d.summary || ""}\nKey details: ${(d.fields || []).map((f) => `${f.label}: ${f.value}`).join("; ")}\nDates: ${JSON.stringify(d.dates || {})}\n${(d.text || "").slice(0, Math.max(0, Math.min(30_000, budget)))}\n</doc>`;
    budget -= body.length; return body;
  }).join("\n");
  const today = new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: env("APP_TIMEZONE", "Europe/London") });
  const tools = TOOLS.filter((t) => (t.name.includes("email") ? access.gmail : true));
  const seen = { email: new Map(), drive: new Map(), need: null };
  const note = access.drive ? "" : "\n(Google Drive may not be connected yet; if a Drive tool says so, tell the user how to connect it.)";
  const messages = [{ role: "user", content: `Today is ${today}.\nQuestion: ${question}${note}` }];
  let msg;
  for (let round = 0; ; round++) {
    try {
      msg = await claude().beta.messages.create({
        model: MODEL, max_tokens: 4000,
        betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
        output_config: { effort: "medium" },
        system: [
          { type: "text", text: SYSTEM },
          { type: "text", text: `<documents>\n${docText || "(none yet)"}\n</documents>\n<app_data>\n${JSON.stringify(life)}\n</app_data>`, cache_control: { type: "ephemeral" } },
        ],
        tools,
        messages,
      });
    } catch (e) { throw aiError(e); }
    if (msg.stop_reason === "refusal") throw Object.assign(httpError(422, "Claude couldn't answer that one."), { code: "refusal" });
    if (msg.stop_reason !== "tool_use") break;
    messages.push({ role: "assistant", content: msg.content });
    const uses = msg.content.filter((b) => b.type === "tool_use");
    const results = await Promise.all(uses.map(async (u) => ({ type: "tool_result", tool_use_id: u.id, content: await runTool(email, u.name, u.input || {}, seen) })));
    // The server has about 60 seconds per request: after a few rounds or ~38 s, ask for the answer now.
    const late = round >= 4 || Date.now() - t0 > 38_000;
    messages.push({ role: "user", content: late ? [...results, { type: "text", text: "Time's up: answer now with what you have, without more tool calls." }] : results });
    if (round >= 5) break;
  }
  const raw = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const j = parseJSONText(raw) || { answer: raw.trim(), sources: [] };
  const ids = new Set(docs.map((d) => d.id));
  const sources = (Array.isArray(j.sources) ? j.sources : []).slice(0, 8).map((s) => {
    const id = String(s?.id || ""), label = String(s?.label || "").slice(0, 80);
    if (ids.has(id)) return { type: "doc", id, label };
    if (seen.drive.has(id)) { const f = seen.drive.get(id); return { type: "drive", id, label: label || f.name, name: f.name, mime: f.type || null, link: f.link || null }; }
    if (seen.email.has(id)) return { type: "email", id, label: label || seen.email.get(id), link: `https://mail.google.com/mail/u/0/#all/${id}` };
    return label ? { type: "other", id: null, label } : null;
  }).filter(Boolean);
  return { answer: String(j.answer || "").slice(0, 6000) || "I couldn't find an answer.", sources, need: seen.need || null };
}

// Saves a file (bytes) as a new Second brain document: Claude reads it, then it's stored encrypted.
async function addFile(email, { name, type, buf }, { keepFile = true, link = null, kind = null } = {}) {
  if (!buf.length) throw httpError(400, "The file is empty.");
  if (buf.length > MAX_FILE) throw httpError(413, "That file is too big (max about 3 MB). For a long PDF, save only the pages you need.");
  if (!anthropicKey()) throw Object.assign(httpError(503, "The AI key isn't set up."), { code: "ai_not_set_up" });
  name = String(name || "Document").slice(0, 120);
  const rd = readable(type, buf, name);
  const read = await readWithClaude({ name, type: rd.type, data: rd.buf.toString("base64") });
  const id = newId();
  let file = null;
  if (keepFile) {
    const chunks = Math.ceil(buf.length / CHUNK);
    for (let i = 0; i < chunks; i++) await redis("SET", K(email, `brainf:${id}:${i}`), enc(buf.subarray(i * CHUNK, (i + 1) * CHUNK)));
    file = { name, type, size: buf.length, chunks };
  }
  const d = { id, kind: kind || TYPES[type], ...read, ...(file ? { file } : {}), ...(link ? { link } : {}), added: Date.now() };
  await saveDoc(email, d);
  return d;
}

export default handler(async (req, res) => {
  const email = requireUser(req);
  res.setHeader("Cache-Control", "no-store");
  const q = req.query || {};

  if (req.method === "GET") {
    if (q.drive) {
      const f = await driveFile(email, String(q.drive), { as: "view", max: MAX_VIEW });
      res.setHeader("Content-Type", f.type);
      res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(f.name)}"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-File-Name", encodeURIComponent(f.name));
      res.statusCode = 200;
      return res.end(f.buf);
    }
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
    const [docs, google] = await Promise.all([allDocs(email), googleAccess(email)]);
    return res.json({ docs: docs.map(metaOf), google });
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

  if (body.saveAnswer) {
    const a = body.saveAnswer;
    const question = String(a.question || "").trim().slice(0, 2000), answer = String(a.answer || "").trim().slice(0, 6000);
    if (!question || !answer) throw httpError(400, "Nothing to save");
    const sources = (Array.isArray(a.sources) ? a.sources : []).slice(0, 8).map((x) => {
      const o = { type: ["doc", "email", "drive", "other"].includes(x?.type) ? x.type : "other", id: x?.id ? String(x.id).slice(0, 120) : null, label: String(x?.label || "").slice(0, 80) };
      if (o.type === "email" && o.id) o.link = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(o.id)}`;
      if (o.type === "drive") { o.name = String(x?.name || "").slice(0, 120); o.mime = x?.mime ? String(x.mime).slice(0, 80) : null; }
      return o;
    });
    let d = null;
    if (okId(a.replace)) { const raw = await redis("HGET", K(email, "brain"), a.replace); const old = raw && decJSON(raw); if (old?.kind === "answer") d = old; }
    if (!d) {
      const count = Number(await redis("HLEN", K(email, "brain"))) || 0;
      if (count >= MAX_DOCS) throw httpError(400, `You have ${MAX_DOCS} items. Delete some to add more.`);
      d = { id: newId(), kind: "answer", category: "Saved answers", fields: [], dates: {}, added: Date.now() };
    } else d.updated = Date.now();
    Object.assign(d, { title: question.slice(0, 120), question, text: answer, summary: answer.slice(0, 300), sources });
    await saveDoc(email, d);
    return res.json({ doc: metaOf(d) });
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

  if (typeof body.link === "string") {
    if (!anthropicKey()) throw Object.assign(httpError(503, "The AI key isn't set up."), { code: "ai_not_set_up" });
    const u = parseLink(body.link);
    const did = driveIdFromUrl(u);
    if (did) {
      const f = await driveFile(email, did, { as: "text", max: MAX_FILE });
      const type = f.type;
      if (!TYPES[type]) throw httpError(415, "Murmur can't read this kind of Drive file. Open it in Google Drive instead.");
      const gdoc = /^text\/(plain|csv)$/.test(type) && !/\.(txt|csv)$/i.test(f.name);
      return res.json({ doc: metaOf(await addFile(email, { ...f, type }, { keepFile: !gdoc, link: f.link || u.href, kind: gdoc ? "link" : null })) });
    }
    const pg = await fetchPage(u);
    if (!TYPES[pg.type]) throw httpError(415, "Murmur can't read that kind of link. Save it as a PDF or photo instead.");
    if (pg.type === "text/html") {
      const h = htmlText(pg.buf.toString("utf8"));
      if (h.text.length < 40) throw httpError(422, "That page has almost no text Murmur can read (it may need a sign-in or run on JavaScript). Paste the text as a note instead.");
      return res.json({ doc: metaOf(await addFile(email, { name: h.title || u.hostname, type: "text/html", buf: pg.buf }, { keepFile: false, link: pg.url, kind: "link" })) });
    }
    return res.json({ doc: metaOf(await addFile(email, { name: pg.name, type: pg.type, buf: pg.buf }, { link: pg.url })) });
  }

  if (body.fromDrive) {
    const f = await driveFile(email, String(body.fromDrive), { as: "view", max: MAX_FILE });
    if (!TYPES[f.type]) throw httpError(415, "Only PDFs, photos and text files can be saved. Open it in Google Drive instead.");
    return res.json({ doc: metaOf(await addFile(email, f)) });
  }

  const f = body.file;
  if (!f || typeof f.data !== "string" || !TYPES[f.type]) throw httpError(400, "Add a photo, a PDF or a text file.");
  const d = await addFile(email, { name: f.name, type: f.type, buf: Buffer.from(f.data, "base64") });
  res.json({ doc: metaOf(d) });
});

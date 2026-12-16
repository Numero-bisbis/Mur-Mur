// Gmail and Google Drive as sources for the Second brain.
// Read-only: Murmur only searches and reads. Nothing is sent, moved or changed in Gmail or Drive.
import { redis, userKey, googleToken, google, httpError } from "./_lib.js";
import { threadText } from "./gmail.js";

const DRIVE = "https://www.googleapis.com/drive/v3/files";
const MAX_READ = 15_000_000;      // what Claude may read from one Drive file
const MAX_IMG = 4_500_000;        // Claude's image limit is 5 MB
const MAX_SEND = 4_300_000;       // Vercel's response limit is 4.5 MB
const EXPORT_TEXT = { "application/vnd.google-apps.document": "text/plain", "application/vnd.google-apps.spreadsheet": "text/csv", "application/vnd.google-apps.presentation": "text/plain" };
const IMG = /^image\/(jpeg|png|webp|gif)$/;
const TEXTY = /^(text\/|application\/(json|csv|xml))/;

const needsDrive = () => Object.assign(httpError(403, "Google Drive isn't connected yet. In Murmur's Second brain, tap Connect and allow Google Drive."), { code: "drive_not_allowed" });
const driveOff = () => Object.assign(httpError(403, "The Google Drive API is switched off in your Google Cloud project. Turn it on (see the README, Second brain section)."), { code: "drive_api_off" });

export async function googleAccess(email) {
  const s = await redis("GET", userKey(email, "gscopes"));
  return { gmail: !s || s.includes("gmail.readonly"), drive: !!s && s.includes("drive.readonly") };
}

// Raw Drive request (files can be binary).
async function drive(email, url) {
  const tok = await googleToken(email);
  const r = await fetch(url, { headers: { Authorization: `Bearer ${tok}` } });
  if (r.ok) return r;
  const j = await r.json().catch(() => ({}));
  const m = j?.error?.message || "";
  if (r.status === 401) throw Object.assign(httpError(401, "Google access expired. Sign in again."), { code: "needs_reauth" });
  if (r.status === 403 && /has not been used|is disabled|accessNotConfigured/i.test(m + JSON.stringify(j))) throw driveOff();
  if (r.status === 403 && /insufficient|scope/i.test(m + JSON.stringify(j))) throw needsDrive();
  if (r.status === 404) throw httpError(404, "That Drive file wasn't found.");
  throw httpError(r.status, m || "Google Drive request failed");
}

const okDriveId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{10,100}$/.test(id);
const q1 = (s) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'");

export async function searchDrive(email, query) {
  const words = String(query || "").trim().slice(0, 120);
  if (!words) return [];
  const q = `trashed = false and (name contains '${q1(words)}' or fullText contains '${q1(words)}')`;
  const fields = "files(id,name,mimeType,modifiedTime,size,webViewLink)";
  const r = await drive(email, `${DRIVE}?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(fields)}&pageSize=10&supportsAllDrives=true&includeItemsFromAllDrives=true`);
  const j = await r.json();
  return (j.files || []).filter((f) => f.mimeType !== "application/vnd.google-apps.folder").map((f) => ({ id: f.id, name: f.name, type: f.mimeType, modified: (f.modifiedTime || "").slice(0, 10), size: f.size ? Number(f.size) : null, link: f.webViewLink || null }));
}

export async function driveMeta(email, id) {
  if (!okDriveId(id)) throw httpError(400, "Bad Drive id");
  const r = await drive(email, `${DRIVE}/${id}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`);
  return r.json();
}

// The file's bytes. Google Docs/Sheets/Slides are exported (as PDF for viewing, or text for reading).
export async function driveFile(email, id, { as = "view", max = MAX_READ } = {}) {
  const m = await driveMeta(email, id);
  let url, type = m.mimeType;
  if (type.startsWith("application/vnd.google-apps.")) {
    type = as === "text" && EXPORT_TEXT[m.mimeType] ? EXPORT_TEXT[m.mimeType] : "application/pdf";
    if (!EXPORT_TEXT[m.mimeType] && m.mimeType !== "application/vnd.google-apps.drawing") throw httpError(415, "This kind of Google file can't be opened here.");
    url = `${DRIVE}/${id}/export?mimeType=${encodeURIComponent(type)}`;
  } else {
    if (m.size && Number(m.size) > max) throw Object.assign(httpError(413, "That file is too big to open here. Open it in Google Drive instead."), { code: "too_big", link: m.webViewLink });
    url = `${DRIVE}/${id}?alt=media&supportsAllDrives=true`;
  }
  const r = await drive(email, url);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > max) throw Object.assign(httpError(413, "That file is too big to open here. Open it in Google Drive instead."), { code: "too_big", link: m.webViewLink });
  const name = m.name + (type === "application/pdf" && !/\.pdf$/i.test(m.name) ? ".pdf" : "");
  return { name, type, buf, link: m.webViewLink || null };
}
export const MAX_VIEW = MAX_SEND;

// ---- tools Claude can use while answering ----
export const TOOLS = [
  { name: "search_email", description: "Search the user's Gmail (read-only). Uses Gmail search syntax, e.g. 'passport renewal', 'from:landlord newer_than:1y', 'subject:invoice has:attachment'. Returns up to 8 threads with sender, subject, date and a snippet.", strict: true,
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } },
  { name: "read_email", description: "Read the latest messages of one Gmail thread, by the id that search_email returned.", strict: true,
    input_schema: { type: "object", properties: { thread_id: { type: "string" } }, required: ["thread_id"], additionalProperties: false } },
  { name: "search_drive", description: "Search the user's Google Drive (read-only) by words in the file name or content, e.g. 'passport', 'tenancy agreement'. Use short queries of 1-3 words. Returns up to 10 files with id, name, type and date.", strict: true,
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } },
  { name: "open_drive_file", description: "Open and read one Google Drive file by the id that search_drive returned (PDFs, photos, Google Docs and Sheets, text files).", strict: true,
    input_schema: { type: "object", properties: { file_id: { type: "string" } }, required: ["file_id"], additionalProperties: false } },
];

// Runs one tool call. Returns the tool_result content and records what was seen, so sources can be linked.
export async function runTool(email, name, input, seen) {
  try {
    if (name === "search_email") {
      const list = await google(email, `https://gmail.googleapis.com/gmail/v1/users/me/threads?maxResults=8&q=${encodeURIComponent(String(input.query || "").slice(0, 300))}`);
      const out = [];
      for (const t of list.threads || []) {
        const th = await google(email, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${t.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`).catch(() => null);
        if (!th) continue;
        const msgs = th.messages || [], last = msgs[msgs.length - 1] || {};
        const h = (m, n) => (m.payload?.headers || []).find((x) => x.name.toLowerCase() === n)?.value || "";
        const subject = h(msgs[0] || last, "subject");
        seen.email.set(t.id, subject || "Email");
        out.push({ thread_id: t.id, from: h(last, "from"), subject, date: new Date(Number(last.internalDate) || 0).toISOString().slice(0, 10), snippet: last.snippet || "", messages: msgs.length });
      }
      return [{ type: "text", text: out.length ? JSON.stringify(out) : "No emails found. Try other words." }];
    }
    if (name === "read_email") {
      const t = await threadText(email, String(input.thread_id || ""));
      seen.email.set(t.threadId, t.subject || "Email");
      return [{ type: "text", text: JSON.stringify(t).slice(0, 20_000) }];
    }
    if (name === "search_drive") {
      const files = await searchDrive(email, input.query);
      for (const f of files) seen.drive.set(f.id, f);
      return [{ type: "text", text: files.length ? JSON.stringify(files.map(({ link, ...f }) => f)) : "No Drive files found. Try other words." }];
    }
    if (name === "open_drive_file") {
      const id = String(input.file_id || "");
      const f = await driveFile(email, id, { as: "text" });
      seen.drive.set(id, { ...(seen.drive.get(id) || {}), id, name: f.name, type: f.type, link: f.link });
      if (f.type === "application/pdf") return [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: f.buf.toString("base64") }, title: f.name }];
      if (IMG.test(f.type)) {
        if (f.buf.length > MAX_IMG) return [{ type: "text", text: `${f.name} is a photo too large to read here (over 4.5 MB). Tell the user they can still open it.` }];
        return [{ type: "text", text: f.name }, { type: "image", source: { type: "base64", media_type: f.type, data: f.buf.toString("base64") } }];
      }
      if (TEXTY.test(f.type)) return [{ type: "text", text: `${f.name}:\n` + f.buf.toString("utf8").slice(0, 60_000) }];
      return [{ type: "text", text: `${f.name} (${f.type}) can't be read here, but the user can open it.` }];
    }
    return [{ type: "text", text: "Unknown tool" }];
  } catch (e) {
    if (e.code === "drive_not_allowed" || e.code === "drive_api_off") seen.need = e.code;
    if (e.code === "needs_reauth") seen.need = "needs_reauth";
    return [{ type: "text", text: "Error: " + (e.message || "failed") }];
  }
}

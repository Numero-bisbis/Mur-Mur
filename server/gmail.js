// Gmail search, returned in the same shape the app already understands.
import { handler, requireUser, readBody, google, httpError } from "./_lib.js";

const header = (m, n) => (m.payload?.headers || []).find((h) => h.name.toLowerCase() === n)?.value || "";
function parseFrom(v) {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(v);
  return m ? { name: m[1].trim(), email: m[2].trim().toLowerCase() } : { name: "", email: v.trim().toLowerCase() };
}

// Plain text of a message: the text/plain part, or the HTML part with tags removed. Quoted history is cut.
function bodyText(payload, max = 2500) {
  const parts = [];
  const walk = (p) => { if (!p) return; if (p.body?.data && /^text\/(plain|html)/.test(p.mimeType || "")) parts.push(p); (p.parts || []).forEach(walk); };
  walk(payload);
  const part = parts.find((p) => p.mimeType.startsWith("text/plain")) || parts[0];
  if (!part) return "";
  let t = Buffer.from(part.body.data, "base64url").toString("utf8");
  if (part.mimeType.startsWith("text/html")) t = t.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/(p|div|li|tr)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"');
  const lines = [];
  for (const line of t.split(/\r?\n/)) {
    if (/^\s*>/.test(line)) continue;
    if (/^(On .+wrote:|Le .+a écrit\s*:|El .+escribió:|-----Original Message-----|From: .+)$/i.test(line.trim())) break;
    lines.push(line);
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
}

// One thread's last messages as text, for drafting a reply.
// full: for reading inside Murmur (more messages, whole bodies, attachment names). The id may also be a message id.
export async function threadText(email, threadId, { full = false } = {}) {
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(threadId)) throw httpError(400, "Bad thread");
  const get = (id) => google(email, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${id}?format=full`);
  let t;
  try { t = await get(threadId); }
  catch (e) {
    if (!full || (e.status !== 404 && e.status !== 400)) throw e;
    const m = await google(email, `https://gmail.googleapis.com/gmail/v1/users/me/messages/${threadId}?format=minimal`);
    threadId = m.threadId; t = await get(threadId);
  }
  const files = (p, out = []) => { if (!p) return out; if (p.filename && p.body?.attachmentId) out.push(p.filename); (p.parts || []).forEach((x) => files(x, out)); return out; };
  const msgs = (t.messages || []).slice(full ? -12 : -6).map((m) => {
    const from = parseFrom(header(m, "from"));
    const o = { from: from.name || from.email, fromEmail: from.email, date: new Date(Number(m.internalDate) || Date.now()).toISOString(), text: bodyText(m.payload, full ? 30_000 : 2500) || m.snippet || "" };
    if (full) { o.to = header(m, "to"); o.files = files(m.payload).slice(0, 10); }
    return o;
  });
  return { threadId, subject: header((t.messages || [])[0] || {}, "subject"), messages: msgs };
}

export default handler(async (req, res) => {
  const email = requireUser(req);
  const body = await readBody(req);
  if (body.threadId) return res.json(await threadText(email, String(body.threadId), { full: !!body.full }));
  const { query = "", pageSize = 20 } = body;
  if (typeof query !== "string" || query.length > 500) throw httpError(400, "Bad query");
  const n = Math.max(1, Math.min(50, Number(pageSize) || 20));
  const list = await google(email, `https://gmail.googleapis.com/gmail/v1/users/me/threads?maxResults=${n}&q=${encodeURIComponent(query)}`);
  const ids = (list.threads || []).map((t) => t.id);
  const threads = await Promise.all(ids.map(async (id) => {
    const t = await google(email, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`).catch(() => null);
    if (!t) return null;
    const msgs = t.messages || [];
    const last = msgs[msgs.length - 1] || {};
    const from = parseFrom(header(last, "from"));
    const subject = header(msgs[0] || last, "subject");
    return {
      id,
      messageCount: msgs.length,
      viewUrl: `https://mail.google.com/mail/u/0/#all/${id}`,
      messages: [{
        sender: from.email,
        addressDisplayNames: [{ displayName: from.name || from.email, emailAddress: from.email }],
        subject,
        snippet: last.snippet || "",
        date: new Date(Number(last.internalDate) || Date.now()).toISOString(),
        labelIds: last.labelIds || [],
      }],
    };
  }));
  res.json({ threads: threads.filter(Boolean) });
});

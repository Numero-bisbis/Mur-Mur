// Gmail search, returned in the same shape the app already understands.
import { handler, requireUser, readBody, google, httpError } from "./_lib.js";

const header = (m, n) => (m.payload?.headers || []).find((h) => h.name.toLowerCase() === n)?.value || "";
function parseFrom(v) {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(v);
  return m ? { name: m[1].trim(), email: m[2].trim().toLowerCase() } : { name: "", email: v.trim().toLowerCase() };
}

export default handler(async (req, res) => {
  const email = requireUser(req);
  const { query = "", pageSize = 20 } = await readBody(req);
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

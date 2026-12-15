// Manage outside calendars: list (names only), add a link (checked first), remove.
import crypto from "node:crypto";
import { handler, requireUser, readBody, httpError } from "./_lib.js";
import { listFeeds, saveFeeds, cleanUrl, fetchICS, eventsFrom } from "./_ics.js";

const pub = (f) => ({ id: f.id, name: f.name, host: new URL(f.url).hostname, added: f.added });

export default handler(async (req, res) => {
  const email = requireUser(req);
  const feeds = await listFeeds(email);
  if (req.method === "GET") return res.json({ feeds: feeds.map(pub) });
  if (req.method === "DELETE") {
    const id = String(req.query?.id || "");
    await saveFeeds(email, feeds.filter((f) => f.id !== id));
    return res.json({ ok: true });
  }
  if (req.method !== "POST") throw httpError(405, "Method not allowed");
  const { name, url } = await readBody(req);
  const clean = cleanUrl(url);
  if (feeds.length >= 10) throw httpError(400, "You can add up to 10 calendars.");
  if (feeds.some((f) => f.url === clean)) throw httpError(400, "That calendar is already added.");
  const text = await fetchICS(clean);
  const now = Date.now();
  const n = eventsFrom(text, new Date(now - 7 * 864e5).toISOString(), new Date(now + 60 * 864e5).toISOString(), name).length;
  const host = new URL(clean).hostname;
  const label = String(name || "").trim().slice(0, 40) || (/icloud/.test(host) ? "iCloud" : /outlook|office|live/.test(host) ? "Outlook" : "Calendar");
  const feed = { id: crypto.randomBytes(6).toString("hex"), name: label, url: clean, added: now };
  await saveFeeds(email, [...feeds, feed]);
  res.json({ feed: pub(feed), upcoming: n });
});

// Google Calendar events from the primary calendar.
import { handler, requireUser, readBody, google, httpError } from "./_lib.js";
import { feedEvents } from "./_ics.js";

export default handler(async (req, res) => {
  const email = requireUser(req);
  const { timeMin, timeMax, eventTypes, q, maxResults = 250 } = await readBody(req);
  if (!timeMin || !timeMax || isNaN(Date.parse(timeMin)) || isNaN(Date.parse(timeMax))) throw httpError(400, "Bad time range");
  const p = new URLSearchParams({ timeMin, timeMax, singleEvents: "true", orderBy: "startTime", maxResults: String(Math.min(2500, Number(maxResults) || 250)) });
  if (typeof q === "string" && q) p.set("q", q.slice(0, 100));
  for (const t of Array.isArray(eventTypes) ? eventTypes : []) if (/^[a-zA-Z]+$/.test(t)) p.append("eventTypes", t);
  // Outside calendars (iCloud, Outlook) join the normal list, not the birthday or search lookups.
  const withFeeds = !(Array.isArray(eventTypes) && eventTypes.length) && !q;
  const [g, extra] = await Promise.all([
    google(email, "https://www.googleapis.com/calendar/v3/calendars/primary/events?" + p).then((j) => ({ items: j.items || [] }), (e) => ({ error: e })),
    withFeeds ? feedEvents(email, timeMin, timeMax) : { events: [], errors: [] },
  ]);
  if (g.error && !extra.events.length) throw g.error;
  const events = [...(g.items || []), ...extra.events];
  const key = (e) => e.start?.dateTime || e.start?.date || "";
  events.sort((a, b) => key(a).localeCompare(key(b)));
  res.json({ events, feedErrors: extra.errors, googleError: g.error ? g.error.message : null });
});

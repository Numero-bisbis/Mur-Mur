// Google Calendar events from the primary calendar.
import { handler, requireUser, readBody, google, httpError } from "./_lib.js";

export default handler(async (req, res) => {
  const email = requireUser(req);
  const { timeMin, timeMax, eventTypes, q, maxResults = 250 } = await readBody(req);
  if (!timeMin || !timeMax || isNaN(Date.parse(timeMin)) || isNaN(Date.parse(timeMax))) throw httpError(400, "Bad time range");
  const p = new URLSearchParams({ timeMin, timeMax, singleEvents: "true", orderBy: "startTime", maxResults: String(Math.min(2500, Number(maxResults) || 250)) });
  if (typeof q === "string" && q) p.set("q", q.slice(0, 100));
  for (const t of Array.isArray(eventTypes) ? eventTypes : []) if (/^[a-zA-Z]+$/.test(t)) p.append("eventTypes", t);
  const j = await google(email, "https://www.googleapis.com/calendar/v3/calendars/primary/events?" + p);
  res.json({ events: j.items || [] });
});

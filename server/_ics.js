// Outside calendars (iCloud, Outlook, any app with a share link) read from their ICS links.
import ICAL from "ical.js";
import crypto from "node:crypto";
import { getJSON, setJSON, userKey, httpError } from "./_lib.js";

const key = (email) => userKey(email, "ics");
export const listFeeds = async (email) => (await getJSON(key(email), [])) || [];
export const saveFeeds = (email, feeds) => setJSON(key(email), feeds);

// webcal:// links are plain https underneath. Refuse anything that points inside a network.
export function cleanUrl(raw) {
  let u;
  try { u = new URL(String(raw || "").trim().replace(/^webcals?:\/\//i, "https://")); } catch { throw httpError(400, "That doesn't look like a calendar link."); }
  if (u.protocol === "http:") u.protocol = "https:";
  if (u.protocol !== "https:") throw httpError(400, "Calendar links must start with https:// or webcal://.");
  const h = u.hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) throw httpError(400, "That calendar link isn't allowed.");
  return u.toString();
}

export async function fetchICS(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (Murmur personal app)", Accept: "text/calendar,*/*" } });
    if (!r.ok) throw httpError(400, `The calendar link answered ${r.status}. Check that the calendar is still shared.`);
    const text = await r.text();
    if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 2000))) throw httpError(400, "That link isn't a calendar feed (no ICS data).");
    if (text.length > 8_000_000) throw httpError(400, "That calendar is too large to read.");
    return text;
  } catch (e) {
    if (e.name === "AbortError") throw httpError(504, "The calendar link took too long to answer.");
    throw e;
  } finally { clearTimeout(t); }
}

const tzCache = new Set();
function parse(text) {
  const comp = new ICAL.Component(ICAL.parse(text));
  for (const tz of comp.getAllSubcomponents("vtimezone")) {
    const id = tz.getFirstPropertyValue("tzid");
    if (id && !tzCache.has(id)) { try { ICAL.TimezoneService.register(tz); tzCache.add(id); } catch {} }
  }
  return comp;
}

const toIso = (t) => t.toJSDate().toISOString();
const dateOnly = (t) => t.toString().slice(0, 10);

// Events between timeMin and timeMax in Google Calendar's shape, recurring events expanded.
export function eventsFrom(text, timeMin, timeMax, calName) {
  const comp = parse(text);
  const calLabel = calName || comp.getFirstPropertyValue("x-wr-calname") || "Calendar";
  const min = new Date(timeMin), max = new Date(timeMax);
  const masters = new Map(), exceptions = [];
  for (const v of comp.getAllSubcomponents("vevent")) {
    const ev = new ICAL.Event(v);
    if (ev.isRecurrenceException()) exceptions.push(ev); else masters.set(ev.uid, ev);
  }
  for (const ex of exceptions) masters.get(ex.uid)?.relateException(ex);
  const out = [];
  const add = (ev, start, end, suffix) => {
    if (!start) return;
    const allDay = start.isDate;
    const s = start.toJSDate(), e = end ? end.toJSDate() : s;
    if (e < min && s < min || s > max) return;
    if ((ev.component.getFirstPropertyValue("status") || "").toUpperCase() === "CANCELLED") return;
    out.push({
      id: "ics:" + crypto.createHash("sha1").update(ev.uid + suffix).digest("hex").slice(0, 16),
      summary: ev.summary || "(No title)",
      location: ev.location || "",
      start: allDay ? { date: dateOnly(start) } : { dateTime: toIso(start) },
      end: end ? (allDay ? { date: dateOnly(end) } : { dateTime: toIso(end) }) : undefined,
      calendar: calLabel,
    });
  };
  for (const ev of masters.values()) {
    try {
      if (!ev.isRecurring()) { add(ev, ev.startDate, ev.endDate, ""); continue; }
      const it = ev.iterator();
      for (let i = 0, next; i < 2000 && (next = it.next()); i++) {
        const when = next.toJSDate();
        if (when > max) break;
        const d = ev.getOccurrenceDetails(next);
        if (d.endDate.toJSDate() < min) continue;
        add(d.item, d.startDate, d.endDate, ":" + next.toString());
      }
    } catch (e) { console.warn("ics event", e.message); }
  }
  return out;
}

// Every saved outside calendar, merged. A calendar that fails is skipped and reported.
export async function feedEvents(email, timeMin, timeMax) {
  const feeds = await listFeeds(email);
  const errors = [];
  const lists = await Promise.all(feeds.map(async (f) => {
    try { return eventsFrom(await fetchICS(f.url), timeMin, timeMax, f.name); }
    catch (e) { errors.push(`${f.name}: ${e.message}`); return []; }
  }));
  return { events: lists.flat(), errors };
}

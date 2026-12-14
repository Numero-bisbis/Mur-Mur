import * as webpush from "web-push";
import { env, redis, getJSON, userKey, google } from "./_lib.js";

const tz = () => env("APP_TIMEZONE", "Europe/London");
const localDate = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: tz(), year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

export async function morningSummary(email) {
  const today = localDate();
  const dow = new Date(today + "T12:00:00Z").getUTCDay();
  const parse = async (k) => { const f = (await redis("HGETALL", userKey(email, k))) || []; const o = []; for (let i = 1; i < f.length; i += 2) { try { o.push(JSON.parse(f[i])); } catch {} } return o; };
  const [todos, routines, people] = await Promise.all([parse("todos"), parse("routines"), parse("people")]);
  const open = todos.filter((t) => !t.done);
  const due = open.filter((t) => t.due && t.due <= today).length;
  const rts = routines.filter((r) => !r.paused && (r.days || []).includes(dow)).length;
  const bdays = people.filter((p) => p.birthday && p.birthday === today.slice(5)).map((p) => p.name);
  let events = 0, first = null;
  try {
    const start = new Date(Date.now() - 2 * 3600e3), end = new Date(Date.now() + 20 * 3600e3);
    const j = await google(email, `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&timeMin=${start.toISOString()}&timeMax=${end.toISOString()}`);
    const evs = (j.items || []).filter((e) => e.start?.dateTime && localDate(new Date(e.start.dateTime)) === today);
    events = evs.length;
    if (evs[0]) first = `${new Intl.DateTimeFormat("en-GB", { timeZone: tz(), hour: "2-digit", minute: "2-digit" }).format(new Date(evs[0].start.dateTime))} ${evs[0].summary || ""}`.trim();
  } catch {}
  const parts = [];
  parts.push(due ? `${due} to-do${due > 1 ? "s" : ""} due` : `${open.length} open to-do${open.length === 1 ? "" : "s"}`);
  if (events) parts.push(`${events} event${events > 1 ? "s" : ""}${first ? ` (first: ${first})` : ""}`);
  if (rts) parts.push(`${rts} routine${rts > 1 ? "s" : ""}`);
  if (bdays.length) parts.push(`${bdays.join(", ")}'s birthday`);
  return { title: "Good morning. Here's your day", body: parts.join(" · ") + ". Tap to plan it.", url: "/#today" };
}

export async function pushTo(email, payload) {
  webpush.setVapidDetails(env("VAPID_SUBJECT", "mailto:murmur@example.com"), env("VAPID_PUBLIC_KEY"), env("VAPID_PRIVATE_KEY"));
  const key = userKey(email, "push");
  const flat = (await redis("HGETALL", key)) || [];
  let sent = 0;
  for (let i = 0; i < flat.length; i += 2) {
    try { await webpush.sendNotification(JSON.parse(flat[i + 1]), JSON.stringify(payload), { TTL: 6 * 3600 }); sent++; }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) await redis("HDEL", key, flat[i]); else console.warn("push", e.statusCode, e.body); }
  }
  return sent;
}

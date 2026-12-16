// One function for every /api route: Vercel's free plan allows at most 12 functions per deployment.
import ai from "../server/ai.js";
import calendar from "../server/calendar.js";
import data from "../server/data.js";
import gmail from "../server/gmail.js";
import me from "../server/me.js";
import setup from "../server/setup.js";
import sports from "../server/sports.js";
import ics from "../server/ics.js";
import login from "../server/auth/login.js";
import callback from "../server/auth/callback.js";
import logout from "../server/auth/logout.js";
import cronSports from "../server/cron/sports.js";
import cronMorning from "../server/cron/morning.js";
import pushSubscribe from "../server/push/subscribe.js";
import pushTest from "../server/push/test.js";
import ingest from "../server/ingest/index.js";
import brain from "../server/brain.js";
import ingestToken from "../server/ingest/token.js";

const routes = {
  ai, calendar, data, gmail, me, setup, sports, ics, brain,
  "auth/login": login, "auth/callback": callback, "auth/logout": logout,
  "cron/sports": cronSports, "cron/morning": cronMorning,
  "push/subscribe": pushSubscribe, "push/test": pushTest,
  ingest, "ingest/token": ingestToken,
};

export default async function router(req, res) {
  const url = new URL(req.url, "http://x");
  let route = req.query?.route ?? url.searchParams.get("route");
  if (Array.isArray(route)) route = route.join("/");
  if (!route) route = url.pathname.replace(/^\/api\/?/, "");
  route = String(route).replace(/^\/+|\/+$/g, "");
  if (req.query) delete req.query.route;
  const fn = routes[route];
  if (!fn) { res.statusCode = 404; res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify({ error: "Not found" })); }
  return fn(req, res);
}

# Murmur

A personal planner you can install on your phone and desktop. It covers a journal, smart to-dos, routines, a week view, relationships (birthdays, replies you owe, per-person to-dos), sports (AS Monaco, Real Sociedad, Knicks, RC Toulon) and a morning notification. You can add or change anything by voice or by typing a sentence.

- **Frontend:** `index.html`, a single-page PWA (`manifest.webmanifest`, `sw.js`, `icons/`).
- **Backend:** Vercel serverless functions in `api/`.
  - `api/auth/*`: Google sign-in, with read-only access to Gmail and Calendar.
  - `api/data.js`: your data, stored in Upstash Redis.
  - `api/ai.js`: Claude, used for voice commands, planning, email triage, journal reflections and photo lists.
  - `api/gmail.js` and `api/calendar.js`: Google APIs.
  - `api/sports.js` and `api/cron/sports.js`: ESPN public data, plus a daily top-scorers lookup by Claude with web search.
  - `api/cron/morning.js` and `api/push/*`: Web Push for the morning summary.

## Setup (about 20 minutes, once)

1. **Deploy on Vercel.** Go to <https://vercel.com/new>, import this repository and deploy it. Note the URL, for example `https://mur-mur.vercel.app`.
2. **Database.** In the Vercel project, go to **Storage → Create Database → Upstash for Redis** (the free plan is fine) and connect it to the project.
3. **Google sign-in.** In <https://console.cloud.google.com>:
   1. Create a project.
   2. Go to **APIs & Services → Library** and enable **Gmail API**, **Google Calendar API** and **Google Drive API**.
   3. Go to **OAuth consent screen**. Choose External, fill in the app name and your email, and add yourself as a test user. Then click **Publish app**. If you skip publishing, Google signs you out every 7 days. The app stays "unverified": at sign-in, click *Advanced → Go to Murmur*.
   4. Go to **Credentials → Create credentials → OAuth client ID → Web application**. Under Authorised redirect URIs, add `https://YOUR-APP.vercel.app/api/auth/callback`.
4. **AI key.** Create one at <https://console.anthropic.com/settings/keys>.
5. **Environment variables.** Open `https://YOUR-APP.vercel.app/api/setup`. It lists what's missing, checks that your AI key works, and generates `SESSION_SECRET`, `CRON_SECRET` and the two `VAPID_*` keys for you. In Vercel, go to **Settings → Environment Variables** and add:

   | Name | Value |
   |---|---|
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | From step 3 |
   | `ANTHROPIC_API_KEY` | From step 4 |
   | `ALLOWED_EMAILS` | Your Gmail address (only these accounts can sign in) |
   | `SESSION_SECRET`, `CRON_SECRET`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | From `/api/setup` |
   | `VAPID_SUBJECT` | `mailto:` followed by your email |
   | `APP_TIMEZONE` | `Europe/London` |

6. **Redeploy** (Deployments → ⋯ → Redeploy). Then open the app and sign in with Google.
7. **Install it.**
   - On iPhone, open the app in Safari, tap Share, then *Add to Home Screen*. Open Murmur from the Home Screen, then go to **Settings → Morning notification → Turn on**.
   - On a computer, click the install icon in Chrome or Edge's address bar.

The morning summary is sent at 07:00 UTC, which is 7:00 in London in winter and 8:00 in summer. To change it, edit `vercel.json`.

## Notes

- **WhatsApp** has no official API for personal accounts. Export a chat (*Chat → Export chat → Without media*) and import the file under Relationships. Murmur flags what's waiting on you and pulls out promises as to-dos.
- **iCloud and Outlook calendars.** In Murmur, open Settings, then *Other calendars*, and paste the calendar's share link. For iCloud: on iPhone, Calendar → Calendars → ⓘ next to the calendar → turn on *Public Calendar* → *Share Link* → Copy. For Outlook: Outlook on the web → Settings → Calendar → *Shared calendars* → *Publish a calendar* → *Can view all details* → Publish → copy the ICS link. Murmur only reads these. Anyone with the link can read that calendar, so keep it private, and unpublish it to stop sharing.
- **Staying signed in.** Your sign-in lasts a year and renews each time you open the app. On iPhone, the Home Screen app keeps its own sign-in, separate from Safari, so sign in once inside it.
- **Top players** come from a daily web search by Claude. Web search must be allowed for your Anthropic organisation (Anthropic Console → Settings → Privacy).
- **Reply suggestions.** Tap *Suggest a reply* on anything waiting on you or on an email to-do, *Write a wish* next to a birthday, or paste any message under *Reply to any message*. Pick a tone, then tap Copy (or Open in WhatsApp when the person has a phone number) and paste it into the conversation. Nothing is ever sent for you.
- **Costs.** Vercel Hobby and Upstash's free plan cover personal use. Claude is billed per use on your Anthropic account. Each voice command or plan costs about a cent or two, and the daily sports lookup costs about ten cents.

## Habits and connecting your other apps

The **Habits** tab tracks Gym, Piano and Reading to start (add more under *New habit*). Tap a day to mark it done, tap again to skip it (a skip doesn't break a streak), once more to clear it. Only planned days count towards the score. Habits planned for today also show on the Today timeline.

Other apps can tick habits off for you:

1. In Murmur, open **Settings → Connect your apps → Make a key**, and copy the key (it's shown once).
2. Your app sends a `POST` to `https://YOUR-APP.vercel.app/api/ingest` with the header `Authorization: Bearer YOUR_KEY` and a JSON body:

```json
{ "habit": "gym", "date": "2026-12-15", "done": true, "source": "Gym Bro", "note": "Push day" }
```

| Field | Meaning |
|---|---|
| `habit` | The habit's key (shown under *Edit* on each habit): `gym`, `piano`, `reading`, `language`, ... |
| `date` | `YYYY-MM-DD` |
| `done` | `true` when it was done (a workout logged, a lesson finished) |
| `planned` | `true` for a day you're meant to do it. Once an app sends plans, that habit's score follows them instead of fixed weekdays |
| `value`, `unit` | Optional amount, e.g. `20` and `"min"` |
| `source`, `note` | Optional labels shown in Murmur |

Send up to 100 at once as `{"events":[...]}`. `GET /api/ingest` with the same key lists your habit keys. What you tap in Murmur always wins over what an app sent. Making a new key, or *Turn off*, stops the old key.

- **Gym Bro**: send `planned: true` for each training day in the plan, and `done: true` when a workout is logged.
- **Language app**: send `done: true` with `habit: "language"` when the day's lesson is finished (add a "Language" habit first).
- **Reading / Kindle**: Kindle has no public API. Log by voice ("read 20 minutes") or in the tab, or make an iPhone Shortcuts automation (e.g. *When Kindle is closed*) that asks "Minutes read?" and uses *Get Contents of URL* to POST `{"habit":"reading","date":"…","value":20,"unit":"min","source":"Kindle"}`.

## Second brain

The **Second brain** tab keeps your documents (passport, ID, tenancy, contracts, insurance, payslips) and short notes, and answers questions across them plus your journal, to-dos, people and habits ("When does my passport expire?", "How much notice for my flat?").

- **Adding**: photos (shrunk on the phone; iPhone HEIC becomes JPEG), PDFs and text files up to about 3 MB each. Claude reads each one once and saves a title, category, summary, key details (numbers, dates, amounts), expiry or renewal dates and a text copy. Expiring items show under *Coming up*.
- **Security**: everything (files, text and details) is encrypted with AES-256-GCM before it's written to Upstash. The key is derived from `SESSION_SECRET`, so the database alone can't be read. **If you ever change `SESSION_SECRET`, saved documents can no longer be opened** (you'd have to add them again). Documents are never put in the phone's offline cache.
- **Privacy**: when you add a document or ask a question, the content goes to Anthropic's API to be read. API data isn't used to train models.
- **Gmail and Google Drive**: when the answer isn't in your saved documents, Claude can search your Gmail and Google Drive (read-only) and open what it finds. Sources show as chips under the answer: an email opens in Gmail, a Drive file opens inside Murmur, where you can share it or tap **Save to brain** to keep an encrypted copy. Drive needs the **Google Drive API** turned on (APIs & Services → Library) and one new sign-in (Second brain → **Connect**). Murmur never changes, sends or deletes anything in Gmail or Drive. Drive files over about 4 MB open in Google Drive instead.

# Timekeeper

Time, expense and month-end billing for a small consulting team, built on Cloudflare. One Worker serves the React front end, the JSON API and the scheduled jobs. Data lives in D1 (SQLite), receipts and nightly backups in R2. Cloudflare Access with Microsoft 365 handles sign-in.

Time is logged against Client > Engagement > Work Type > Task. Each entry stores two rates, the client bill rate and the contractor pay rate. Contractors never see bill rates or anyone else's pay.

## What's in it

- Entry screen with a server-side start/stop timer (follows you across tabs and devices), manual entry by start/end or hours, recent combinations, and a notes box
- Outlook meetings beside the entry form (Microsoft Graph). A meeting logs as an entry in one click, with its times filled in, and the app remembers the client and task for each recurring meeting or repeated meeting title
- Weekly timesheet grid: a row per client / engagement / task and a column per day. Type hours into a cell to create or change an entry, clear it to delete, or open the cell to add notes or split it. Days outside the entry window or in a closed month are read-only
- My time list with today, week and month totals, plus an expenses tab with receipt upload and mileage at the company rate
- 7-day entry window; admins unlock specific dates with a reason
- Month close (automatic at midnight on the last day, or by hand) and reopen with a reason
- Month-end review: per-client draft invoices with a section and subtotal per engagement, write-downs, no-charge lines, warnings (no notes, late, long timer, missing rates)
- Push draft invoices to QuickBooks Online, which marks the entries billed and locks them
- Contractor invoice check: hours, pay and reimbursable expenses per person, with a "matched" sign-off
- Margin dashboard for fixed-fee engagements (cost vs. ceiling, projected month end) and budgets for hourly ones
- Email alerts at 75/90/100% of a ceiling or budget, a pace alert, a 4:30 PM "no time logged" reminder, and a long-timer warning
- Reports: time (grouped any way, CSV and JSON export), margin, estimating (hours per engagement and per month for a work type or task, with median and range), contractor summary
- MinuteDock history import with a one-time task-to-work-type mapping screen
- Audit log of every change to entries, rates, periods and settings

## Directory structure

```
timekeeper/
├── wrangler.toml              Worker, D1, R2, cron and variable configuration
├── package.json
├── index.html                 Vite entry
├── vite.config.ts             Dev server proxies /api to wrangler dev
├── migrations/
│   ├── 0001_initial.sql       D1 schema (the Worker applies new migrations itself)
│   ├── 0002_calendar.sql      Meeting links on entries and remembered meeting mappings
│   └── 0003_rates_reminders_invoices.sql  Person bill rates, default pay rate, reminder overrides, fee timing, invoice messages
├── seed/
│   └── seed.sql               ABC Corp / Contract Negotiation / Redlining example data
├── worker/                    Cloudflare Worker (Hono)
│   ├── index.ts               Routing, error handling, scheduled() entry
│   ├── auth.ts                Cloudflare Access JWT check + users table + roles
│   ├── cron.ts                Month close, reminders, long timers, margin alerts, backup
│   ├── types.ts
│   ├── lib/
│   │   ├── billing.ts         Invoice models and engagement cost/margin math
│   │   ├── rates.ts           Bill rate, pay rate and rounding resolution
│   │   ├── rules.ts           Entry window, closed months, catalog checks
│   │   ├── qbo.ts             QuickBooks Online OAuth and API client
│   │   ├── graph.ts           Microsoft Graph app-only token
│   │   ├── email.ts           Microsoft Graph sendMail with de-duplication
│   │   ├── settings.ts, audit.ts, csv.ts, money.ts, time.ts, http.ts
│   └── routes/
│       ├── time.ts            Time entries, the timer, and writable days for the week grid
│       ├── calendar.ts        Outlook meetings for the calendar panel
│       ├── expenses.ts        Expenses and receipts
│       ├── catalog.ts         Clients, engagements, work types, tasks
│       ├── admin.ts           Me, people, pay rates, settings, unlocks, periods, audit, team, dashboard
│       ├── reports.ts         Reports and CSV/JSON export
│       ├── monthend.ts        Month-end review, QuickBooks push and connection
│       └── import.ts          MinuteDock import and task mapping
└── src/                       React + Tailwind front end
    ├── App.tsx, state.tsx, api.ts, format.ts, types.ts
    ├── components/            UI primitives, searchable select, entry picker
    └── pages/                 Track, Week, Expenses, Reports, Dashboard/Team, MonthEnd, admin/*
```

## API overview

All routes are under `/api` and need a signed-in user. Admin-only routes are marked.

| Area | Routes |
|---|---|
| Session | `GET /me` |
| Catalog | `GET /catalog`; admin: `POST/PATCH /clients`, `/engagements`, `/work-types`, `/tasks`, `PUT /engagements/:id/work-types` |
| Time | `GET /time`, `GET /time/summary`, `GET /time/recent-combos`, `GET /time/days` (which dates the viewer can write), `POST /time` (optional `calendar_event_id`, `calendar_series_id`, `calendar_subject`, `remember`), `PATCH /time/:id`, `DELETE /time/:id` |
| Calendar | `GET /calendar?date=YYYY-MM-DD` (the viewer's Outlook meetings, what was logged from each, and remembered suggestions) |
| Timer | `GET /timer`, `POST /timer/start`, `PATCH /timer`, `POST /timer/stop`, `DELETE /timer` |
| Expenses | `GET /expenses`, `POST /expenses` (JSON or multipart with `receipt`), `PATCH /expenses/:id`, `DELETE /expenses/:id`, `GET /expenses/:id/receipt` |
| Reports | `GET /reports/time`, `GET /export/time.csv`; admin: `GET /export/time.json`, `/reports/margin`, `/reports/estimate`, `/reports/contractors` |
| Admin | `/users`, `/pay-rates`, `/bill-rates`, `/settings`, `/unlocks`, `/periods/:month/close`, `/periods/:month/reopen`, `/audit`, `/team`, `/dashboard`, `POST /admin/run-jobs` |
| Month end (admin) | `GET /monthend/:month`, `GET /monthend/:month/invoice/:key` (includes the QuickBooks lines), `PUT /monthend/:month/invoice/:key/memo`, `POST /monthend/:month/push`, `GET /monthend/:month/contractors`, `POST/DELETE /monthend/:month/contractors/:userId/approve` |
| QuickBooks (admin) | `GET /qbo/connect`, `GET /qbo/callback`, `DELETE /qbo/connection`, `GET /qbo/customers`, `GET /qbo/items` |
| Import (admin) | `POST /import/minutedock`, `GET/PUT /import/task-map`, `POST /import/pay-rate` |

The CSV export columns are `Date, Worker, Client, Engagement, Work Type, Task, Hours, Billed Hours, Rate, Amount, Notes`. Contractors get their own rows without the money columns.

## Deploying

Sevenya's copy is already set up, and it updates itself: every push to `main` on GitHub
triggers Cloudflare Workers Builds, which runs `npm run build` and then `npx wrangler deploy`.
Watch a build under the Worker's Deployments tab (or Settings > Builds) in the Cloudflare dashboard. Nobody
needs to run Terminal for an update.

Database changes ride along. The Worker applies any new file in `migrations/` on its
first request after a deploy (`worker/lib/migrate.ts`), recording it in the same
`d1_migrations` table wrangler uses. A new migration has to be added to the list in that
file; the build fails if it isn't. `wrangler.toml` names no database on purpose, so each
deploy keeps the database the live Worker already uses.

The steps below are for a brand-new install. You need Node 20 or later and a Cloudflare
account. Every command runs from the project folder.

### 1. Install and sign in to Cloudflare

```bash
npm install
npx wrangler login
```

### 2. Create the database and storage bucket

```bash
npx wrangler d1 create timekeeper-db
npx wrangler r2 bucket create timekeeper-files
```

For the very first deploy, add `database_name = "timekeeper-db"` and the `database_id`
that the first command prints under `[[d1_databases]]` in `wrangler.toml`. After that
first deploy you can take both lines out again.

### 3. Create the tables

```bash
npm run db:migrate:remote
```

Optionally load the ABC Corp example data so the screens have something in them on day one. Skip this if you'd rather start empty and import MinuteDock history instead.

```bash
npm run db:seed:remote
```

### 4. Set the variables in `wrangler.toml`

- `BOOTSTRAP_ADMIN_EMAILS`: Marc's and Erin's Microsoft 365 addresses, comma separated. They become admins the first time they sign in. Everyone else is added on the People screen.
- `APP_URL`: the address people will use, such as `https://time.yourdomain.com`.
- `MAIL_FROM`: the mailbox reminders and alerts come from.
- `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`: filled in at step 6.

### 5. Deploy

```bash
npm run deploy
```

This builds the front end into `dist/` and deploys the Worker with the cron trigger. To put it on your own domain, open the Worker in the Cloudflare dashboard, go to Settings > Domains & Routes, and add a custom domain.

### 6. Turn on sign-in with Microsoft 365 (Cloudflare Access)

1. In the Cloudflare dashboard open Zero Trust. Under Settings > Authentication, add a login method of type Microsoft Entra ID. Cloudflare's guide walks through registering the app in Entra and pasting its client ID, secret and tenant ID.
2. Under Access > Applications, add a Self-hosted application for the app's domain (the custom domain, or the `workers.dev` address).
3. Give it one policy: Action Allow, Include "Emails ending in" your company domain. Under Login methods, choose only Microsoft Entra ID.
4. Copy the Application Audience (AUD) tag from the application's Overview tab into `ACCESS_AUD`, and your team domain (for example `pcp4me.cloudflareaccess.com`) into `ACCESS_TEAM_DOMAIN`.
5. Deploy again with `npm run deploy`.

Access decides who counts as a company account. The app's People list decides who gets in and as which role, so a company account that isn't on the list sees a "not set up yet" message.

### 7. Turn on email and the Outlook calendar panel (Microsoft Graph)

One Entra app registration covers both.

1. In the Entra admin center, register an app (for example "Timekeeper"), single tenant, no redirect URI.
2. Under API permissions add Microsoft Graph > Application permissions > **Mail.Send** and **Calendars.ReadBasic**, then press "Grant admin consent". Calendars.ReadBasic reads meeting times and titles but not meeting bodies or attachments.
3. Under Certificates & secrets, create a client secret and copy its Value.
4. Optional hardening: limit the app to your team's mailboxes with an Exchange application access policy (or RBAC for Applications) scoped to a mail-enabled security group.
5. Store the credentials as Worker secrets and set `MAIL_FROM` in `wrangler.toml` to the sending mailbox:

```bash
npx wrangler secret put GRAPH_TENANT_ID
npx wrangler secret put GRAPH_CLIENT_ID
npx wrangler secret put GRAPH_CLIENT_SECRET
```

Until the secrets are set, the app records each email as "skipped" and the calendar panel says Outlook isn't connected, so it's safe to deploy first and add Graph later. The calendar panel reads the mailbox that matches each person's sign-in email.

### 8. Connect QuickBooks Online

1. At developer.intuit.com, create an app with the Accounting scope. Add the redirect URI `APP_URL/api/qbo/callback` (for example `https://time.yourdomain.com/api/qbo/callback`).
2. Store the keys:

```bash
npx wrangler secret put QBO_CLIENT_ID
npx wrangler secret put QBO_CLIENT_SECRET
```

3. Leave `QBO_ENVIRONMENT = "sandbox"` and test against a sandbox company first. Intuit asks you to complete its production questionnaire before it issues production keys; then switch the keys, set `QBO_ENVIRONMENT = "production"` and deploy.
4. In the app, open Admin > Settings and press Connect QuickBooks. Pick the default item for time and the item for rebilled expenses. On Admin > Clients, link each client to its QuickBooks customer. On Admin > Work types you can give a work type its own item.

### 9. Import MinuteDock history

Easiest: in MinuteDock open your profile, then Manage Access Tokens, and create a token. In the app open Admin > Import, paste it, pick the last date to import, and click Import from MinuteDock. It brings across:

- People (new ones arrive inactive; existing people are matched by email)
- Contacts as clients and projects as engagements, keeping MinuteDock's archived status
- Every time entry, as billed. Months before the current one are closed.
- Each person's latest bill rate per client, or per engagement where their rates differ. Rates already entered are left alone.

The token is used for that run only and never saved. Running it again adds only new entries, so it's safe to repeat at the end of the parallel run. Pay rates and fixed monthly fees aren't in MinuteDock: set those on People and Clients. Then assign each MinuteDock task to a work type on the same screen.

The CSV upload on that screen still works if you'd rather export files: Reports > Time entries (CSV), once from the normal view and once from the Archived view.

## Local development

```bash
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run db:seed:local
npm run dev
```

Open http://localhost:5173. Locally, Access is skipped and you act as `DEV_USER_EMAIL`. To try the contractor view, add a contractor on the People screen and send requests with an `X-Dev-User: their@email` header, or change `DEV_USER_EMAIL` and restart.

To try the calendar panel locally without Microsoft 365, set `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID` and `GRAPH_CLIENT_SECRET` to any values in `.dev.vars`, and point `GRAPH_API_BASE` and `GRAPH_LOGIN_BASE` at a stand-in server that answers `/{tenant}/oauth2/v2.0/token` and `/v1.0/users/{email}/calendarView`.

To trigger the scheduled jobs locally, press "Run reminders and alerts now" on Admin > Settings.

## Backups and recovery

D1 keeps 30 days of point-in-time history (`npx wrangler d1 time-travel restore timekeeper-db --timestamp=...`). The Worker also writes a JSON copy of every table to R2 at about 2 AM each night under `backups/`, and keeps 90 days of them.

## Decisions on the open questions

Marc answered the spec's open questions in December 2026. This is how the app reflects them.

| Question | Decision | Where it lives |
|---|---|---|
| Cutover | January 2027 runs in parallel with MinuteDock; cancel once the invoices match | Plan only |
| QuickBooks invoice layout | Same as MinuteDock. Each entry is an "Hours" line described as "4 Nov 2026 — Ashley Graham — ACO — notes", with exact hours as the quantity and the person's bill rate as the price. A retainer is one "On Retainer" line such as "Managed Care Contracting - SOW effective 9/1/2026 - December 2026 - month 4/12", billed a month in advance. Each invoice can carry a customer message | Admin > Settings (items and default message), Admin > People (bill rates), Admin > Clients (fee timing, start and end dates), Month end preview (message per invoice) |
| Rounding limits in client contracts | None. Each client and engagement picks exact, 6 or 15 minutes | Admin > Clients |
| Marc's time as cost | Counts, at $400 an hour | Admin > People (default pay rate) and Admin > Settings |
| Mileage rate | IRS business rate, 72.5 cents a mile for 2026 | Admin > Settings |
| Sending mailbox | timesheets@sevenya.com | `MAIL_FROM` in `wrangler.toml` plus the Graph secrets |
| Reminder emails | Admins choose the time, days, subject and message; each person can have their own time and days or none. Default 4:30 PM Eastern, Monday to Friday | Admin > Settings, Admin > People |
| Who owns it | Sevenya owns the Cloudflare account. Marc (with Claude) fixes it when it breaks | — |

Other defaults worth knowing:

- Company time zone is Eastern. Reminders, the month close and "today" all follow it.
- Bill rate, most specific first: this person on this engagement, this person on this client, then the engagement and work type, the engagement, and the client.
- Pay rate: this person on this engagement, then on this client, then their default pay rate.
- An entry counts as late when it's saved more than 3 days after its work date.
- A timer that runs past 10 hours emails its owner and is flagged at month end.
- Alert recipients default to every admin. Thresholds are 75%, 90% and 100%. The pace alert waits until the 5th of the month.
- Invoices can only be pushed once the month is closed. After closing, admins can still mark entries no-charge, write hours down and tidy notes from the review screen; changing hours, dates or categories needs the month reopened.
- Hourly invoices are dated the last day of the month. An invoice that only carries a retainer billed in advance is dated the day it's pushed.
- MinuteDock's $0 "Out Of Scope Agency Payable" line is left off.
- A new rate applies to entries saved from then on. Admins can tick "re-price unbilled entries" to apply it to the current open month too.

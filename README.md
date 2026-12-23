# Chenxi Compliance

Licence, permit and SHEQ compliance management for a mining group: licences, payments, fines, compliance checks, corrective actions, SHE equipment, incidents, inspections, training, assets and work documents, with an approvals queue, a hash-chained activity trail, monthly reports, CSV import, QR tags and an English/Chinese interface.

Runs on its own: Node.js server, Postgres database, its own user accounts. No Claude account needed.

## Deploy on Render (free)

1. Put this folder in a GitHub repository and push it.
2. On https://render.com: **New → Blueprint**, pick the repository. Render reads `render.yaml` and creates the web service and the free Postgres database, with a random `SESSION_SECRET`.
3. Wait for the first deploy (3–5 minutes). The build also loads the six sites and the sample records.
4. Open the service URL. The first visit shows **Create the first approver**: that is your admin account. The page disappears once it exists.
5. In the app, open **Users** (left menu) to add staff as Approver, Contributor or Viewer.
6. Optional: under **Sites & settings**, set the exchange rate and the app link used on QR tags (your Render URL).

Notes on Render's free tier: the web service sleeps after 15 minutes without visitors and takes about 30 seconds to wake; the free Postgres database expires after 30 days unless upgraded (about US$7/month), and Render emails a warning before that. For a permanent free database, create one at https://neon.tech and set its connection string as `DATABASE_URL` in the service's environment instead.

## Run locally

```
npm install
npm run seed      # loads sites and sample records into data/db.json
npm start         # http://localhost:3000
```

Without `DATABASE_URL` the server keeps everything in `data/db.json` and uploaded files in `data/db-assets/`. That is for trying it out, not for production.

## Environment variables

| Name | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string. Set by `render.yaml`. |
| `SESSION_SECRET` | Signs the login cookie. Set by `render.yaml`. |
| `NODE_ENV` | `production` turns on secure cookies. |
| `APP_URL` | Optional. Pre-fills the app link used on QR tags at seed time. |
| `PORT` | Set by Render. |

## How access works

- **Approver**: changes any register directly, approves or rejects requests, manages sites, settings and users.
- **Contributor**: submits new records and changes for approval; reports incidents and posts work documents immediately; attaches files.
- **Viewer**: read-only.

The server enforces these on every write (`server.js`, `RULES`), so hidden buttons are not the only protection. Passwords are hashed with bcrypt, logins are throttled after 10 failures, sessions expire after 12 hours, and uploads are limited to PDF, images, CSV, text, Word and Excel files up to 20 MB.

## Layout

```
server.js          HTTP server, auth, rules, API, pages (login, setup, users, password)
store.js           Document store: Postgres, or a JSON file for local use
public/index.html  The app (same code as the claude.ai artifact)
public/shim.js     Gives the app its data API on this server
seed/              Sites and sample records; seed.js loads them once
render.yaml        Render blueprint
```

Sample records are marked `sample: true`; an approver removes them in one click under **Sites & settings**.

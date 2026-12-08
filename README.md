# SustainX Backend

TypeScript Express API for the SustainX frontend.

## Run

```bash
npm install
npm run dev
```

On Windows PowerShell, use `npm.cmd` in these commands if the local script execution policy blocks `npm.ps1`.

Start the API, public frontend, and admin console in separate terminals:

```powershell
cd backend; npm.cmd run dev
cd frontend; npm.cmd run dev
cd admin; npm.cmd run dev
```

The public and admin frontend runs on port 3000. Admin routes are available under `/admin`; seed records are written to the configured MongoDB when you explicitly run `npm.cmd run seed` from `backend`.

Set `DATABASE_URL` in `backend/.env` to your MongoDB connection string first. The API connects to MongoDB at startup and runs on `http://localhost:5000` by default.

The HTTP server binds immediately and reports database readiness through `GET /api/health`. While MongoDB initialization is pending or unavailable, database-backed API routes return HTTP 503 and the server retries initialization. If readiness stays unavailable, check the backend process logs for `SustainX database initialization failed`. Verify that `DATABASE_URL` is set in the backend process and that its runtime can reach the MongoDB host. For Atlas, check the project's Network Access list for the runtime's public egress IP and make sure its firewall, VPN, or network allows outbound TCP on port 27017. After correcting the connection issue, verify `GET /api/health`; the API retries initialization every 10 seconds. For Atlas, see [connection troubleshooting](https://www.mongodb.com/docs/atlas/troubleshoot-connection/) and [driver connection requirements](https://www.mongodb.com/docs/atlas/driver-connection/).

Authentication is configured in the same file. Set a private `DEMO_ACCOUNT_PASSWORD` with at least 12 characters before seeding. The demo seed refuses to run in production, refuses to overwrite records that are not already marked as demo data, and requires `ALLOW_REMOTE_DEMO_SEED=true` for a non-local MongoDB URL. Only set that flag after explicitly confirming the target database. Never use demo accounts in production.

New public registrations create active student accounts immediately; the current registration flow does not require email verification. The verification and password recovery endpoints remain for older accounts and recovery workflows. In production, configure either `AUTH_EMAIL_API_KEY` and `AUTH_EMAIL_FROM` for Resend or `SMTP_USER` and `SMTP_PASS` for SMTP, and set `JWT_SECRET` to a random value of at least 32 characters. The frontend origin for recovery links is `CLIENT_URL`.

Passwords are hashed with bcrypt. Browser sessions use two-hour HttpOnly cookies; production cookies are Secure and use SameSite=None for the separately hosted app origins. State-changing cookie requests must come from `CLIENT_URL` or `ADMIN_URL`. The API still accepts bearer tokens for non-browser clients. Logout revokes the current session, password resets revoke all sessions, and protected requests load the user's current role and status from MongoDB. Admin sign-in requires the email, password, and backend-configured admin access key. Login and recovery throttles use MongoDB-backed counters. Chat message throttling remains process-local, so use shared chat rate limits and Socket.IO infrastructure before scaling to multiple API instances.

For development demos, set `DEMO_ACCOUNT_PASSWORD` and run `npm run seed`. If `DATABASE_URL` points to a remote cluster, also set `ALLOW_REMOTE_DEMO_SEED=true` only after confirming that the selected database is the intended target. The idempotent seed ensures all 17 SDGs exist and creates linked demo users, projects, memberships, milestones, evidence, challenges, participation, community reports and activities, simulated EcoGuard records, official group conversations, notifications, points and badges:

- `student@sustainx.local` (student)
- `student.peer@sustainx.local` (student teammate)
- `community@sustainx.local` (community)
- `admin@sustainx.local` (administrator)

The API inserts any missing official SDG records at startup without overwriting administrator edits. To backfill an existing incomplete SDG catalog without adding sample users or activities, run the SDG-only idempotent command:

```bash
npm run seed:sdgs
```

Demo records are marked as simulated and excluded from verified impact totals. Sample evidence and points are clearly labeled as demo records; live points are awarded only through the existing review workflow. Environmental readings and observations are illustrative samples, not live sensor data. Demo homepage content is hidden in production until an administrator saves or publishes real content. Run `npm.cmd run verify:local-demo` to verify the local replica set, seed idempotence, role-based API visibility, and the Smart Water approval-to-publication workflow.

## Routes

### Versioned API

The public frontend and admin console use `http://localhost:5000/api/v1`. Existing `/api/*` routes remain available for compatibility. Versioned JSON responses use `{ "success": true, "data": ... }`; collection responses also include `meta` with `page`, `limit`, `total`, and `totalPages`. Use `page` and `limit` query parameters (`limit` is 1–100). Errors use `{ "success": false, "error": "...", "details"?: ... }`.

- Authentication: `/auth/register`, `/auth/login`, `/auth/me`, `/auth/logout`
- Home: `/home/stats`, `/home/recent-activities`
- SDGs: `/sdgs`, `/sdgs/:id`, `/sdgs/:id/progress`
- Challenges: `/challenges`, `/challenges/:id`, `/challenges/:id/join`
- Submissions: `/submissions`, `/submissions/:id`
- Projects: `/projects`, `/projects/:id`, `/projects/:id/members`
- Community reports: `/community/reports`, `/community/reports/:id`
- EcoGuard: `/ecoguard/activities`, `/ecoguard/activities/summary`, `/ecoguard/submissions`
- Dashboards: `/dashboard/student`, `/dashboard/community`, `/dashboard/admin`
- Chat: `/chat/conversations`, `/chat/messages` (history by `conversationId`; POST to send)
- Notifications: `/notifications`, `/notifications/read`
- Certificates: `/certificates`, `/certificates/:id`
- Analytics: `/analytics/impact`, `/analytics/sdgs`

Collection routes accept pagination and relevant filters such as `status`, `sdgId`, `category`, `location`, `search`, and EcoGuard `type`. Role-specific dashboard routes require a signed-in account with the matching backend role. Do not send a role from the client as authorization.

- `GET /api/health`
- `POST /api/auth/register` with `{ "name": "...", "email": "...", "password": "..." }`
- `POST /api/auth/login` with `{ "email": "...", "password": "...", "portal": "STUDENT|COMMUNITY|ADMIN", "accessKey": "..." }`; `accessKey` is required only for Admin.
- `POST /api/auth/verify-email`, `/api/auth/resend-verification`
- `POST /api/auth/forgot-password` sends a 6-digit reset code; `POST /api/auth/reset-password` accepts `{ "email": "...", "code": "123456", "password": "..." }`
- `POST /api/auth/logout` and `GET /api/auth/me` (signed in)
- Activity verification creates a pending certificate request; administrators review it at `/api/admin/certificates`.
- `GET /api/site/pages` returns public page visibility; administrators manage it through `GET /api/admin/site-pages` and `PATCH /api/admin/site-pages/:pageId` with `{ "visible": true }`
- `GET /api/sdgs`
- `GET /api/sdgs/:id`
- `PATCH /api/sdgs/:id` (administrator)
- `GET /api/summary`
- `GET /api/dashboard/me` (signed in)
- `GET /api/challenges`, `POST /api/challenges/:id/join`
- `GET /api/projects`, `POST /api/projects`, `POST /api/projects/:id/join`
- `GET /api/reports`, `POST /api/reports`, `PATCH /api/reports/:id/status` (administrator)
- `GET /api/activities/mine`, `POST /api/activities`
- `GET /api/admin/overview`, `/api/admin/activities`, `/api/admin/users` (administrator)
- `POST /api/admin/users`, `PATCH /api/admin/users/:id` (administrator; create, role changes and account suspension/reactivation)
- `PATCH /api/admin/activities/:id/review`, `POST /api/admin/users` (administrator)
- `GET /api/certificates/mine`, `GET /api/certificates/verify/:id`

## Initial administrator setup

Public registration only creates Student or Public / Community accounts. Create the first administrator through the backend bootstrap script:

1. In `backend/.env`, set a strong `ADMIN_ACCESS_KEY` and the `BOOTSTRAP_ADMIN_NAME`, `BOOTSTRAP_ADMIN_EMAIL`, and `BOOTSTRAP_ADMIN_PASSWORD` values. Phone and department are optional. Keep these values in the backend environment; do not put the access key in a `NEXT_PUBLIC_*` variable or commit `.env`.
2. From the `backend` directory, run `npm run bootstrap:admin -- --confirm-initial-admin` once. The script requires a MongoDB deployment that supports transactions and refuses to run after an administrator exists.
3. Open the Admin app's `/login` page and enter that account's email, password, and `ADMIN_ACCESS_KEY`. A successful sign-in opens `/dashboard`.
4. Use **User Management → Create Admin** for additional admin accounts. This endpoint requires an authenticated admin session; the public registration route cannot create admin accounts. Admin passwords are hashed before storage.
- `GET|PATCH /api/users/me` (signed in; profile name/avatar)
- `GET /api/points/mine`, `GET /api/badges`, `GET /api/badges/mine`
- `GET|PATCH /api/admin/rewards`, `GET /api/admin/points/transactions` (administrator)

## Database verification scripts

The Python utilities use the same `DATABASE_URL` and optional `MONGODB_DATABASE` as the API. They read actual stored records and never add sample data. Install Python 3.11+ and run from `backend/`:

```powershell
py -m pip install -r scripts/requirements.txt
py scripts/verify_database.py
py scripts/validate_data.py
py scripts/generate_database_report.py
```

`verify_database.py` checks connectivity, required collections, record counts, field types, required values, duplicates, enums and references. `generate_database_report.py` writes `database-verification-report.md`; pass `--output` to choose a different path. The verifier is read-only. Python and a reachable MongoDB are required.

### Community chat

The community chat is a Socket.IO feature served by the same API process. Authenticated users can open the global community room, direct and group conversations, and project or challenge discussions. Project and challenge membership is checked against the current record on each history read, room join, read receipt, and send.

- `GET /api/chat/conversations` (signed in)
- `POST /api/chat/direct`, `POST /api/chat/groups`
- `POST /api/chat/community/open`, `POST /api/chat/projects/:projectId/open`, `POST /api/chat/challenges/:challengeId/open`
- `GET /api/chat/conversations/:id/messages` with `limit` and `cursor` pagination; `GET .../messages/search?q=...`
- `POST /api/chat/conversations/:id/read`
- `GET /api/chat/users?q=...`, `GET /api/chat/blocks`, `POST|DELETE /api/chat/users/:userId/block`
- `POST /api/chat/messages/:messageId/report`, `GET /api/chat/notifications/unread-count`
- `GET /api/chat/admin/reports`, `PATCH /api/chat/admin/reports/:reportId` (administrator)

The Socket.IO handshake uses the same HttpOnly session cookie as the REST API, with bearer-token support for non-browser clients. Browser socket origins are checked against the configured app origins. A connection gets a user room after token and account validation; it can enter a conversation room only after membership checks. Sending requires current membership and a joined room, and is limited to 30 messages per user per minute per API process. Message history is paginated and membership is rechecked before each read or send. Notifications are stored with each message and marked read with the conversation.

MongoDB stores `Conversation`, `ConversationMember`, `Message`, `Notification`, `UserBlock`, and `MessageReport` records with indexes created at API startup. General evidence and cover images can be uploaded through authenticated `POST /api/media` (JPEG, PNG, WebP, or GIF, up to 5 MB). Cloudinary is the primary store; if it is unconfigured or unavailable, uploads fall back to MongoDB GridFS and are served from the API media URL. Chat attachments use the separate authenticated `POST /api/chat/attachments` flow and require Cloudinary credentials (`CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET`) in the ignored `backend/.env` file; keep the API secret server-side. Administrators can dismiss reports or remove a reported message from future history and search results.

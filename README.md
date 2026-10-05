# My Turn backend

Express 5 + MongoDB/Mongoose API for memberships and offline doctor appointments. Plain JavaScript with ES modules, JWT access tokens, rotating refresh tokens, bcrypt password hashing, Razorpay payments, and optional OpenAI assistance.

## Run locally

Requires Node.js 22+ and a MongoDB replica set (Atlas works). Transactions protect bookings, schedules, and payment activation; standalone MongoDB is intentionally rejected at startup.

```sh
npm ci
cp .env.example .env
# Edit .env: set a random JWT_SECRET and a strong ADMIN_PASSWORD.
# Generate a JWT secret: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
docker compose up -d --wait
npm run seed
npm run dev
```

API: `http://localhost:4000/api/v1`. Liveness: `/health`. Database readiness: `/ready`.

The Compose file is for local development only and binds MongoDB to loopback. The API runs on your host. For production, use an authenticated replica set/Atlas, TLS, appropriate database network rules, and your own secret manager. Set `TRUST_PROXY` to the actual number of trusted reverse-proxy hops. CORS currently allows every origin (`src/app.js`; `CORS_ORIGINS` is not read), which is safe because auth uses Bearer tokens, not cookies.

Seed creates the admin only when both admin environment variables are supplied, installs indexes, and adds roles, three specialties, and these editable example plans:

- Monthly: ₹49, one calendar month.
- Quarterly: ₹139, three calendar months.
- Annual: ₹499, twelve calendar months.

Only the monthly price was specified; quarterly and annual prices are editable defaults. Existing records and admin passwords are preserved on repeated seeds. Remove `ADMIN_PASSWORD` from the runtime environment after bootstrapping. There is no public admin registration.

## Implemented flows

- Smart queue (round 1 of the prototype rebuild): mobile number + SMS OTP sign-in (`SMS_PROVIDER` console or MSG91), businesses (`/businesses`: setup, hours, public `BUS…` codes, discovery with open-now), queue tokens (`/businesses/:id/tokens`, `/tokens`: per-day numbering, live position and wait, Call Next, skip, no-show, pause, walk-ins, broadcast, appointment confirm/reject/reschedule, customers, analytics) and turn-alert notifications. Booking is free unless `REQUIRE_SUBSCRIPTION=true`.
- Email/password registration with optional referral code, login, refresh rotation, and logout from all sessions.
- Profile with name, photo URL, address, age, sex, height, weight, and optional map coordinates. Membership purchase and booking require a completed profile.
- Booking eligibility endpoint returns profile requirements, active membership, and a subscription prompt/plans for the app.
- Server-priced Razorpay orders, user-assigned or public coupons, checkout signature verification, signed raw-body webhooks, and captured-payment verification.
- Subscription records with user, plan, calendar duration, start/end dates, coupon, amount, payment ID/method, and timestamps. Early renewal starts after existing paid coverage.
- Doctor registration, private certificate references, administrator review, approved-only discovery and operations.
- Distance-sorted specialty/name searches against real registered providers using a MongoDB `2dsphere` index.
- Provider-owned scheduling, overlap protection, clinic-scoped receptionist permissions, slot and appointment cancellation.
- Five specialty-specific intake questions; optional AI generation with template fallback. Stored questionnaires are tied to a user/provider and expire after an hour. Answers are snapshotted in appointments.
- Transactional booking and payment activation, unique indexes, and request idempotency.
- In-app notifications, paginated user/doctor lists, custom roles/permissions, offers, catalog management, date-filtered aggregate reports, and admin audit records.

See [API reference](docs/API.md) for request bodies and frontend integration.

## Organization

```text
src/
  app.js                 Express assembly; injectable external adapters
  server.js              Startup and graceful shutdown
  config/                Environment validation and database transactions
  common/                HTTP helpers, pagination, errors, logger
  middleware/            Authentication, permission/profile guards, error handling
  models/                MongoDB schemas and indexes
  modules/
    auth/ users/ providers/ businesses/ queue/ appointments/
    billing/ ai/ admin/ notifications/
      *.routes.js        Input validation and access policy
      *.controller.js    HTTP-to-service mapping
      *.service.js       Business rules and database operations
scripts/                 Seed and syntax validation
tests/                   Integration tests with a real temporary replica set
```

Business rules live in services. Controllers use a shared response wrapper. Validation, access checks, pagination, errors, and transaction handling are reused. Catalog management shares generic CRUD only where behavior is identical. Provider types and specialties are data; future salons/lawyers can share discovery, schedules, memberships, staff, and appointments while adding their own onboarding and intake validators.

## Payments

Set the three Razorpay environment variables. Create an order with a UUID idempotency key, pass the returned `gatewayOrderId`, amount, currency, and public `keyId` to Razorpay Checkout. Post the payment ID/signature and **local order ID** to `/billing/verify`.

Configure `https://api.myturnindia.com/api/v1/billing/webhook` for `payment.captured`, `payment.failed`, `order.paid`, `refund.processed` and `payment.refunded` (optionally `payment.authorized`), with its own webhook secret (`RAZORPAY_WEBHOOK_SECRET`; `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` during a rotation). Events are stored and acknowledged at once, then processed; failures are retried by `npm run worker:notifications` (see `docs/API.md` §4.1). Enable capture in your Razorpay account. Verification fetches payment details and requires captured status, correct order, amount, and currency. Webhook and client verification share one atomic activation service. Duplicate deliveries cannot issue additional membership periods.

This uses one-time purchases with manual renewal, not automatic recurring debit. UPI or another method is recorded from the gateway, not trusted from the client. Prices are integer paise; coupons have a ₹1 minimum payable amount. Coupon eligibility is checked when the order is created; that order's price remains valid if the coupon later expires. Coupons are reusable and have no redemption quota in this version.

If gateway order creation times out after the remote order was created, the local attempt is marked failed. It must be reconciled with Razorpay using its `receipt` (the local order ID) before retrying a real payment. No remote order ID is returned before it is saved locally. Add a durable reconciliation worker as part of production payment operations. A full refund (made in the Razorpay Dashboard) revokes the membership through the webhook. Issuing refunds from the app, disputes, auto-renewal, settlement accounting, taxes, and invoicing are not implemented.

## AI and location

Set `OPENAI_API_KEY` and a structured-output-capable `OPENAI_MODEL` to enable AI. The default is `gpt-4.1-mini`; configure a model available to your account. AI is optional and called only with `useAI: true`.

The search helper maps a query to an existing specialty; use the result with the provider search endpoint and device/map coordinates. It does not invent doctors or calculate distances. GPS/geocoding is supplied by the client. Search queries are sent to OpenAI only when the client opts in. Intake generation sends the specialty label; patient profile, problem descriptions, and answers are not sent. Requests use `store: false`. AI-generated questions are not a diagnosis, triage system, or treatment recommendation; arrange clinical review of the intake content before patient use.

Implementation references: [OpenAI structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs), [Razorpay Checkout integration](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/), and [Razorpay webhook validation](https://razorpay.com/docs/webhooks/validate-test/).

## Access and data handling

Public registration always creates a `user`. Provider approval grants the doctor/provider label; provider operations also check live approval and ownership or clinic-specific staff permission. Custom role permissions are read from the database on every request. Creating a permission adds a catalog key; future endpoints must explicitly enforce it with `permit(key)`. Admin roles cannot be edited through the API, and admins cannot change their own roles.

Passwords are hashed with bcrypt, not encrypted or decryptable. Refresh tokens are stored as SHA-256 hashes. Logout invalidates access tokens through a session version and removes refresh sessions. Store mobile refresh tokens in secure platform storage; a browser frontend should use a secure backend-for-frontend/cookie strategy rather than persisting them in localStorage.

Doctors and authorized staff can access only their clinic's appointments. Other patients cannot view appointment details. Admin reports contain aggregates, not patient answers. Certificate URLs/registration numbers are excluded from public provider responses. Request logs omit bodies, authorization, cookies, and query strings.

Photos and certificates currently accept HTTPS asset URLs: **binary upload, private object storage, signed download URLs, file validation/scanning, and retention policies must be integrated before accepting real documents**. Do not use publicly accessible URLs for certificates. Notifications are durable in-app records with unread/read-all APIs and optional Firebase push delivery through a separate worker. SMS, email, and scheduled reminders remain extension points.

## Validation and deployment

```sh
npm run check
npm test
```

Tests start a temporary MongoDB replica set using `mongodb-memory-server` (first run downloads MongoDB), with mocked Razorpay/OpenAI adapters. They exercise real HTTP routes, transactions, authorization, subscription gating, duplicate payments, concurrent purchases/bookings/schedules, cancellation, receptionists, referrals, coupons, and refresh rotation. They do not make paid API calls.

Run `npm run seed` once per deployment to provision indexes before traffic, including production where automatic index creation is disabled. Production runtime defaults to port 4000. A Dockerfile and GitHub Actions test workflow are included. The built-in rate limiter is per process; use a shared store or edge limiter when running multiple replicas. Add monitoring, backup/restore validation, email verification, payment reconciliation/refund handling, and deployment-specific privacy controls before launch.

Business documents are stored in a private S3 bucket (`UPLOAD_DRIVER=s3`, `AWS_REGION`, `AWS_S3_BUCKET`, optional `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_S3_PREFIX`); clients upload and view through 5-minute presigned URLs, so the bucket needs CORS for `PUT` with `Content-Type` from the web origin. Without AWS settings, development and tests use the `local` driver (files in `./uploads`, git-ignored; refused in production). Travel time uses the Google Distance Matrix API with `GOOGLE_MAPS_SERVER_KEY` (server key restricted to that API) and falls back to an estimate. See `docs/API.md` sections 2.2–2.3 and 3.

Offline appointments are enabled. The data model reserves `online`, but API validation rejects it until a teleconsultation module is implemented. Clinic cancellation closes a slot; patient cancellation reopens it. Completed/no-show appointments must have ended. Suspending a doctor stops discovery and new operations but preserves existing appointments; an operational reassignment/cancellation workflow is needed for those appointments. This is an extensible modular backend, not a promise that future features require no code changes.


## AI help, Firebase push, and multiple admins

AI support chat is available at `/api/v1/ai/chats`, including before profile completion. It stores per-user conversation history, supports deletion and request retries, and uses the configured OpenAI model. The UI must obtain consent before creating a chat; recent chat text is sent to OpenAI. It offers help without access to account data or tools that perform bookings/payments.

Firebase push is available through authenticated device registration and the durable notification worker. Set `GOOGLE_APPLICATION_CREDENTIALS` to a service-account JSON file outside the repository, integrate Firebase on your client, then start `npm run worker:notifications` alongside the API. Run `npm run seed` to create the new indexes. The inbox works without Firebase. Delivery retries are bounded and clients should deduplicate using the notification ID.

To add an admin, first register their account, then have an existing admin call `POST /api/v1/admin/admins` with `{ "userId": "..." }`. Each administrator has separate credentials. Full-admin role changes require another full administrator, and concurrent demotions cannot remove every admin. Custom roles support staff with limited administrative permissions.

See API reference sections 8–10 for endpoints, frontend setup, privacy behavior, and delivery guarantees. Tests use mocked OpenAI/FCM adapters; real credentials and devices are needed for live integration testing.

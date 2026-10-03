# API reference

Base URL: `http://localhost:4000/api/v1`. Send JSON and `Authorization: Bearer <accessToken>` unless marked public. Dates are ISO 8601 timestamps with `Z` or an explicit offset. Monetary values are integer paise. IDs are MongoDB ObjectId strings. Coordinates are always `[longitude, latitude]`.

Success: `{ "success": true, "data": ... }`. Failure: `{ "success": false, "error": { "code": "...", "message": "...", "details": [], "requestId": "..." } }`. Paginated endpoints accept `page=1&limit=20` (maximum 100), returning `{items,total,page,limit}`. Validation errors are 422, missing authentication 401, forbidden access 403, missing resource 404, and conflicts 409. Rate limiting returns 429.

## 1. Authentication and profile

**POST `/auth/register` — public, 201**

```json
{"email":"patient@example.com","password":"A-strong-password","name":"Asha","referralCode":"OPTIONAL_EXISTING_CODE"}
```

Omit `referralCode` when absent. Returns `{ user, accessToken, refreshToken, expiresIn }`. Public signup never accepts roles or permissions. Passwords are limited to 72 UTF-8 bytes because bcrypt truncates beyond that limit.

**POST `/auth/login` — public**: `{ "email": "patient@example.com", "password": "A-strong-password" }`. Returns the same session shape.

**POST `/auth/refresh` — public**: `{ "refreshToken": "..." }`. Atomically replaces the token; persist the newly returned refresh token. Each refresh token is single-use and expires after 30 days.

**POST `/auth/logout`**: invalidates all account sessions, including outstanding access tokens.

**GET `/users/me`**: returns own account and referral code.

**PUT `/users/me/profile`**: submit the full profile to mark it complete.

```json
{
  "name":"Asha",
  "photoUrl":"https://assets.example.com/profile.jpg",
  "address":{"line1":"12 Clinic Road","city":"Delhi","state":"Delhi","postalCode":"110001","country":"India"},
  "age":28,"sex":"female","heightCm":165,"weightKg":60,
  "location":{"type":"Point","coordinates":[77.21,28.61]}
}
```

`location` is optional. `sex`: `male`, `female`, `other`, `prefer_not_to_say`. Asset upload/storage happens separately.

**GET `/users/me/booking-eligibility`**: returns `{ profileCompleted, canBook, subscription, prompt, plans }`. Use `prompt` and `plans` for the membership banner/modal before booking. Discovery requires profile completion; booking additionally requires a currently active subscription. Membership needs to be active when booking, not necessarily at the future appointment time.

## 2. Membership checkout

**GET `/billing/plans` — public**: active plans.

**POST `/billing/orders` — 201, completed profile required**

```json
{"planKey":"monthly","couponCode":"OPTIONAL_CODE","idempotencyKey":"c2ce048b-f78b-40ab-bb20-ef9ed8416e8e"}
```

Omit `couponCode` when absent. Returns `{order,keyId}`. Prices and coupon eligibility are calculated on the server. The client must use `order.gatewayOrderId`, `order.amountPaise`, and `order.currency` for Razorpay Checkout. Keep `order._id` for verification. Reuse the same UUID when retrying the same request; a different payload with that UUID is rejected.

**POST `/billing/verify`**

```json
{"orderId":"LOCAL_ORDER_OBJECT_ID","razorpay_payment_id":"pay_...","razorpay_signature":"64_CHARACTER_HEX_SIGNATURE"}
```

Returns the subscription after verifying the signature, fetching the payment, and checking captured status/amount/currency/order. An authorized-but-not-captured payment returns 409; activation can subsequently occur through the capture webhook.

**POST `/billing/webhook` — Razorpay only**: raw signed JSON body, header `x-razorpay-signature`. Subscribed events: `payment.captured` and `order.paid`. Signature secret is distinct from the API key secret. Other event types and orders belonging to another application are acknowledged without changes. Payment-order state and unique subscription indexes provide duplicate-delivery protection.

**GET `/billing/orders`**, **GET `/billing/subscriptions`**: paginated own records. Subscription `status=active` alone does not mean coverage is current: check `startAt <= now < endAt`, or use the booking eligibility endpoint. Future renewals are stored as consecutive periods.

## 3. Provider onboarding and discovery

Provider types (seeded by `npm run seed`; `key` is stable, `label` is what users see):

| key | label | sortOrder |
|---|---|---|
| `doctor` | Clinic | 1 |
| `barber` | Barber | 2 |
| `salon` | Salon | 3 |
| `mobile_service` | Mobile Service | 4 |
| `lab` | Lab | 5 |

Seeded specialties for the non-doctor types (each has exactly five intake questions): barber `haircut`, `beard_grooming`, `hair_colour`; salon `hair_styling`, `skin_care`, `nail_care`; mobile_service `phone_repair`, `laptop_repair`, `appliance_repair`; lab `blood_test`, `imaging`, `health_checkup`. Doctor specialties are unchanged.

**GET `/providers/catalog`**: active provider types, ordered by `sortOrder` (then `label`), and active specialties, ordered by `providerType` then `label`. Template questions are never returned. Exact shape:

```json
{
  "success": true,
  "data": {
    "types": [
      {"_id":"6a…","key":"doctor","label":"Clinic","sortOrder":1},
      {"_id":"6a…","key":"barber","label":"Barber","sortOrder":2},
      {"_id":"6a…","key":"salon","label":"Salon","sortOrder":3},
      {"_id":"6a…","key":"mobile_service","label":"Mobile Service","sortOrder":4},
      {"_id":"6a…","key":"lab","label":"Lab","sortOrder":5}
    ],
    "specialties": [
      {"_id":"6a…","key":"beard_grooming","label":"Beard grooming","providerType":"barber"},
      {"_id":"6a…","key":"hair_colour","label":"Hair colour","providerType":"barber"},
      {"_id":"6a…","key":"haircut","label":"Haircut","providerType":"barber"},
      {"_id":"6a…","key":"cardiology","label":"Cardiology","providerType":"doctor"}
    ]
  }
}
```

Types contain only `_id, key, label, sortOrder`; specialties only `_id, key, label, providerType` (the `active`, `createdAt`, `updatedAt` and `__v` fields are no longer returned). Group specialties by `providerType` on the client. Use the type `key` for API filters and the `label` for display.

**POST `/providers/apply` — 201**

```json
{
  "type":"doctor","name":"Dr Rao",
  "address":{"line1":"10 Clinic Road","city":"Delhi","state":"Delhi","postalCode":"110001","country":"India"},
  "location":{"type":"Point","coordinates":[77.21,28.61]},
  "clinicPhotoUrls":["https://assets.example.com/clinic.jpg"],
  "certificateUrls":["https://private-assets.example.com/certificate.pdf"],
  "registrationNumber":"MED-12345","specialties":["cardiology"],
  "bio":"Cardiology clinic","experienceYears":10,
  "consultationFeePaise":50000,"timezone":"Asia/Kolkata"
}
```

`type` defaults to `doctor` and must be the `key` of an **active** provider type, otherwise `422 INVALID_TYPE`. Creates one pending provider per account. Specialty keys must be active specialties of that provider type (`422 INVALID_SPECIALTY`). Certificates and registration numbers are visible to the owner and authorized reviewers, not directory users. Review details are stored on the provider document itself.

**GET `/providers/mine`**: `{owned,staffMemberships}`. Use this for approval status and clinic selection.

**GET `/providers?longitude=77.21&latitude=28.61&radiusKm=25&page=1&limit=20`**: approved results nearest first (ties by `_id`) with `distanceMeters`. Both coordinates are required; completed profile required.

- `type` is **optional**. Omitted: every **active** provider type (a mixed "Nearby You" list). Given: only that type (for example `type=barber`). *Before this change an omitted `type` meant `doctor`; send `type=doctor` to keep a doctors-only list.*
- `specialty` (a specialty key) and `name` (case-insensitive substring) are optional filters, unchanged.
- `radiusKm` defaults to 25 (maximum 200); `limit` maximum 100 (map views request up to 100 pins this way).

Each item is the **public provider shape**, used everywhere a provider is shown to patients (search items, provider detail and appointment `providerDetails`):

| field | type | notes |
|---|---|---|
| `_id`, `owner` | string | ObjectIds |
| `type` | string | provider type key, e.g. `doctor` |
| `typeLabel` | string | label of that type, e.g. `Clinic` (falls back to the key if the type document is missing) |
| `name`, `bio` | string | `bio` may be absent |
| `address` | object | `{line1, city, state, postalCode, country}` |
| `location` | object | `{type:'Point', coordinates:[longitude, latitude]}` |
| `clinicPhotoUrls` | string[] | may be empty |
| `specialties` | string[] | specialty keys |
| `experienceYears`, `consultationFeePaise` | number | fee in paise |
| `timezone` | string | IANA, e.g. `Asia/Kolkata` |
| `nextSlotAt` | string \| null | ISO time of the earliest **future `available`** slot, or `null` when there is none. Booked and cancelled slots never count. Always present. |
| `distanceMeters` | number | only when the request sent coordinates |

Field order in the JSON is not guaranteed. Example search response:

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "_id": "6ac0f70ba8423a1c4baa9b70",
        "owner": "6ac0f70ba8423a1c4baa9b6f",
        "type": "mobile_service",
        "typeLabel": "Mobile Service",
        "name": "QuickFix Mobile Care",
        "address": {"line1":"3 Tech Park Road","city":"Bengaluru","state":"Karnataka","postalCode":"560037","country":"India"},
        "location": {"type":"Point","coordinates":[77.651465,12.917508]},
        "clinicPhotoUrls": [],
        "specialties": ["phone_repair"],
        "bio": "Screen, battery and charging-port repairs for most phones.",
        "experienceYears": 7,
        "consultationFeePaise": 30000,
        "timezone": "Asia/Kolkata",
        "nextSlotAt": "2026-10-03T13:00:00.000Z",
        "distanceMeters": 583.1354396158341
      }
    ],
    "total": 25,
    "page": 1,
    "limit": 20
  }
}
```

**GET `/providers/:providerId`**: the public provider shape of an approved provider (including `typeLabel` and `nextSlotAt`), authentication required; 404 otherwise. Optional `longitude` and `latitude` (send both or neither) add `distanceMeters` from that point.

**POST `/ai/search`**

```json
{"query":"heart specialist","type":"doctor","useAI":true}
```

`type` is optional: omitted, the query is matched against the specialties of every active provider type (for example `"Haircut"` returns `haircut`). Returns an existing specialty key or `null`; pass that key into provider search. Exact key/label matches work without AI. If mapping is unavailable/ambiguous, show the returned catalog for manual choice. Search text reaches the AI provider only when `useAI` is true.

## 4. Schedules and receptionists

**POST `/providers/:providerId/slots` — 201**

```json
{"slots":[{"startAt":"2027-01-10T10:00:00+05:30","endAt":"2027-01-10T10:30:00+05:30"}]}
```

Owner or assigned staff with `slots.manage`. Up to 100 slots per request; all-or-nothing transaction. Slots must be in the future, positive, at most eight hours long, and non-overlapping. Times are stored in UTC; provider timezone is available for client rendering. There is no automatic recurring schedule generator.

**GET `/providers/:providerId/slots?from=2027-01-10T00:00:00Z&to=2027-01-11T00:00:00Z`**: future available slots, ordered by time. Range maximum 31 days, upper bound exclusive, result cap 1000. Narrow the range when needed.

**PUT `/providers/:providerId/slots/:slotId`**: `{startAt,endAt}`. Only future unbooked slots can be moved. Booked slots require cancellation/rebooking.

**POST `/providers/:providerId/slots/:slotId/cancel`**: `{ "reason": "Clinic unavailable" }`. If booked, also requires `appointments.cancel`; atomically cancels the patient appointment and creates a notification. Cancelled slot start times remain reserved by the unique index; create a different time instead of recreating the same slot.

**PUT `/providers/:providerId/staff`**: owner only.

```json
{"userId":"REGISTERED_RECEPTIONIST_USER_ID","permissions":["slots.manage","appointments.read","appointments.cancel"]}
```

Available scoped permissions: `slots.manage`, `appointments.read`, `appointments.cancel`, `appointments.complete`. An empty array revokes all access. Receptionists register as ordinary users first; they receive access only to the assigned clinic. There is no separate receptionist global role.

## 5. Intake and booking

**POST `/ai/questionnaires` — 201**

```json
{"providerId":"PROVIDER_ID","specialty":"cardiology","useAI":true}
```

Works for every provider type: the questions come from the chosen specialty (for example `haircut` for a barber). With `useAI`, doctors get a medical intake prompt and other types a service-intake prompt; only the specialty label and type key reach the AI. Returns `_id`, exactly five `questions`, `source` (`template` or `ai`), and `expiresAt`. Default `useAI` is false. Questions expire after one hour, are owned by the requester, and must match the booked provider. AI errors or missing configuration fall back to the specialty template.

**POST `/appointments` — 201**

```json
{
  "slotId":"SLOT_ID","questionnaireId":"QUESTIONNAIRE_ID",
  "problem":"Reason for this visit",
  "answers":["Answer 1","Answer 2","Answer 3","Answer 4","Answer 5"],
  "idempotencyKey":"799ceded-bf2f-42af-917c-5268f37d36ea","mode":"offline"
}
```

Answers correspond to question order. The server snapshots the questions/answers and slot times, checks membership/approval/availability, and claims the slot atomically. A losing concurrent booking receives 409. The same UUID with the same inputs returns the original appointment. `online` is reserved for a future implementation and currently rejected.

**GET `/appointments`**: own appointments, paginated, optional `status` (`booked`, `cancelled`, `completed`, `no_show`). To list a clinic's appointments use `providerId=...`, requiring owner or `appointments.read`. Lists omit problem/answers; details require a separate authorized request. Every item keeps `provider` as an id and adds `providerDetails` (the public provider shape above, including `typeLabel` and `nextSlotAt`, or `null` if the provider no longer exists); it is returned even after the provider is suspended so patients can still find the clinic. Optional `longitude` and `latitude` (both or neither) add `providerDetails.distanceMeters`.

**GET `/appointments/:appointmentId`**: patient, provider owner, or clinic staff with `appointments.read`. Includes `providerDetails` as in the list; optional `longitude` and `latitude` add `providerDetails.distanceMeters`.

**POST `/appointments/:appointmentId/cancel`**: `{ "reason": "Unable to attend" }`. Only future booked appointments. Patient cancellation reopens the slot; clinic cancellation closes it. Repeated cancellations return the existing cancelled record.

**PATCH `/appointments/:appointmentId/status`**: `{ "status": "completed" }` or `no_show`. Requires provider owner or `appointments.complete`, and appointment end time must be in the past.

## 6. Admin

Seeded admin has `users.read`, `roles.manage`, `providers.review`, `offers.manage`, `catalog.manage`, `reports.read`. All mutations below write audit records transactionally.

- **GET `/admin/users`** — paginated users; `users.read`.
- **GET `/admin/providers?status=pending`** — private onboarding details; `providers.review`.
- **PATCH `/admin/providers/:providerId/review`** — `{ "status":"approved", "reason":"Credentials verified" }`; `providers.review`. Allowed transitions: pending → approved/rejected; rejected → approved; approved → suspended; suspended → approved/rejected. Suspension preserves existing appointments but blocks new discovery/operations.
- **GET/POST `/admin/permissions`** — create `{ "key":"custom.read", "description":"Read a future module" }`; `roles.manage`.
- **GET `/admin/roles`** — `roles.manage`.
- **PUT `/admin/roles/:key/permissions`** — `{ "permissions":["reports.read"] }`; creates/updates custom role. Keys must already exist in the permission catalog. Protected `admin` role cannot be edited.
- **PUT `/admin/users/:userId/roles`** — `{ "roles":["user","analyst"] }`; replaces role list and invalidates outstanding access tokens. Existing refresh tokens use the new roles on next refresh. Cannot target yourself.
- **GET `/admin/reports?from=2026-10-01T00:00:00Z&to=2026-11-01T00:00:00Z`** — `reports.read`, maximum 366 days. User/provider/subscription counts use creation date; appointment counts use scheduled start; captured payment totals use paid update date. Revenue is gross captured amount, not net settlement or refunds.
- **GET `/admin/audit-logs`** — paginated, `reports.read`.

Catalog/offer resources support **GET** (paginated), **POST** (create), **PUT `/:resourceId`** (full update). Keys are immutable. Use `active:false` to retire a record.

**`/admin/plans`** (`offers.manage`)

```json
{"key":"monthly","name":"Monthly membership","amountPaise":4900,"durationMonths":1,"currency":"INR","active":true}
```

**`/admin/coupons`** (`offers.manage`)

```json
{"code":"WELCOME20","discountType":"percent","value":20,"startsAt":"2026-10-01T00:00:00Z","endsAt":"2027-01-01T00:00:00Z","assignedUsers":["USER_ID"],"planKeys":["monthly"],"active":true}
```

Use `fixed` for paise discounts. Empty `assignedUsers` means public; empty `planKeys` means all plans. Assigned users receive in-app notifications. No per-user or total redemption limits are implemented. All referenced users/plans must exist.

**`/admin/provider-types`** (`catalog.manage`)

```json
{"key":"salon","label":"Salon","active":true,"sortOrder":3}
```

`sortOrder` (integer 0–1000, optional) sets the order in the catalog and on the Home category row; new types default to 100. Re-running `npm run seed` resets the five seeded types' `label` and `sortOrder` to the values in section 3 (it never changes `active`).

**`/admin/specialties`** (`catalog.manage`)

```json
{"key":"haircare","label":"Hair care","providerType":"salon","questions":["Question 1?","Question 2?","Question 3?","Question 4?","Question 5?"],"active":true}
```

Provider type must exist. Shared provider onboarding currently requires certificate/registration fields for every type; add domain-specific validators before launching a non-medical provider type. AI intake uses a medical prompt for `doctor` and a generic service-intake prompt for every other type.

## 7. Notifications

**GET `/notifications`**: paginated own in-app notifications.

**PATCH `/notifications/:notificationId/read`**: mark an owned notification read. Other accounts' IDs return 404. Frontends can poll; no push transport is currently configured.

## 8. AI help conversations

These endpoints work before profile completion so users can ask for onboarding help. Authentication is required; neither other users nor administrators can read someone else's chats through these routes.

- **POST `/ai/chats`** — `{ "title": "Booking help", "consent": true }`; creates a chat and records consent to send chat text to OpenAI. Frontend must explain this and obtain the user's consent before submitting. Returns the chat `_id`.
- **GET `/ai/chats`** — paginated own chats, excluding message history.
- **GET `/ai/chats/:chatId`** — own chat and completed `turns` (user message plus AI reply).
- **POST `/ai/chats/:chatId/messages`** — `{ "message": "How do I book an appointment?", "requestId": "UUID" }`; returns `{requestId,message,reply,createdAt}`. Reuse the request ID on network retries. Repeated completed requests return the original reply; changed text with the same ID returns 409.
- **DELETE `/ai/chats/:chatId`** — deletes the chat and its history from this database. A reply still being generated cannot recreate the deleted chat.

Each chat stores at most 100 exchanges. Messages are capped at 2,000 characters. The most recent ten exchanges are passed to OpenAI as context; older exchanges remain visible in stored history. Create/send requests are limited to 20 per minute per account per API process. A database lease serializes replies within a chat; concurrent sends return `CHAT_BUSY` (409). Retry after the current request completes. Failed requests do not add a partial exchange and release the lease. A server crash allows recovery after 60 seconds; a crash after an external response but before saving may incur another AI call on retry.

The assistant helps with profiles, memberships, discovery, bookings and app navigation. It has no tools or access to account records and cannot book, cancel, charge, or grant permissions. It can respond in Hindi/Hinglish. Health replies are instructed to remain general, without diagnosis/prescriptions; this is app support, not a clinical consultation. Responses are AI-generated and should be labeled accordingly in the UI. Render them as text or sanitized Markdown.

`OPENAI_API_KEY` is required for live replies. Missing configuration or upstream failure returns `AI_UNAVAILABLE` (503); there is no fabricated AI reply. Chat text/history is sent to OpenAI with `store:false`; this does not override OpenAI's separate operational data-retention policies. No profile, appointment answers, payment details, or password is automatically included. Keep sensitive information out of support messages. Chat history remains in MongoDB until the user deletes it; configure a retention policy appropriate to your deployment.

Reference: [OpenAI conversation state](https://developers.openai.com/api/docs/guides/conversation-state).

## 9. Push notifications and inbox updates

The in-app inbox remains the source of truth. New notification documents act as durable delivery jobs; the separate worker delivers them through Firebase Cloud Messaging (FCM).

- **GET `/notifications?unreadOnly=true`** — own unread notifications, paginated.
- **GET `/notifications/unread-count`** — `{count}`.
- **PATCH `/notifications/read-all`** — marks own unread notifications read; returns `{updated}`.
- **PUT `/notifications/devices`** — `{ "token": "FCM_DEVICE_REGISTRATION_TOKEN", "platform": "android" }`; platform can be `android`, `ios`, or `web`. Returns `{id,platform}`. Register on login and whenever FCM rotates the token. A token belongs to its most recently authenticated registering account.
- **GET `/notifications/devices`** — own device IDs/platforms; tokens are never returned.
- **DELETE `/notifications/devices/:deviceId`** — unregisters an owned device. Logout also deletes all devices because logout ends all account sessions.

The frontend must integrate the Firebase client SDK and request notification permission. Configure APNs for iOS and the appropriate web messaging configuration/service worker for browsers. Put the Firebase service-account JSON **outside the repository**, set `GOOGLE_APPLICATION_CREDENTIALS` to its absolute path (or use Application Default Credentials on your host), and run:

```sh
npm run seed
npm run worker:notifications
```

Run the worker as a separately supervised process/container with the same MongoDB configuration as the API. In a container, mount the credential file at the configured path. The API itself does not need Firebase credentials. Do not expose the service-account file to clients or commit it. Start the worker only when Firebase/device registration is configured.

The worker claims jobs atomically, recovers expired two-minute processing leases, retries transient failures with exponential backoff up to five attempts, records successful token hashes, and removes invalid/expired tokens. Jobs without active registered devices are `skipped`; they remain in the inbox but are not retroactively pushed after device registration. `sent` means FCM accepted delivery, not that the user saw it. Terminal `failed` jobs remain inspectable in MongoDB; there is no automatic retry after the attempt limit. Older notifications without queue fields are not automatically pushed.

Delivery is at least once: a crash after FCM accepts a message but before MongoDB records success can cause a duplicate push. Clients should deduplicate on `data.notificationId`. Push content is generic and excludes medical details/cancellation reasons; fetch the authenticated inbox for the actual message. Logging out/unregistering cannot recall a push already handed to FCM. Scheduled reminders, SMS and email are not included.

Events include welcome/profile prompt, membership purchase, appointment booking/cancellation, doctor review, offers, staff access and role changes. New doctor applications notify every active account whose role grants `providers.review`; patient cancellations notify the doctor as well as the patient.

Reference: [Firebase Admin messaging](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk).

## 10. Multiple administrators

There is no single-admin restriction. The seed account bootstraps access; additional administrators use their own registered accounts and credentials.

- **GET `/admin/admins`** — paginated administrator accounts; requires `roles.manage`.
- **POST `/admin/admins`** — `{ "userId": "EXISTING_USER_ID" }`; an existing active full administrator grants `admin` while preserving the target's other roles. Target must log in again or refresh after promotion.
- To remove admin access, use **PUT `/admin/users/:userId/roles`** with the desired remaining roles (e.g. `["user"]`).

Only full administrators can grant or change admin-account roles. A custom role with `roles.manage` cannot promote itself or another user to full admin. Self-role changes are blocked. Role changes re-check the actor's current database permissions while holding a transactional lock, preventing two administrators from concurrently removing each other's access and leaving no admin. Every change is audited and notifies the affected account.

For limited staff admins, create a custom role with selected permissions (e.g. `providers.review` and `reports.read`) and assign it using the existing role endpoints. Never share the bootstrap admin password among staff.

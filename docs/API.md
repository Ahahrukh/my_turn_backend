# API reference

Base URL: production `https://api.myturnindia.com/api/v1`; local development `http://localhost:4000/api/v1` (backend changes reach production only after a deploy). Send JSON and `Authorization: Bearer <accessToken>` unless marked public. Timestamps are ISO 8601 with `Z` or an explicit offset. Calendar **days** are `"YYYY-MM-DD"` and **times** `"HH:MM"` (24-hour), both local to the business (`timezone`, default `Asia/Kolkata`). Monetary values are integer paise. IDs are MongoDB ObjectId strings. Coordinates are always `[longitude, latitude]`. Mobile numbers are returned as `"+91XXXXXXXXXX"`; requests accept any common spelling (`98765 43210`, `09876543210`, `+91 98765-43210`) and reject anything that is not a 10-digit Indian mobile starting 6–9 (field rules and messages: section 1).

Success: `{ "success": true, "data": ... }`. Failure: `{ "success": false, "error": { "code": "...", "message": "...", "details": ..., "requestId": "..." } }`. `message` is user-facing copy that clients may show as is; switch on `code`. Paginated endpoints accept `page=1&limit=20` (maximum 100 unless stated), returning `{items,total,page,limit}`. Validation errors are 422 `VALIDATION_ERROR` (`details: [{field, message}]`), missing authentication 401, forbidden access 403, missing resource 404, conflicts 409 and rate limits 429.

Booking is free: tokens and slot appointments need only a signed-in account unless the server runs with `REQUIRE_SUBSCRIPTION=true`, which restores the membership gate (`403 SUBSCRIPTION_REQUIRED`). Read the current value from `GET /users/me/booking-eligibility` → `requireSubscription`.

## 1. Authentication and profile

Customers and business owners have a **mobile number + password** account: they set the password at sign-up, an SMS one-time code verifies the number once, later logins use mobile + password, and "Forgot password?" sends a code to set a new one. Administrators and older email accounts keep **email + password**. Older clients may still use the original code-only flow (request a code without `purpose`, verify it to sign in or sign up). Every sign-in returns the same session shape: `{ user, accessToken, refreshToken, expiresIn }` (`expiresIn` in seconds); `/auth/otp/verify` adds `isNewUser`.

**Field rules (shared).** The server enforces these rules, and its 422 `VALIDATION_ERROR` messages (`details[{field, message}]`) are the exact sentences the web (`src/lib/copy.ts`) and Android (`core/copy/Copy.kt`) forms show under the field. They live in `src/common/http.js` (`MESSAGES`, `mobile`, `personName`, `optionalEmail`, `age`, `newPassword`, `otpCode`). Each field reports one message at most.

| field | rule | message(s) |
|---|---|---|
| `mobile` | 10 digits starting 6–9; spaces, dashes, `+91`/`91` or a leading `0` are accepted and stripped; normalised to `+91XXXXXXXXXX` | `Enter your 10-digit mobile number.` (missing, not a string, wrong length, over 20 characters) / `Mobile number should start with 6, 7, 8 or 9.` |
| `name` | trimmed, inner spaces collapsed; 2–100 characters of letters (any script), spaces and `. ' -`, starting with a letter, with at least 2 letters | `Please enter your full name.` (empty or other characters) / `Name should be at least 2 letters.` / `Name should be at most 100 characters.` |
| `email` | optional; trimmed and lowercased; `""` counts as not given; `local@domain.tld`, at most 254 characters | `This email doesn't look right. Check it or leave it empty.` |
| `age` | JSON integer 1–120 | `Please enter your age.` (missing or not a number) / `Age should be between 1 and 120.` |
| `sex` / `gender` | `male`, `female`, `other`, `prefer_not_to_say` | `Please choose one.` |
| `password` (sign-up, reset) | 8–72 characters (at most 72 UTF-8 bytes), at least one letter (`\p{L}`) and one digit (`0-9`), no leading or trailing space | `Password must be at least 8 characters.` (also when missing on reset) / `Password must be at most 72 characters.` / `Password can't start or end with a space.` / `Use at least one letter and one number.` |
| `code` | exactly 6 digits | `Enter the 6-digit code.` |

**POST `/auth/otp/request` — public**

```json
{"mobile":"98765 43210","purpose":"signup"}
```

`purpose` is `signup` (Create account) or `reset` (Forgot password). It is checked before anything is sent:

- `signup` and the number already has an account → `409 MOBILE_TAKEN` "This number already has an account. Please log in." No code is sent.
- `reset` and no account has the number → `404 ACCOUNT_NOT_FOUND` "We couldn't find an account with this number. Create one instead." No code is sent.
- No `purpose`: any number gets a code, as before (the original sign-in-or-sign-up flow). `intent` (`login` | `signup`) is still accepted and is informational only.

The code is scoped to the purpose it was requested with: a `signup` code (or one requested without a purpose) works only on `/auth/otp/verify`, and a `reset` code only on `/auth/password/reset`. Using it on the other endpoint returns `401 OTP_INVALID` without spending an attempt. Each number has one live code; a new request (of any purpose) replaces the previous one. Sends a 6-digit code by SMS and returns

```json
{"success":true,"data":{"mobile":"+919876543210","expiresIn":300,"resendIn":30,"isNewUser":true}}
```

`isNewUser` is `true` when no account has this number (always `true` for `signup` and `false` for `reset`). The code is never in the response. Rules: the code expires after `expiresIn` seconds (`OTP_TTL_SECONDS`, default 300); a new code for the same number is allowed after `resendIn` seconds (`OTP_RESEND_SECONDS`, 30–60); at most 5 codes per number per hour; per-IP limits apply as well.

| status | code | when |
|---|---|---|
| 422 | `VALIDATION_ERROR` | `mobile` breaks the rules above, or `purpose` is not `signup`/`reset` |
| 409 | `MOBILE_TAKEN` | `purpose:"signup"` and the number has an account; no code sent |
| 404 | `ACCOUNT_NOT_FOUND` | `purpose:"reset"` and no account has the number; no code sent |
| 429 | `OTP_COOLDOWN` | asked again within the cooldown; `details.retryAfterSeconds` |
| 429 | `OTP_RATE_LIMITED` | too many codes for this number this hour (`details.retryAfterSeconds`), or too many requests from this IP |
| 502 | `SMS_FAILED` | the SMS provider rejected or timed out; no code is active, retry at once |
| 503 | `SMS_UNAVAILABLE` | SMS is not configured on this server |

**POST `/auth/otp/verify` — public** (Create account step 2)

```json
{"mobile":"9876543210","code":"482913","name":"Asha Rawat","age":30,"gender":"female","password":"Asha-pass-2026","email":"asha@example.com","referralCode":"OPTIONAL"}
```

With a `signup` code a new number must send `name`, `age`, `sex` (or its alias `gender`; sending both with different values is a 422) **and `password`**; `email` and `referralCode` are optional. The account is created with a bcrypt hash of the password (cost 12), `mobileVerifiedAt`, and `profileCompleted: true` (name + mobile + age + sex is a complete, ready-to-book profile). The response is the session plus `isNewUser: true`.

If any required field is missing the call returns `422 SIGNUP_DETAILS_REQUIRED` **without using up the code**, so the app can go back to step 1 and call again with the same code (the code stays valid until it is used, expires or runs out of attempts):

```json
{"success":false,"error":{"code":"SIGNUP_DETAILS_REQUIRED","message":"Please enter your name, age, gender and a password to create your account.","details":{"missing":["password"],"isNewUser":true},"requestId":"…"}}
```

`details.missing` lists the absent fields in the order `name`, `age`, `sex`, `password`. Bad values are `422 VALIDATION_ERROR` with the field messages above; they are rejected before the code is checked, so they do not use an attempt either.

Compatibility: an existing number verifying with just `{mobile, code}` (a code requested without a purpose) still signs in (`isNewUser: false`; sign-up fields are ignored). A new number with a code requested without a purpose needs only `name`, `age` and `sex` (message "Please enter your name, age and gender to create your account.", `missing` from `name`, `age`, `sex`); a `password` sent there is stored too.

| status | code | when |
|---|---|---|
| 401 | `OTP_INVALID` | wrong code (`details.attemptsLeft`), already used, no code requested, or a `reset` code |
| 401 | `OTP_EXPIRED` | the code expired; request a new one |
| 429 | `OTP_TOO_MANY_ATTEMPTS` | 5 attempts used (every check of the code counts, including a correct one that fails `SIGNUP_DETAILS_REQUIRED`); request a new code |
| 422 | `SIGNUP_DETAILS_REQUIRED` | new number, a required sign-up field is missing; `details.missing`. The code is not consumed |
| 422 | `VALIDATION_ERROR` | a field breaks the rules above; `details[{field, message}]` |
| 409 | `EMAIL_TAKEN` | new number, `email` already belongs to another account ("This email is already used by another account."). The code is not consumed |
| 422 | `INVALID_REFERRAL` | unknown referral code (new accounts only) |
| 403 | `ACCOUNT_INACTIVE` | the account is disabled |

Example response:

```json
{"success":true,"data":{
  "user":{"_id":"6ac1…","mobile":"+919822222222","mobileVerifiedAt":"2026-10-03T18:44:01.488Z","myTurnId":"MT100003","name":"Asha","email":"asha@example.com","age":30,"sex":"female","roles":["user"],"active":true,"profileCompleted":true,"referralCode":"D1A22E29427F","preferences":{"turnAlerts":true},"createdAt":"…","updatedAt":"…"},
  "accessToken":"eyJ…","refreshToken":"96 hex characters","expiresIn":900,"isNewUser":true}}
```

Development: with `SMS_PROVIDER=console` the code is written to the API server log (never to a response, and refused in production).

**POST `/auth/login` — public** (30 per 15 minutes per IP, shared with `/auth/register`; `429 AUTH_RATE_LIMITED`)

```json
{"mobile":"98765 43210","password":"Asha-pass-2026"}
{"email":"admin@example.com","password":"…"}
```

Send exactly one of `mobile` or `email`, plus `password` → session `{user, accessToken, refreshToken, expiresIn}`. The password is only compared with the stored hash here (the sign-up rules are not applied), so any wrong password is a 401.

| status | code | message / when |
|---|---|---|
| 401 | `INVALID_CREDENTIALS` | mobile: "Mobile number or password is incorrect." (unknown number, wrong password or disabled account); email: "Email or password is incorrect" |
| 409 | `PASSWORD_NOT_SET` | "Set a password to continue. We'll send a code to your mobile." The number's active account was made with a code only; start the reset flow (`purpose:"reset"`) with the mobile pre-filled |
| 422 | `VALIDATION_ERROR` | neither field (`mobile`: "Enter your 10-digit mobile number."), both (`mobile`: "Send your mobile number or your email, not both."), a bad mobile, an invalid email, or an empty `password` ("Please enter your password.") / one over 72 bytes |

**POST `/auth/password/reset` — public** (Forgot password step 2; its own limit of 40 per 15 minutes per IP)

```json
{"mobile":"9876543210","code":"482913","password":"Brand-new-pass-7"}
```

Needs a code requested with `purpose:"reset"`. Sets the new password (same rules as sign-up), marks the number verified if it was not, **ends every other session** (bumps `sessionVersion`, so old access tokens fail with `401 INVALID_TOKEN`; deletes all refresh tokens and push devices) and returns a new session `{user, accessToken, refreshToken, expiresIn}`: the user is signed in. Re-register the push device afterwards. A code-only account sets its first password this way.

| status | code | when |
|---|---|---|
| 422 | `VALIDATION_ERROR` | bad `mobile`, `code` or `password` (field messages above); the code is not used |
| 401 | `OTP_INVALID` | wrong code (`details.attemptsLeft`), already used, no code requested, or a `signup`/no-purpose code |
| 401 | `OTP_EXPIRED` | the code expired |
| 429 | `OTP_TOO_MANY_ATTEMPTS` | 5 attempts used |
| 404 | `ACCOUNT_NOT_FOUND` | the account no longer exists |
| 403 | `ACCOUNT_INACTIVE` | the account is disabled |

**POST `/auth/register` — public, 201** (email accounts; not used by the current apps): `{"email":"patient@example.com","password":"A-strong-password","name":"Asha","referralCode":"OPTIONAL"}`. Public signup never accepts roles or permissions. Passwords are 8–72 UTF-8 bytes (the letter + number rule is not applied here).

**POST `/auth/refresh` — public**: `{ "refreshToken": "..." }`. Single-use, rotates; persist the new refresh token. Expires after 30 days.

**POST `/auth/logout`**: ends all sessions of the account and unregisters its push devices (the same step `/auth/password/reset` uses).

**GET `/users/me`**: own account plus `permissions`. Fields: `_id, name, email?, mobile?, myTurnId?` (public "My Turn ID", `MT` + 6 digits; may be missing on very old accounts until the seed backfills it), `city?, photoUrl?, roles, preferences.turnAlerts, profileCompleted, referralCode`.

**PATCH `/users/me`**: partial profile edit for the Profile and Settings screens. Any of `{ "name": "Asha R", "email": "asha@example.com", "age": 30, "sex": "female", "photoUrl": "https://…", "city": "Dehradun", "preferences": { "turnAlerts": false } }` (at least one). Returns the account. `preferences.turnAlerts=false` stops push for turn alerts (they still appear in the inbox). An email already used by another account returns `409 EMAIL_TAKEN`. Once the account has a name, a mobile or email, an age and a sex, `profileCompleted` becomes `true` (older OTP accounts that only have a name complete their profile this way).

**PUT `/users/me/profile`**: the intake profile. Required `name`, `age` (1–120), `sex` (`male`, `female`, `other`, `prefer_not_to_say`); optional `photoUrl, address, heightCm, weightKg, location`. Marks `profileCompleted`, which only the legacy slot-appointment flow (section 7) requires.

**GET `/users/me/booking-eligibility`**: `{ requireSubscription, profileCompleted, canBook, canBookTokens, subscription, prompt, plans }`. `canBookTokens` = membership condition only (always `true` while `requireSubscription` is false); `canBook` (slot appointments) also needs `profileCompleted`. `plans` is empty when no membership is needed.

## 2. Businesses

A **business** is the existing Provider record (same collection and ids; `/providers/...` routes keep working). Types are the provider types (`doctor` = "Clinic", `barber`, `salon`, `mobile_service`, `lab`; labels from `GET /providers/catalog`). Any account can own one business and still book tokens as a customer; Customer/Business mode is a client-side choice validated against `GET /businesses/mine`.

**Public business shape** (search items, detail, `businessDetails` on tokens):

| field | type | notes |
|---|---|---|
| `_id`, `owner` | string | |
| `businessCode` | string | public business ID, `BUS` + 6 digits, e.g. `BUS100025`. Immutable |
| `doctorCode` | string \| null | clinics only: `MTD` + the same digits (`MTD100025`) |
| `type`, `typeLabel` | string | type key and its label |
| `name`, `bio` | string | `bio` is the short description (optional) |
| `phone` | string | `+91…` (optional on older records) |
| `address` | object | `{line1, city, state, postalCode, country}` |
| `location` | object | GeoJSON point |
| `clinicPhotoUrls` | string[] | business photos (field name kept for compatibility) |
| `specialties` | string[] | optional specialty keys |
| `experienceYears`, `consultationFeePaise` | number | optional (legacy clinic fields) |
| `hours` | object[] | always 7 entries, `day` 0 = Sunday … 6. `{day, isClosed, open?, close?, breakStart?, breakEnd?, sessions?}`. The day's working **sessions** are `sessions` (`[{start,end}]`, e.g. 10:00–13:00 and 17:00–20:00) when saved, otherwise open–close split by the break. Businesses that never saved hours get the defaults: Sunday closed, other days 10:00–19:00 with a 14:00–15:00 break |
| `slotMinutes` | number | length of one automatic time slot (5–60, default 10) |
| `availability` | object | today's time slots (section 2.1): `{ date, lastBooked, nextSlot, nextSlots, remainingToday, isFull, isClosed }` |
| `avgServiceMinutes` | number | minutes per customer (default 15); used for analytics and the wait of old tokens without a slot |
| `isAcceptingTokens` | boolean | owner switch; `false` blocks all new bookings |
| `isPaused` | boolean | queue paused (blocks Join Queue and Call Next) |
| `isOpenNow` | boolean | open right now by `hours` (open day, between open and close, not in the break) |
| `currentToken` | number \| null | token number last called **today**; `null` before the first call of the day |
| `waitingCount` | number | today's tokens in the line (`arrived`, `waiting`, `confirmed`) |
| `rating` | number | 0 until reviews exist (round 2) |
| `timezone` | string | IANA |
| `nextSlotAt` | string \| null | legacy slot booking only |
| `distanceMeters` | number | only when the request sent coordinates |

**POST `/businesses` — 201** (Business Setup; owner = caller)

```json
{
  "type":"doctor","name":"Rawat Care Clinic","ownerName":"Dr Rawat","phone":"98765 43210","email":"optional@example.com",
  "address":{"line1":"Rajpur Road","city":"Dehradun","state":"Uttarakhand","postalCode":"248001","country":"India"},
  "location":{"type":"Point","coordinates":[78.03,30.32]},
  "bio":"Optional short description","clinicPhotoUrls":["https://…"],
  "avgServiceMinutes":10,"slotMinutes":10,
  "hours":[{"day":0,"isClosed":true},{"day":1,"isClosed":false,"open":"10:00","close":"19:00","breakStart":"14:00","breakEnd":"15:00"},
           {"day":2,"isClosed":false,"sessions":[{"start":"10:00","end":"13:00"},{"start":"17:00","end":"20:00"}]}, "… one entry for every day 0–6 …"],
  "specialties":["cardiology"],"timezone":"Asia/Kolkata"
}
```

Required: `type, name, phone, address, location`. Optional: `ownerName` (defaults to the account name), `email, bio, clinicPhotoUrls` (≤10 HTTPS URLs), `avgServiceMinutes` (1–120, default 15), `slotMinutes` (integer 5–60, default 10), `hours` (exactly 7 days; omit for the defaults; an open day sends either `open`/`close` with an optional break, or 1–6 `sessions` in order and not overlapping — `open`/`close` are then filled in from the first start and last end), `specialties` (keys of that type), `timezone`. Hours validation messages: `Closing time must be after opening time.`, `The break must start and end within opening hours.`, `Sessions must be in order and must not overlap.`, `Use sessions or a break, not both.`, `A session must end after it starts.`, `Please keep at least one day open.`, `Send each weekday once.`

Returns the **owner view**: the public shape plus `status, ownerName, email, reviewedAt, reviewReason?, currentTokenId, createdAt, updatedAt`. With `BUSINESS_AUTO_APPROVE=true` (default) the business is `approved` and live at once (the account gains the `doctor` or `provider` role); with `false` it is `pending` until an admin approves it (`PATCH /admin/providers/:id/review`). Admins can always suspend. Errors: `409 BUSINESS_EXISTS` (one business per account; `details.businessId`), `422 INVALID_TYPE`, `422 INVALID_SPECIALTY`.

**GET `/businesses/mine`**: `{ owned: [owner view], staffMemberships: [{ business: {_id, name, type, businessCode}, permissions: [...] }] }`. Use `owned` for the mode switcher and to restore a stored business mode. Pending/rejected/suspended businesses are listed with their `status`; only `approved` ones can run a queue.

**PATCH `/businesses/:businessId`** — owner only (`403 OWNER_REQUIRED`): any subset of the create fields (including `slotMinutes`) plus `isAcceptingTokens`. Returns the owner view. Sending `hours` replaces all 7 days.

**GET `/businesses`** — discovery (Home, Search, business list by category):

| query | notes |
|---|---|
| `type` | type key; omitted = every active type |
| `q` | case-insensitive substring of name, description, street, city or specialty, or a match on the category label (`lab`, `clinic`, `salon`) |
| `latitude`, `longitude` | both or neither; with them results are nearest first and carry `distanceMeters` |
| `radiusKm` | optional (≤200) limit when coordinates are sent |
| `openNow` | `true` keeps businesses open right now |
| `page`, `limit` | as usual |

Without coordinates results are highest `rating` first, then by name. Only approved businesses of active types are returned. Returns `{items: [public shape], total, page, limit}`.

**GET `/businesses/:businessId`**: public shape of an approved business plus `queue` (the queue stats object below); 404 otherwise. Optional `latitude`/`longitude` add `distanceMeters`.

**GET `/businesses/by-code/:code`**: same as detail, looked up by `BUS100025`, or `MTD100025` for clinics (case-insensitive). 404 `NOT_FOUND` when no approved business has it.

### 2.1 Automatic time slots (sequential fill)

Slots are generated automatically from each day's sessions: `slotMinutes`-long pieces from each session start (10:00, 10:10, 10:20… for 10 minutes). Nothing is stored for empty slots and there is no manual slot creation. Online (customer) and offline (walk-in) bookings share **one timeline per business per day**, in the business timezone (default `Asia/Kolkata`).

**The rule (per session):** the next bookable slot is the first slot that starts at or after `max(end of the LAST booked slot in that session, now rounded up to the next slot boundary)`. Gaps before the last booking are never offered. Example: session 10:00–13:00 with offline bookings filling 10:00–11:10 → customers see 11:10–11:20, 11:20–11:30…; the doctor adds an offline person → it takes 11:10–11:20 and the list starts at 11:20. Only the next **5** slots of each session can be booked. Cancelled and no-show tokens stop holding their slot: if one was the last booking the next slot moves back to it; an earlier gap stays closed. Bookable days: today and the next two days.

Every slot is `{ "start": "HH:MM", "end": "HH:MM", "startAt": ISO, "endAt": ISO }` (local times plus the exact instants).

**GET `/businesses/:businessId/slots?date=YYYY-MM-DD`** (signed in, like other business reads; `date` defaults to today, `day` is an accepted alias):

```json
{"date":"2026-10-05","slotMinutes":10,"isClosed":false,"isBookable":true,"hasEnded":false,"isFull":false,"remainingToday":26,
 "sessions":[
   {"start":"10:00","end":"13:00","startAt":"2026-10-05T04:30:00.000Z","endAt":"2026-10-05T07:30:00.000Z",
    "lastBooked":{"start":"11:00","end":"11:10","startAt":"2026-10-05T05:30:00.000Z","endAt":"2026-10-05T05:40:00.000Z"},
    "next":[{"start":"11:10","end":"11:20","startAt":"2026-10-05T05:40:00.000Z","endAt":"2026-10-05T05:50:00.000Z"},"… up to 5"],"remaining":11},
   {"start":"17:00","end":"20:00","startAt":"…","endAt":"…","lastBooked":null,"next":["17:00 … 17:40"],"remaining":18}],
 "lastBooked":{"start":"11:00","end":"11:10","startAt":"2026-10-05T05:30:00.000Z","endAt":"2026-10-05T05:40:00.000Z"},
 "next":[{"start":"11:10","end":"11:20","startAt":"2026-10-05T05:40:00.000Z","endAt":"2026-10-05T05:50:00.000Z"},
         {"start":"11:20","end":"11:30","startAt":"…","endAt":"…"},"… 5 in all"],
 "days":[{"day":"2026-10-05","isOpen":true,"slots":["11:10","11:20","11:30","11:40","11:50","17:00","17:10","17:20","17:30","17:40"]}]}
```

| field | meaning |
|---|---|
| `sessions` | the day's sessions, each with its own `lastBooked`, offered `next` (≤5) and `remaining` |
| `lastBooked` | the last booking of the session the first next slot is in (the whole day's last booking when nothing is left), or `null` |
| `next` | the day's next 5 bookable slots (across sessions) |
| `remainingToday` | bookable slots left on `date` |
| `isClosed` | no sessions that day (closed weekday) |
| `isFull` | open, not over, but no slot left |
| `hasEnded` | every session of the day is over |
| `isBookable` | `date` is today or one of the next two days (otherwise `next` is empty) |
| `days` | older clients: without `date`, today and the next two days; each day's bookable start times |

**`availability` on business list and detail records** (today, one compact object; show "Last appointment 11:00–11:10 · Next 11:10"):

```json
"availability":{"date":"2026-10-05",
  "lastBooked":{"start":"11:00","end":"11:10","startAt":"…","endAt":"…"},
  "nextSlot":{"start":"11:10","end":"11:20","startAt":"…","endAt":"…"},
  "nextSlots":["… the same 5 as next …"],"remainingToday":26,"isFull":false,"isClosed":false}
```

## 3. Tokens and the live queue

A **token** is one place in a business's queue for one service day. Numbers run 1, 2, 3… per business per service day (`tokenLabel` = `A{n}`, e.g. `A12`), are issued atomically (parallel bookings never share a number) and are never reused (cancelled tokens leave gaps). Walk-ins share the sequence.

**Statuses**

| status | meaning | label to show |
|---|---|---|
| `pending` | appointment requested, business has not confirmed | Pending |
| `waiting` | joined the queue (or walk-in) | Confirmed |
| `confirmed` | appointment confirmed | Confirmed |
| `arrived` | checked in at the counter | Arrived |
| `called` | being served now (at most one per business per day) | In service |
| `completed` | served | Completed |
| `skipped` | called but not there; can be recalled | Skipped |
| `no_show` | did not turn up | No show |
| `cancelled` | cancelled by the customer, or rejected by the business | Cancelled |

Active = `pending, waiting, confirmed, arrived, called`. `in_service` is not used (it is `called`).

**Transitions**

| from | action (who) | to | notification |
|---|---|---|---|
| — | Join Queue (customer) | `waiting` | customer: booking "You joined the queue" |
| — | Book Appointment (customer) | `pending` | customer: booking "Booking requested"; owner: booking "New appointment request" |
| — | Walk-in / offline booking (business) | `waiting` (today) or `confirmed` (later day) | none (no account) |
| `pending` | confirm (business) | `confirmed` | booking "Appointment confirmed" |
| `pending` | reject (business) | `cancelled` | booking "Appointment declined" |
| `pending`, `confirmed` | reschedule (business) | `confirmed` | booking "Appointment rescheduled" |
| `waiting`, `confirmed` (today) | arrive (customer: "I have reached"; or business: Mark Arrived) | `arrived` | customer action only → owner: queue "Customer has arrived" |
| first in line | Call Next (business) | `called` | turn "It's your turn now" |
| `waiting`, `confirmed`, `arrived`, `skipped`, `called` (today) | call (business: Call / Recall) | `called` | turn "It's your turn now" (from `skipped`: "You are being called again") |
| `called` | complete (business) | `completed` | none |
| `called` | skip (business) | `skipped` | queue "Your token was skipped" |
| `called`, `skipped` | no-show (business) | `no_show` | queue "Marked as no-show" |
| `pending`, `waiting`, `confirmed`, `arrived` | cancel (customer) | `cancelled` | owner: queue "Token cancelled" |

Calling anyone (Call Next or call) first **completes** whoever is still `called` that day. The line order is by time slot (`slotStart`, then number): `arrived`, `waiting` and `confirmed` tokens; `pending` is never in the line. An arrived customer can be called out of turn with `/tokens/:id/call`. After every queue change each customer in today's line with `TURN_ALERT_AHEAD` (default 3) or fewer people ahead gets one turn notification "It's almost your turn" (once per token). Repeating an action that already happened returns the token unchanged; any other invalid move is `409 INVALID_STATE` with a user-facing message.

**Wait estimate (one formula, computed by the server):** `peopleAhead` = tokens before this one in the line + 1 if someone else is being served; `estimatedWaitMinutes = max(slotStart − now, 0)` in minutes (`peopleAhead × avgServiceMinutes` for old tokens without a slot); `leaveInMinutes = max(estimatedWaitMinutes − 10, 0)`. For someone joining now (queue stats): minutes until `nextSlot`.

**Token shape**

| field | notes |
|---|---|
| `_id`, `business`, `user?`, `createdBy` | `user` is absent for walk-ins |
| `tokenNumber`, `tokenLabel` | `7`, `"A7"` |
| `type` | `queue` or `appointment` |
| `serviceDay`, `slot`, `slotStart`, `slotEnd` | day of the token and its time slot (`"11:20"`, ISO start and end); older tokens may have no slot |
| `status` | see above |
| `customerName`, `customerPhone?`, `isWalkIn`, `note?` | name/mobile are snapshots taken at booking |
| `confirmedAt?, arrivedAt?, calledAt?, completedAt?, skippedAt?, noShowAt?, rescheduledAt?, cancelledAt?, cancelledBy?, cancellationReason?, alertSentAt?, createdAt, updatedAt` | transition times |
| `isExpired` | still active but its day has passed (never served); show it under history |
| `businessDetails` | public business shape, or `null` |
| `live` | for today's tokens in the line or being served, otherwise `null`: `{ currentToken, isPaused, slotStart, slotEnd, peopleAhead, estimatedWaitMinutes, leaveInMinutes, isYourTurn, isAlmostYourTurn }` (`isAlmostYourTurn` = `peopleAhead ≤ TURN_ALERT_AHEAD`) |
| `customer` | business views only: `{_id, name, mobile, myTurnId}` or `null` for walk-ins |

Example (customer view, abbreviated):

```json
{"_id":"6ac1…35","business":"6ac1…34","user":"6ac1…31","createdBy":"6ac1…31","customerName":"Asha","customerPhone":"+919822222222",
 "isWalkIn":false,"type":"queue","serviceDay":"2026-10-04","tokenNumber":1,"tokenLabel":"A1","status":"waiting","isExpired":false,
 "createdAt":"…","updatedAt":"…","businessDetails":{"_id":"6ac1…34","name":"Rawat Care Clinic","businessCode":"BUS100001","…":"…"},
 "live":{"currentToken":null,"isPaused":false,"peopleAhead":0,"estimatedWaitMinutes":0,"leaveInMinutes":0,"isYourTurn":false,"isAlmostYourTurn":true}}
```

### 3.1 Customer endpoints

**POST `/businesses/:businessId/tokens` — 201**

```json
{"type":"queue","idempotencyKey":"UUID"}
{"type":"queue","slotStart":"11:20","idempotencyKey":"UUID"}
{"type":"appointment","day":"2026-10-06","slotStart":"2026-10-06T04:30:00Z","note":"Optional, ≤500 characters","idempotencyKey":"UUID"}
```

`type` defaults to `queue` (a token for today, `waiting`); `appointment` is for `day` (today … today + 2; derived from an ISO `slotStart` when `day` is left out) and starts `pending`. Every token takes a **time slot** (section 2.1): `slotStart` (`"HH:MM"` on the token's day, or an ISO date-time; `slot` is the older alias) must be one of the currently offered next slots; without it the token takes the first next slot. Token numbers stay sequential in booking order. The response is the token, with `slot` ("11:20"), `slotStart`, `slotEnd`:

```json
{"success":true,"data":{"_id":"…","type":"queue","serviceDay":"2026-10-05","tokenNumber":9,"tokenLabel":"A9","status":"waiting",
  "slot":"11:20","slotStart":"2026-10-05T05:50:00.000Z","slotEnd":"2026-10-05T06:00:00.000Z","isWalkIn":false,"…":"…",
  "live":{"currentToken":null,"isPaused":false,"slotStart":"2026-10-05T05:50:00.000Z","slotEnd":"2026-10-05T06:00:00.000Z","peopleAhead":8,"estimatedWaitMinutes":140,"leaveInMinutes":130,"isYourTurn":false,"isAlmostYourTurn":false}}}
```

Slot errors carry the day's fresh availability (the `GET …/slots` object) so the app can re-render the choices at once:

```json
{"success":false,"error":{"code":"SLOT_TAKEN","message":"That time slot has just been booked. Please pick the next available slot.","details":{"availability":{"date":"2026-10-05","next":[{"start":"11:30","end":"11:40","startAt":"…","endAt":"…"},"…"],"…":"…"}},"requestId":"…"}}
```

Two simultaneous bookings never get the same slot: a "take the next slot" booking that loses a race is moved to the following slot automatically; one for a specific `slotStart` gets `SLOT_TAKEN`. Reuse the same `idempotencyKey` on retries: the same request returns the original token (status 201); different inputs with that key → `409 IDEMPOTENCY_MISMATCH`.

| status | code | message |
|---|---|---|
| 404 | `BUSINESS_UNAVAILABLE` | not approved / unknown |
| 409 | `NOT_ACCEPTING_TOKENS` | This business is not accepting tokens right now. |
| 409 | `QUEUE_PAUSED` | The queue is paused right now. Please try again in a little while. (queue only) |
| 409 | `BUSINESS_CLOSED` | This business is closed today. / …closed on that date. Please pick another day. (no sessions that day) |
| 422 | `DAY_REQUIRED` | appointment without `day` (or an ISO `slotStart`) |
| 422 | `INVALID_DAY` | appointments: today and the next two days only |
| 409 | `SLOT_TAKEN` | `slotStart` is on the grid and still ahead but already booked or behind the last booking; `details.availability` |
| 409 | `SLOT_UNAVAILABLE` | `slotStart` is off the grid, past, outside the sessions or not offered yet (beyond the next 5); `details.availability` |
| 409 | `NO_SLOTS_LEFT` | no slot left that day (full, or every session is over); `details.availability` |
| 409 | `TOKEN_ALREADY_ACTIVE` | You already have a token here today. (one active token per customer per business per service day) |
| 403 | `SUBSCRIPTION_REQUIRED` | only when `REQUIRE_SUBSCRIPTION=true` |

**GET `/tokens/mine?page=1&limit=20`**: `{ active: [token], history: {items: [token], total, page, limit} }`. `active` (up to 50, by day then number, each with `live`) feeds the Active/Upcoming tabs (Active = `type: queue` or today; Upcoming = later days); `history` (newest first) holds completed, cancelled, skipped, no-show and expired tokens.

**GET `/tokens/:tokenId`**: the customer's own token (with `live`), or for the owner/staff (`queue.manage` or `appointments.read`) the business view. Others `403 FORBIDDEN`. Poll every 10–15 s on Live Queue.

**POST `/tokens/:tokenId/cancel`**: `{ "reason": "optional" }`. Own token only (`403 FORBIDDEN`); `409 INVALID_STATE` once called ("You are already being served.") or finished. Cancelling frees the day, so the customer may book again (new number).

**POST `/tokens/:tokenId/arrive`**: "I have reached" by the customer (notifies the owner) — or Mark Arrived when called by the owner/staff. Today's `waiting`/`confirmed` tokens only (`pending` → `409 INVALID_STATE` "The business has not confirmed this appointment yet.").

**GET `/businesses/:businessId/queue`** — queue stats, cheap enough to poll every 10–15 s (there is no push stream; poll while the screen is visible and refetch after each action):

```json
{"businessId":"6ac1…34","day":"2026-10-04","currentToken":1,"isPaused":false,"isAcceptingTokens":true,"isOpenNow":true,
 "avgServiceMinutes":10,"slotMinutes":10,"waitingCount":1,"arrivedCount":0,"issuedToday":2,
 "nowServing":{"tokenNumber":1,"tokenLabel":"A1","slotStart":"2026-10-04T04:30:00.000Z","slotEnd":"2026-10-04T04:40:00.000Z"},
 "lastBooked":{"start":"10:10","end":"10:20","startAt":"…","endAt":"…"},"nextSlot":{"start":"10:20","end":"10:30","startAt":"…","endAt":"…"},"remainingToday":32,
 "estimatedWaitMinutes":20,"updatedAt":"2026-10-03T18:44:01.630Z"}
```

`estimatedWaitMinutes` = minutes until `nextSlot` starts (what someone booking now waits); when no slot is left it falls back to `(waitingCount + serving) × avgServiceMinutes`. `nowServing` is `null` when nobody is being served. Customer names are never in this public object.

### 3.2 Business endpoints (owner, or staff with the `queue.manage` permission; reads also accept `appointments.read`)

Anyone else gets `403 FORBIDDEN`; a business that is not approved returns `404 PROVIDER_UNAVAILABLE`.

**GET `/businesses/:businessId/tokens`**: query `day` (default today) or a `from`/`to` day range, `status` (one status or a comma list, e.g. `waiting,arrived`), `page`, `limit` (≤500, default 200). Sorted by day, then slot time, then number. Returns `{ items: [token, business view], total, page, limit, day, queue }` (`day` is `null` for ranges; `queue` = queue stats). Drives Manage Queue (today, active statuses), Biz Appointments (Today / Upcoming = `from` tomorrow / Past = `to` yesterday) and history.

**POST `/businesses/:businessId/queue/next`** — Call Next: `{ completed: token|null, called: token|null, queue }`. Completes whoever is being served, then calls the first in line and sets `currentToken`. When nobody is waiting but someone was being served, that customer is completed and `called` is `null`. Errors: `409 QUEUE_PAUSED`, `409 QUEUE_EMPTY` ("Nobody is waiting in the queue right now.").

**POST `/businesses/:businessId/queue/pause`**: `{ "paused": true }` or `false` → queue stats.

**POST `/businesses/:businessId/walk-ins` — 201** (offline booking):

```json
{"customerName":"Ravi Kumar","mobile":"optional mobile (alias customerPhone)","slotStart":"optional HH:MM or ISO","day":"optional YYYY-MM-DD","note":"optional","idempotencyKey":"optional UUID"}
```

→ token (business view, `isWalkIn: true`, `slot`/`slotStart`/`slotEnd`). It shares the online timeline: without `slotStart` it takes the next slot (e.g. 11:10, and customers then see 11:20 first); a `slotStart` must be one of the offered next slots (`409 SLOT_TAKEN` / `SLOT_UNAVAILABLE` / `NO_SLOTS_LEFT` with `details.availability`, as for customers). Today by default → `waiting`, `type: queue`; another bookable `day` (today + 2) → `confirmed`, `type: appointment` (`422 INVALID_DAY`, `409 BUSINESS_CLOSED`). Allowed while paused.

**POST `/tokens/:tokenId/call`** (Call / Recall), **`/complete`**, **`/skip`**, **`/no-show`**, **`/confirm`**, **`/reject`** — no body; each returns the token (business view). Rules in the transition table.

**POST `/tokens/:tokenId/reschedule`**: `{ "day": "2026-10-06", "slot": "11:30" }` (or `slotStart`; leave both out for the day's first next slot) for `pending`/`confirmed` appointments; same day and slot rules as booking (the token's own slot does not count as booked). Moving to another day gives the token a number from that day's sequence.

**POST `/businesses/:businessId/broadcast`**: `{ "message": "Running 20 minutes late" }` (3–500 characters) → `{ "sent": 2 }`. One `broadcast` notification (title = business name) per registered customer holding an active token today; `resourceId` is their token id.

**GET `/businesses/:businessId/customers?page&limit`**: one row per customer, most visits first:

```json
{"key":"6ac1…31","isWalkIn":false,"customer":{"_id":"6ac1…31","name":"Asha","mobile":"+919822222222","myTurnId":"MT100003"},
 "customerName":"Asha","customerPhone":"+919822222222","visitCount":1,"completedCount":0,"lastServiceDay":"2026-10-04","lastVisitAt":"…"}
```

Walk-ins are grouped by name (`key` = `walk-in:<name>`, `customer: null`). `visitCount` counts every token except cancelled ones. To show one customer's visits, filter `GET …/tokens` on the client or use the token list range.

**GET `/businesses/:businessId/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD`** (default: the last 7 days ending today; at most 93 days):

```json
{"from":"2026-09-28","to":"2026-10-04",
 "today":{"day":"2026-10-04","issued":2,"waiting":1,"pending":0,"serving":1,"completed":0,"skipped":0,"noShow":0,"cancelled":0},
 "totals":{"issued":2,"waiting":1,"pending":0,"serving":1,"completed":0,"skipped":0,"noShow":0,"cancelled":0},
 "allTimeIssued":2,
 "daily":[{"day":"2026-09-28","issued":0,"completed":0},"… one row per day …"],
 "avgWaitMinutes":4.5,"avgServiceMinutes":null,"configuredAvgServiceMinutes":10,
 "busiestHours":[{"hour":10,"tokens":14}]}
```

`avgWaitMinutes` = mean of `calledAt − createdAt` for queue tokens called in the range; `avgServiceMinutes` = mean of `completedAt − calledAt`; both `null` without data (show `configuredAvgServiceMinutes`, or "No data yet"). `busiestHours` = top 5 local hours by tokens issued. `daily` drives the weekly bar chart.

## 4. Membership checkout

Kept intact behind `REQUIRE_SUBSCRIPTION` (default `false`): while the flag is off, nothing requires a membership, but plans, orders and verification keep working.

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

## 5. Provider onboarding and discovery (legacy routes)

The `/providers` routes below are kept for the existing web and app; new screens use `/businesses` (section 2). Both read the same records. The public provider shape now also carries the business fields from section 2 (`businessCode`, `doctorCode`, `phone`, `hours`, `avgServiceMinutes`, `isAcceptingTokens`, `isPaused`, `isOpenNow`, `currentToken`, `waitingCount`, `rating`), and `/providers/apply` (credential-based clinic onboarding with admin review) stays available.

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

## 6. Schedules and receptionists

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

Available scoped permissions: `slots.manage`, `appointments.read`, `appointments.cancel`, `appointments.complete`, `queue.manage` (run the token queue: Call Next, actions, pause, walk-ins, broadcast). The same endpoint assigns staff for a business. An empty array revokes all access. Receptionists register as ordinary users first; they receive access only to the assigned clinic. There is no separate receptionist global role.

## 7. Intake and booking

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

Answers correspond to question order. The server snapshots the questions/answers and slot times, checks membership (only when `REQUIRE_SUBSCRIPTION=true`), approval and availability, and claims the slot atomically. A losing concurrent booking receives 409. The same UUID with the same inputs returns the original appointment. `online` is reserved for a future implementation and currently rejected.

**GET `/appointments`**: own appointments, paginated, optional `status` (`booked`, `cancelled`, `completed`, `no_show`). To list a clinic's appointments use `providerId=...`, requiring owner or `appointments.read`. Lists omit problem/answers; details require a separate authorized request. Every item keeps `provider` as an id and adds `providerDetails` (the public provider shape above, including `typeLabel` and `nextSlotAt`, or `null` if the provider no longer exists); it is returned even after the provider is suspended so patients can still find the clinic. Optional `longitude` and `latitude` (both or neither) add `providerDetails.distanceMeters`.

**GET `/appointments/:appointmentId`**: patient, provider owner, or clinic staff with `appointments.read`. Includes `providerDetails` as in the list; optional `longitude` and `latitude` add `providerDetails.distanceMeters`.

**POST `/appointments/:appointmentId/cancel`**: `{ "reason": "Unable to attend" }`. Only future booked appointments. Patient cancellation reopens the slot; clinic cancellation closes it. Repeated cancellations return the existing cancelled record.

**PATCH `/appointments/:appointmentId/status`**: `{ "status": "completed" }` or `no_show`. Requires provider owner or `appointments.complete`, and appointment end time must be in the past.

## 8. Admin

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

`sortOrder` (integer 0–1000, optional) sets the order in the catalog and on the Home category row; new types default to 100. Re-running `npm run seed` resets the five seeded types' `label` and `sortOrder` to the values in section 5 (it never changes `active`).

**`/admin/specialties`** (`catalog.manage`)

```json
{"key":"haircare","label":"Hair care","providerType":"salon","questions":["Question 1?","Question 2?","Question 3?","Question 4?","Question 5?"],"active":true}
```

Provider type must exist. Shared provider onboarding currently requires certificate/registration fields for every type; add domain-specific validators before launching a non-medical provider type. AI intake uses a medical prompt for `doctor` and a generic service-intake prompt for every other type.

## 9. Notifications

**GET `/notifications`**: paginated own in-app notifications, newest first. Optional filters: `unreadOnly=true`, `type` (e.g. `broadcast`), `resourceId` (e.g. a token id: the Live Queue screen shows the latest `broadcast` notifications for its token).

Queue notification types (`resourceId` = token id): `booking` (You joined the queue, Booking requested, New appointment request, Appointment confirmed / declined / rescheduled), `turn` (It's your turn now, You are being called again, It's almost your turn), `queue` (Your token was skipped, Marked as no-show; to owners: Customer has arrived, Token cancelled), `broadcast` (title = business name). Open the Turn Alert sheet for `turn` notifications; route others to the token's Live Queue.

**PATCH `/notifications/:notificationId/read`**: mark an owned notification read. Other accounts' IDs return 404. Clients refresh on open and rely on push (section 11) for new ones.

## 10. AI help conversations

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

## 11. Push notifications and inbox updates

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

Delivery is at least once: a crash after FCM accepts a message but before MongoDB records success can cause a duplicate push. Clients should deduplicate on `data.notificationId`. Push content is generic and excludes medical details/cancellation reasons; fetch the authenticated inbox for the actual message. Exception: `turn` notifications are sent with high Android priority and their title as the body (titles carry no business or health details), and every push carries `data.type` and `data.resourceId` (the token id) so the app can open the Turn Alert or Live Queue directly. Turn pushes are skipped for users with `preferences.turnAlerts=false`. Logging out/unregistering cannot recall a push already handed to FCM. Scheduled reminders and email are not included; SMS is used only for login codes.

Events include welcome/profile prompt, membership purchase, appointment booking/cancellation, doctor review, offers, staff access and role changes. New doctor applications notify every active account whose role grants `providers.review`; patient cancellations notify the doctor as well as the patient.

Reference: [Firebase Admin messaging](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk).

## 12. Multiple administrators

There is no single-admin restriction. The seed account bootstraps access; additional administrators use their own registered accounts and credentials.

- **GET `/admin/admins`** — paginated administrator accounts; requires `roles.manage`.
- **POST `/admin/admins`** — `{ "userId": "EXISTING_USER_ID" }`; an existing active full administrator grants `admin` while preserving the target's other roles. Target must log in again or refresh after promotion.
- To remove admin access, use **PUT `/admin/users/:userId/roles`** with the desired remaining roles (e.g. `["user"]`).

Only full administrators can grant or change admin-account roles. A custom role with `roles.manage` cannot promote itself or another user to full admin. Self-role changes are blocked. Role changes re-check the actor's current database permissions while holding a transactional lock, preventing two administrators from concurrently removing each other's access and leaving no admin. Every change is audited and notifies the affected account.

For limited staff admins, create a custom role with selected permissions (e.g. `providers.review` and `reports.read`) and assign it using the existing role endpoints. Never share the bootstrap admin password among staff.

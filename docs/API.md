# API reference

Base URL: production `https://api.myturnindia.com/api/v1`; local development `http://localhost:4000/api/v1` (backend changes reach production only after a deploy). Send JSON and `Authorization: Bearer <accessToken>` unless marked public. Timestamps are ISO 8601 with `Z` or an explicit offset. Calendar **days** are `"YYYY-MM-DD"` and **times** `"HH:MM"` (24-hour), both local to the business (`timezone`, default `Asia/Kolkata`). Monetary values are integer paise. IDs are MongoDB ObjectId strings. Coordinates are always `[longitude, latitude]`. Mobile numbers are returned as `"+91XXXXXXXXXX"`; requests accept any common spelling (`98765 43210`, `09876543210`, `+91 98765-43210`) and reject anything that is not a 10-digit Indian mobile starting 6–9 (field rules and messages: section 1).

Success: `{ "success": true, "data": ... }`. Failure: `{ "success": false, "error": { "code": "...", "message": "...", "details": ..., "requestId": "..." } }`. `message` is user-facing copy that clients may show as is; switch on `code`. Paginated endpoints accept `page=1&limit=20` (maximum 100 unless stated), returning `{items,total,page,limit}`. Validation errors are 422 `VALIDATION_ERROR` (`details: [{field, message}]`), missing authentication 401, forbidden access 403, missing resource 404, conflicts 409 and rate limits 429. A request without a JSON body is validated as `{}`, so body-less actions (`/arrive`, `/cancel`, `/complete`, `queue/next`…) work from curl or Postman and a required field is named in `details`. A cut-off or non-JSON body is 400 `BAD_REQUEST`; a body over 64 KB is 413 `PAYLOAD_TOO_LARGE`. Every IP may make `API_RATE_LIMIT_PER_MINUTE` requests a minute to `/api` (default 200; 429 `RATE_LIMITED`), on top of the tighter sign-in limits below.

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
{"success":true,"data":{"otp":"482913","mobile":"+919876543210","expiresIn":300,"resendIn":30,"isNewUser":true}}
```

> **Temporary (owner decision, 2026-10-06, commit 269c518):** there is no SMS service yet, so **every** response includes the code as `otp`, whatever `SMS_PROVIDER` is. Anyone can then sign in as any number. **Remove `otp` from `requestOtp` in `src/modules/auth/otp.service.js` before launch** (and switch to `SMS_PROVIDER=msg91`). With `SMS_PROVIDER=response` the response also has `testCode` (the same code), which the web and app show in a "Your code (test mode)" popup.

`isNewUser` is `true` when no account has this number (always `true` for `signup` and `false` for `reset`). Rules: the code expires after `expiresIn` seconds (`OTP_TTL_SECONDS`, default 300); a new code for the same number is allowed after `resendIn` seconds (`OTP_RESEND_SECONDS`, 30–60); at most 5 codes per number per hour; per-IP limits apply as well.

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
{"mobile":"9876543210","code":"482913","name":"Asha Rawat","age":30,"gender":"female","password":"Asha-pass-2026","email":"asha@example.com","referralCode":"OPTIONAL","accountType":"business"}
```

`accountType` is the sign-up question "Joining as": `customer` (default) or `business`. It is stored as `user.accountIntent` (`"customer"` | `"business"`, returned in every `user` object). A new `business` account is an ordinary `user` account; the app then opens the business onboarding wizard (section 2.2) and the business only goes live after admin approval. An existing account keeps its intent (one created before this field existed takes the value sent). Any other value is `422 VALIDATION_ERROR`.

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
| `professionals` | object[] | the team, each with their own line (spec 2026-11-02): `[{ _id, name, role, photoUrl, isAvailable, sortOrder, currentToken, waitingCount }]` (active only, in `sortOrder`; `currentToken` = today's current token of that line, `waitingCount` = today's line). Empty: the business runs one line. Customers pick one (or "any") when booking and see each person's waiting count |
| `services` | object[] | the services (labs: tests) the business offers, `[{ _id, name, durationMinutes, pricePaise, sortOrder }]`, in `sortOrder`; missing or empty when none. Customers pick one or more when booking (3.1) and the token holds their summed duration |
| `experienceYears`, `consultationFeePaise` | number | optional (legacy clinic fields) |
| `hours` | object[] | always 7 entries, `day` 0 = Sunday … 6. `{day, isClosed, open?, close?, breakStart?, breakEnd?, sessions?}`. The day's working **sessions** are `sessions` (`[{start,end}]`, e.g. 10:00–13:00 and 17:00–20:00) when saved, otherwise open–close split by the break. Businesses that never saved hours get the defaults: Sunday closed, other days 10:00–19:00 with a 14:00–15:00 break |
| `slotMinutes` | number | always `10` (every slot is 10 minutes; kept for older clients) |
| `availability` | object | today's time slots (section 2.1): `{ date, lastBooked, nextSlot, nextSlots, remainingToday, isFull, isClosed }` |
| `avgServiceMinutes` | number | minutes per customer (default 15); used for analytics and the wait of old tokens without a slot |
| `isAcceptingTokens` | boolean | owner switch; `false` blocks all new bookings |
| `isPaused` | boolean | queue paused (blocks Join Queue and Call Next) |
| `isAvailable` | boolean | the owner's "Available / Not available" switch (default `true`) |
| `availableNow` | boolean | **effective availability**: `isAvailable` AND a session of today is running AND not paused. Booking for today needs it (`409 NOT_AVAILABLE`); show "Not available right now" when `false` |
| `availableUntil` | string \| null | end of the running session (ISO) when `availableNow`, else `null` |
| `nextAvailableAt` | string \| null | start of the next session (today or the next 7 days) when the business is switched on, not paused and between/after sessions; `null` when `availableNow` or switched off by hand |
| `isOpenNow` | boolean | open right now by `hours` (open day, between open and close, not in the break) |
| `currentToken` | number \| null | token number last called **today**; `null` before the first call of the day |
| `waitingCount` | number | today's tokens in the line (`arrived`, `waiting`, `confirmed`) |
| `rating` | number | 0 until reviews exist (round 2) |
| `timezone` | string | IANA |
| `nextSlotAt` | string \| null | legacy slot booking only |
| `distanceMeters` | number | only when the request sent coordinates |
| `queueEstimate` | object \| null | **lists only** (`GET /businesses`, `GET /providers`): what joining the queue now would mean for the caller, `{ reachableToday: true, queueWaitMinutes, travelMinutes, bufferMinutes: 2, waitMinutes, turnAt }` (the exact Join Queue turn, section 3.1; `turnAt` = its ISO start, any whole minute) with the **straight-line** travel estimate (section 3, `travelSource`; lists never call Google, however long the trip). **Too far for today** (the queue has a turn today without travel, but travel pushes the target past the last one): `{ reachableToday: false, queueWaitMinutes, travelMinutes, bufferMinutes: 2, waitMinutes: null, turnAt: null }`. Origin: the request's `latitude`/`longitude`, else the caller's profile location (`GET /businesses`; `GET /providers` uses only the sent coordinates). `null` without an origin or a business location, and when the queue can't be joined now (not accepting tokens, paused, closed, not available, no turns left even without travel). Show `waitMinutes` as the card's "Estimated wait", with "incl. N min travel" when `travelMinutes` > 0, and "Your turn around 1:25 PM" from `turnAt` (business-local); with `reachableToday: false` show only "Too far for today" and a "Book appointment" button |

**POST `/businesses` — 201** (Business Setup; owner = caller)

```json
{
  "type":"doctor","name":"Rawat Care Clinic","ownerName":"Dr Rawat","phone":"98765 43210","email":"optional@example.com",
  "address":{"line1":"Rajpur Road","city":"Dehradun","state":"Uttarakhand","postalCode":"248001","country":"India"},
  "location":{"type":"Point","coordinates":[78.03,30.32]},
  "bio":"Optional short description","clinicPhotoUrls":["https://…"],
  "avgServiceMinutes":10,"consultationFeePaise":30000,
  "hours":[{"day":0,"isClosed":true},{"day":1,"isClosed":false,"open":"10:00","close":"19:00","breakStart":"14:00","breakEnd":"15:00"},
           {"day":2,"isClosed":false,"sessions":[{"start":"10:00","end":"13:00"},{"start":"17:00","end":"20:00"}]}, "… one entry for every day 0–6 …"],
  "specialties":["cardiology"],"timezone":"Asia/Kolkata"
}
```

Required: `type, name, phone, address, location`. Optional: `ownerName` (defaults to the account name), `email, bio, clinicPhotoUrls` (≤10 HTTPS URLs), `avgServiceMinutes` (1–120, default 15), `consultationFeePaise` (consultation fee for clinics, starting price for other types; integer paise), `slotMinutes` (only `10` is accepted, "Time slots are always 10 minutes."; leave it out), `hours` (exactly 7 days; omit for the defaults; an open day sends either `open`/`close` with an optional break, or 1–6 `sessions` in order and not overlapping — `open`/`close` are then filled in from the first start and last end), `specialties` (keys of that type), `timezone`. Hours validation messages: `Closing time must be after opening time.`, `The break must start and end within opening hours.`, `Sessions must be in order and must not overlap.`, `Use sessions or a break, not both.`, `A session must end after it starts.`, `Please keep at least one day open.`, `Send each weekday once.`

Returns the **owner view**: the public shape plus `status` (`draft | pending | approved | rejected | suspended`), `ownerName, email, reviewedAt, reviewReason?, submittedAt?, currentTokenId, createdAt, updatedAt` and `onboarding` (section 2.2). With `BUSINESS_AUTO_APPROVE=true` (default) the business is `approved` and live at once (the account gains the `doctor` or `provider` role); with `false` it starts as a `draft` that needs its documents and `POST …/submit`, exactly like the onboarding wizard. Admins can always suspend. Errors: `409 BUSINESS_EXISTS` (one business per account; `details: {businessId, status}`), `422 INVALID_TYPE`, `422 INVALID_SPECIALTY`.

**GET `/businesses/mine`**: `{ owned: [owner view], staffMemberships: [{ business: {_id, name, type, businessCode}, permissions: [...] }] }`. Use `owned` for the mode switcher, to restore a stored business mode and to resume onboarding (`status`, `onboarding`). Draft/pending/rejected/suspended businesses are listed with their `status`; only `approved` ones can run a queue: every dashboard endpoint (tokens, queue, walk-ins, availability, analytics…) returns `404 PROVIDER_UNAVAILABLE` until then.

**PATCH `/businesses/:businessId`** — owner only (`403 OWNER_REQUIRED`): any subset of the create fields plus `isAcceptingTokens`. Works in every status except `pending` (`409 UNDER_REVIEW` "We're checking your documents. You can make changes after the review."); this is also the onboarding wizard's "save details" call. A new `type` removes uploaded documents that type does not ask for. Returns the owner view. Sending `hours` replaces all 7 days.

**Services** (owner only, `403 OWNER_REQUIRED`; any status except `pending`, `409 UNDER_REVIEW`; at most 50 per business, `422 TOO_MANY_SERVICES`). Each one is `{ name (1–80), durationMinutes (5–480), pricePaise (0–1,00,00,000, integer paise) }`. Every call returns the owner view with the full `services` list:

- **POST `/businesses/:businessId/services` — 201**: `{"name":"Haircut","durationMinutes":15,"pricePaise":10000}` adds one (`sortOrder` = last + 1).
- **POST `/businesses/:businessId/services/defaults`** (no body): adds the type's **standard menu** (`ProviderType.defaultServices`, also in `GET /providers/catalog` as `types[].defaultServices`: a barber's Hair Cut 15 min ₹100, Beard Trim…, a lab's CBC, Thyroid Profile, Ultrasound…; built into `src/modules/providers/menus.js` and stored per type by the seed; the built-in list is served until then) — every entry whose name the business does not list yet (case-insensitive), up to the 50 limit; prices and times are typical and editable. The owner view also carries `addedServices` (how many were added; `0` when nothing was missing). The web wizard calls it once for a new business, and the editor offers it while any of it is missing.
- **PATCH `/businesses/:businessId/services/:serviceId`**: any subset of the three fields (`404 NOT_FOUND` for an unknown service).
- **DELETE `/businesses/:businessId/services/:serviceId`**: removes it. Booked tokens keep their snapshot of the service, so history and today's line are unchanged.

**The team** (several doctors, barbers or staff under one business, one line each; owner only, `403 OWNER_REQUIRED`; any status except `pending`; at most 20, `422 TOO_MANY_PROFESSIONALS`). Each call returns the owner view, whose `professionals` also carries retired people (`isActive: false`) and the per-line `currentToken*` bookkeeping:

- **POST `/businesses/:businessId/professionals` — 201**: `{"name":"Dr Sharma","role":"Cardiologist","photoUrl":"https://…"}` (`role`, `photoUrl` optional).
- **PATCH `/businesses/:businessId/professionals/:professionalId`**: any of `name`, `role`, `photoUrl`, `isActive` (false retires: not listed, not bookable, kept for history), `isAvailable` (their own Available switch for the day: a named booking gets `409 PROFESSIONAL_UNAVAILABLE`, "any" skips them).
- **DELETE `/businesses/:businessId/professionals/:professionalId`**: `409 PROFESSIONAL_BUSY` "This person still has customers booked…" while they have active tokens from today on (retire instead). Past tokens keep the name they snapshotted.

As soon as one professional is active, **every new token belongs to one professional** (`Token.professional`, `professionalName`): overlap, exact queue turns, grid slots, swaps, "now serving" and the turn alerts are per line. Call Next needs `professionalId` (3.2); give turn and turn offers stay within a line.

**PATCH `/businesses/:businessId/availability`** — owner or staff with `queue.manage`: `{ "available": false }` → queue stats (section 3.1, with `isAvailable`, `availableNow`, `availableUntil`, `nextAvailableAt`). Switched off: no new online bookings for today (`409 NOT_AVAILABLE`), the customer card shows "Not available"; existing tokens stay, staff keep calling, adding walk-ins and managing tokens; later days stay bookable. It never switches itself back on: after the last session ends `availableNow` is `false` until the next session starts, but `isAvailable` stays as the owner left it.

**GET `/businesses`** — discovery (Home, Search, business list by category):

| query | notes |
|---|---|
| `type` | type key; omitted = every active type |
| `q` | case-insensitive substring of name, description, street, city or specialty, or a match on the category label (`lab`, `clinic`, `salon`) |
| `latitude`, `longitude` | both or neither; with them results are nearest first and carry `distanceMeters` |
| `radiusKm` | optional (≤200) limit when coordinates are sent |
| `openNow` | `true` keeps businesses open right now |
| `page`, `limit` | as usual |

Without coordinates results are highest `rating` first, then by name. Only **approved** businesses of active types are returned (drafts, pending, rejected and suspended ones never appear, and their detail, slots and booking are 404). Returns `{items: [public shape], total, page, limit}`; every item carries `queueEstimate` (see the table above: from the sent coordinates, else the caller's profile location, else `null`).

**GET `/businesses/:businessId`**: public shape of an approved business plus `queue` (the queue stats object below); 404 otherwise. Optional `latitude`/`longitude` add `distanceMeters`.

**GET `/businesses/by-code/:code`**: same as detail, looked up by `BUS100025`, or `MTD100025` for clinics (case-insensitive). 404 `NOT_FOUND` when no approved business has it.

### 2.1 Automatic time slots (every free 10-minute slot)

Slots are generated automatically from each day's sessions in **10-minute** pieces (10:00, 10:10, 10:20…), for every business. Nothing is stored for empty slots. Online (customer) and offline (walk-in) bookings share **one timeline per business per day**, in the business timezone (default `Asia/Kolkata`).

**The rule:** every slot of the day is listed with a `status`:

| status | meaning |
|---|---|
| `free` | can be booked, **including gaps** between bookings (e.g. 11:50 free between 11:40 and 12:00) |
| `taken` | a token's 10 minutes overlap it (any status except `cancelled`/`no_show`, online or offline). Queue turns start at any whole minute, so one turn (e.g. 13:25–13:35) makes two grid slots `taken` |
| `past` | it starts before now (a slot already running is past) |

Appointments and walk-ins can book any free slot (`slotStart`) of the 10-minute grid; without one they take the **earliest free** slot. **Queue tokens get an exact turn from the server** (section 3.1), not a grid slot: 10 minutes from the first whole minute at or after now + the clinic wait + travel + 2 minutes where 10 minutes fit, so they can sit between grid slots and the grid slots they overlap are `taken`. No two tokens of a business ever overlap. A cancelled or no-show token frees its time at once (it becomes a free gap). Bookable days: today and the next two days. Clients hide `past` slots and show `taken` ones disabled.

Every slot is `{ "start": "HH:MM", "end": "HH:MM", "startAt": ISO, "endAt": ISO }` (local times plus the exact instants); slots in `sessions[].slots` add `status`.

**GET `/businesses/:businessId/slots?date=YYYY-MM-DD[&services=id1,id2 | &minutes=N][&professional=id]`** (signed in; `date` defaults to today, `day` is an accepted alias). With a team, `professional` gives one person's line; left out (or `any`) the slots are the **union** across the people taking bookings (a slot is free when any of them has it free) and the answer's `professional` is `null` (else the person). `services` (ids of the business's services, comma-separated; `422 INVALID_SERVICE` for another business's) or `minutes` (1–480) give the **booking's length**: a free grid slot the whole length does not fit from (the slots it would cover are not all free, or it would run past the session's end) is listed as `taken`, and `next`, `remaining`, `remainingToday` and `isFull` follow; the answer carries `holdMinutes` (the length used, `10` by default). Send the customer's chosen services here so the picker only offers times that work:

```json
{"date":"2026-10-05","slotMinutes":10,"isClosed":false,"isBookable":true,"hasEnded":false,"isFull":false,"remainingToday":26,
 "isAvailable":true,"availableNow":true,"availableUntil":"2026-10-05T07:30:00.000Z","nextAvailableAt":null,"canBook":true,
 "sessions":[
   {"start":"10:00","end":"13:00","startAt":"2026-10-05T04:30:00.000Z","endAt":"2026-10-05T07:30:00.000Z",
    "slots":[{"start":"10:00","end":"10:10","startAt":"2026-10-05T04:30:00.000Z","endAt":"2026-10-05T04:40:00.000Z","status":"past"},
             {"start":"11:10","end":"11:20","startAt":"…","endAt":"…","status":"taken"},
             {"start":"11:20","end":"11:30","startAt":"…","endAt":"…","status":"free"},"… every slot of the session (18 for 3 hours)"],
    "lastBooked":{"start":"12:00","end":"12:10","startAt":"…","endAt":"…"},
    "next":[{"start":"11:20","end":"11:30","startAt":"…","endAt":"…"},"… up to 5 free"],"remaining":8},
   {"start":"17:00","end":"20:00","startAt":"…","endAt":"…","slots":["… 18 slots …"],"lastBooked":null,"next":["17:00 … 17:40"],"remaining":18}],
 "lastBooked":{"start":"12:00","end":"12:10","startAt":"…","endAt":"…"},
 "next":[{"start":"11:20","end":"11:30","startAt":"…","endAt":"…"},"… the day's first 5 free slots"],
 "days":[{"day":"2026-10-05","isOpen":true,"slots":["11:20","11:30","11:50","12:10","…every free start time…"]}]}
```

| field | meaning |
|---|---|
| `sessions[].slots` | every slot of the session with its `status` (empty when the date is not bookable) |
| `sessions[].next`, `remaining` | the session's first 5 free slots and how many are free |
| `next` | the day's first 5 free slots (across sessions); `next[0]` is what "take the next slot" gets |
| `lastBooked` | the latest booking of the session `next[0]` is in (the day's latest when nothing is free), or `null` |
| `remainingToday` | free grid slots left on `date` (a slot a queue turn overlaps is not free; queue turns can still fit between grid slots, so check `queueEstimate` / the estimate for the queue) |
| `isClosed` | no sessions that day (closed weekday) |
| `isFull` | open, not over, but no free slot left |
| `hasEnded` | every session of the day is over |
| `isBookable` | `date` is today or one of the next two days |
| `isAvailable`, `availableNow`, `availableUntil`, `nextAvailableAt` | the business's effective availability right now (section 2) |
| `canBook` | a customer can book on `date` right now: accepting tokens, bookable open day with a free slot, and for today `availableNow` |
| `days` | older clients: without `date`, today and the next two days; each day's free start times |

**`availability` on business list and detail records** (today, one compact object; show "Next 11:20 · 26 left today"):

```json
"availability":{"date":"2026-10-05",
  "lastBooked":{"start":"12:00","end":"12:10","startAt":"…","endAt":"…"},
  "nextSlot":{"start":"11:20","end":"11:30","startAt":"…","endAt":"…"},
  "nextSlots":["… the same 5 as next …"],"remainingToday":26,"isFull":false,"isClosed":false}
```

### 2.2 Business onboarding (draft → documents → submit → admin review)

```mermaid
stateDiagram-v2
  [*] --> draft: POST /businesses/onboarding
  draft --> pending: POST /businesses/:id/submit (details + required documents)
  pending --> approved: admin review
  pending --> rejected: admin review (reason)
  rejected --> pending: fix (PATCH, documents) + submit
  rejected --> approved: admin review
  approved --> suspended: admin review (reason)
```

Only `approved` businesses are public, bookable and can use the dashboard. Details can be changed while `draft` or `rejected` (`pending`: `409 UNDER_REVIEW`). Documents can be added or replaced while `draft`, `rejected`, `pending` or `approved` (`onboarding.canEditDocuments`), not while `suspended` (`409 INVALID_STATE`); one added after submitting notifies reviewers ("Document added"). Removing: while draft/rejected, or later only if the document isn't required (`409 DOCUMENT_REQUIRED`). With `BUSINESS_DOCUMENTS_REQUIRED=false` (the default for now) every document is `required:false` (also in `/providers/catalog`), `missingDocuments` is `[]`, and submit needs only the details.

**POST `/businesses/onboarding` — 201** (wizard step 1, the business type; any create field from section 2 may be sent too, all optional except `type`):

```json
{"type":"lab"}
```

→ owner view with `status: "draft"`. `phone` defaults to the account's mobile and `ownerName` to its name; `location` may be missing until submit. `409 BUSINESS_EXISTS` (`details: {businessId, status}`) when the account already has one: resume it from `GET /businesses/mine`. `422 INVALID_TYPE`.

**`onboarding` on owner views** (also in the admin list):

```json
"onboarding":{"status":"draft","submittedAt":null,"canEdit":true,"canSubmit":false,
  "missingDetails":["address","location"],
  "missingDocuments":[{"key":"lab_photo","label":"Lab photo"}],
  "requiredDocuments":[{"key":"lab_licence","label":"Lab registration or licence (or NABL certificate)","required":true,"help":"Your lab registration, licence or NABL certificate.","uploaded":true,"fileName":"licence.pdf"},"…"]}
```

`missingDetails` checks `name, phone, address, location`; `missingDocuments` lists the `required: true` documents not uploaded yet.

**GET `/businesses/:businessId/required-documents`** (owner, or an admin with `providers.review`): `{ businessId, type, typeLabel, ...onboarding }`. The list comes from `ProviderType.requiredDocuments` (seeded; editable at `/admin/provider-types`):

| type | documents (`key`: label; * = required) |
|---|---|
| `doctor` | `medical_registration`*: Medical registration certificate (State Medical Council / NMC); `degree_certificate`*: Degree certificate (MBBS, BDS, MD…); `photo_id`*: Government photo ID (Aadhaar, PAN or Passport); `clinic_photo`*: Clinic photo (outside or inside); `clinic_registration`: Clinic registration certificate |
| `lab` | `lab_licence`*: Lab registration or licence (or NABL certificate); `photo_id`*; `lab_photo`*: Lab photo |
| `salon`, `barber` | `shop_licence`*: Shop & Establishment licence or GST certificate; `photo_id`*; `shop_photo`*: Shop photo |
| `mobile_service` | `shop_licence`: Shop licence or GST certificate (optional); `photo_id`*; `shop_photo`* |

**Uploading a document** (three calls; see 2.3 for the storage drivers):

1. **POST `/uploads/presign`** `{ "purpose":"business_document", "documentType":"lab_licence", "contentType":"application/pdf", "sizeBytes":182044, "fileName":"licence.pdf", "businessId":"optional, default your own business" }` →
   ```json
   {"driver":"s3","method":"PUT","uploadUrl":"https://bucket.s3.ap-south-1.amazonaws.com/businesses/6ac1…/lab_licence/2f0c…e1.pdf?X-Amz-…","headers":{"Content-Type":"application/pdf"},"expiresIn":300,"key":"businesses/6ac1…/lab_licence/2f0c…e1.pdf","businessId":"6ac1…","maxBytes":10485760}
   ```
2. **PUT** the file bytes to `uploadUrl` with exactly `headers` (no `Authorization` header) within `expiresIn` seconds.
3. **POST `/businesses/:businessId/documents` — 201** `{ "documentType":"lab_licence", "key":"…from step 1…", "fileName":"licence.pdf", "contentType":"application/pdf", "sizeBytes":182044 }` → the document list (below). The server checks the stored object (HeadObject): it must exist with the same size and content type. One file per `documentType`: a new one replaces the old (whose file is deleted).

Rules: content types `image/jpeg`, `image/png`, `image/webp`, `application/pdf`; at most 10 MB; `documentType` must be in the type's list; owner only; `draft`/`rejected` only.

| status | code | message |
|---|---|---|
| 422 | `UNSUPPORTED_FILE_TYPE` | Please upload a JPG, PNG, WEBP or PDF file. |
| 422 | `FILE_TOO_LARGE` | This file is bigger than 10 MB. Please choose a smaller one. |
| 422 | `INVALID_DOCUMENT_TYPE` | This document is not needed for your type of business. |
| 422 | `INVALID_UPLOAD_KEY` | This upload does not belong to this document. Please upload the file again. |
| 422 | `UPLOAD_NOT_FOUND` | We couldn't find the uploaded file. Please upload it again. |
| 422 | `UPLOAD_MISMATCH` | The uploaded file doesn't match. Please upload it again. |
| 404 | `BUSINESS_NOT_FOUND` | Create your business first, then add its documents. (presign without a business) |
| 403 | `OWNER_REQUIRED` | not the owner |
| 409 | `INVALID_STATE` | suspended (documents can't be changed while paused) |
| 409 | `DOCUMENT_REQUIRED` | removing a required document after submitting (replace it instead) |
| 503 | `UPLOADS_UNAVAILABLE` | storage not configured (production without S3) |

**GET `/businesses/:businessId/documents`** (owner, or an admin with `providers.review`; others `403 FORBIDDEN`):

```json
{"businessId":"6ac1…","status":"draft","items":[
  {"_id":"6ad0…","documentType":"lab_licence","label":"Lab registration or licence (or NABL certificate)","required":true,
   "fileName":"licence.pdf","contentType":"application/pdf","sizeBytes":182044,"uploadedAt":"…",
   "url":"https://…presigned GET, valid 5 minutes…","urlExpiresIn":300}]}
```

Request the list again for fresh URLs. Show images inline and open PDFs in a new tab.

**DELETE `/businesses/:businessId/documents/:documentId`** (owner; `draft`/`rejected`) → the document list.

**POST `/businesses/:businessId/submit`** (owner) → owner view with `status: "pending"`, `submittedAt`; `reviewReason` is cleared and every reviewer (`providers.review`) gets a `provider_application` notification. Errors: `422 DETAILS_MISSING` "Please fill in your business name, phone, address and location." (`details.missing: ["address", …]`), `422 DOCUMENTS_MISSING` "Please upload: Lab photo." (`details.missing: [{key, label}]`), `409 UNDER_REVIEW` (already pending). An approved business returns its owner view unchanged.

After the review the owner gets a `provider_review` notification (`resourceId` = business id): approved → "Your business is approved" / "{name} is now live. Customers can find you and book tokens."; rejected → "Your business needs changes" / "We could not approve {name}: {reason} Please fix it and submit again." (`reviewReason` on the owner view). Show the pending screen whenever `status` is `pending`.

### 2.3 File storage (`UPLOAD_DRIVER`)

- `s3` (production): private bucket `AWS_S3_BUCKET` in `AWS_REGION` (credentials `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, or the default AWS chain). Keys: `${AWS_S3_PREFIX}businesses/{businessId}/{documentType}/{uuid}.{jpg|png|webp|pdf}`. Upload and view URLs are presigned for 5 minutes; nothing is public. The bucket needs CORS for `PUT` from the web origin with the `Content-Type` header.
- `local` (default when AWS is not configured and `NODE_ENV` is not production; refused in production): files under `./uploads` (git-ignored). `uploadUrl` is `…/api/v1/uploads/local/<key>?expires=…&signature=…` (a signed 5-minute PUT, like S3; no Bearer token). View `url`s are `…/api/v1/uploads/local/<key>` and need the **Bearer token** of the owner or a reviewer (`401`/`403` otherwise).
- Production without S3: uploads are off (`503 UPLOADS_UNAVAILABLE`).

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
| `pending`, `confirmed`, `arrived` (appointment) | change slot (customer, same route) | `pending` (`arrived` stays `arrived` when moved within the same day) | owner: booking "Appointment moved" |
| any (queue token) | change slot (customer) | refused: `409 QUEUE_TOKEN_NO_SLOT` | none |
| `called`, or first in line (`waiting`, or a `confirmed` appointment) | running late (customer, once per token) | `called` → `waiting` (queue) / `confirmed` (appointment); otherwise unchanged | first candidate: offer "A turn is free now"; customer: booking "Running late noted" (no candidate: "Your place is kept"); owner: queue "Running late" (only when the turn is offered) |
| in the line, offered a turn | accept offer (customer) | unchanged; the two tokens swap slots | taker: turn "You're next"; late customer: booking "Your new time"; owner: queue "Turn swapped" |
| in the line, offered a turn | decline offer / no answer in 3 min / cancel | unchanged | next candidate: offer "A turn is free now"; with nobody left the late customer: booking "Your place is kept" |
| `called`, or first in line | give turn (business) to another token in the line | `called` → `waiting` / `confirmed` (slots swapped); the other token → `called` | late customer: booking "Your new time"; the other: turn "It's your turn now" |
| `waiting`, `confirmed` (today) | arrive (customer: "I have reached"; or business: Mark Arrived) | `arrived` | customer action only → owner: queue "Customer has arrived" |
| first in line | Call Next (business) | `called` (a first-in-line token running late with an open offer is skipped: its turn is given to the next in line, as give turn) | turn "It's your turn now" |
| `waiting`, `confirmed`, `arrived`, `skipped`, `called` (today) | call (business: Call / Recall) | `called` | turn "It's your turn now" (from `skipped`: "You are being called again") |
| `called` | complete (business) | `completed` | none |
| `called` | skip (business) | `skipped` | queue "Your token was skipped" |
| `called`, `skipped` | no-show (business) | `no_show` | queue "Marked as no-show" |
| `pending`, `waiting`, `confirmed`, `arrived` | cancel (customer) | `cancelled` | owner: queue "Token cancelled" |

Calling anyone (Call Next or call) first **completes** whoever is still `called` that day. The line order is by time slot (`slotStart`, then number): `arrived`, `waiting` and `confirmed` tokens; `pending` is never in the line. An arrived customer can be called out of turn with `/tokens/:id/call`. After every queue change each customer in today's line with `TURN_ALERT_AHEAD` (default 2) or fewer people ahead gets one turn notification "It's almost your turn" (once per token). Repeating an action that already happened returns the token unchanged; any other invalid move is `409 INVALID_STATE` with a user-facing message.

**Wait estimate (one formula, computed by the server):** `peopleAhead` = tokens before this one in the line (active tokens of today with an earlier `slotStart`) + 1 if someone else is being served; `estimatedWaitMinutes = max(slotStart − now, 0)` in minutes (`peopleAhead × avgServiceMinutes` for old tokens without a slot); `leaveInMinutes` follows `leaveBy`: queue tokens `max(estimatedWaitMinutes − travelMinutes (0 when unknown) − 2, 0)`, appointments `max(estimatedWaitMinutes − 10, 0)`. It works the same for exact queue turns and grid slots. For someone joining the queue now use `GET /businesses/:id/queue/estimate` (3.1); queue stats' `estimatedWaitMinutes` is the clinic wait (the estimate's `queueWaitMinutes`).

**Token shape**

| field | notes |
|---|---|
| `_id`, `business`, `user?`, `createdBy` | `user` is absent for walk-ins |
| `tokenCode` | `"TKN0007-RC"`: **show this big everywhere a token appears**. `TKN` + the day's serial number (4 digits, `0001` for the day's first token, in booking order) + `-` + the first two letters of the business name (`RC` at Rawat Care Clinic, `ZE` at Zeta Diagnostics), unique per business per service day (also on walk-ins); a token moved to another day gets that day's next serial. Tokens made before 2026-11-03 keep their `TKN910MT` codes; `null` only on tokens made before codes existed |
| `tokenNumber`, `tokenLabel` | `7`, `"A7"`: the internal booking sequence (kept for ordering and older clients) |
| `type` | `queue` or `appointment` |
| `serviceDay`, `slot`, `slotStart`, `slotEnd` | day of the token and the time it holds (`"11:20"`, ISO start and end): 10 minutes, or the summed duration of its `services`. A grid slot for appointments and walk-ins, an exact turn at any whole minute for queue joins (`"13:25"`); older tokens may have no slot |
| `professional`, `professionalName` | the doctor / barber the token is with (their id and name at booking); absent on a business with one line. Show "With Dr Sharma" |
| `services`, `totalDurationMinutes`, `totalPricePaise` | the services picked at booking, `[{ service, name, durationMinutes, pricePaise }]` (a snapshot: later edits of the business's services don't change it), with their sums; missing / `null` when none were picked. Show "Haircut, Facial · ₹620 · 45 mins" on token screens and business lists |
| `status` | see above |
| `customerName`, `customerPhone?`, `isWalkIn`, `note?` | name/mobile are snapshots taken at booking |
| `distanceMeters`, `travelMinutes` | number \| null: road distance and minutes to reach the business from the customer's location (sent with the booking or the refresh, else the profile location); `null` without a location (walk-ins) |
| `travelSource` | `"google"` (Routes API computeRoutes, driving, TRAFFIC_AWARE live traffic) \| `"estimate"` (road distance = straight line × 1.3; the first 10 km at 20 km/h and the rest at 60 km/h, rounded up, at least 1 min: 1.4 km → 5 min, 78 km → 30 + 68 = 98 min, 2,460 km ≈ 41 h; used without a key or when Google fails or takes over 3 s, and always on lists) \| `null` |
| `travelComputedAt` | when travel was last computed (ISO) or `null` |
| `leaveBy` | ISO or `null`: queue tokens `slotStart − travelMinutes − 2 min`, appointments `slotStart − travelMinutes − 10 min` (null without a slot or a travel time). Highlight it within 10 minutes |
| `queueEstimate` | queue tokens joined by a customer: `{ queueWaitMinutes, travelMinutes, bufferMinutes, waitMinutes }`, how the turn was chosen at join (a snapshot; `queueWaitMinutes` is the clinic wait, `travelMinutes` is `0` when no location was known; the turn itself is `slotStart`); `null` for appointments, walk-ins and older tokens |
| `lateAt`, `lateMoves` | "Running late": when the customer used it (ISO or `null`) and how many times (`0` or `1`) |
| `canMoveLate` | customer views only: `POST /tokens/:id/late` is allowed right now (3.3). Show "Running late? Move me to the next turn" when `true` |
| `lateOffer` | customer views only, on a token that ran late: its latest turn offer, `{ "status": "open", "expiresAt": ISO }`, `{ "status": "taken", "endedReason": "taken" }` or `{ "status": "ended", "endedReason": "nobody" \| "arrived" \| "cancelled" \| "given" }` (also `ended` / `nobody` when nobody else was waiting); `null` otherwise |
| `offer` | customer views: on a token currently offered someone's turn, `{ expiresAt, turnAt, businessName }` (`turnAt` = the time they would get), else `null`. Business views: on a late token with an open offer, `{ offeredToName, expiresAt }`, else `null` |
| `recommendation` | string \| null: advice for the business type, copied at booking (e.g. "Please reach 10 minutes before your slot and bring all your previous reports and prescriptions.") |
| `confirmedAt?, arrivedAt?, calledAt?, completedAt?, skippedAt?, noShowAt?, rescheduledAt?, cancelledAt?, cancelledBy?, cancellationReason?, alertSentAt?, createdAt, updatedAt` | transition times |
| `isExpired` | still active but its day has passed (never served); show it under history |
| `businessDetails` | public business shape, or `null` |
| `live` | for today's tokens in the line or being served, otherwise `null`: `{ currentToken, isPaused, slotStart, slotEnd, peopleAhead, estimatedWaitMinutes, leaveInMinutes, isYourTurn, isAlmostYourTurn }` (`isAlmostYourTurn` = `peopleAhead ≤ TURN_ALERT_AHEAD`) |
| `customer` | business views only: `{_id, name, mobile, myTurnId}` or `null` for walk-ins |

New fields and notification types may be added over time: clients ignore what they don't know.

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
{"type":"queue","idempotencyKey":"UUID","latitude":12.948,"longitude":77.625,"services":["<serviceId>","<serviceId>"],"professional":"<professionalId> | any"}
{"type":"appointment","day":"2026-10-06","slotStart":"2026-10-06T04:30:00Z","note":"Optional, ≤500 characters","idempotencyKey":"UUID"}
```

`type` defaults to `queue` (a token for today, `waiting`); `appointment` is for `day` (today … today + 2; derived from an ISO `slotStart` when `day` is left out) and starts `pending`. Optional **`services`** (ids of the business's `services`, each once, ≤20; `422 INVALID_SERVICE` "Choose services this business offers."): the token snapshots them (`services`, `totalDurationMinutes`, `totalPricePaise`) and **holds their summed duration** (at least 10 minutes) instead of one slot: a queue turn of that length (the gap search below uses it), or, for an appointment, the chosen grid slot plus the following minutes, which must all be free and end inside the session (`SLOT_TAKEN` otherwise; "take the next slot" means the first slot it fits from). The same services change the idempotent replay's inputs. Optional **`professional`** (a team member's id, or `any` / left out) on a business with a team: a named person's line (`422 INVALID_PROFESSIONAL` for an unknown or retired one, `409 PROFESSIONAL_UNAVAILABLE` when switched off), or **any available**: a queue joiner goes to whoever's earliest reachable turn is soonest (two customers at a two-barber salon both get 09:02), an appointment on a chosen slot goes to someone who has it free (fewest bookings first), "take the next slot" takes the earliest across the team. The token says who (`professional`, `professionalName`). Without `services` every token holds **10 minutes** of the day (section 2.1):

- **Join Queue (`type: queue`) has no time picker: the server gives the token an exact turn** (spec 1.1a, not a grid slot). With now = the server clock rounded up to the whole minute, and a *gap* = the first whole minute at or after a time where 10 minutes fit inside a session without overlapping any token (a collision moves to that token's end; past a session's end it moves to the next session's start):
  - `queueWaitMinutes` (the clinic wait) = minutes from now until the gap at now; **0 when the doctor is free now**;
  - `travelMinutes` from the sent `latitude`/`longitude`, else the profile location (Google Routes, falling back to the straight-line estimate); 0 without either;
  - target = now + `queueWaitMinutes` + `travelMinutes` + **2 minutes** (`QUEUE_BUFFER_MINUTES`);
  - the turn is the **gap at the target**, `slotStart` to `slotStart + 10 min`, at any whole minute (`slot` = its `"HH:MM"`); `waitMinutes` = minutes until it starts ("Your turn in about N min").

  Example: at 1:21 PM with nobody waiting, a customer 0.5 km away (2 min) gets 0 + 2 + 2 = 4 min, a turn at 1:25 PM; one 1.4 km away (5 min) gets 0 + 5 + 2 = 7 min, 1:28 PM. With three people ahead until 1:51 PM, 0.5 km is 30 + 2 + 2 = 34 min, 1:55 PM. The token stores `queueEstimate` (the four numbers) and the travel fields; the list card, the estimate and the token show the same turn for the same travel. **`slotStart` / `slot` are accepted and ignored for queue tokens** (older app versions still send them); a retry with the same key returns the same token. **Too far for today** (spec 1.1b: a gap exists at now + `queueWaitMinutes` + 2, so the queue has a turn for someone already there, but none at the target) → `409 TOO_FAR_TODAY` "You can't reach {business name} before it closes today. Book an appointment for another day." (checked after the business checks and before `NO_SLOTS_LEFT`; no `details`). No gap left today even without travel → `409 NO_SLOTS_LEFT` "No queue turns are left today. Book an appointment for another day." (with `details.availability`).
- **Book Appointment:** `slotStart` (`"HH:MM"` on the token's day, or an ISO date-time; `slot` is the older alias) may be **any free slot** of that day's 10-minute grid, gaps included (a slot a queue turn overlaps is `taken`); without it the token takes the earliest free slot. Booking for **today** needs the business to be available now (`availableNow`, section 2); later days only need an open day. Optional `latitude`/`longitude` (JSON numbers, both or neither) are the customer's current location for the travel time (default: the profile location). Token numbers stay sequential in booking order; every token gets a `tokenCode`. The response is the token, with `slot` ("11:20"), `slotStart`, `slotEnd`, `tokenCode`, travel, `leaveBy` and `recommendation`:

```json
{"success":true,"data":{"_id":"…","type":"queue","serviceDay":"2026-10-05","tokenCode":"TKN910MT","tokenNumber":9,"tokenLabel":"A9","status":"waiting",
  "slot":"11:14","slotStart":"2026-10-05T05:44:00.000Z","slotEnd":"2026-10-05T05:54:00.000Z","isWalkIn":false,
  "distanceMeters":2400,"travelMinutes":12,"travelSource":"google","travelComputedAt":"2026-10-05T04:30:00.000Z","leaveBy":"2026-10-05T05:30:00.000Z",
  "queueEstimate":{"queueWaitMinutes":60,"travelMinutes":12,"bufferMinutes":2,"waitMinutes":74},"lateAt":null,"lateMoves":0,"canMoveLate":false,"lateOffer":null,"offer":null,
  "recommendation":"Please reach 10 minutes before your slot so you don't lose your turn.","…":"…",
  "live":{"currentToken":null,"isPaused":false,"slotStart":"2026-10-05T05:44:00.000Z","slotEnd":"2026-10-05T05:54:00.000Z","peopleAhead":8,"estimatedWaitMinutes":74,"leaveInMinutes":60,"isYourTurn":false,"isAlmostYourTurn":false}}}
```

Slot errors carry the day's fresh availability (the `GET …/slots` object) so the app can re-render the choices at once:

```json
{"success":false,"error":{"code":"SLOT_TAKEN","message":"That time slot has just been booked. Please pick another free slot.","details":{"availability":{"date":"2026-10-05","next":[{"start":"11:30","end":"11:40","startAt":"…","endAt":"…"},"…"],"…":"…"}},"requestId":"…"}}
```

Two simultaneous bookings never get the same slot and never overlap: every booking, slot move and swap of a business runs one after another (each transaction first bumps the business's `queueVersion`, so a concurrent one is retried on fresh data). A queue join or a "take the next slot" booking that loses a race is placed again automatically (a queue join may then get `NO_SLOTS_LEFT`); one for a specific `slotStart` gets `SLOT_TAKEN`. Reuse the same `idempotencyKey` on retries: the same request returns the original token (status 201); different inputs with that key → `409 IDEMPOTENCY_MISMATCH`.

| status | code | message |
|---|---|---|
| 404 | `BUSINESS_UNAVAILABLE` | not approved / unknown |
| 409 | `NOT_ACCEPTING_TOKENS` | This business is not accepting tokens right now. |
| 409 | `QUEUE_PAUSED` | The queue is paused right now. Please try again in a little while. (queue only) |
| 409 | `NOT_AVAILABLE` | This business is not available right now. Please try again later or book for another day. (booking for today while `availableNow` is false: switched off, between or after today's sessions, or before the first one) |
| 409 | `TOKEN_CODES_EXHAUSTED` | This business has no token codes left for this day. Please pick another day. (all 1000 codes used that day) |
| 409 | `BUSINESS_CLOSED` | This business is closed today. / …closed on that date. Please pick another day. (no sessions that day) |
| 422 | `DAY_REQUIRED` | appointment without `day` (or an ISO `slotStart`) |
| 422 | `INVALID_DAY` | appointments: today and the next two days only; a queue join that sends a `day` other than today ("Queue tokens are for today…") — it is never silently booked for today |
| 409 | `SLOT_TAKEN` | appointments: `slotStart` is already booked (status `taken`); `details.availability` |
| 409 | `SLOT_UNAVAILABLE` | appointments: `slotStart` is off the 10-minute grid, past, outside the sessions or not on a bookable day; `details.availability` |
| 409 | `TOO_FAR_TODAY` | queue: You can't reach {business name} before it closes today. Book an appointment for another day. (the queue has a turn today without travel, but none at now + clinic wait + travel + 2 min; checked after the business checks, before `NO_SLOTS_LEFT`; no `details`) |
| 409 | `NO_SLOTS_LEFT` | queue: No queue turns are left today. Book an appointment for another day. (no 10-minute gap left today at or after the target, even without travel). Appointments: All time slots for this day are booked. Please pick another day. / Booking has closed for this day. Please pick another day. `details.availability` |
| 409 | `TOKEN_ALREADY_ACTIVE` | You already have a token here today. (one active token per customer per business per service day) |
| 403 | `SUBSCRIPTION_REQUIRED` | only when `REQUIRE_SUBSCRIPTION=true` |

**GET `/businesses/:businessId/queue/estimate[?latitude=&longitude=][&services=id1,id2][&professional=id]`** (signed in; `lat`/`lng` aliases; both or neither; `services` as for booking, so the turn is for their summed duration; `professional` as for booking: the answer's `professional` `{_id, name, role, …}` is the person the turn is with, the one named or the soonest for "any", `null` on a single-line business, and `professionals` is how many the business has; `peopleAhead` counts that line) — the exact turn Join Queue would give the caller **now**, computed exactly as joining (above, the same function), for the join page's "Your estimate" box (refresh it every 60 s; again when the services change). The answer also carries `services` (the snapshot, `[]` without any), `totalDurationMinutes`, `totalPricePaise` (`null` without services) and `holdMinutes` (the turn's length, `10` by default). At 12:30 PM with the doctor free at 12:40, 10 min of travel: 10 + 10 + 2 → a turn at 12:52:

```json
{"queueWaitMinutes":10,"travelMinutes":10,"distanceMeters":2300,"travelSource":"google","bufferMinutes":2,
 "waitMinutes":22,"turnAt":"2026-10-05T07:22:00.000Z","slot":"12:52","leaveBy":"2026-10-05T07:10:00.000Z",
 "peopleAhead":3,"locationUsed":"device"}
```

- `locationUsed`: `device` (coordinates sent), `profile` (the profile location) or `none` (neither, or the business has no location). With `none`, travel counts as 0 and `travelMinutes`, `distanceMeters`, `travelSource` are `null` (show "Add your location to include travel time").
- Travel uses Google Routes with the straight-line fallback (Google answers are cached 5 minutes per place, so polling from the same place does not call Google again).
- `queueWaitMinutes`: the clinic wait ("Next free turn in 10 min"), 0 when the doctor is free now.
- `turnAt` / `slot`: the exact turn joining would get (ISO, `"HH:MM"`; any whole minute, not the 10-minute grid); `waitMinutes`: minutes until it ("Your turn in about 22 min") = `queueWaitMinutes + travelMinutes + 2` unless that time is taken (then the next gap); minutes count from now rounded up to the minute. `leaveBy` = `turnAt − travelMinutes − 2 min` (travel 0 with `none`), never `null` ("Leave now" once it has passed); `peopleAhead`: tokens in the line before that turn + 1 if someone is being served.
- Errors are exactly those of joining, with the same messages (table above), in this order: `404 BUSINESS_UNAVAILABLE`, `409 NOT_ACCEPTING_TOKENS`, `409 QUEUE_PAUSED`, `409 BUSINESS_CLOSED`, `409 NOT_AVAILABLE`, then `409 TOO_FAR_TODAY` (the caller can't reach the business before it closes today; a blocking error on the Join page, like `NO_SLOTS_LEFT`), then `409 NO_SLOTS_LEFT`. Without a location travel is 0, so `TOO_FAR_TODAY` needs `device` or `profile`. It does not check the membership or an existing token.

**GET `/tokens/mine?page=1&limit=20[&latitude=&longitude=]`**: `{ active: [token], history: {items: [token], total, page, limit} }`. `active` (up to 50, by day then slot time, each with `live`) feeds the Active/Upcoming tabs (Active = `type: queue` or today; Upcoming = later days); `history` (newest first) holds completed, cancelled, skipped, no-show and expired tokens.

**GET `/tokens/:tokenId[?latitude=&longitude=]`**: the customer's own token (with `live`), or for the owner/staff (`queue.manage` or `appointments.read`) the business view. Others `403 FORBIDDEN`. Poll every 10–15 s on Live Queue.

**Travel refresh** (both endpoints): with `latitude`/`longitude` (aliases `lat`/`lng`; both or neither) the server recomputes the travel fields of the caller's own active tokens whose travel is older than 60 seconds and stores them. Google answers are cached for 5 minutes per (origin rounded to about 100 m, business), so polling from the same place makes no extra Google calls. The business's view never refreshes it.

**POST `/tokens/:tokenId/cancel`**: `{ "reason": "optional" }` (or no body). Own token only (`403 FORBIDDEN`); `409 INVALID_STATE` once finished (a `called` token can still be cancelled, section 20); a second cancel is a no-op that returns the cancelled token. Cancelling frees the day, so the customer may book again (new number). Cancelling a token from an earlier day that was never served (`isExpired`) just tidies it: the owner gets no "Token cancelled" notification. A customer running late who cancels ends their open turn offer (`cancelled`); a customer being offered a turn who cancels counts as declining it (3.3).

**POST `/tokens/:tokenId/reschedule` (Change slot, by the token's own customer; appointments only)**: same route and body as the business's reschedule (3.2): `{ "day": "2026-10-05", "slotStart": "11:30" }` (`day` required; `slotStart` "HH:MM" or ISO, or the older `slot`; leave both out for the day's earliest free slot). When the caller is the token's customer it is a slot change and returns the **customer** token view (like cancel); anyone else goes through the business reschedule (owner or staff; other accounts `403 FORBIDDEN`).

- **Queue tokens can't change their slot:** `409 QUEUE_TOKEN_NO_SLOT` "Queue tokens get the next turn automatically. If you can't make it, use Running late." Hide Change slot for `type: queue` and offer Running late (3.3).
- **Who and when:** own appointment only, while `pending`, `confirmed` or `arrived` and its day has not passed. The business must be approved and taking tokens.
- **Day rules (as for booking):** today … today + 2 (an open day; today also needs `availableNow`).
- **The new slot:** any free slot of that day (the token's own slot does not count as booked); its current slot is `409 SAME_SLOT`. Slot errors carry `details.availability` as for booking. The customer may not already hold another active token at this business that day.
- **After the change:** the appointment goes back to `pending` (`confirmedAt` cleared) for the business to confirm the new time; an `arrived` appointment moved within the same day stays `arrived`, moved to another day it is `pending` with `arrivedAt` cleared. `rescheduledAt` is set and the turn alert is re-armed (`alertSentAt` cleared). Another day gives a number from that day's sequence and keeps the `tokenCode` unless that day uses it.
- **Notification to the owner** (not the customer): `booking` "Appointment moved" ("Asha moved token TKN910MT to 2026-10-06 at 11:30. Please confirm the new time."). Times are the slot's `"HH:MM"`, as in the other queue notifications.

| status | code | message |
|---|---|---|
| 403 | `FORBIDDEN` | another customer's token (from the business access check) |
| 409 | `QUEUE_TOKEN_NO_SLOT` | Queue tokens get the next turn automatically. If you can't make it, use Running late. |
| 404 | `BUSINESS_UNAVAILABLE` | This business is not taking tokens (not approved) |
| 409 | `INVALID_STATE` | You are already being served. (`called`) / This booking can no longer be changed. (finished, cancelled, or its day has passed) |
| 409 | `NOT_ACCEPTING_TOKENS` | This business is not accepting tokens right now. |
| 422 | `INVALID_DAY` | Appointments can be booked for today and the next two days. |
| 409 | `BUSINESS_CLOSED` | This business is closed on that date. Please pick another day. |
| 409 | `NOT_AVAILABLE` | This business is not available right now. Please try again later or book for another day. (a move to today) |
| 409 | `SAME_SLOT` | This is already your slot. |
| 409 | `SLOT_TAKEN` | That time slot has just been booked. Please pick another free slot. (a concurrent clash: "…Please pick another one."); `details.availability` |
| 409 | `SLOT_UNAVAILABLE` / `NO_SLOTS_LEFT` | as for booking; `details.availability` |
| 409 | `TOKEN_ALREADY_ACTIVE` | You already have a token here today. (another active token that day) |
| 409 | `TOKEN_CODES_EXHAUSTED` | another day with all 1000 codes used |

**POST `/tokens/:tokenId/arrive`**: "I have reached" by the customer (notifies the owner) — or Mark Arrived when called by the owner/staff. Today's `waiting`/`confirmed` tokens only (`pending` → `409 INVALID_STATE` "The business has not confirmed this appointment yet."). A customer running late who arrives ends their open turn offer (`endedReason: arrived`).

**GET `/businesses/:businessId/queue`** — queue stats, cheap enough to poll every 10–15 s (there is no push stream; poll while the screen is visible and refetch after each action):

```json
{"businessId":"6ac1…34","day":"2026-10-04","currentToken":1,"isPaused":false,"isAcceptingTokens":true,"isOpenNow":true,
 "isAvailable":true,"availableNow":true,"availableUntil":"2026-10-04T07:30:00.000Z","nextAvailableAt":null,
 "avgServiceMinutes":10,"slotMinutes":10,"waitingCount":1,"arrivedCount":0,"issuedToday":2,
 "nowServing":{"tokenNumber":1,"tokenLabel":"A1","tokenCode":"TKN042MT","slotStart":"2026-10-04T04:30:00.000Z","slotEnd":"2026-10-04T04:40:00.000Z"},
 "lastBooked":{"start":"10:10","end":"10:20","startAt":"…","endAt":"…"},"nextSlot":{"start":"10:20","end":"10:30","startAt":"…","endAt":"…"},"remainingToday":32,
 "estimatedWaitMinutes":20,"updatedAt":"2026-10-03T18:44:01.630Z"}
```

`estimatedWaitMinutes` = the clinic wait for someone joining the queue now: minutes until the doctor's first free 10 minutes (0 when free now; the same number as the estimate's `queueWaitMinutes`, without travel); when no turn is left today it falls back to `(waitingCount + serving) × avgServiceMinutes`. `nextSlot` is the next free grid slot for an appointment or walk-in (a slot overlapped by a queue turn is not free), so it can be later than the clinic wait. `nowServing` is `null` when nobody is being served. Customer names are never in this public object.

### 3.2 Business endpoints (owner, or staff with the `queue.manage` permission; reads also accept `appointments.read`)

Anyone else gets `403 FORBIDDEN`; a business that is not approved returns `404 PROVIDER_UNAVAILABLE`.

**GET `/businesses/:businessId/tokens`**: query `day` (default today) or a `from`/`to` day range, `status` (one status or a comma list, e.g. `waiting,arrived`), `professional` (one person's line), `code` (a token code like `TKN0001-RC` or an older `TKN910MT`, case-insensitive; searches every day unless `day`/`from`/`to` is given; `422` for another format), `page`, `limit` (≤500, default 200). Sorted by day, then slot time, then number. Returns `{ items: [token, business view], total, page, limit, day, queue }` (`day` is `null` for ranges; `queue` = queue stats). Drives Manage Queue (today, active statuses), Biz Appointments (Today / Upcoming = `from` tomorrow / Past = `to` yesterday) and history.

**POST `/businesses/:businessId/queue/next`** — Call Next, body `{ "professionalId": "<id>" }` on a business with a team (whose next customer; `422 PROFESSIONAL_REQUIRED` without it, `422 INVALID_PROFESSIONAL`), no body otherwise: `{ completed: token|null, called: token|null, queue }`. Only that line's customer is completed and called; two professionals can be serving at the same time. Completes whoever is being served, then calls the first in line and sets `currentToken`. When the first in line is **running late with an open turn offer**, it is skipped: its turn is given to the next in line (as give turn below: the two swap slots, the offer ends with `given`, the next one is called), so the usual button does the sensible thing. When nobody is waiting but someone was being served, that customer is completed and `called` is `null`. Errors: `409 QUEUE_PAUSED`, `409 QUEUE_EMPTY` ("Nobody is waiting in the queue right now.").

**POST `/tokens/:tokenId/give-turn`** — `{ "toTokenId": "<token id>" }`: "Give this turn to…". `tokenId` is the token whose turn is given away: the one being called or the first in line today (usually a customer running late); `toTokenId` is any other token in today's line (`waiting`, `confirmed`, `arrived`; walk-ins included). The two swap `slot`/`slotStart` (numbers and codes stay; each keeps its own length, so `slotEnd` = the new start + its minutes; with different lengths the new times are checked against the day's other bookings and the sessions: `409 SWAP_NOT_POSSIBLE` "These two turns have different lengths and cannot be swapped right now." refuses a swap that would overlap or run past closing, and the same applies to accepting a turn offer), any open offer of `tokenId` ends (`given`), a called `tokenId` goes back to the line (`waiting`, or `confirmed` for an appointment), then `toTokenId` is called as with `/call` (whoever else is being served is completed). The customer of `tokenId` gets booking "Your new time" ("Rawat Care Clinic gave your turn to another customer. Your new time is 12:52 PM. Token TKN910MT."); the other gets turn "It's your turn now". Returns `{ "given": token, "called": token }` (business views). Errors: `409 INVALID_STATE` ("Only the customer being called or first in line can give their turn to someone else."), `422 INVALID_TOKEN` ("Choose another customer in today's line." — not another token of this business in today's line, the same token, or someone in another professional's line), `422 VALIDATION_ERROR` without `toTokenId`.

**POST `/businesses/:businessId/queue/pause`**: `{ "paused": true }` or `false` → queue stats.

**POST `/businesses/:businessId/walk-ins` — 201** (offline booking):

```json
{"customerName":"Ravi Kumar","mobile":"optional mobile (alias customerPhone)","slotStart":"optional HH:MM or ISO","day":"optional YYYY-MM-DD","services":["optional service ids"],"professional":"optional id | any","note":"optional","idempotencyKey":"optional UUID"}
```

→ token (business view, `isWalkIn: true`, `tokenCode`, `slot`/`slotStart`/`slotEnd`, `recommendation`; travel fields `null`; with `services` the snapshot and totals, and the token holds their summed duration as in 3.1). It shares the online timeline: without `slotStart` it takes the earliest free slot; `slotStart` may be any free slot, so an offline patient can go into a gap (`409 SLOT_TAKEN` / `SLOT_UNAVAILABLE` / `NO_SLOTS_LEFT` with `details.availability`, as for customers). Today by default → `waiting`, `type: queue`; another bookable `day` (today + 2) → `confirmed`, `type: appointment` (`422 INVALID_DAY`, `409 BUSINESS_CLOSED`). Allowed while paused or switched off (`isAvailable: false`).

**POST `/tokens/:tokenId/call`** (Call / Recall), **`/complete`**, **`/skip`**, **`/no-show`**, **`/confirm`**, **`/reject`** — no body; each returns the token (business view). Rules in the transition table. Calling a customer who is running late ends their open turn offer (`arrived`); skip and no-show end it too (`cancelled`). Pending appointment requests are handled with **confirm**, **reschedule** (Change time, below) and **reject**.

**POST `/tokens/:tokenId/reschedule`**: `{ "day": "2026-10-06", "slot": "11:30" }` (or `slotStart`; leave both out for the day's earliest free slot) for `pending`/`confirmed` appointments; any free slot of the new day (the token's own slot does not count as booked; availability is not required). The token is then `confirmed` and the customer gets booking "Appointment rescheduled"; the business view is returned. Moving to another day gives the token a number from that day's sequence and keeps its `tokenCode` unless that day already uses it (then a new one). Errors: `409 INVALID_STATE` ("Only pending or confirmed appointments can be rescheduled."), `422 INVALID_DAY` ("Appointments can be moved to today or the next two days."), `409 BUSINESS_CLOSED`, the slot errors with `details.availability`, `409 TOKEN_ALREADY_ACTIVE`. When the caller is the token's **own customer**, the same route is the customer's Change slot instead (3.1).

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

### 3.3 Running late and turn offers

"It's my turn but I'm not there yet": the customer taps **Running late** and their turn is offered to the next people in the line, one at a time. Constants (`queue.logic.js`): `OFFER_MINUTES = 3`, `LATE_MOVES_PER_TOKEN = 1`.

**POST `/tokens/:tokenId/late`** — no body; the token's customer only (`403 FORBIDDEN`). Returns the customer view (with `lateMoves`, `lateAt`, `lateOffer`). `canMoveLate` on the customer view says whether it is allowed now:

- today's token, `type: queue` or a `confirmed` appointment;
- `called`, or first in line (`line[0]`: next after whoever is being served);
- not checked in (`arrived`, or called after arriving);
- not used before (`lateMoves < 1`).

| status | code | message |
|---|---|---|
| 403 | `FORBIDDEN` | another customer's token |
| 409 | `LATE_NOT_ALLOWED` | You can only move once per token. |
| 409 | `LATE_NOT_ALLOWED` | You can do this when it's nearly your turn. (not called nor first in line; a pending appointment) |
| 409 | `LATE_NOT_ALLOWED` | You're already checked in. |
| 409 | `LATE_NOT_ALLOWED` | This booking can no longer be changed. (finished, or another day) |

Effect (one queue change): `lateMoves` + 1, `lateAt` = now; a `called` token goes back to `waiting` (queue) / `confirmed` (appointment), `calledAt` is cleared and "Now serving" stops pointing at it (`currentToken` → `null`). The first **candidate** gets an open offer for 3 minutes. Candidates, in call order after the late token: tokens in today's line (`waiting`, `confirmed`, `arrived`) that have an account (walk-ins can't answer; the business can give them the turn) and have not declined this offer.

- With a candidate: candidate → `offer` "A turn is free now" ("A turn at Rawat Care Clinic is free now. Do you want it? You have 3 minutes.", `resourceId` = the candidate's own token); late customer → `booking` "Running late noted" ("We're offering your turn to the next person. If they take it, you get their time."); owner → `queue` "Running late" ("Asha (TKN910MT) is running late. Offering the turn to the next person.").
- Without one: no offer; late customer → `booking` "Your place is kept" ("Nobody else is waiting, so your place is kept. Please come as soon as you can."); the move is still used and `lateOffer` reads `{ "status": "ended", "endedReason": "nobody" }`.

**POST `/tokens/:tokenId/offer/accept`** — `tokenId` = the candidate's own token (their customer only, `403 FORBIDDEN`). Needs an open, unexpired offer to that token, with both tokens still in the line; otherwise `409 OFFER_GONE` "This turn has already been taken or the offer has ended." (also for a tap after `expiresAt`, even before the sweeper runs, and for the loser of two racing accepts). The two tokens **swap** `slot`, `slotStart`, `slotEnd` (`tokenNumber` and `tokenCode` stay): the taker gets the late customer's time and the late customer gets the taker's. The offer becomes `taken` (`takenBy`, `endedReason: taken`); the late token gets `rescheduledAt` (its Live updates show "Slot changed") and its turn alert is re-armed. Late customer → `booking` "Your new time" ("Riya took your turn. Your new time is 12:52 PM. Token TKN910MT."); taker → `turn` "You're next" ("You're next at Rawat Care Clinic. Please head there now."; this is the taker's turn alert, so no "It's almost your turn" follows); owner → `queue` "Turn swapped" ("Riya took Asha's turn."). Returns the taker's customer view.

**POST `/tokens/:tokenId/offer/decline`** — same caller rules: "Keep my time". The candidate keeps their time and the offer moves to the next candidate (new `offeredTo`, `offeredAt`, `expiresAt` = now + 3 min, and an `offer` notification to them). With no candidate left the offer ends (`ended`, `nobody`) and the late customer gets `booking` "Your place is kept" ("Nobody could take your turn. Please come as soon as you can."). Returns the candidate's customer view. An expired or ended offer → `409 OFFER_GONE`.

**No answer:** an in-process sweeper in each API instance (started by `src/server.js`, every 30 s) moves on every open offer whose `expiresAt` has passed, as a decline by the current candidate. Each move is one conditional update on `{ _id, status: "open", offeredTo: <current>, expiresAt: { $lt: now } }` inside the queue change, so several instances never move one offer twice. A candidate who cancels their token also counts as declining.

**Offers end** when the late customer arrives (`arrived`), is called after all (`arrived`), cancels, is skipped or marked no-show (`cancelled`), or their turn is given away (`given`: give-turn or Call Next). No notification is sent for these.

**Where clients see it:** the late token's customer view has `lateOffer` (status strip: open "Offering your turn to the next person…", taken "Your new time is …", ended "Your place is kept…"); the candidate's views (`GET /tokens/:id`, `GET /tokens/mine`) have `offer: { expiresAt, turnAt, businessName }` until it expires; the business token list has `lateAt` and `offer: { offeredToName, expiresAt }` on the late row. Without push (Android has none yet), offers are seen only while the app is open, and the 3-minute timer moves the offer on.

**`TurnOffer` record:** `business`, `serviceDay`, `lateToken`, `slotStart` (the late token's slot when it started), `status` (`open | taken | ended`), `offeredTo`, `offeredAt`, `expiresAt`, `declined[]` (declined or timed out), `takenBy`, `endedReason` (`taken | nobody | arrived | cancelled | given`), timestamps; at most one open offer per late token (partial unique index).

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

Returns the subscription after verifying the signature, fetching the payment, and checking captured status/amount/currency/order. An authorized-but-not-captured payment returns 409; activation can subsequently occur through the capture webhook (section 4.1).

**GET `/billing/orders`**, **GET `/billing/subscriptions`**: paginated own records. Subscription `status=active` alone does not mean coverage is current: check `startAt <= now < endAt`, or use the booking eligibility endpoint. Future renewals are stored as consecutive periods. A fully refunded membership has `status=revoked` with `revokedAt` and `revokedReason: "refunded"`. Orders may carry webhook data: `failedAttempts`, `lastPaymentError {paymentId, code, description, source, step, reason, at}`, `refunds[{refundId, paymentId, amountPaise, currency, at}]` and `refundStatus` (`partial` or `full`, for the payment that paid the order).

### 4.1 Razorpay webhook

**POST `/billing/webhook` — Razorpay only, no bearer token, not rate limited.** URL: `https://api.myturnindia.com/api/v1/billing/webhook`. The web proxy blocks this path, so Razorpay must call the API host directly.

Request: the raw JSON body exactly as Razorpay sent it, with headers `X-Razorpay-Signature` (hex HMAC-SHA256 of the **raw body** with the webhook secret; the route reads the body with `express.raw`, before `express.json`, so it is never re-serialised) and `x-razorpay-event-id` (unique per event).

| Reply | When |
|---|---|
| 200 `{"received":true}` | Signature valid and the event is stored (new, or a redelivery of one still `pending`/`failed`). Processing happens **after** the reply |
| 200 `{"received":true,"duplicate":true}` | That event id was already `processed` or `ignored`: nothing is done again |
| 400 `INVALID_SIGNATURE` | The signature matches neither `RAZORPAY_WEBHOOK_SECRET` nor `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` (or is missing) |
| 400 `INVALID_EVENT` | Signed, but not a JSON object with an `event` name |
| 503 `WEBHOOK_UNAVAILABLE` | `RAZORPAY_WEBHOOK_SECRET` is not set |

Why it replies first: Razorpay expects a 2xx **within 5 seconds**. A non-2xx reply or a timeout is retried with exponential backoff for 24 hours, after which Razorpay **disables the webhook**. So the fast path only verifies, parses and upserts a `WebhookEvent` (keyed by `x-razorpay-event-id`, or `sha256:<body hash>` if the header is missing); it makes no gateway calls. Because a 200 stops Razorpay retrying, our own retry job takes over (below).

Processing (idempotent and order-independent; Razorpay sends duplicates and may deliver events out of order):

| Event | Effect |
|---|---|
| `payment.captured`, `order.paid` | Fetch the payment from Razorpay, then the same activation as `/billing/verify` (one subscription per order). Already paid with that payment: no-op. A payment that is already refunded, or an order paid by a different payment, is ignored |
| `payment.failed` | Counted once per payment id on the order (`failedAttempts`) and kept as `lastPaymentError` (an older failure never replaces a newer one). The order stays `created` so the customer can retry checkout. Ignored once the order is paid |
| `refund.processed`, `payment.refunded` | The refund is stored once on the order. If the payment that paid the order is now **fully** refunded, its subscription becomes `revoked` and the customer gets a `subscription_revoked` notification ("Membership refunded"). A partial refund is only recorded (`refundStatus: partial`) |
| `payment.authorized` | Stored only; activation waits for the capture |
| anything else, or an order that is not in our database | `ignored` (a shared Razorpay account can send events for other apps) |

A processing error marks the event `failed` (`attempts`, `lastError`). `billing.service.retryPendingWebhooks` reprocesses `pending`/`failed` events that are over a minute old and have fewer than 8 attempts, with exponential backoff (1, 2, 4 … 64 minutes). It runs once when the API starts and every minute in `npm run worker:notifications`, so **run that worker in production even without Firebase**. Events are kept 90 days (TTL on `receivedAt`).

**Razorpay Dashboard setup** (Accounts & Settings → Webhooks → Add New Webhook; do it separately in Test and Live mode):
1. Webhook URL `https://api.myturnindia.com/api/v1/billing/webhook`.
2. Secret: a long random string (for example `openssl rand -hex 32`), different from the API key secret. Put the same value in the backend's `RAZORPAY_WEBHOOK_SECRET` and restart the API.
3. Active events: `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, `payment.refunded` (optional: `payment.authorized`).
4. Optional alert email for failures. Save, then use Razorpay's test delivery to check for a 200.

**Rotating the secret:** set `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` to the current secret and `RAZORPAY_WEBHOOK_SECRET` to the new one, deploy, then change the secret in the Dashboard. Retries of older events are still signed with the old secret and keep working. Clear `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` after 24 hours (Razorpay's retry window). If the webhook was disabled after repeated failures, fix the cause and re-enable it in the Dashboard.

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
| `queueEstimate` | object \| null | **lists only** (`GET /businesses`, `GET /providers`): what joining the queue now would mean for the caller, `{ reachableToday: true, queueWaitMinutes, travelMinutes, bufferMinutes: 2, waitMinutes, turnAt }` (the exact Join Queue turn, section 3.1; `turnAt` = its ISO start, any whole minute) with the **straight-line** travel estimate (section 3, `travelSource`; lists never call Google, however long the trip). **Too far for today** (the queue has a turn today without travel, but travel pushes the target past the last one): `{ reachableToday: false, queueWaitMinutes, travelMinutes, bufferMinutes: 2, waitMinutes: null, turnAt: null }`. Origin: the request's `latitude`/`longitude`, else the caller's profile location (`GET /businesses`; `GET /providers` uses only the sent coordinates). `null` without an origin or a business location, and when the queue can't be joined now (not accepting tokens, paused, closed, not available, no turns left even without travel). Show `waitMinutes` as the card's "Estimated wait", with "incl. N min travel" when `travelMinutes` > 0, and "Your turn around 1:25 PM" from `turnAt` (business-local); with `reachableToday: false` show only "Too far for today" and a "Book appointment" button |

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
- **GET `/admin/providers?status=pending&type=lab`** — paginated businesses with private onboarding details; `providers.review`. `status` is `draft | pending | approved | rejected | suspended`. Each item adds `ownerAccount` (`{_id, name, mobile, email, myTurnId, accountIntent}`), `onboarding` (section 2.2) and `documents` (the document list of section 2.2 with 5-minute view `url`s; local driver: API paths that need the admin's Bearer token).
- **GET `/admin/providers/:providerId`** — one business in the same shape (the review page and document viewer); `providers.review`.
- **PATCH `/admin/providers/:providerId/review`** — `{ "status":"approved" }` or `{ "status":"rejected", "reason":"The licence photo is blurry." }`; `providers.review`. `reason` (≤500) is required to reject or suspend ("Please give a reason.") and optional to approve. Allowed transitions: pending → approved/rejected; rejected → approved; approved → suspended; suspended → approved/rejected; a `draft` (not submitted) cannot be reviewed (`409 INVALID_STATE`). The owner gets a `provider_review` notification (section 2.2). Suspension preserves existing appointments but blocks new discovery/operations.
- **GET/POST `/admin/permissions`** — create `{ "key":"custom.read", "description":"Read a future module" }`; `roles.manage`.
- **GET `/admin/roles`** — `roles.manage`.
- **PUT `/admin/roles/:key/permissions`** — `{ "permissions":["reports.read"] }`; creates/updates custom role. Keys must already exist in the permission catalog. Protected `admin` role cannot be edited. The customer/business roles `user`, `doctor`, `provider` can't get admin permissions (`422 ROLE_NOT_ASSIGNABLE`; `[]` is allowed) and any permission stored on them is ignored. **GET `/admin/roles`** items include `assignable` (false for `admin`, `user`, `doctor`, `provider`).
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
{"key":"salon","label":"Salon","active":true,"sortOrder":3,"recommendation":"Please reach 10 minutes before your slot so you don't lose your turn.",
 "requiredDocuments":[{"key":"shop_licence","label":"Shop & Establishment licence or GST certificate","required":true,"help":"Either document is fine."},{"key":"photo_id","label":"Government photo ID (Aadhaar, PAN or Passport)","required":true}]}
```

`sortOrder` (integer 0–1000, optional) sets the order in the catalog and on the Home category row; new types default to 100. `recommendation` (≤500) is copied onto new tokens; `requiredDocuments` (≤20, unique `key`s `[a-z][a-z0-9_]`) is the onboarding list (section 2.2). Re-running `npm run seed` resets the five seeded types' `label` and `sortOrder` to the values in section 5 (it never changes `active`) and fills `recommendation`/`requiredDocuments` only where they are missing, so admin edits stay. `GET /providers/catalog` returns both fields on each type.

**`/admin/specialties`** (`catalog.manage`)

```json
{"key":"haircare","label":"Hair care","providerType":"salon","questions":["Question 1?","Question 2?","Question 3?","Question 4?","Question 5?"],"active":true}
```

Provider type must exist. Shared provider onboarding currently requires certificate/registration fields for every type; add domain-specific validators before launching a non-medical provider type. AI intake uses a medical prompt for `doctor` and a generic service-intake prompt for every other type.

## 9. Notifications

**GET `/notifications`**: paginated own in-app notifications, newest first. Optional filters: `unreadOnly=true`, `type` (e.g. `broadcast`), `resourceId` (e.g. a token id: the Live Queue screen shows the latest `broadcast` notifications for its token).

Queue notification types (`resourceId` = token id): `booking` (You joined the queue, Booking requested, Appointment confirmed / declined / rescheduled, Running late noted, Your place is kept, Your new time; to owners: New appointment request, Appointment moved — a customer changed an appointment's slot and it waits for confirmation again), `turn` (It's your turn now, You are being called again, It's almost your turn, You're next), `offer` (A turn is free now: someone's turn is offered to this token for 3 minutes; `resourceId` = the offered customer's own token), `queue` (Your token was skipped, Marked as no-show; to owners: Customer has arrived, Token cancelled, Running late, Turn swapped; older records may have Slot changed), `broadcast` (title = business name). Open the Turn Alert sheet for `turn` notifications; route `offer` and the others to the token's Live Queue (an `offer` record from before this release may point at a coupon: if the token is not found, stay in the inbox). Membership coupon notifications now use type `coupon` ("An offer for you", `resourceId` = the coupon id). Unknown types must not break the inbox.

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

Run the worker as a separately supervised process/container with the same MongoDB configuration as the API. In a container, mount the credential file at the configured path. The API itself does not need Firebase credentials. Do not expose the service-account file to clients or commit it. Without Firebase credentials the worker still runs: it also retries Razorpay webhook events (section 4.1), so run it in production either way.

The worker claims jobs atomically, recovers expired two-minute processing leases, retries transient failures with exponential backoff up to five attempts, records successful token hashes, and removes invalid/expired tokens. Jobs without active registered devices are `skipped`; they remain in the inbox but are not retroactively pushed after device registration. `sent` means FCM accepted delivery, not that the user saw it. Terminal `failed` jobs remain inspectable in MongoDB; there is no automatic retry after the attempt limit. Older notifications without queue fields are not automatically pushed.

Delivery is at least once: a crash after FCM accepts a message but before MongoDB records success can cause a duplicate push. Clients should deduplicate on `data.notificationId`. Push content is generic and excludes medical details/cancellation reasons; fetch the authenticated inbox for the actual message. Exception: `turn` and `offer` notifications are time-critical: they are sent with high Android priority and their title as the body (titles carry no business or health details, e.g. "A turn is free now"), and every push carries `data.type` and `data.resourceId` (the token id) so the app can open the Turn Alert or Live Queue directly. Turn pushes are skipped for users with `preferences.turnAlerts=false`. Logging out/unregistering cannot recall a push already handed to FCM. Scheduled reminders and email are not included; SMS is used only for login codes.

Events include welcome/profile prompt, membership purchase, appointment booking/cancellation, doctor review, coupons (`coupon`), staff access and role changes. New doctor applications notify every active account whose role grants `providers.review`; patient cancellations notify the doctor as well as the patient.

Reference: [Firebase Admin messaging](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk).

## 12. Multiple administrators

There is no single-admin restriction. The seed account bootstraps access; additional administrators use their own registered accounts and credentials.

- **GET `/admin/admins`** — paginated administrator accounts; requires `roles.manage`.
- **POST `/admin/admins`** — `{ "userId": "EXISTING_USER_ID" }`; an existing active full administrator grants `admin` while preserving the target's other roles. Target must log in again or refresh after promotion.
- To remove admin access, use **PUT `/admin/users/:userId/roles`** with the desired remaining roles (e.g. `["user"]`).

Only full administrators can grant or change admin-account roles. A custom role with `roles.manage` cannot promote itself or another user to full admin. Self-role changes are blocked. Role changes re-check the actor's current database permissions while holding a transactional lock, preventing two administrators from concurrently removing each other's access and leaving no admin. Every change is audited and notifies the affected account.

For limited staff admins, create a custom role with selected permissions (e.g. `providers.review` and `reports.read`) and assign it using the existing role endpoints. Never share the bootstrap admin password among staff.

## 13. Pincode lookup

**GET `/geo/pincode/:pincode`** (signed in; six digits not starting with 0, else `422 VALIDATION_ERROR` "Enter a valid 6-digit pincode.") — the city and state of an Indian pincode from the India Post directory (`api.postalpincode.in`, no key), for address forms that fill City and State as soon as the pincode is typed (the user can still edit them). Answers are cached in memory for a day.

```json
{"pincode":"248001","city":"Dehradun","district":"Dehradun","state":"Uttarakhand","area":"Rajpur","offices":["Rajpur","Dehradun GPO"]}
```

`city` is the district; `area` is the first post office's name and `offices` lists them all. Errors: `404 PINCODE_NOT_FOUND` "We could not find this pincode. Please check it." (India Post has no entry), `502 GATEWAY_ERROR` "We could not look up this pincode right now. Please type your city." (India Post down or slower than 4 s).

**Profile location:** `PATCH /users/me` accepts `location` (`{ "type": "Point", "coordinates": [longitude, latitude] }`), the saved position the server uses as the travel origin whenever a booking, estimate or token refresh carries no coordinates. The web app saves it once the browser's location permission is granted (asked once, in-app) and refreshes it when the device moved about 250 m or more.

## 14. Favourite doctors and barbers

The customer's favourites (`User.favouriteProfessionals`, `[{ business, professional }]`, on `GET /users/me` and every session response) are starred and listed first when booking at that business.

- **PUT `/users/me/favourites/professionals`** `{"businessId":"…","professionalId":"…"}` → the user (`404 BUSINESS_UNAVAILABLE`, `422 INVALID_PROFESSIONAL` for a retired or unknown person). Adding twice keeps one entry.
- **DELETE `/users/me/favourites/professionals/:businessId/:professionalId`** → the user (no error when it was not a favourite).

**Queue stats with a team** (`GET /businesses/:id/queue`, business detail `queue`, every business-side list): `professionals[]` with, per active person, `{ _id, name, role, photoUrl, isAvailable, sortOrder, currentToken, waitingCount, arrivedCount, nowServing, estimatedWaitMinutes (that line's clinic wait), nextSlot, remainingToday }`; the business-wide `estimatedWaitMinutes` is the soonest line's. Business lists keep one `queueEstimate`: the best line's.

## 15. Follow-ups (the doctor sets "come back in N days")

Spec `docs/superpowers/specs/2026-11-03-follow-ups-reports-referrals-design.md`. A customer never picks the cheaper "Follow-up visit" themselves: the doctor sets the follow-up after a visit, the customer is reminded the day before, and when they book on the follow-up day the visit is booked **as the follow-up automatically**, at the follow-up fee.

**The follow-up service.** Any service may be flagged `isFollowUp: true` (`POST`/`PATCH /businesses/:id/services`; the clinic's standard menu has "Follow-up visit", 10 min, ₹200, flagged). Customers cannot send a flagged service in `services` (`422 FOLLOW_UP_ONLY` "Follow-up visit is booked automatically when your follow-up is due."); walk-ins may. Clients hide it from the picker.

**POST `/tokens/:tokenId/follow-up`** (owner or staff with `queue.manage`; the visit must be `called` or `completed`, else `409 INVALID_STATE`) — `{"afterDays":10,"note":"Bring the ECG report"}` or `{"dueDay":"2026-11-13"}` (exactly one of `afterDays` 1–365 / `dueDay`; `dueDay` later than today, else `422 INVALID_DAY`). Any open follow-up of the same customer at the business, or from the same visit, is cancelled first. Returns the follow-up and tells the customer (`follow_up` notification "Follow-up set"):

```json
{"_id":"…","business":"…","professional":"…","professionalName":"Dr Sharma","user":"…","customerName":"Ramesh","fromToken":"…","dueDay":"2026-11-13","afterDays":10,"note":"Bring the ECG report","status":"pending","remindAt":"2026-11-12T03:30:00.000Z","expiresAt":"2026-11-17T18:30:00.000Z","window":{"from":"2026-11-12","to":"2026-11-16"},"dueNow":false,"serviceName":"Follow-up visit","servicePricePaise":20000,"businessDetails":{…}}
```

- `window` is `dueDay − 1 … dueDay + 3` (`FOLLOW_UP_BEFORE_DAYS`, `FOLLOW_UP_AFTER_DAYS`): a booking on any of those days counts. `status`: `pending` → `reminded` (the reminder went out) → `used` (booked) | `missed` (window over) | `cancelled`.
- **The reminder:** a sweeper (`createFollowUpSweeper`, every 15 minutes, started in `server.js`) sends "Follow-up tomorrow" at 09:00 in the business's time zone the day before (`remindAt`), and marks follow-ups past their window `missed`.
- **Booking inside the window** (`POST /businesses/:id/tokens`, the estimate too): the token's `services` become the business's follow-up service (whatever was sent), `isFollowUp: true`, `followUp` (the id); the follow-up becomes `used`. Rejecting or cancelling that token releases the follow-up back to `pending`. `GET …/queue/estimate` carries `followUp: {_id, dueDay, applied}` (`null` without one) so the join page can say "Follow-up due · booked as Follow-up visit at ₹200".
- Token views carry `isFollowUp` and `followUpSet` (`{_id, dueDay, status, note, afterDays, window}`: the follow-up set *from* this visit), on customer and business lists alike.

**DELETE `/follow-ups/:followUpId`** (the customer it is for, or the business's `queue.manage`) → the cancelled follow-up; `404 NOT_FOUND`.

**GET `/users/me/follow-ups[?business=<id>]`** → the customer's open follow-ups (`pending`, `reminded`), soonest first, each with `businessDetails` (the public business) — My bookings lists them with "Book now" on the due day.

**GET `/businesses/:businessId/follow-ups[?from&to&status=pending,reminded,used,missed,cancelled]`** (`queue.manage` or `appointments.read`) → the business's follow-ups by due day (default: the open ones from today).

## 16. Lab reports (upload, open, send on WhatsApp)

A lab attaches the report file to the customer's booking; the customer is told and opens it in the app; the lab sends it on WhatsApp with one tap. Files follow the document rules (JPG, PNG, WEBP or PDF, ≤10 MB; section 2.3's storage drivers, key `businesses/{businessId}/report_{tokenId}/{uuid}.{ext}`).

1. **POST `/uploads/presign`** `{"purpose":"report","tokenId":"…","contentType":"application/pdf","sizeBytes":120000,"fileName":"thyroid.pdf"}` (owner or `queue.manage` of the booking's business) → `{driver, method, uploadUrl, headers, key, tokenId, maxBytes}` as for documents (`422 UNSUPPORTED_FILE_TYPE` / `FILE_TOO_LARGE`, `503 UPLOADS_UNAVAILABLE`). PUT the bytes to `uploadUrl` with exactly `headers`.
2. **POST `/tokens/:tokenId/report`** `{"key":"…","fileName":"thyroid.pdf","contentType":"application/pdf","sizeBytes":120000}` (same access; the booking must not be `pending`, `cancelled` or `no_show`: `409 INVALID_STATE`) → **201** with the business view of the token. The key must belong to this booking (`422 INVALID_UPLOAD_KEY`) and the stored file must exist and match (`422 UPLOAD_NOT_FOUND`, `UPLOAD_MISMATCH`). A second upload replaces the first (the old file is removed). The customer gets a `report` notification "Your report is ready" (`resourceId` = the token).
3. Token views carry `report` without the storage key: `{fileName, contentType, sizeBytes, uploadedAt, readyAt, sentAt, sentCount, ready}` (`null` before an upload); clients check `ready`.

**GET `/tokens/:tokenId/report`** (the customer who booked, the lab, or `providers.review`; `404 NOT_FOUND` until uploaded, `403 FORBIDDEN` otherwise) → `{url, expiresIn, download, fileName, contentType, sizeBytes, readyAt, …}`: `url` is a 5-minute view link (an S3 presigned GET, or the local driver's authenticated `/uploads/local/…` path), `download` the signed public link below (the Android app opens that one in the browser).

**GET `/tokens/:tokenId/report/whatsapp`** (the lab) → `{"phone":"+919903333333","url":"https://wa.me/919903333333?text=…","message":"Hello Ramesh, your report from City Diagnostics (Thyroid Profile) is ready. Download it here (valid 7 days): https://…/api/v1/reports/<tokenId>/download?exp=…&sig=…","link":"https://…/download?exp=…&sig=…"}`. The client opens `url` (WhatsApp with the message prefilled to the customer's number). Counts as sent (`report.sentAt`, `sentCount` + 1). `404 NOT_FOUND` before an upload, `422 NO_PHONE` when the booking has no mobile number.

**GET `/reports/:tokenId/download?exp=<unix seconds>&sig=<HMAC>`** — **public, no sign-in** (the link in the WhatsApp message): a valid, unexpired signature (`REPORT_LINK_DAYS` = 7, HMAC-SHA256 of `report:<tokenId>:<exp>` with `JWT_SECRET`) streams the file (local driver) or redirects to a presigned S3 URL. Wrong or tampered → `404 NOT_FOUND`; past `exp` → `410 LINK_EXPIRED` "This report link has expired. Ask the lab to send it again."

## 17. The referring doctor (lab referrals)

A customer booking at a lab can say which doctor sent them. A doctor on My Turn (named by **My Turn Doctor ID**, the clinic's `doctorCode` `MTD…`) is asked to confirm; the lab sees the referral and its status on the booking.

**Booking** (`POST /businesses/:id/tokens`, labs or any business): optional `"referral": {"doctorName":"Dr Mehta","doctorCode":"MTD100001"}` — a name (≤100), a code (`MTD` or `BUS` + 6–9 digits, case-insensitive) or both; an empty object is `422 VALIDATION_ERROR`. A code must be an approved clinic (`type: doctor`) on My Turn, else `422 INVALID_DOCTOR_CODE` "No doctor on My Turn has this ID. Check it, or enter the name instead." The token stores `referral`:

```json
{"doctorName":"Dr Mehta","doctorCode":"MTD100001","doctorBusiness":"<clinic id>","clinicName":"Mehta Clinic","status":"pending","respondedAt":null}
```

- `status`: `named` (a name only: just recorded, nothing to confirm) or `pending` (a doctor on My Turn: the clinic's owner gets a `referral` notification "Referral request"), then `accepted` | `rejected`. `doctorName` defaults to the clinic's owner name when only a code was sent.
- **POST `/tokens/:tokenId/referral/accept`** · **`…/reject`** (the named clinic: owner or staff with `queue.manage`; `404 NOT_FOUND` without a doctor on My Turn, `403 FORBIDDEN` for the lab or anyone else) → the business view of the token with the new status, `respondedAt`, `respondedBy`. The lab's owner ("Referral accepted" / "Referral rejected") and the customer ("Referral confirmed" / "Referral not confirmed") are told (`referral` notifications, `resourceId` = the token).
- **GET `/businesses/:businessId/referrals[?status=pending,accepted,rejected&page&limit]`** (the clinic's `queue.manage` or `appointments.read`) → `{items, total, page, limit}`: the bookings elsewhere that name this clinic, newest first, as business views (with `businessDetails` = the lab, `services`, `customerName`, `referral`).
- Business and customer token views carry `referral` (`null` without one); clients show "Referred by Dr Mehta · awaiting confirmation / confirmed / not confirmed".

**Error codes added in sections 15–17:** `422 FOLLOW_UP_ONLY`, `422 INVALID_DAY` (follow-up), `422 INVALID_DOCTOR_CODE`, `422 INVALID_UPLOAD_KEY`, `422 UPLOAD_NOT_FOUND`, `422 UPLOAD_MISMATCH`, `422 NO_PHONE`, `410 LINK_EXPIRED`, `503 UPLOADS_UNAVAILABLE`. Notification types added: `follow_up`, `report`, `referral`.

## 18. Lab referrals (the doctor sends the patient to a lab)

Spec `docs/superpowers/specs/2026-11-03-follow-ups-reports-referrals-design.md` (lab referrals). The doctor refers a patient to a lab on My Turn from the visit; the patient is told and sees that lab **first**, marked "Recommended by Dr …", when browsing or booking; booking there is booked as referred at once and tells the doctor and the lab. Section 17's `referral` (the patient naming a doctor) stays for patients who were not referred in the app.

**POST `/tokens/:tokenId/refer-lab`** (the clinic: owner or staff with `queue.manage`; the business must be a clinic (`type: doctor`), else `422 NOT_A_CLINIC` "Only clinics can refer customers to a lab."; the visit must be `arrived`, `called` or `completed`, else `409 INVALID_STATE`; the customer needs an account, else `422 NO_ACCOUNT`) — `{"labId":"<business id>","tests":["CBC","Thyroid Profile"],"note":"Fasting sample"}` (`tests` ≤10 names of ≤100 chars, `note` ≤300, both optional). `labId` must be an approved `lab` business (`422 INVALID_LAB` "Choose a lab on My Turn."); clients list them with `GET /businesses?type=lab&q=&latitude&longitude`. An earlier open referral from the same visit is cancelled. **201** with the referral and the lab's public record; the patient gets a `lab_referral` notification "Lab referral" whose `resourceId` is the **lab's** id (tapping it opens the lab):

```json
{"_id":"…","clinic":"…","clinicName":"Sharma Heart Clinic","doctorName":"Dr Sharma","doctorCode":"MTD100001","user":"…","customerName":"Ramesh","fromToken":"…","lab":"…","labName":"Zeta Diagnostics","tests":["CBC","Thyroid Profile"],"note":"Fasting sample","status":"sent","expiresAt":"2026-11-04T03:30:00.000Z","createdAt":"…","labDetails":{…}}
```

`status`: `sent` → `booked` (the patient booked there) | `cancelled` (patient or clinic) | `expired` (not booked within `LAB_REFERRAL_DAYS` = 30; closed by the follow-up sweeper's tick). `doctorName` is the professional the visit was with, else the clinic's owner name.

**GET `/users/me/lab-referrals`** → the patient's open (`sent`) referrals, newest first, each with `labDetails` (My bookings: "Dr Sharma referred you to Zeta Diagnostics · CBC, Thyroid Profile", Book now, Dismiss).

**DELETE `/lab-referrals/:labReferralId`** (the patient it is for, or the clinic's `queue.manage`; `404 NOT_FOUND`) → the referral, `cancelled` when it was open.

**GET `/businesses/:businessId/lab-referrals[?status=sent,booked,cancelled,expired&page&limit]`** (the clinic's `queue.manage` or `appointments.read`) → `{items, total, page, limit}`: what this clinic sent, newest first, with `bookedToken` / `bookedAt` once booked.

**Recommended first.** For the signed-in customer, `GET /businesses` (section 2) marks a business they have an open referral to with `referredBy` `{referralId, doctorName, clinicName, doctorBusiness, tests, note, createdAt}` (absent otherwise) and lists those first, newest referral first; on the **first page of an unfiltered or `type=lab` list without `q`** a recommended lab missing from the page is added at the top even when it is not nearby. `GET /businesses/:id` carries the same `referredBy`. The clinic's token views carry `labReferral` `{_id, lab, labName, tests, note, status, bookedAt}` for the visit the referral was sent from ("Referred to Zeta Diagnostics · Booked").

**Booking at the recommended lab** (`POST /businesses/:labId/tokens`): the open referral wins over anything typed in `referral`; the token's `referral` is `{doctorName, doctorCode, doctorBusiness, clinicName, status: "accepted", respondedAt, labReferral}` (no request to confirm), the referral becomes `booked`, and two `lab_referral` notifications go out: "Referral booked" to the clinic's owner and "Referred booking" to the lab's owner (`resourceId` = the token). The lab's booking list shows "Referred by Dr Sharma · confirmed". Cancelling or rejecting that booking reopens the referral (`sent`).

**Error codes added:** `422 INVALID_LAB`, `422 NO_ACCOUNT`, `422 NOT_A_CLINIC`. Notification type added: `lab_referral`.

## 19. Admin accounts: one device at a time

An account with the `admin` role is signed in on **one device**: every sign-in (`POST /auth/login`, `POST /auth/otp/verify`, a password reset) first ends the account's other sessions (`auth.service signIn` → `endSessions`: the access-token `sessionVersion` is bumped, refresh sessions and push devices are deleted). The earlier device's next request fails with **`401 SESSION_REPLACED`** "This session has ended because the account was signed in on another device. Please sign in again.", and its refresh token with `401 INVALID_REFRESH_TOKEN`. Clients sign that device out and show why (web: an alert on the sign-in screens; Android: a banner above the sign-in flow). Customer and business accounts are unchanged: they stay signed in on every device, and an ended session there still answers `401 INVALID_TOKEN` (sign-out, password reset, role change).

## 20. The turn alert's two actions (2026-11-04)

The turn alert ("It's almost your turn" / "It's your turn now") offers **I've reached** and **Cancel my queue** on both clients (plus "Running late? Move me to the next turn" when the server allows it, and "Remind me later").

- **POST `/tokens/:tokenId/arrive`** now also accepts a **`called`** token: it stays `called` and gets `arrivedAt` (the business sees the check-in); calling it again is harmless. Other statuses behave as before (`waiting` / `confirmed` → `arrived`; `pending` and finished tokens → `409 INVALID_STATE`).
- **POST `/tokens/:tokenId/cancel`** now also accepts a **`called`** token (it used to answer `409 INVALID_STATE` "You are already being served."): the token becomes `cancelled`, the counter is free (`nowServing` null) and the owner is told "Token cancelled … while being called. Call the next customer."

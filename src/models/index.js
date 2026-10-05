import mongoose from 'mongoose';
const { Schema } = mongoose;
const ref = (model, extra = {}) => ({ type: Schema.Types.ObjectId, ref: model, ...extra });
const make = (name, fields, indexes = []) => {
  const schema = new Schema(fields, { timestamps: true, strict: 'throw' });
  for (const [key, options] of indexes) schema.index(key, options);
  return mongoose.model(name, schema);
};
const point = new Schema({ type: { type: String, enum: ['Point'], default: 'Point' }, coordinates: { type: [Number], required: true } }, { _id: false });
const address = new Schema({ line1: String, city: String, state: String, postalCode: String, country: String }, { _id: false });
export const SEXES = ['male', 'female', 'other', 'prefer_not_to_say'];
export const ACCOUNT_TYPES = ['customer', 'business'];
// Unique only where the value is set: mobile-OTP users have no email, email users may have no mobile.
const uniqueWhenSet = field => [{ [field]: 1 }, { unique: true, partialFilterExpression: { [field]: { $type: 'string' } } }];
export const User = make('User', {
  // Admins sign in with email + password; customers with mobile + password (set at sign-up, after an SMS code verifies
  // the number). Older mobile accounts made with a code only have no passwordHash until they reset it.
  email: { type: String, lowercase: true, trim: true },
  mobile: { type: String, trim: true }, mobileVerifiedAt: Date,
  passwordHash: { type: String, select: false },
  myTurnId: String, city: String,
  preferences: { type: new Schema({ turnAlerts: { type: Boolean, default: true } }, { _id: false }), default: () => ({}) },
  roles: { type: [String], default: ['user'] }, active: { type: Boolean, default: true },
  // "Joining as" at sign-up: `business` accounts go to the business onboarding wizard after sign-up.
  accountIntent: { type: String, enum: ACCOUNT_TYPES },
  name: String, photoUrl: String, address, age: Number, sex: { type: String, enum: SEXES }, heightCm: Number, weightKg: Number,
  // Ready to book: name, a contact (mobile or email), age and sex (see users.service isProfileComplete).
  location: { type: point, default: undefined }, profileCompleted: { type: Boolean, default: false },
  referralCode: { type: String, unique: true }, referredBy: ref('User'),
  sessionVersion: { type: Number, default: 0 }, billingVersion: { type: Number, default: 0 },
}, [uniqueWhenSet('email'), uniqueWhenSet('mobile'), uniqueWhenSet('myTurnId')]);
export const Permission = make('Permission', { key: { type: String, unique: true, required: true }, description: String });
export const Role = make('Role', { key: { type: String, unique: true, required: true }, permissions: [String], system: { type: Boolean, default: false }, adminVersion: { type: Number, default: 0 } });
export const RefreshSession = make('RefreshSession', { user: ref('User', { required: true }), tokenHash: { type: String, unique: true }, expiresAt: Date }, [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);
// `requiredDocuments`: what business onboarding asks for (each `key` is a documentType; `required: false` = optional).
// `recommendation`: the "before you come" advice copied onto every token of a business of this type.
const requiredDocument = new Schema({ key: { type: String, required: true }, label: { type: String, required: true }, required: { type: Boolean, default: true }, help: String }, { _id: false });
export const ProviderType = make('ProviderType', { key: { type: String, unique: true }, label: String, active: { type: Boolean, default: true }, sortOrder: { type: Number, default: 100 }, recommendation: String, requiredDocuments: { type: [requiredDocument], default: undefined } });
export const Specialty = make('Specialty', { key: { type: String, unique: true }, label: String, providerType: String, questions: [String], active: { type: Boolean, default: true } });
// Weekly opening hours, one entry per weekday (0 = Sunday). Times are "HH:MM" in the business timezone.
// The day's working sessions are `sessions` when set (any number, e.g. 10:00–13:00 and 17:00–20:00), otherwise
// open–close split by the optional break. Bookable time slots are cut from the sessions (see businesses/slots.js).
const session = new Schema({ start: { type: String, required: true }, end: { type: String, required: true } }, { _id: false });
const openingHours = new Schema({ day: { type: Number, min: 0, max: 6, required: true }, isClosed: { type: Boolean, default: false }, open: String, close: String, breakStart: String, breakEnd: String, sessions: { type: [session], default: undefined } }, { _id: false });
// An uploaded onboarding document (the file lives in S3 or, in development, ./uploads under `key`).
const businessDocument = new Schema({ documentType: { type: String, required: true }, key: { type: String, required: true }, fileName: String, contentType: String, sizeBytes: Number, uploadedAt: Date });
export const BUSINESS_STATUSES = ['draft', 'pending', 'approved', 'rejected', 'suspended'];
// A Provider is a "business" in the queue product: same collection and ids as before. Onboarding: `draft` (being filled
// in; location may still be missing) → `pending` (submitted with its documents) → `approved` | `rejected` (fix, resubmit).
export const Provider = make('Provider', {
  owner: ref('User', { required: true, unique: true }), type: { type: String, required: true }, name: String,
  businessCode: String, ownerName: String, phone: String, email: String,
  address, location: { type: point, required: function () { return this.status !== 'draft'; } }, clinicPhotoUrls: [String],
  hours: { type: [openingHours], default: undefined }, avgServiceMinutes: { type: Number, default: 15 },
  // Slots are always 10 minutes (businesses/slots.js SLOT_MINUTES); the field is kept for older clients.
  slotMinutes: { type: Number, default: 10 },
  isAcceptingTokens: { type: Boolean, default: true }, rating: { type: Number, default: 0 },
  // The owner's "Available / Not available" switch. Effective availability also needs a session running and no pause.
  isAvailable: { type: Boolean, default: true },
  documents: { type: [businessDocument], default: undefined, select: false }, submittedAt: Date,
  // Live queue state. `currentToken` belongs to `currentTokenDay`; on any other day nothing is being served yet.
  isPaused: { type: Boolean, default: false }, currentToken: Number, currentTokenDay: String, currentTokenId: ref('Token'),
  queueVersion: { type: Number, default: 0 },
  certificateUrls: { type: [String], select: false }, registrationNumber: { type: String, select: false },
  specialties: [String], bio: String, experienceYears: Number, consultationFeePaise: Number,
  timezone: { type: String, default: 'Asia/Kolkata' },
  status: { type: String, enum: BUSINESS_STATUSES, default: 'pending' },
  reviewReason: { type: String, select: false }, reviewedBy: ref('User'), reviewedAt: Date,
  scheduleVersion: { type: Number, default: 0 },
}, [[{ location: '2dsphere' }, {}], [{ status: 1, type: 1, specialties: 1 }, {}], uniqueWhenSet('businessCode')]);
export const Staff = make('Staff', { provider: ref('Provider'), user: ref('User'), permissions: [String] }, [[{ provider: 1, user: 1 }, { unique: true }]]);
export const Slot = make('Slot', {
  provider: ref('Provider', { required: true }), startAt: { type: Date, required: true }, endAt: { type: Date, required: true },
  status: { type: String, enum: ['available', 'booked', 'cancelled'], default: 'available' },
}, [[{ provider: 1, startAt: 1 }, { unique: true }], [{ provider: 1, status: 1, startAt: 1 }, {}]]);
export const Questionnaire = make('Questionnaire', {
  user: ref('User'), provider: ref('Provider'), specialty: String, questions: [String], source: String, expiresAt: Date,
}, [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);
export const Appointment = make('Appointment', {
  user: ref('User', { required: true }), provider: ref('Provider', { required: true }), slot: ref('Slot', { required: true }),
  startAt: Date, endAt: Date, mode: { type: String, enum: ['offline', 'online'], default: 'offline' },
  status: { type: String, enum: ['booked', 'cancelled', 'completed', 'no_show'], default: 'booked' },
  problem: String, specialty: String, answers: [{ _id: false, question: String, answer: String }],
  cancellationReason: String, cancelledBy: ref('User'), idempotencyKey: String,
}, [[{ slot: 1 }, { unique: true, partialFilterExpression: { status: 'booked' } }], [{ user: 1, idempotencyKey: 1 }, { unique: true }], [{ provider: 1, startAt: 1 }, {}], [{ user: 1, createdAt: -1 }, {}]]);
// Queue token (the prototype's "appointment"). `serviceDay` is the business-local day ("YYYY-MM-DD") the token is for;
// numbers run 1, 2, 3… per business per service day (in booking order). `active` mirrors ACTIVE_STATUSES so the unique
// indexes below can enforce "one active token per user per business per day" and "one active token per time slot".
// `slotStart`/`slotEnd` is the token's time slot (online and walk-in tokens share one timeline); `slot` is its "HH:MM".
export const TOKEN_STATUSES = ['pending', 'waiting', 'confirmed', 'arrived', 'called', 'completed', 'skipped', 'no_show', 'cancelled'];
export const Token = make('Token', {
  business: ref('Provider', { required: true }), user: ref('User'), createdBy: ref('User'),
  customerName: String, customerPhone: String, isWalkIn: { type: Boolean, default: false },
  type: { type: String, enum: ['queue', 'appointment'], default: 'queue' }, serviceDay: { type: String, required: true }, slot: String,
  slotStart: Date, slotEnd: Date,
  tokenNumber: { type: Number, required: true }, status: { type: String, enum: TOKEN_STATUSES, required: true }, active: { type: Boolean, required: true },
  // Public code shown on every token screen, "TKN" + 3 digits + "MT" (TKN910MT), unique per business per service day.
  tokenCode: String,
  // Travel from the customer to the business (travel module): road distance, minutes to reach, how it was computed.
  distanceMeters: Number, travelMinutes: Number, travelSource: { type: String, enum: ['google', 'estimate'] }, travelComputedAt: Date,
  recommendation: String,
  note: String, idempotencyKey: String,
  confirmedAt: Date, arrivedAt: Date, calledAt: Date, completedAt: Date, skippedAt: Date, noShowAt: Date, rescheduledAt: Date,
  cancelledAt: Date, cancelledBy: ref('User'), cancellationReason: String, alertSentAt: Date,
}, [
  [{ business: 1, serviceDay: 1, tokenNumber: 1 }, { unique: true }],
  [{ business: 1, serviceDay: 1, user: 1 }, { unique: true, partialFilterExpression: { active: true, user: { $type: 'objectId' } } }],
  [{ createdBy: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }],
  [{ business: 1, slotStart: 1 }, { unique: true, partialFilterExpression: { active: true, slotStart: { $type: 'date' } } }],
  [{ business: 1, serviceDay: 1, tokenCode: 1 }, { unique: true, partialFilterExpression: { tokenCode: { $type: 'string' } } }],
  [{ business: 1, serviceDay: 1, status: 1 }, {}], [{ user: 1, serviceDay: -1 }, {}],
]);
// Atomic sequences: public ids ("business", "user") and per-business-day token numbers. Day counters expire.
export const Counter = make('Counter', { key: { type: String, required: true, unique: true }, seq: { type: Number, default: 0 }, expiresAt: Date }, [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);
// One live SMS one-time-password challenge per mobile number. Only an HMAC of the code is stored. `purpose` scopes the
// code: "signup" and legacy (unset) codes work only on /auth/otp/verify, "reset" codes only on /auth/password/reset.
export const OTP_PURPOSES = ['signup', 'reset'];
export const OtpChallenge = make('OtpChallenge', {
  mobile: { type: String, required: true, unique: true }, codeHash: { type: String, select: false }, expiresAt: Date, purpose: { type: String, enum: OTP_PURPOSES },
  attempts: { type: Number, default: 0 }, consumedAt: Date, lastSentAt: Date, windowStartedAt: Date, sendsInWindow: { type: Number, default: 0 },
  purgeAt: Date,
}, [[{ purgeAt: 1 }, { expireAfterSeconds: 0 }]]);
export const Plan = make('Plan', { key: { type: String, unique: true }, name: String, amountPaise: Number, currency: { type: String, default: 'INR' }, durationMonths: Number, active: { type: Boolean, default: true } });
export const Coupon = make('Coupon', { code: { type: String, unique: true }, discountType: { type: String, enum: ['percent', 'fixed'] }, value: Number, startsAt: Date, endsAt: Date, active: { type: Boolean, default: true }, assignedUsers: [ref('User')], planKeys: [String] });
export const PaymentOrder = make('PaymentOrder', {
  user: ref('User'), gatewayOrderId: { type: String, unique: true, sparse: true },
  status: { type: String, enum: ['creating', 'created', 'paid', 'failed'], default: 'creating' },
  plan: ref('Plan'), planKey: String, durationMonths: Number, amountPaise: Number, originalAmountPaise: Number,
  currency: String, couponCode: String, paymentId: { type: String, unique: true, sparse: true }, method: String,
  idempotencyKey: String,
  // From Razorpay webhooks. A failed payment never fails the order (the customer can retry checkout): it is counted once
  // per payment id, and `lastPaymentError` keeps the newest one. `refunds` holds each processed refund once (any payment
  // on this order); `refundStatus` is for the payment that paid the order.
  failedAttempts: { type: Number, default: 0 }, failedPaymentIds: { type: [String], default: undefined },
  lastPaymentError: { type: new Schema({ paymentId: String, code: String, description: String, source: String, step: String, reason: String, at: Date }, { _id: false }), default: undefined },
  refunds: { type: [new Schema({ refundId: String, paymentId: String, amountPaise: Number, currency: String, at: Date }, { _id: false })], default: undefined },
  refundStatus: { type: String, enum: ['partial', 'full'] },
}, [[{ user: 1, idempotencyKey: 1 }, { unique: true }]]);
export const Subscription = make('Subscription', {
  user: ref('User'), order: ref('PaymentOrder', { unique: true }), plan: ref('Plan'), planKey: String,
  startAt: Date, endAt: Date, durationMonths: Number, couponCode: String, amountPaise: Number,
  paymentId: String, paymentMethod: String, status: { type: String, enum: ['active', 'revoked'], default: 'active' },
  revokedAt: Date, revokedReason: String,
}, [[{ user: 1, status: 1, endAt: -1 }, {}]]);
// One document per Razorpay webhook delivery, keyed by the x-razorpay-event-id header (or `sha256:<body hash>` when it is
// missing). Stored before the 200 reply and processed afterwards, so duplicates are processed once and failures are
// retried by billing.service.retryPendingWebhooks. `payload` is the raw signed body. `attempts` counts processing runs.
export const WEBHOOK_STATUSES = ['pending', 'processed', 'ignored', 'failed'];
export const WebhookEvent = make('WebhookEvent', {
  provider: { type: String, enum: ['razorpay'], default: 'razorpay' }, eventId: { type: String, required: true, unique: true },
  event: String, accountId: String, paymentId: String, orderId: String, refundId: String, payload: { type: String, select: false },
  status: { type: String, enum: WEBHOOK_STATUSES, default: 'pending' }, attempts: { type: Number, default: 0 },
  lastError: String, note: String, lockedUntil: Date, nextAttemptAt: { type: Date, default: Date.now },
  receivedAt: { type: Date, default: Date.now }, processedAt: Date,
}, [[{ receivedAt: 1 }, { expireAfterSeconds: 90 * 86400 }], [{ status: 1, nextAttemptAt: 1 }, {}], [{ orderId: 1 }, {}]]);
export const Notification = make('Notification', { user: ref('User'), type: String, title: String, message: String, resourceId: String, readAt: Date,
  pushStatus: { type: String, enum: ['pending', 'processing', 'sent', 'skipped', 'failed'], default: 'pending' },
  pushAttempts: { type: Number, default: 0 }, pushAvailableAt: { type: Date, default: Date.now },
  pushLease: String, pushDeliveredTokens: { type: [String], select: false },
}, [[{ user: 1, createdAt: -1 }, {}], [{ pushStatus: 1, pushAvailableAt: 1 }, {}]]);
export const Device = make('Device', { user: ref('User', { required: true }), token: { type: String, required: true, unique: true, select: false }, platform: String }, [[{ user: 1 }, {}]]);
export const Chat = make('Chat', {
  user: ref('User', { required: true }), title: String, consentAt: Date,
  lease: { type: String, select: false }, leaseUntil: { type: Date, select: false },
  turns: [{ _id: false, requestId: String, message: String, reply: String, createdAt: Date }],
}, [[{ user: 1, createdAt: -1 }, {}]]);
export const AuditLog = make('AuditLog', { actor: ref('User'), action: String, resourceId: String, metadata: Schema.Types.Mixed });
export const models = mongoose.models;

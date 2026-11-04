import { Schema, address, make, point, ref, uniqueWhenSet } from './common.js';

// Weekly opening hours, one entry per weekday (0 = Sunday). Times are "HH:MM" in the business timezone.
// The day's working sessions are `sessions` when set (any number, e.g. 10:00–13:00 and 17:00–20:00), otherwise
// open–close split by the optional break. Bookable time slots are cut from the sessions (see businesses/slots.js).
const session = new Schema(
  { start: { type: String, required: true }, end: { type: String, required: true } },
  { _id: false },
);
const openingHours = new Schema(
  {
    day: { type: Number, min: 0, max: 6, required: true },
    isClosed: { type: Boolean, default: false },
    open: String,
    close: String,
    breakStart: String,
    breakEnd: String,
    sessions: { type: [session], default: undefined },
  },
  { _id: false },
);
// An uploaded onboarding document (the file lives in S3 or, in development, ./uploads under `key`).
const businessDocument = new Schema({
  documentType: { type: String, required: true },
  key: { type: String, required: true },
  fileName: String,
  contentType: String,
  sizeBytes: Number,
  uploadedAt: Date,
});

// A service the business offers (salon: Haircut 15 min ₹100; lab: Thyroid test 20 min ₹400). Customers pick one or
// more when booking; the token snapshots them (Token.services) and holds the summed duration.
const service = new Schema({
  name: { type: String, required: true },
  durationMinutes: { type: Number, required: true, min: 1 },
  pricePaise: { type: Number, required: true, min: 0 },
  sortOrder: { type: Number, default: 0 },
  // Follow-up only: never picked by customers; booked automatically when the doctor's follow-up is due (follow-ups.service).
  isFollowUp: { type: Boolean, default: false },
});

// A doctor, barber or staff member of the business (spec 2026-11-02). Each active one has their own line: tokens
// name a `professional`, overlap and "now serving" are per professional. `isActive: false` retires one (kept for
// history); `isAvailable` is their own Available / Not available switch. `currentToken*` mirror the Provider's but
// per professional.
const professional = new Schema({
  name: { type: String, required: true },
  role: String,
  photoUrl: String,
  isActive: { type: Boolean, default: true },
  isAvailable: { type: Boolean, default: true },
  sortOrder: { type: Number, default: 0 },
  currentToken: Number,
  currentTokenDay: String,
  currentTokenId: ref('Token'),
});

export const BUSINESS_STATUSES = ['draft', 'pending', 'approved', 'rejected', 'suspended'];
export const MAX_SERVICES = 50;
export const MAX_PROFESSIONALS = 20;

// A Provider is a "business" in the queue product: same collection and ids as before. Onboarding: `draft` (being filled
// in; location may still be missing) → `pending` (submitted with its documents) → `approved` | `rejected` (fix, resubmit).
export const Provider = make(
  'Provider',
  {
    owner: ref('User', { required: true, unique: true }),
    type: { type: String, required: true },
    name: String,
    businessCode: String,
    ownerName: String,
    phone: String,
    email: String,
    address,
    location: {
      type: point,
      required: function () {
        return this.status !== 'draft';
      },
    },
    clinicPhotoUrls: [String],
    hours: { type: [openingHours], default: undefined },
    avgServiceMinutes: { type: Number, default: 15 },
    services: { type: [service], default: undefined },
    professionals: { type: [professional], default: undefined },
    // Slots are always 10 minutes (businesses/slots.js SLOT_MINUTES); the field is kept for older clients.
    slotMinutes: { type: Number, default: 10 },
    isAcceptingTokens: { type: Boolean, default: true },
    rating: { type: Number, default: 0 },
    // The owner's "Available / Not available" switch. Effective availability also needs a session running and no pause.
    isAvailable: { type: Boolean, default: true },
    documents: { type: [businessDocument], default: undefined, select: false },
    submittedAt: Date,
    // Live queue state. `currentToken` belongs to `currentTokenDay`; on any other day nothing is being served yet.
    isPaused: { type: Boolean, default: false },
    currentToken: Number,
    currentTokenDay: String,
    currentTokenId: ref('Token'),
    queueVersion: { type: Number, default: 0 },
    certificateUrls: { type: [String], select: false },
    registrationNumber: { type: String, select: false },
    specialties: [String],
    bio: String,
    experienceYears: Number,
    consultationFeePaise: Number,
    timezone: { type: String, default: 'Asia/Kolkata' },
    status: { type: String, enum: BUSINESS_STATUSES, default: 'pending' },
    reviewReason: { type: String, select: false },
    reviewedBy: ref('User'),
    reviewedAt: Date,
    scheduleVersion: { type: Number, default: 0 },
  },
  [[{ location: '2dsphere' }, {}], [{ status: 1, type: 1, specialties: 1 }, {}], uniqueWhenSet('businessCode')],
);

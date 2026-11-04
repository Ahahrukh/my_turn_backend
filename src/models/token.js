import { Schema, make, ref } from './common.js';

// Queue token (the prototype's "appointment"). `serviceDay` is the business-local day ("YYYY-MM-DD") the token is for;
// numbers run 1, 2, 3… per business per service day (in booking order). `active` mirrors ACTIVE_STATUSES so the unique
// indexes below can enforce "one active token per user per business per day" and "one active token per time slot"
// (equal starts; overlapping off-grid queue turns are prevented by serializing bookings per business, see
// queue.shared.lockTimeline).
// `slotStart`/`slotEnd` is the 10 minutes the token holds (online and walk-in tokens share one timeline; appointments
// and walk-ins hold grid slots, queue tokens an exact turn at any whole minute); `slot` is its "HH:MM".
export const TOKEN_STATUSES = [
  'pending',
  'waiting',
  'confirmed',
  'arrived',
  'called',
  'completed',
  'skipped',
  'no_show',
  'cancelled',
];

// Queue tokens: how the exact turn was chosen at join (queue.logic.queueTurn), in minutes; `queueWaitMinutes` is the
// clinic wait. A snapshot, never recomputed.
const queueEstimate = new Schema(
  { queueWaitMinutes: Number, travelMinutes: Number, bufferMinutes: Number, waitMinutes: Number },
  { _id: false },
);

// The services the customer picked at booking (a snapshot of Provider.services: a later edit or delete of the service
// does not change the booking). `totalDurationMinutes` is their sum, the minutes the token holds (at least 10).
const bookedService = new Schema(
  {
    service: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, required: true },
    durationMinutes: { type: Number, required: true },
    pricePaise: { type: Number, required: true },
  },
  { _id: false },
);

// A lab report file (reports.service): where it is in storage, the file, when it was uploaded / sent on WhatsApp.
const report = new Schema(
  {
    key: { type: String, required: true },
    fileName: String,
    contentType: String,
    sizeBytes: Number,
    uploadedAt: Date,
    readyAt: Date,
    sentAt: Date,
    sentCount: { type: Number, default: 0 },
  },
  { _id: false },
);
// The referring doctor a lab customer named (referrals.service): by name, or by My Turn Doctor ID resolved to a
// clinic (`doctorBusiness`), whose doctor accepts or rejects the referral.
const referral = new Schema(
  {
    doctorName: String,
    doctorCode: String,
    doctorBusiness: ref('Provider'),
    clinicName: String,
    status: { type: String, enum: ['named', 'pending', 'accepted', 'rejected'], default: 'named' },
    respondedAt: Date,
    respondedBy: ref('User'),
    // set when the booking came from the doctor's own lab referral (lab-referrals.service): accepted at once
    labReferral: ref('LabReferral'),
  },
  { _id: false },
);

export const Token = make(
  'Token',
  {
    business: ref('Provider', { required: true }),
    // The doctor / barber / staff member the token is with (Provider.professionals._id) and their name at booking;
    // absent on a business with one line.
    professional: Schema.Types.ObjectId,
    professionalName: String,
    user: ref('User'),
    createdBy: ref('User'),
    customerName: String,
    customerPhone: String,
    isWalkIn: { type: Boolean, default: false },
    type: { type: String, enum: ['queue', 'appointment'], default: 'queue' },
    serviceDay: { type: String, required: true },
    slot: String,
    slotStart: Date,
    slotEnd: Date,
    tokenNumber: { type: Number, required: true },
    status: { type: String, enum: TOKEN_STATUSES, required: true },
    active: { type: Boolean, required: true },
    // Public code shown on every token screen, "TKN" + 3 digits + "MT" (TKN910MT), unique per business per service day.
    tokenCode: String,
    // Travel from the customer to the business (travel module): road distance, minutes to reach, how it was computed.
    distanceMeters: Number,
    travelMinutes: Number,
    travelSource: { type: String, enum: ['google', 'estimate'] },
    travelComputedAt: Date,
    queueEstimate: { type: queueEstimate, default: undefined },
    recommendation: String,
    // A follow-up visit: the follow-up (set by the doctor) this booking used, and that it was booked as one.
    followUp: ref('FollowUp'),
    isFollowUp: { type: Boolean, default: false },
    report: { type: report, default: undefined },
    referral: { type: referral, default: undefined },
    services: { type: [bookedService], default: undefined },
    totalDurationMinutes: Number,
    totalPricePaise: Number,
    note: String,
    idempotencyKey: String,
    confirmedAt: Date,
    arrivedAt: Date,
    calledAt: Date,
    completedAt: Date,
    skippedAt: Date,
    noShowAt: Date,
    rescheduledAt: Date,
    cancelledAt: Date,
    cancelledBy: ref('User'),
    cancellationReason: String,
    alertSentAt: Date,
    // "Running late" (POST /tokens/:id/late): when the customer last used it and how many times (see TurnOffer).
    lateAt: Date,
    lateMoves: { type: Number, default: 0 },
  },
  [
    [{ business: 1, serviceDay: 1, tokenNumber: 1 }, { unique: true }],
    [
      { business: 1, serviceDay: 1, user: 1 },
      { unique: true, partialFilterExpression: { active: true, user: { $type: 'objectId' } } },
    ],
    [
      { createdBy: 1, idempotencyKey: 1 },
      { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
    ],
    [
      { business: 1, professional: 1, slotStart: 1 },
      { unique: true, partialFilterExpression: { active: true, slotStart: { $type: 'date' } } },
    ],
    [
      { business: 1, serviceDay: 1, tokenCode: 1 },
      { unique: true, partialFilterExpression: { tokenCode: { $type: 'string' } } },
    ],
    [{ business: 1, serviceDay: 1, status: 1 }, {}],
    [{ user: 1, serviceDay: -1 }, {}],
    [{ 'referral.doctorBusiness': 1, createdAt: -1 }, {}],
  ],
);

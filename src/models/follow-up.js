import { Schema, make, ref } from './common.js';

export const FOLLOW_UP_STATUSES = ['pending', 'reminded', 'used', 'missed', 'cancelled'];

// A follow-up the doctor (or barber) set after a visit (spec 2026-11-02 follow-ups): "come back in 10 days". The
// customer is reminded the day before (`remindAt`, status `reminded`); a booking at the business inside the window
// around `dueDay` becomes a follow-up visit at the follow-up service's fee and marks it `used`; past the window it is
// `missed`. One per source token (`fromToken`); `user` is absent for walk-ins without an account (no reminder).
export const FollowUp = make(
  'FollowUp',
  {
    business: ref('Provider', { required: true }),
    professional: Schema.Types.ObjectId,
    professionalName: String,
    user: ref('User'),
    customerName: String,
    customerPhone: String,
    fromToken: ref('Token', { required: true }),
    createdBy: ref('User'),
    // "YYYY-MM-DD" in the business timezone, and how many days after the visit it was set for.
    dueDay: { type: String, required: true },
    afterDays: Number,
    note: String,
    status: { type: String, enum: FOLLOW_UP_STATUSES, default: 'pending' },
    // The day-before reminder (09:00 business-local) and when the window closes (end of the last day).
    remindAt: Date,
    remindedAt: Date,
    expiresAt: Date,
    usedToken: ref('Token'),
    usedAt: Date,
  },
  [
    [{ user: 1, status: 1, dueDay: 1 }, {}],
    [{ business: 1, dueDay: 1 }, {}],
    [{ status: 1, remindAt: 1 }, {}],
    [{ status: 1, expiresAt: 1 }, {}],
    [{ fromToken: 1 }, {}],
  ],
);

import { Schema, make, ref } from './common.js';

export const LAB_REFERRAL_STATUSES = ['sent', 'booked', 'cancelled', 'expired'];

// A lab referral the doctor sent from a visit (spec 2026-11-03 lab referrals): "get these tests done at City
// Diagnostics". The patient is told and sees that lab first ("Recommended by Dr Mehta") when booking; booking there
// marks the referral `booked` (the booking's `referral` is accepted at once) and tells the doctor and the lab. One
// open referral per visit (`fromToken`); it expires after LAB_REFERRAL_DAYS unless booked.
export const LabReferral = make(
  'LabReferral',
  {
    clinic: ref('Provider', { required: true }),
    clinicName: String,
    doctorName: String,
    doctorCode: String,
    professional: Schema.Types.ObjectId,
    professionalName: String,
    user: ref('User', { required: true }),
    customerName: String,
    fromToken: ref('Token', { required: true }),
    createdBy: ref('User'),
    lab: ref('Provider', { required: true }),
    labName: String,
    tests: { type: [String], default: [] },
    note: String,
    status: { type: String, enum: LAB_REFERRAL_STATUSES, default: 'sent' },
    bookedToken: ref('Token'),
    bookedAt: Date,
    expiresAt: Date,
  },
  [
    [{ user: 1, status: 1, createdAt: -1 }, {}],
    [{ clinic: 1, createdAt: -1 }, {}],
    [{ lab: 1, createdAt: -1 }, {}],
    [{ fromToken: 1 }, {}],
    [{ status: 1, expiresAt: 1 }, {}],
  ],
);

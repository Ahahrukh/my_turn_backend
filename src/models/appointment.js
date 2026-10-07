import { make, ref } from './common.js';

// A booked Slot (legacy slot booking, see the appointments module).
export const Appointment = make(
  'Appointment',
  {
    user: ref('User', { required: true }),
    provider: ref('Provider', { required: true }),
    slot: ref('Slot', { required: true }),
    startAt: Date,
    endAt: Date,
    mode: { type: String, enum: ['offline', 'online'], default: 'offline' },
    status: { type: String, enum: ['booked', 'cancelled', 'completed', 'no_show'], default: 'booked' },
    problem: String,
    specialty: String,
    answers: [{ _id: false, question: String, answer: String }],
    cancellationReason: String,
    cancelledBy: ref('User'),
    idempotencyKey: String,
  },
  [
    [{ slot: 1 }, { unique: true, partialFilterExpression: { status: 'booked' } }],
    [{ user: 1, idempotencyKey: 1 }, { unique: true }],
    [{ provider: 1, startAt: 1 }, {}],
    [{ user: 1, createdAt: -1 }, {}],
  ],
);

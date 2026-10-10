import { make, ref } from './common.js';

// "Running late": the late token's turn is offered to the next people in the line, one at a time (queue module,
// turn-offers.service.js). `offeredTo` is the current candidate, who has until `expiresAt` to take it; candidates who
// declined or let it time out are in `declined`. `slotStart` is the late token's slot when the offer started.
export const TURN_OFFER_STATUSES = ['open', 'taken', 'ended'];
export const TURN_OFFER_END_REASONS = ['taken', 'nobody', 'arrived', 'cancelled', 'given'];

export const TurnOffer = make(
  'TurnOffer',
  {
    business: ref('Provider', { required: true }),
    serviceDay: { type: String, required: true },
    lateToken: ref('Token', { required: true }),
    slotStart: Date,
    status: { type: String, enum: TURN_OFFER_STATUSES, default: 'open', required: true },
    offeredTo: ref('Token'),
    offeredAt: Date,
    expiresAt: Date,
    declined: { type: [ref('Token')], default: [] },
    takenBy: ref('Token'),
    endedReason: { type: String, enum: TURN_OFFER_END_REASONS },
  },
  [
    // At most one open offer per late token.
    [{ lateToken: 1 }, { unique: true, partialFilterExpression: { status: 'open' } }],
    [{ lateToken: 1, createdAt: -1 }, {}],
    [{ offeredTo: 1, status: 1 }, {}],
    // The sweeper: open offers past their expiry.
    [{ status: 1, expiresAt: 1 }, {}],
  ],
);

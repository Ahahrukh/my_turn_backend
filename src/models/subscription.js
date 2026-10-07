import { make, ref } from './common.js';

// A paid membership period (one per paid PaymentOrder); `revoked` = fully refunded.
export const Subscription = make(
  'Subscription',
  {
    user: ref('User'),
    order: ref('PaymentOrder', { unique: true }),
    plan: ref('Plan'),
    planKey: String,
    startAt: Date,
    endAt: Date,
    durationMonths: Number,
    couponCode: String,
    amountPaise: Number,
    paymentId: String,
    paymentMethod: String,
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    revokedAt: Date,
    revokedReason: String,
  },
  [[{ user: 1, status: 1, endAt: -1 }, {}]],
);

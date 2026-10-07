import { Schema, make, ref } from './common.js';

// A membership purchase attempt (one Razorpay order).
export const PaymentOrder = make(
  'PaymentOrder',
  {
    user: ref('User'),
    gatewayOrderId: { type: String, unique: true, sparse: true },
    status: { type: String, enum: ['creating', 'created', 'paid', 'failed'], default: 'creating' },
    plan: ref('Plan'),
    planKey: String,
    durationMonths: Number,
    amountPaise: Number,
    originalAmountPaise: Number,
    currency: String,
    couponCode: String,
    paymentId: { type: String, unique: true, sparse: true },
    method: String,
    idempotencyKey: String,
    // From Razorpay webhooks. A failed payment never fails the order (the customer can retry checkout): it is counted once
    // per payment id, and `lastPaymentError` keeps the newest one. `refunds` holds each processed refund once (any payment
    // on this order); `refundStatus` is for the payment that paid the order.
    failedAttempts: { type: Number, default: 0 },
    failedPaymentIds: { type: [String], default: undefined },
    lastPaymentError: {
      type: new Schema(
        {
          paymentId: String,
          code: String,
          description: String,
          source: String,
          step: String,
          reason: String,
          at: Date,
        },
        { _id: false },
      ),
      default: undefined,
    },
    refunds: {
      type: [
        new Schema(
          { refundId: String, paymentId: String, amountPaise: Number, currency: String, at: Date },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    refundStatus: { type: String, enum: ['partial', 'full'] },
  },
  [[{ user: 1, idempotencyKey: 1 }, { unique: true }]],
);

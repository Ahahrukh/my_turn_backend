import { make } from './common.js';

// One document per Razorpay webhook delivery, keyed by the x-razorpay-event-id header (or `sha256:<body hash>` when it is
// missing). Stored before the 200 reply and processed afterwards, so duplicates are processed once and failures are
// retried by billing.service.retryPendingWebhooks. `payload` is the raw signed body. `attempts` counts processing runs.
const WEBHOOK_STATUSES = ['pending', 'processed', 'ignored', 'failed'];

export const WebhookEvent = make(
  'WebhookEvent',
  {
    provider: { type: String, enum: ['razorpay'], default: 'razorpay' },
    eventId: { type: String, required: true, unique: true },
    event: String,
    accountId: String,
    paymentId: String,
    orderId: String,
    refundId: String,
    payload: { type: String, select: false },
    status: { type: String, enum: WEBHOOK_STATUSES, default: 'pending' },
    attempts: { type: Number, default: 0 },
    lastError: String,
    note: String,
    lockedUntil: Date,
    nextAttemptAt: { type: Date, default: Date.now },
    receivedAt: { type: Date, default: Date.now },
    processedAt: Date,
  },
  [
    [{ receivedAt: 1 }, { expireAfterSeconds: 90 * 86400 }],
    [{ status: 1, nextAttemptAt: 1 }, {}],
    [{ orderId: 1 }, {}],
  ],
);

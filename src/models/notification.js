import { make, ref } from './common.js';

// An in-app inbox entry; `push*` fields drive delivery by the notification worker (notifications/push.service.js).
export const Notification = make(
  'Notification',
  {
    user: ref('User'),
    type: String,
    title: String,
    message: String,
    resourceId: String,
    readAt: Date,
    pushStatus: { type: String, enum: ['pending', 'processing', 'sent', 'skipped', 'failed'], default: 'pending' },
    pushAttempts: { type: Number, default: 0 },
    pushAvailableAt: { type: Date, default: Date.now },
    pushLease: String,
    pushDeliveredTokens: { type: [String], select: false },
  },
  [
    [{ user: 1, createdAt: -1 }, {}],
    [{ pushStatus: 1, pushAvailableAt: 1 }, {}],
  ],
);

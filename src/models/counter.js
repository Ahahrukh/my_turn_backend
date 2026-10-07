import { make } from './common.js';

// Atomic sequences: public ids ("business", "user") and per-business-day token numbers. Day counters expire.
// Use it through src/common/counters.js (ensureCounter before a transaction, nextSequence inside it).
export const Counter = make(
  'Counter',
  { key: { type: String, required: true, unique: true }, seq: { type: Number, default: 0 }, expiresAt: Date },
  [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]],
);

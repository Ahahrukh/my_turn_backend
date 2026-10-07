import { make } from './common.js';

// A membership plan (prices in integer paise).
export const Plan = make('Plan', {
  key: { type: String, unique: true },
  name: String,
  amountPaise: Number,
  currency: { type: String, default: 'INR' },
  durationMonths: Number,
  active: { type: Boolean, default: true },
});

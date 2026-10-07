import { make, ref } from './common.js';

// A membership discount: public, or only for `assignedUsers`; for every plan, or only `planKeys`.
export const Coupon = make('Coupon', {
  code: { type: String, unique: true },
  discountType: { type: String, enum: ['percent', 'fixed'] },
  value: Number,
  startsAt: Date,
  endsAt: Date,
  active: { type: Boolean, default: true },
  assignedUsers: [ref('User')],
  planKeys: [String],
});

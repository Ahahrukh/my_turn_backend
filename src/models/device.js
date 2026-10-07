import { make, ref } from './common.js';

// A Firebase Cloud Messaging device token of one user.
export const Device = make(
  'Device',
  {
    user: ref('User', { required: true }),
    token: { type: String, required: true, unique: true, select: false },
    platform: String,
  },
  [[{ user: 1 }, {}]],
);

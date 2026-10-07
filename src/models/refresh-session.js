import { make, ref } from './common.js';

export const RefreshSession = make(
  'RefreshSession',
  { user: ref('User', { required: true }), tokenHash: { type: String, unique: true }, expiresAt: Date },
  [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]],
);

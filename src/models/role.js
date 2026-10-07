import { make } from './common.js';

export const Role = make('Role', {
  key: { type: String, unique: true, required: true },
  permissions: [String],
  system: { type: Boolean, default: false },
  adminVersion: { type: Number, default: 0 },
});

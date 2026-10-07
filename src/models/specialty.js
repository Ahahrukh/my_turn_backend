import { make } from './common.js';

export const Specialty = make('Specialty', {
  key: { type: String, unique: true },
  label: String,
  providerType: String,
  questions: [String],
  active: { type: Boolean, default: true },
});

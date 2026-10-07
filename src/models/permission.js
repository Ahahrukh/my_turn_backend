import { make } from './common.js';

export const Permission = make('Permission', {
  key: { type: String, unique: true, required: true },
  description: String,
});

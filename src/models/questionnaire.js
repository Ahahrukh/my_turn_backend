import { make, ref } from './common.js';

// Intake questions generated for one user and provider; they expire after an hour.
export const Questionnaire = make(
  'Questionnaire',
  {
    user: ref('User'),
    provider: ref('Provider'),
    specialty: String,
    questions: [String],
    source: String,
    expiresAt: Date,
  },
  [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]],
);

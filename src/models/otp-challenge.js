import { make } from './common.js';

// One live SMS one-time-password challenge per mobile number. Only an HMAC of the code is stored. `purpose` scopes the
// code: "signup" and legacy (unset) codes work only on /auth/otp/verify, "reset" codes only on /auth/password/reset.
export const OTP_PURPOSES = ['signup', 'reset'];

export const OtpChallenge = make(
  'OtpChallenge',
  {
    mobile: { type: String, required: true, unique: true },
    codeHash: { type: String, select: false },
    expiresAt: Date,
    purpose: { type: String, enum: OTP_PURPOSES },
    attempts: { type: Number, default: 0 },
    consumedAt: Date,
    lastSentAt: Date,
    windowStartedAt: Date,
    sendsInWindow: { type: Number, default: 0 },
    purgeAt: Date,
  },
  [[{ purgeAt: 1 }, { expireAfterSeconds: 0 }]],
);

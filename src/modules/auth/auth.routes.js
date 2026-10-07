import { Router } from 'express';
import { z } from 'zod';
import {
  validate,
  text,
  mobile,
  personName,
  optionalEmail,
  age,
  newPassword,
  otpCode,
  MESSAGES,
} from '../../common/http.js';
import { limiter } from '../../common/rate-limit.js';
import { authenticate } from '../../middleware/auth.js';
import { SEXES, OTP_PURPOSES, ACCOUNT_TYPES } from '../../models/index.js';
import * as controller from './auth.controller.js';
const password = z
  .string()
  .min(8)
  .max(72)
  .refine((v) => Buffer.byteLength(v, 'utf8') <= 72, 'Password must be at most 72 bytes');
const credentials = z
  .object({
    email: z
      .email()
      .max(254)
      .transform((v) => v.toLowerCase()),
    password,
  })
  .strict();
export const authRoutes = Router();
// Per-IP limits, each counted separately per route group (15-minute windows). Password routes are the brute-force
// target, so they are tight; OTP limits are generous because Indian mobile networks put many users behind one carrier
// IP (per-number limits and the resend cooldown live in otp.service); refresh runs about every 15 minutes per user.
const fifteenMinutes = 15 * 60000;
const passwordLimit = limiter({
  windowMs: fifteenMinutes,
  limit: 30,
  code: 'AUTH_RATE_LIMITED',
  message: 'Too many sign-in attempts. Try again in a few minutes.',
});
const otpLimit = (limit) =>
  limiter({
    windowMs: fifteenMinutes,
    limit,
    code: 'OTP_RATE_LIMITED',
    message: 'Too many attempts. Try again in a few minutes.',
  });
const refreshLimit = limiter({ windowMs: fifteenMinutes, limit: 300 });
authRoutes.post(
  '/register',
  passwordLimit,
  validate(
    credentials.extend({
      name: text(100).optional(),
      referralCode: text(40)
        .transform((v) => v.toUpperCase())
        .optional(),
    }),
  ),
  controller.register,
);
// Either `{email, password}` (admins) or `{mobile, password}` (customers). Only the stored hash decides, so a wrong
// password of any length is a plain 401 (the 72-byte cap mirrors bcrypt).
const loginPassword = z
  .string({ error: MESSAGES.passwordRequired })
  .min(1, MESSAGES.passwordRequired)
  .refine((v) => Buffer.byteLength(v, 'utf8') <= 72, MESSAGES.passwordLong);
authRoutes.post(
  '/login',
  passwordLimit,
  validate(
    z
      .object({ email: credentials.shape.email.optional(), mobile: mobile.optional(), password: loginPassword })
      .strict()
      .refine((v) => v.email !== undefined || v.mobile !== undefined, {
        message: MESSAGES.mobileLength,
        path: ['mobile'],
      })
      .refine((v) => v.email === undefined || v.mobile === undefined, {
        message: 'Send your mobile number or your email, not both.',
        path: ['mobile'],
      }),
  ),
  controller.login,
);
// `purpose`: "signup" (409 MOBILE_TAKEN for a used number) or "reset" (404 ACCOUNT_NOT_FOUND for an unknown one).
// Without it any number gets a code, as before. `intent` is informational only (older clients).
authRoutes.post(
  '/otp/request',
  otpLimit(20),
  validate(
    z
      .object({ mobile, purpose: z.enum(OTP_PURPOSES).optional(), intent: z.enum(['login', 'signup']).optional() })
      .strict(),
  ),
  controller.requestOtp,
);
// New numbers also send the sign-up details (name, age, sex/gender, password for "signup" codes; email optional).
// `gender` is an alias of `sex`. Field rules and messages are the shared ones in common/http.js.
const gender = z.enum(SEXES, { error: MESSAGES.gender });
// `accountType` ("Joining as": customer | business, default customer) is stored as User.accountIntent.
const signup = {
  name: personName.optional(),
  email: optionalEmail,
  age: age.optional(),
  sex: gender.optional(),
  gender: gender.optional(),
  password: newPassword.optional(),
  accountType: z.enum(ACCOUNT_TYPES).optional(),
};
authRoutes.post(
  '/otp/verify',
  otpLimit(40),
  validate(
    z
      .object({
        mobile,
        code: otpCode,
        ...signup,
        referralCode: text(40)
          .transform((v) => v.toUpperCase())
          .optional(),
      })
      .strict()
      .refine((v) => !v.sex || !v.gender || v.sex === v.gender, {
        message: 'Send sex or gender, not two different values',
        path: ['gender'],
      })
      .transform(({ gender, ...v }) => ({ ...v, sex: v.sex ?? gender })),
  ),
  controller.verifyOtp,
);
// Own counter (like the OTP routes); each code still allows only 5 attempts.
authRoutes.post(
  '/password/reset',
  otpLimit(40),
  validate(z.object({ mobile, code: otpCode, password: newPassword }).strict()),
  controller.resetPassword,
);
authRoutes.post(
  '/refresh',
  refreshLimit,
  validate(z.object({ refreshToken: z.string().regex(/^[a-f\d]{96}$/) }).strict()),
  controller.refresh,
);
authRoutes.post('/logout', authenticate, controller.logout);

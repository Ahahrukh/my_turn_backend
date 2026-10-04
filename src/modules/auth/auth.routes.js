import { Router } from 'express';
import { z } from 'zod';
import { validate, text, mobile } from '../../common/http.js';
import { limiter } from '../../common/rate-limit.js';
import { authenticate } from '../../middleware/auth.js';
import { SEXES } from '../../models/index.js';
import * as controller from './auth.controller.js';
const password = z.string().min(8).max(72).refine(v => Buffer.byteLength(v, 'utf8') <= 72, 'Password must be at most 72 bytes');
const credentials = z.object({ email: z.email().max(254).transform(v => v.toLowerCase()), password }).strict();
export const authRoutes = Router();
// Per-IP limits, each counted separately per route group (15-minute windows). Password routes are the brute-force
// target, so they are tight; OTP limits are generous because Indian mobile networks put many users behind one carrier
// IP (per-number limits and the resend cooldown live in otp.service); refresh runs about every 15 minutes per user.
const fifteenMinutes = 15 * 60000;
const passwordLimit = limiter({ windowMs: fifteenMinutes, limit: 30, code: 'AUTH_RATE_LIMITED', message: 'Too many sign-in attempts. Try again in a few minutes.' });
const otpLimit = limit => limiter({ windowMs: fifteenMinutes, limit, code: 'OTP_RATE_LIMITED', message: 'Too many attempts. Try again in a few minutes.' });
const refreshLimit = limiter({ windowMs: fifteenMinutes, limit: 300 });
authRoutes.post('/register', passwordLimit, validate(credentials.extend({ name: text(100).optional(), referralCode: text(40).transform(v => v.toUpperCase()).optional() })), controller.register);
authRoutes.post('/login', passwordLimit, validate(credentials), controller.login);
authRoutes.post('/otp/request', otpLimit(20), validate(z.object({ mobile, intent: z.enum(['login', 'signup']).optional() }).strict()), controller.requestOtp);
// New numbers also send the sign-up details (name, age, sex/gender; email optional). `gender` is an alias of `sex`.
const signup = { name: text(100).optional(), email: z.email().max(254).transform(v => v.toLowerCase()).optional(), age: z.number().int().min(1).max(120).optional(), sex: z.enum(SEXES).optional(), gender: z.enum(SEXES).optional() };
authRoutes.post('/otp/verify', otpLimit(40), validate(z.object({ mobile, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code.'), ...signup, referralCode: text(40).transform(v => v.toUpperCase()).optional() }).strict()
  .refine(v => !v.sex || !v.gender || v.sex === v.gender, { message: 'Send sex or gender, not two different values', path: ['gender'] })
  .transform(({ gender, ...v }) => ({ ...v, sex: v.sex ?? gender }))), controller.verifyOtp);
authRoutes.post('/refresh', refreshLimit, validate(z.object({ refreshToken: z.string().regex(/^[a-f\d]{96}$/) }).strict()), controller.refresh);
authRoutes.post('/logout', authenticate, controller.logout);

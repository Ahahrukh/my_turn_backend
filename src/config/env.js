import 'dotenv/config';
import { z } from 'zod';

const flag = fallback => z.enum(['true', 'false']).default(fallback).transform(value => value === 'true');
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  MONGODB_URI: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  JWT_ACCESS_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
  CORS_ORIGINS: z.string().default('https://api.myturnindia.com'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // Shared with the web app's server-side proxy: with it, X-Client-IP is trusted as the caller's address for rate limits.
  PROXY_SECRET: z.string().default('').refine(v => !v || v.length >= 32, 'PROXY_SECRET must be at least 32 characters'),
  LOG_LEVEL: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_MODEL: z.string().default('gpt-4.1-mini'),
  // Membership gate for bookings (slot appointments and queue tokens). Off by default: booking is free.
  REQUIRE_SUBSCRIPTION: flag('false'),
  // Businesses created through POST /businesses go live at once (prototype behaviour); admins can still suspend.
  BUSINESS_AUTO_APPROVE: flag('true'),
  // "It's almost your turn" fires once per token when this many people (or fewer) are ahead.
  TURN_ALERT_AHEAD: z.coerce.number().int().min(0).max(50).default(3),
  // Mobile OTP login. `console` logs codes to the server log (never in production); `msg91` sends real SMS.
  SMS_PROVIDER: z.enum(['console', 'msg91']).default('console'),
  MSG91_AUTH_KEY: z.string().default(''),
  MSG91_TEMPLATE_ID: z.string().default(''),
  MSG91_SENDER_ID: z.string().default(''),
  OTP_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  OTP_RESEND_SECONDS: z.coerce.number().int().min(30).max(60).default(30),
});
const result = schema.safeParse(process.env);
if (!result.success) throw new Error(`Invalid environment: ${result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
export const env = result.data;
if (env.NODE_ENV === 'production' && env.JWT_SECRET.startsWith('replace-')) throw new Error('Set a random JWT_SECRET');

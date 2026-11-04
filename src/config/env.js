import 'dotenv/config';
import { z } from 'zod';

const flag = (fallback) =>
  z
    .enum(['true', 'false'])
    .default(fallback)
    .transform((value) => value === 'true');
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  MONGODB_URI: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  JWT_ACCESS_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
  CORS_ORIGINS: z.string().default('*'),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // Shared with the web app's server-side proxy: with it, X-Client-IP is trusted as the caller's address for rate limits.
  PROXY_SECRET: z
    .string()
    .default('')
    .refine((v) => !v || v.length >= 32, 'PROXY_SECRET must be at least 32 characters'),
  LOG_LEVEL: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  // During a webhook secret rotation, set this to the old secret: Razorpay keeps signing retries of older events with it.
  RAZORPAY_WEBHOOK_SECRET_PREVIOUS: z.string().default(''),
  OPENAI_API_KEY: z.string().default(''),
  OPENAI_MODEL: z.string().default('gpt-4.1-mini'),
  // Membership gate for bookings (slot appointments and queue tokens). Off by default: booking is free.
  REQUIRE_SUBSCRIPTION: flag('false'),
  // Businesses created through POST /businesses go live at once (prototype behaviour); admins can still suspend.
  BUSINESS_AUTO_APPROVE: flag('true'),
  // false (for now): every business document is optional, so an owner can submit without uploading anything (the list is
  // still shown and uploads still work). true: each type's requiredDocuments[].required applies (seeded per type).
  BUSINESS_DOCUMENTS_REQUIRED: flag('false'),
  // The API's public origin as browsers see it, e.g. https://api.myturnindia.com, used for absolute links such as upload
  // URLs. Without it, X-Forwarded-Proto (from a TLS-terminating proxy) or the request's own scheme and Host are used.
  PUBLIC_API_URL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .url({ protocol: /^https?$/ })
      .transform((v) => v.replace(/\/+$/, '').replace(/\/api\/v1$/, ''))
      .refine((v) => {
        const u = new URL(v);
        return u.pathname === '/' && !u.search && !u.hash;
      }, 'Use only the origin, e.g. https://api.myturnindia.com (no path)')
      .optional(),
  ),
  // "It's almost your turn" fires once per token when this many people (or fewer) are ahead.
  TURN_ALERT_AHEAD: z.coerce.number().int().min(0).max(50).default(2),
  // Requests per minute one IP may make to /api (every route together; sign-in routes have tighter limits of their
  // own). Raise it when many devices share one address (a clinic's Wi-Fi, a carrier NAT).
  API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(10).max(1000000).default(200),
  // Mobile OTP login. `console` logs codes to the server log (never in production); `msg91` sends real SMS.
  SMS_PROVIDER: z.enum(['console', 'response', 'msg91']).default('console'),
  MSG91_AUTH_KEY: z.string().default(''),
  MSG91_TEMPLATE_ID: z.string().default(''),
  MSG91_SENDER_ID: z.string().default(''),
  OTP_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
  OTP_RESEND_SECONDS: z.coerce.number().int().min(30).max(60).default(30),
  // Travel time to the business (Google Routes API computeRoutes, driving with live traffic). Empty: a straight-line estimate.
  GOOGLE_MAPS_SERVER_KEY: z.string().default(''),
  // Business documents. `s3` (private bucket, presigned URLs) or `local` (files under ./uploads, development and tests
  // only). Unset: `s3` when AWS_S3_BUCKET is set, otherwise `local` outside production (uploads are off in production).
  // Empty (as shipped in .env.example) means unset, not an invalid value that stops the server from starting.
  UPLOAD_DRIVER: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['s3', 'local']).optional()),
  AWS_REGION: z.string().default(''),
  AWS_S3_BUCKET: z.string().default(''),
  // Optional: without them the AWS SDK's default credential chain (for example an instance role) is used.
  AWS_ACCESS_KEY_ID: z.string().default(''),
  AWS_SECRET_ACCESS_KEY: z.string().default(''),
  // Optional key prefix inside the bucket, e.g. "prod/" (letters, digits, - _ . and /, ending in /).
  AWS_S3_PREFIX: z
    .string()
    .regex(/^([A-Za-z0-9._-]+\/)*$/, 'Use letters, digits, - _ . and end with /')
    .default(''),
});
const result = schema.safeParse(process.env);
if (!result.success)
  throw new Error(
    `Invalid environment: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
  );
export const env = result.data;
if (env.NODE_ENV === 'production' && env.JWT_SECRET.startsWith('replace-')) throw new Error('Set a random JWT_SECRET');
if (env.NODE_ENV === 'production' && env.UPLOAD_DRIVER === 'local')
  throw new Error('UPLOAD_DRIVER=local is for development only; use s3 in production');
if (env.UPLOAD_DRIVER === 's3' && (!env.AWS_REGION || !env.AWS_S3_BUCKET))
  throw new Error('UPLOAD_DRIVER=s3 needs AWS_REGION and AWS_S3_BUCKET');

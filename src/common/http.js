import { z } from 'zod';
export const id = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid document ID');
export const pagination = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const dateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
export const text = (max = 200) => z.string().trim().min(1).max(max);
export const url = z.url().refine((value) => value.startsWith('https://'), 'HTTPS URL required');
export const address = z
  .object({
    line1: text(),
    city: text(100),
    state: text(100),
    postalCode: text(20),
    country: text(80).default('India'),
  })
  .strict();
export const location = z
  .object({
    type: z.literal('Point').default('Point'),
    coordinates: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]),
  })
  .strict();
// Query-string coordinates in decimal degrees. `withNearby` adds them as an optional pair (both or neither).
export const coordinates = z.object({
  longitude: z.coerce.number().min(-180).max(180),
  latitude: z.coerce.number().min(-90).max(90),
});
export const withNearby = (schema = z.object({})) =>
  schema.extend(coordinates.partial().shape).refine((v) => (v.longitude === undefined) === (v.latitude === undefined), {
    message: 'Send both longitude and latitude, or neither',
    path: ['latitude'],
  });
// "YYYY-MM-DD" calendar day and "HH:MM" 24-hour time, both local to a business.
export const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(
    (v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v),
    'Invalid date',
  );
export const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
// User-facing validation copy for the sign-up, login and reset forms. The web (src/lib/copy.ts) and Android
// (core/copy/Copy.kt) apps show the same sentences word for word, so change all three together.
export const MESSAGES = {
  nameRequired: 'Please enter your full name.',
  nameShort: 'Name should be at least 2 letters.',
  nameLong: 'Name should be at most 100 characters.',
  mobileLength: 'Enter your 10-digit mobile number.',
  mobileStart: 'Mobile number should start with 6, 7, 8 or 9.',
  email: "This email doesn't look right. Check it or leave it empty.",
  ageRequired: 'Please enter your age.',
  ageRange: 'Age should be between 1 and 120.',
  gender: 'Please choose one.',
  passwordShort: 'Password must be at least 8 characters.',
  passwordLong: 'Password must be at most 72 characters.',
  passwordSpaces: "Password can't start or end with a space.",
  passwordMix: 'Use at least one letter and one number.',
  passwordRequired: 'Please enter your password.',
  code: 'Enter the 6-digit code.',
};
// A string rule that reports at most one message per field: `check` returns an error message, or null to accept.
const rule = (message, check, clean = (v) => v) =>
  z.string({ error: message }).transform((value, ctx) => {
    const v = clean(value),
      error = check(v);
    if (error) {
      ctx.addIssue({ code: 'custom', message: error });
      return z.NEVER;
    }
    return v;
  });
// Indian mobile number in any common spelling (98765 43210, 09876543210, +91 98765-43210) → "+919876543210".
export const mobile = rule(
  MESSAGES.mobileLength,
  (v) => (v.length !== 10 ? MESSAGES.mobileLength : /^[6-9]/.test(v) ? null : MESSAGES.mobileStart),
  (value) => {
    if (value.length > 20) return '';
    let digits = value.replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    return digits;
  },
).transform((digits) => `+91${digits}`);
// Full name: 2–100 characters of letters (any script), spaces and . ' - ; extra spaces are collapsed.
export const personName = rule(
  MESSAGES.nameRequired,
  (v) =>
    !v || !/^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(v)
      ? MESSAGES.nameRequired
      : (v.match(/\p{L}/gu) ?? []).length < 2
        ? MESSAGES.nameShort
        : v.length > 100
          ? MESSAGES.nameLong
          : null,
  (v) => v.trim().replace(/\s+/g, ' '),
);
// Optional email: trimmed and lowercased; an empty string counts as not given.
const emailFormat = z.email();
export const optionalEmail = rule(
  MESSAGES.email,
  (v) => (!v || (v.length <= 254 && emailFormat.safeParse(v).success) ? null : MESSAGES.email),
  (v) => v.trim().toLowerCase(),
)
  .transform((v) => v || undefined)
  .optional();
export const age = z
  .number({ error: MESSAGES.ageRequired })
  .int(MESSAGES.ageRange)
  .min(1, MESSAGES.ageRange)
  .max(120, MESSAGES.ageRange);
// A password being set (sign-up, reset): 8–72 characters (bcrypt reads 72 bytes), a letter and a number, no outer spaces.
export const newPassword = rule(MESSAGES.passwordShort, (v) =>
  v.length < 8
    ? MESSAGES.passwordShort
    : Buffer.byteLength(v, 'utf8') > 72
      ? MESSAGES.passwordLong
      : v !== v.trim()
        ? MESSAGES.passwordSpaces
        : /\p{L}/u.test(v) && /\d/.test(v)
          ? null
          : MESSAGES.passwordMix,
);
export const otpCode = z.string({ error: MESSAGES.code }).regex(/^\d{6}$/, MESSAGES.code);
export const flag = z.enum(['true', 'false']).transform((v) => v === 'true');
// A request without a JSON body (curl, Postman, an older app build) is validated as `{}`: body-less actions work and
// a body that is required is told which field is missing instead of "expected object".
export const validate =
  (schema, source = 'body') =>
  (req, _res, next) => {
    req.input ??= {};
    req.input[source] = schema.parse(req[source] ?? (source === 'body' ? {} : undefined));
    next();
  };
export const params = (...keys) => validate(z.object(Object.fromEntries(keys.map((key) => [key, id]))), 'params');
export const handle =
  (work, status = 200) =>
  async (req, res) =>
    res.status(status).json({ success: true, data: await work(req) });
export async function pageOf(model, filter, query, projection) {
  const { page, limit } = query;
  const [items, total] = await Promise.all([
    model
      .find(filter)
      .select(projection)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    model.countDocuments(filter),
  ]);
  return { items, total, page, limit };
}

import { z } from 'zod';
export const id = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid document ID');
export const pagination = z.object({ page: z.coerce.number().int().min(1).max(10000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) });
export const dateTime = z.iso.datetime({ offset: true }).transform(value => new Date(value));
export const text = (max = 200) => z.string().trim().min(1).max(max);
export const url = z.url().refine(value => value.startsWith('https://'), 'HTTPS URL required');
export const address = z.object({ line1: text(), city: text(100), state: text(100), postalCode: text(20), country: text(80).default('India') }).strict();
export const location = z.object({ type: z.literal('Point').default('Point'), coordinates: z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]) }).strict();
// Query-string coordinates in decimal degrees. `withNearby` adds them as an optional pair (both or neither).
export const coordinates = z.object({ longitude: z.coerce.number().min(-180).max(180), latitude: z.coerce.number().min(-90).max(90) });
export const withNearby = (schema = z.object({})) => schema.extend(coordinates.partial().shape).refine(v => (v.longitude === undefined) === (v.latitude === undefined), { message: 'Send both longitude and latitude, or neither', path: ['latitude'] });
// "YYYY-MM-DD" calendar day and "HH:MM" 24-hour time, both local to a business.
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine(v => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), 'Invalid date');
export const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
// Indian mobile number in any common spelling (98765 43210, 09876543210, +91 98765-43210) → "+919876543210".
export const mobile = z.string().max(20).transform((value, ctx) => {
  let digits = value.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(digits)) { ctx.addIssue({ code: 'custom', message: 'Enter a valid 10-digit mobile number.' }); return z.NEVER; }
  return `+91${digits}`;
});
export const flag = z.enum(['true', 'false']).transform(v => v === 'true');
export const validate = (schema, source = 'body') => (req, _res, next) => {
  req.input ??= {}; req.input[source] = schema.parse(req[source]); next();
};
export const params = (...keys) => validate(z.object(Object.fromEntries(keys.map(key => [key, id]))), 'params');
export const handle = (work, status = 200) => async (req, res) => res.status(status).json({ success: true, data: await work(req) });
export async function pageOf(model, filter, query, projection) {
  const { page, limit } = query;
  const [items, total] = await Promise.all([
    model.find(filter).select(projection).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    model.countDocuments(filter),
  ]);
  return { items, total, page, limit };
}

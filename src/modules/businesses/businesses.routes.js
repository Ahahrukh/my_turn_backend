import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import {
  validate,
  params,
  text,
  url,
  address,
  location,
  pagination,
  withNearby,
  mobile,
  time,
  day,
  flag,
} from '../../common/http.js';
import { toMinutes } from '../../common/time.js';
import { SLOT_MINUTES } from './slots.js';
import { documentBody } from '../uploads/uploads.routes.js';
import { businessQueueRoutes, professionalRef, serviceIdsQuery } from '../queue/queue.routes.js';
import * as controller from './businesses.controller.js';
// Seven days (0 = Sunday … 6), each closed or open. An open day is either open–close with an optional break inside the
// hours, or a list of `sessions` (e.g. 10:00–13:00 and 17:00–20:00) in order and not overlapping; with sessions,
// open/close are filled in from the first start and the last end.
const session = z
  .object({ start: time, end: time })
  .strict()
  .refine((s) => toMinutes(s.end) > toMinutes(s.start), 'A session must end after it starts.');
const inOrder = (list) => list.every((s, i) => i === 0 || toMinutes(s.start) >= toMinutes(list[i - 1].end));
const dayHours = z
  .object({
    day: z.number().int().min(0).max(6),
    isClosed: z.boolean(),
    open: time.optional(),
    close: time.optional(),
    breakStart: time.optional(),
    breakEnd: time.optional(),
    sessions: z.array(session).min(1).max(6).optional(),
  })
  .strict()
  .refine((d) => !d.sessions || inOrder(d.sessions), 'Sessions must be in order and must not overlap.')
  .refine((d) => !d.sessions || (!d.breakStart && !d.breakEnd), 'Use sessions or a break, not both.')
  .transform((d) => (d.sessions && !d.isClosed ? { ...d, open: d.sessions[0].start, close: d.sessions.at(-1).end } : d))
  .refine(
    (d) => d.isClosed || (d.open && d.close && toMinutes(d.close) > toMinutes(d.open)),
    'Closing time must be after opening time.',
  )
  .refine(
    (d) =>
      d.isClosed ||
      (!d.breakStart && !d.breakEnd) ||
      (d.breakStart &&
        d.breakEnd &&
        toMinutes(d.breakStart) >= toMinutes(d.open) &&
        toMinutes(d.breakEnd) > toMinutes(d.breakStart) &&
        toMinutes(d.breakEnd) <= toMinutes(d.close)),
    'The break must start and end within opening hours.',
  );
const hours = z
  .array(dayHours)
  .length(7)
  .refine((list) => new Set(list.map((d) => d.day)).size === 7, 'Send each weekday once.')
  .refine((list) => list.some((d) => !d.isClosed), 'Please keep at least one day open.')
  .transform((list) => [...list].sort((a, b) => a.day - b.day));
const timezone = text(80).refine((v) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: v });
    return true;
  } catch {
    return false;
  }
}, 'Invalid timezone');
const fields = {
  type: text(80),
  name: text(150),
  ownerName: text(100).optional(),
  phone: mobile,
  email: z
    .email()
    .max(254)
    .transform((v) => v.toLowerCase())
    .optional(),
  address,
  location,
  bio: text(2000).optional(),
  clinicPhotoUrls: z.array(url).max(10).optional(),
  hours: hours.optional(),
  // Slots are always 10 minutes: `slotMinutes` is still accepted from older clients, but only as 10.
  avgServiceMinutes: z.number().int().min(1).max(120).optional(),
  slotMinutes: z.literal(SLOT_MINUTES, { error: `Time slots are always ${SLOT_MINUTES} minutes.` }).optional(),
  specialties: z.array(text(80)).max(10).optional(),
  timezone: timezone.optional(),
  // Consultation fee (clinics) or starting price (other types), in paise.
  consultationFeePaise: z.number().int().min(0).max(10000000).optional(),
};
const createBody = z.object(fields).strict();
const optionalFields = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()]));
// Onboarding: a draft needs only its type; everything else can be filled in later (PATCH) before submitting.
const draftBody = z.object({ ...optionalFields, type: fields.type }).strict();
const updateBody = z
  .object({ ...optionalFields, isAcceptingTokens: z.boolean().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field');
export const businessRoutes = Router();
businessRoutes.use(authenticate);
businessRoutes.post('/', validate(createBody), controller.create);
businessRoutes.post('/onboarding', validate(draftBody), controller.createDraft);
businessRoutes.get('/mine', controller.mine);
businessRoutes.get(
  '/',
  validate(
    withNearby(
      pagination.extend({
        type: text(80).optional(),
        q: text(100).optional(),
        radiusKm: z.coerce.number().positive().max(200).optional(),
        openNow: flag.optional(),
      }),
    ),
    'query',
  ),
  controller.search,
);
businessRoutes.get(
  '/by-code/:code',
  validate(z.object({ code: z.string().regex(/^(BUS|MTD)\d{6,9}$/i, 'Use a business ID like BUS100001') }), 'params'),
  validate(withNearby(), 'query'),
  controller.byCode,
);
businessRoutes.get('/:businessId', params('businessId'), validate(withNearby(), 'query'), controller.detail);
businessRoutes.patch('/:businessId', params('businessId'), validate(updateBody), controller.update);
businessRoutes.get(
  '/:businessId/slots',
  params('businessId'),
  validate(
    z
      .object({
        date: day.optional(),
        day: day.optional(),
        // The booking's length, as minutes or as the services it is for (their durations add up).
        minutes: z.coerce.number().int().min(1).max(480).optional(),
        services: serviceIdsQuery.optional(),
        // one doctor's / barber's line; left out (or "any"): the union across the professionals taking bookings
        professional: professionalRef.optional(),
      })
      .strict(),
    'query',
  ),
  controller.slots,
);
// Professionals: the doctors, barbers or staff of the business, each with their own line (owner; any status except
// under review). `role` is free text ("Cardiologist"); `isActive: false` retires one, `isAvailable` is their own switch.
const professionalFields = { name: text(100), role: text(80).optional(), photoUrl: url.optional() };
const professionalBody = z.object(professionalFields).strict();
const professionalPatch = z
  .object({
    ...Object.fromEntries(Object.entries(professionalFields).map(([k, v]) => [k, v.optional()])),
    isActive: z.boolean().optional(),
    isAvailable: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field');
businessRoutes.post(
  '/:businessId/professionals',
  params('businessId'),
  validate(professionalBody),
  controller.addProfessional,
);
businessRoutes.patch(
  '/:businessId/professionals/:professionalId',
  params('businessId', 'professionalId'),
  validate(professionalPatch),
  controller.updateProfessional,
);
businessRoutes.delete(
  '/:businessId/professionals/:professionalId',
  params('businessId', 'professionalId'),
  controller.removeProfessional,
);
// Services (owner; any status except under review). Name, duration in minutes and price in paise.
const serviceFields = {
  name: text(80),
  durationMinutes: z.number().int().min(5).max(480),
  pricePaise: z.number().int().min(0).max(100000000),
  // Follow-up only: customers can't pick it; the doctor's follow-up books it automatically when due.
  isFollowUp: z.boolean().optional(),
};
const serviceBody = z.object(serviceFields).strict();
const servicePatch = z
  .object(Object.fromEntries(Object.entries(serviceFields).map(([k, v]) => [k, v.optional()])))
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Send at least one field');
businessRoutes.post('/:businessId/services', params('businessId'), validate(serviceBody), controller.addService);
businessRoutes.post('/:businessId/services/defaults', params('businessId'), controller.addDefaultServices);
businessRoutes.patch(
  '/:businessId/services/:serviceId',
  params('businessId', 'serviceId'),
  validate(servicePatch),
  controller.updateService,
);
businessRoutes.delete('/:businessId/services/:serviceId', params('businessId', 'serviceId'), controller.removeService);
// Onboarding (owner; documents also for admins with providers.review). Works in any status; changes need draft/rejected.
businessRoutes.get('/:businessId/required-documents', params('businessId'), controller.requiredDocuments);
businessRoutes.get('/:businessId/documents', params('businessId'), controller.documents);
businessRoutes.post('/:businessId/documents', params('businessId'), validate(documentBody), controller.attachDocument);
businessRoutes.delete(
  '/:businessId/documents/:documentId',
  params('businessId', 'documentId'),
  controller.removeDocument,
);
businessRoutes.post('/:businessId/submit', params('businessId'), controller.submit);
businessRoutes.use(businessQueueRoutes);

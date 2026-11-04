import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate, params, text, pagination, mobile, day, time, dateTime, coordinates, id } from '../../common/http.js';
import { TOKEN_STATUSES } from '../../models/index.js';
import { TOKEN_CODE_PATTERN } from './queue.logic.js';
import * as controller from './queue.controller.js';
import { documentBody } from '../uploads/uploads.routes.js';
const statusList = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.enum(TOKEN_STATUSES)).max(TOKEN_STATUSES.length));
// Business-scoped queue routes, mounted by businessRoutes (already authenticated).
export const businessQueueRoutes = Router();
// A time slot is "HH:MM" (business-local, on the token's day) or an ISO date-time; leaving it out takes the next slot.
// Queue tokens (`type: 'queue'`) are placed by the server: older app versions still send slotStart / slot, which are
// accepted and ignored.
const slotStart = z.union([time, dateTime]);
const bothOrNeither = { message: 'Send both latitude and longitude, or neither', path: ['latitude'] };
// The customer's current location (travel time to the business): JSON numbers in a body, strings in a query.
const bodyPoint = {
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
};
// `lat`/`lng` are accepted as short aliases of `latitude`/`longitude` in token queries.
const nearQuery = (schema) =>
  schema
    .extend({
      ...coordinates.partial().shape,
      lat: coordinates.shape.latitude.optional(),
      lng: coordinates.shape.longitude.optional(),
    })
    .transform(({ lat, lng, ...v }) => ({ ...v, latitude: v.latitude ?? lat, longitude: v.longitude ?? lng }))
    .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), bothOrNeither);
const tokenCode = z.string().trim().toUpperCase().regex(TOKEN_CODE_PATTERN, 'Use a token code like TKN0001-RC');
// The doctor / barber a booking is for (Provider.professionals._id), or "any" (= left out) for the soonest one.
export const professionalRef = z.union([id, z.literal('any')]);
// The services a booking is for (ids of Provider.services, unique): the token holds their summed duration.
export const serviceIds = z
  .array(id)
  .max(20)
  .refine((list) => new Set(list).size === list.length, 'Send each service once');
// The same list in a query string: "id1,id2".
export const serviceIdsQuery = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  .pipe(serviceIds);
businessQueueRoutes.post(
  '/:businessId/tokens',
  params('businessId'),
  validate(
    z
      .object({
        type: z.enum(['queue', 'appointment']).default('queue'),
        day: day.optional(),
        slotStart: slotStart.optional(),
        slot: time.optional(),
        note: text(500).optional(),
        services: serviceIds.optional(),
        professional: professionalRef.optional(),
        // the referring doctor (labs): a name, a My Turn Doctor ID ("MTD100001"), or both
        referral: z
          .object({
            doctorName: text(100).optional(),
            doctorCode: z
              .string()
              .trim()
              .regex(/^(MTD|BUS)\d{6,9}$/i, 'Use a doctor ID like MTD100001')
              .optional(),
          })
          .strict()
          .refine((v) => v.doctorName || v.doctorCode, "Enter the doctor's name or My Turn ID")
          .optional(),
        idempotencyKey: z.uuid(),
        ...bodyPoint,
      })
      .strict()
      .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), bothOrNeither),
  ),
  controller.book,
);
businessQueueRoutes.get(
  '/:businessId/tokens',
  params('businessId'),
  validate(
    pagination
      .extend({
        limit: z.coerce.number().int().min(1).max(500).default(200),
        day: day.optional(),
        from: day.optional(),
        to: day.optional(),
        status: statusList.optional(),
        code: tokenCode.optional(),
        professional: id.optional(),
      })
      .strict(),
    'query',
  ),
  controller.listForBusiness,
);
businessQueueRoutes.get('/:businessId/queue', params('businessId'), controller.queue);
// What Join Queue would give the caller now (travel from latitude/longitude, else the profile location).
businessQueueRoutes.get(
  '/:businessId/queue/estimate',
  params('businessId'),
  validate(
    nearQuery(z.object({ services: serviceIdsQuery.optional(), professional: professionalRef.optional() })),
    'query',
  ),
  controller.estimate,
);
// Call Next: `{ professionalId }` chooses whose line on a business with several doctors or barbers (422 PROFESSIONAL_REQUIRED).
businessQueueRoutes.post(
  '/:businessId/queue/next',
  params('businessId'),
  validate(z.object({ professionalId: id.optional() }).strict().optional()),
  controller.next,
);
businessQueueRoutes.post(
  '/:businessId/queue/pause',
  params('businessId'),
  validate(z.object({ paused: z.boolean() }).strict()),
  controller.pause,
);
businessQueueRoutes.patch(
  '/:businessId/availability',
  params('businessId'),
  validate(z.object({ available: z.boolean() }).strict()),
  controller.availability,
);
businessQueueRoutes.post(
  '/:businessId/walk-ins',
  params('businessId'),
  validate(
    z
      .object({
        customerName: text(100),
        customerPhone: mobile.optional(),
        mobile: mobile.optional(),
        day: day.optional(),
        slotStart: slotStart.optional(),
        note: text(500).optional(),
        services: serviceIds.optional(),
        professional: professionalRef.optional(),
        idempotencyKey: z.uuid().optional(),
      })
      .strict(),
  ),
  controller.walkIn,
);
businessQueueRoutes.post(
  '/:businessId/broadcast',
  params('businessId'),
  validate(z.object({ message: z.string().trim().min(3).max(500) }).strict()),
  controller.broadcast,
);
// Referrals naming this clinic's doctor (bookings at labs), newest first.
businessQueueRoutes.get(
  '/:businessId/referrals',
  params('businessId'),
  validate(
    pagination
      .extend({
        status: z
          .string()
          .transform((v) =>
            v
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          )
          .pipe(z.array(z.enum(['pending', 'accepted', 'rejected'])))
          .optional(),
      })
      .strict(),
    'query',
  ),
  controller.referrals,
);
// The lab referrals this clinic sent (lab-referrals.service), newest first.
businessQueueRoutes.get(
  '/:businessId/lab-referrals',
  params('businessId'),
  validate(
    pagination
      .extend({
        status: z
          .string()
          .transform((v) =>
            v
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          )
          .pipe(z.array(z.enum(['sent', 'booked', 'cancelled', 'expired'])))
          .optional(),
      })
      .strict(),
    'query',
  ),
  controller.clinicLabReferrals,
);
businessQueueRoutes.get(
  '/:businessId/follow-ups',
  params('businessId'),
  validate(
    z
      .object({
        from: day.optional(),
        to: day.optional(),
        status: z
          .string()
          .transform((v) =>
            v
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          )
          .pipe(z.array(z.enum(['pending', 'reminded', 'used', 'missed', 'cancelled'])))
          .optional(),
      })
      .strict(),
    'query',
  ),
  controller.businessFollowUps,
);
businessQueueRoutes.get(
  '/:businessId/customers',
  params('businessId'),
  validate(pagination, 'query'),
  controller.customers,
);
businessQueueRoutes.get(
  '/:businessId/analytics',
  params('businessId'),
  validate(z.object({ from: day.optional(), to: day.optional() }).strict(), 'query'),
  controller.analytics,
);
// Token routes, mounted under /tokens.
export const tokenRoutes = Router();
tokenRoutes.use(authenticate);
tokenRoutes.get('/mine', validate(nearQuery(pagination), 'query'), controller.mine);
tokenRoutes.get('/:tokenId', params('tokenId'), validate(nearQuery(z.object({})), 'query'), controller.detail);
tokenRoutes.post(
  '/:tokenId/cancel',
  params('tokenId'),
  validate(z.object({ reason: text(500).optional() }).strict()),
  controller.cancel,
);
tokenRoutes.post('/:tokenId/arrive', params('tokenId'), controller.arrive);
tokenRoutes.post('/:tokenId/call', params('tokenId'), controller.call);
// Running late (the token's customer) and the turn offer it starts (the offered token's customer answers).
tokenRoutes.post('/:tokenId/late', params('tokenId'), controller.late);
tokenRoutes.post('/:tokenId/offer/accept', params('tokenId'), controller.acceptOffer);
tokenRoutes.post('/:tokenId/offer/decline', params('tokenId'), controller.declineOffer);
tokenRoutes.post(
  '/:tokenId/give-turn',
  params('tokenId'),
  validate(z.object({ toTokenId: id }).strict()),
  controller.giveTurn,
);
tokenRoutes.post(
  '/:tokenId/reschedule',
  params('tokenId'),
  validate(z.object({ day, slot: time.optional(), slotStart: slotStart.optional() }).strict()),
  controller.reschedule,
);
for (const action of ['complete', 'skip', 'no-show', 'confirm', 'reject'])
  tokenRoutes.post(`/:tokenId/${action}`, params('tokenId'), controller.act(action));
// "Come back in N days" (owner or staff with queue.manage) on a called / completed visit: `afterDays` (1–365) or an
// exact `dueDay`; the customer is told now and reminded the day before.
tokenRoutes.post(
  '/:tokenId/follow-up',
  params('tokenId'),
  validate(
    z
      .object({
        afterDays: z.number().int().min(1).max(365).optional(),
        dueDay: day.optional(),
        note: text(300).optional(),
      })
      .strict()
      .refine((v) => (v.afterDays === undefined) !== (v.dueDay === undefined), 'Send afterDays or dueDay'),
  ),
  controller.setFollowUp,
);
// "Refer to a lab" (the clinic: owner or staff with queue.manage) on a visit: the lab on My Turn, the tests wanted
// (names) and a note; the patient is told and sees that lab first when booking.
tokenRoutes.post(
  '/:tokenId/refer-lab',
  params('tokenId'),
  validate(
    z
      .object({
        labId: id,
        tests: z.array(text(100)).max(10).optional(),
        note: text(300).optional(),
      })
      .strict(),
  ),
  controller.referToLab,
);
// Lab reports (owner or staff with queue.manage; the customer may read): attach an uploaded file, open it, send it
// on WhatsApp. The upload itself is `POST /uploads/presign {purpose:'report', tokenId, …}` then a PUT to storage.
tokenRoutes.post(
  '/:tokenId/report',
  params('tokenId'),
  validate(documentBody.omit({ documentType: true })),
  controller.attachReport,
);
tokenRoutes.get('/:tokenId/report', params('tokenId'), controller.reportLink);
tokenRoutes.get('/:tokenId/report/whatsapp', params('tokenId'), controller.reportWhatsapp);
// Referrals: the named doctor's clinic accepts or rejects.
for (const action of ['accept', 'reject'])
  tokenRoutes.post(`/:tokenId/referral/${action}`, params('tokenId'), controller.referral(action));
// Public report download for the WhatsApp link (signed, REPORT_LINK_DAYS): mounted under /reports, no sign-in.
export const reportRoutes = Router();
reportRoutes.get(
  '/:tokenId/download',
  params('tokenId'),
  validate(z.object({ exp: z.string(), sig: z.string() }).strict(), 'query'),
  controller.reportDownload,
);
// Lab referral routes, mounted under /lab-referrals: the patient or the clinic cancels an open one.
export const labReferralRoutes = Router();
labReferralRoutes.use(authenticate);
labReferralRoutes.delete('/:labReferralId', params('labReferralId'), controller.cancelLabReferral);
// Follow-up routes, mounted under /follow-ups.
export const followUpRoutes = Router();
followUpRoutes.use(authenticate);
followUpRoutes.delete('/:followUpId', params('followUpId'), controller.cancelFollowUp);

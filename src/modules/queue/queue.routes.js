import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate, params, text, pagination, mobile, day, time, dateTime, coordinates, id } from '../../common/http.js';
import { TOKEN_STATUSES } from '../../models/index.js';
import { TOKEN_CODE_PATTERN } from './queue.logic.js';
import * as controller from './queue.controller.js';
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
const tokenCode = z.string().trim().toUpperCase().regex(TOKEN_CODE_PATTERN, 'Use a token code like TKN910MT');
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

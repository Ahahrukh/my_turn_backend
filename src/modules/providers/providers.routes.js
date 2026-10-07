import { Router } from 'express';
import { z } from 'zod';
import { authenticate, profileRequired } from '../../middleware/auth.js';
import {
  id,
  validate,
  params,
  text,
  url,
  address,
  location,
  pagination,
  dateTime,
  coordinates,
  withNearby,
} from '../../common/http.js';
import { cancelSlotHandlers } from '../appointments/appointments.routes.js';
import * as controller from './providers.controller.js';
// limit ≤100 (pagination) and radiusKm ≤200 bound the map view's pin request as well as list pages.
const searchSchema = pagination.extend({
  ...coordinates.shape,
  radiusKm: z.coerce.number().positive().max(200).default(25),
  specialty: text(80).optional(),
  type: text(80).optional(),
  name: text(100).optional(),
});
export const providerRoutes = Router();
providerRoutes.use(authenticate);
providerRoutes.get('/catalog', controller.catalog);
providerRoutes.get('/mine', controller.mine);
providerRoutes.post(
  '/apply',
  validate(
    z
      .object({
        type: text(80).default('doctor'),
        name: text(150),
        address,
        location,
        clinicPhotoUrls: z.array(url).min(1).max(10),
        certificateUrls: z.array(url).min(1).max(10),
        registrationNumber: text(100),
        specialties: z.array(text(80)).min(1).max(10),
        bio: text(2000).optional(),
        experienceYears: z.number().int().min(0).max(80),
        consultationFeePaise: z.number().int().min(0).max(10000000),
        timezone: text(80)
          .default('Asia/Kolkata')
          .refine((v) => {
            try {
              new Intl.DateTimeFormat('en', { timeZone: v });
              return true;
            } catch {
              return false;
            }
          }, 'Invalid timezone'),
      })
      .strict(),
  ),
  controller.apply,
);
providerRoutes.get('/', profileRequired, validate(searchSchema, 'query'), controller.search);
providerRoutes.get('/:providerId', params('providerId'), validate(withNearby(), 'query'), controller.detail);
providerRoutes.get(
  '/:providerId/slots',
  params('providerId'),
  validate(
    z
      .object({ from: dateTime, to: dateTime })
      .refine(
        (v) => v.to > v.from && v.to - v.from <= 31 * 86400000,
        'Date range must be positive and at most 31 days',
      ),
    'query',
  ),
  controller.slots,
);
providerRoutes.post(
  '/:providerId/slots',
  params('providerId'),
  validate(
    z
      .object({
        slots: z
          .array(z.object({ startAt: dateTime, endAt: dateTime }).strict())
          .min(1)
          .max(100),
      })
      .strict(),
  ),
  controller.createSlots,
);
providerRoutes.put(
  '/:providerId/staff',
  params('providerId'),
  validate(
    z
      .object({
        userId: id,
        permissions: z
          .array(
            z.enum([
              'slots.manage',
              'appointments.read',
              'appointments.cancel',
              'appointments.complete',
              'queue.manage',
            ]),
          )
          .max(5),
      })
      .strict(),
  ),
  controller.staff,
);

providerRoutes.post('/:providerId/slots/:slotId/cancel', ...cancelSlotHandlers);

providerRoutes.put(
  '/:providerId/slots/:slotId',
  params('providerId', 'slotId'),
  validate(z.object({ startAt: dateTime, endAt: dateTime }).strict()),
  controller.editSlot,
);

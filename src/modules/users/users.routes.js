import { Router } from 'express';
import { z } from 'zod';
import { validate, text, url, address, location, id, params } from '../../common/http.js';
import { authenticate } from '../../middleware/auth.js';
import { SEXES } from '../../models/index.js';
import * as controller from './users.controller.js';
import * as queueController from '../queue/queue.controller.js';
export const userRoutes = Router();
userRoutes.use(authenticate);
userRoutes.get('/me', controller.me);
// Name, age and sex complete a profile (with the account's mobile or email); photo, address, height, weight and
// location are optional extras.
const age = z.number().int().min(1).max(120),
  sex = z.enum(SEXES);
userRoutes.put(
  '/me/profile',
  validate(
    z
      .object({
        name: text(100),
        photoUrl: url.optional(),
        address: address.optional(),
        age,
        sex,
        heightCm: z.number().positive().max(300).optional(),
        weightKg: z.number().positive().max(700).optional(),
        location: location.optional(),
      })
      .strict(),
  ),
  controller.profile,
);
userRoutes.patch(
  '/me',
  validate(
    z
      .object({
        name: text(100).optional(),
        email: z
          .email()
          .max(254)
          .transform((v) => v.toLowerCase())
          .optional(),
        age: age.optional(),
        sex: sex.optional(),
        photoUrl: url.optional(),
        city: text(100).optional(),
        // The customer's saved position (the travel origin when a booking sends no coordinates).
        location: location.optional(),
        preferences: z.object({ turnAlerts: z.boolean() }).strict().optional(),
      })
      .strict()
      .refine((v) => Object.keys(v).length > 0, 'Send at least one field'),
  ),
  controller.updateMe,
);
userRoutes.get('/me/booking-eligibility', controller.eligibility);
// The customer's open follow-ups ("come back on 12 Nov"), soonest first; `business` narrows to one business.
userRoutes.get(
  '/me/follow-ups',
  validate(z.object({ business: id.optional() }).strict(), 'query'),
  queueController.myFollowUps,
);
// The patient's open lab referrals ("Dr Mehta referred you to City Diagnostics"), newest first.
userRoutes.get('/me/lab-referrals', queueController.myLabReferrals);
// Favourite doctors / barbers (spec 2026-11-02): starred and shown first when booking at that business.
userRoutes.put(
  '/me/favourites/professionals',
  validate(z.object({ businessId: id, professionalId: id }).strict()),
  controller.addFavourite,
);
userRoutes.delete(
  '/me/favourites/professionals/:businessId/:professionalId',
  params('businessId', 'professionalId'),
  controller.removeFavourite,
);

import { Router } from 'express';
import { z } from 'zod';
import { authenticate, profileRequired } from '../../middleware/auth.js';
import { validate, params, pagination, id, text, withNearby } from '../../common/http.js';
import * as controller from './appointments.controller.js';
export const appointmentRoutes = Router();
appointmentRoutes.use(authenticate);
appointmentRoutes.post(
  '/',
  profileRequired,
  validate(
    z
      .object({
        slotId: id,
        questionnaireId: id,
        problem: text(3000),
        answers: z.array(text(1000)).length(5),
        idempotencyKey: z.uuid(),
        mode: z.literal('offline').default('offline'),
      })
      .strict(),
  ),
  controller.book,
);
appointmentRoutes.get(
  '/',
  validate(
    withNearby(
      pagination.extend({
        providerId: id.optional(),
        status: z.enum(['booked', 'cancelled', 'completed', 'no_show']).optional(),
      }),
    ),
    'query',
  ),
  controller.list,
);
appointmentRoutes.get('/:appointmentId', params('appointmentId'), validate(withNearby(), 'query'), controller.detail);
appointmentRoutes.post(
  '/:appointmentId/cancel',
  params('appointmentId'),
  validate(z.object({ reason: text(500) }).strict()),
  controller.cancel,
);
appointmentRoutes.patch(
  '/:appointmentId/status',
  params('appointmentId'),
  validate(z.object({ status: z.enum(['completed', 'no_show']) }).strict()),
  controller.complete,
);
export const cancelSlotHandlers = [
  params('providerId', 'slotId'),
  validate(z.object({ reason: text(500) }).strict()),
  controller.cancelSlot,
];

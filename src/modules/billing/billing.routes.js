import { Router } from 'express';
import { z } from 'zod';
import { validate, id, text, pagination } from '../../common/http.js';
import { authenticate, profileRequired } from '../../middleware/auth.js';
import * as controller from './billing.controller.js';
export const billingRoutes = Router();
billingRoutes.get('/plans', controller.plans);
billingRoutes.use(authenticate);
billingRoutes.get('/subscriptions', validate(pagination, 'query'), controller.subscriptions);
billingRoutes.get('/orders', validate(pagination, 'query'), controller.orders);
billingRoutes.post(
  '/orders',
  profileRequired,
  validate(
    z
      .object({
        planKey: text(80),
        couponCode: text(50)
          .transform((v) => v.toUpperCase())
          .optional(),
        idempotencyKey: z.uuid(),
      })
      .strict(),
  ),
  controller.createOrder,
);
billingRoutes.post(
  '/verify',
  validate(
    z
      .object({
        orderId: id,
        razorpay_payment_id: z.string().regex(/^pay_[a-zA-Z0-9]+$/),
        razorpay_signature: z.string().regex(/^[a-f\d]{64}$/i),
      })
      .strict(),
  ),
  controller.verify,
);

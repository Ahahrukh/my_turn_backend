import { z } from 'zod';
import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { validate, params, pagination } from '../../common/http.js';
import * as controller from './notifications.controller.js';
export const notificationRoutes = Router();
notificationRoutes.use(authenticate);
notificationRoutes.get(
  '/',
  validate(
    pagination.extend({
      unreadOnly: z
        .enum(['true', 'false'])
        .optional()
        .transform((v) => v === 'true'),
      type: z
        .string()
        .regex(/^[a-z_]{1,40}$/)
        .optional(),
      resourceId: z
        .string()
        .regex(/^[a-f\d]{24}$/i)
        .optional(),
    }),
    'query',
  ),
  controller.list,
);
notificationRoutes.get('/unread-count', controller.unreadCount);
notificationRoutes.patch('/read-all', controller.readAll);
notificationRoutes.get('/devices', controller.devices);
notificationRoutes.put(
  '/devices',
  validate(z.object({ token: z.string().min(20).max(4096), platform: z.enum(['android', 'ios', 'web']) }).strict()),
  controller.registerDevice,
);
notificationRoutes.delete('/devices/:deviceId', params('deviceId'), controller.removeDevice);
notificationRoutes.patch('/:notificationId/read', params('notificationId'), controller.read);

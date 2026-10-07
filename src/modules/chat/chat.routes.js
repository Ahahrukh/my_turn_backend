import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate, params, pagination, text } from '../../common/http.js';
import { limiter } from '../../common/rate-limit.js';
import * as controller from './chat.controller.js';
export const chatRoutes = Router();
chatRoutes.use(authenticate);
chatRoutes.get('/', validate(pagination, 'query'), controller.list);
chatRoutes.get('/:chatId', params('chatId'), controller.detail);
chatRoutes.delete('/:chatId', params('chatId'), controller.remove);
chatRoutes.use(limiter({ windowMs: 60000, limit: 20, key: (req) => String(req.user._id) }));
chatRoutes.post(
  '/',
  validate(z.object({ title: text(100).default('Help chat'), consent: z.literal(true) }).strict()),
  controller.create,
);
chatRoutes.post(
  '/:chatId/messages',
  params('chatId'),
  validate(z.object({ message: text(2000), requestId: z.uuid() }).strict()),
  controller.send,
);

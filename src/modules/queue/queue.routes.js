import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate, params, text, pagination, mobile, day, time, dateTime } from '../../common/http.js';
import { TOKEN_STATUSES } from '../../models/index.js';
import * as controller from './queue.controller.js';
const statusList = z.string().transform(v => v.split(',').map(s => s.trim()).filter(Boolean)).pipe(z.array(z.enum(TOKEN_STATUSES)).max(TOKEN_STATUSES.length));
// Business-scoped queue routes, mounted by businessRoutes (already authenticated).
export const businessQueueRoutes = Router();
// A time slot is "HH:MM" (business-local, on the token's day) or an ISO date-time; leaving it out takes the next slot.
const slotStart = z.union([time, dateTime]);
businessQueueRoutes.post('/:businessId/tokens', params('businessId'), validate(z.object({ type: z.enum(['queue', 'appointment']).default('queue'), day: day.optional(), slotStart: slotStart.optional(), slot: time.optional(), note: text(500).optional(), idempotencyKey: z.uuid() }).strict()), controller.book);
businessQueueRoutes.get('/:businessId/tokens', params('businessId'), validate(pagination.extend({ limit: z.coerce.number().int().min(1).max(500).default(200), day: day.optional(), from: day.optional(), to: day.optional(), status: statusList.optional() }).strict(), 'query'), controller.listForBusiness);
businessQueueRoutes.get('/:businessId/queue', params('businessId'), controller.queue);
businessQueueRoutes.post('/:businessId/queue/next', params('businessId'), controller.next);
businessQueueRoutes.post('/:businessId/queue/pause', params('businessId'), validate(z.object({ paused: z.boolean() }).strict()), controller.pause);
businessQueueRoutes.post('/:businessId/walk-ins', params('businessId'), validate(z.object({ customerName: text(100), customerPhone: mobile.optional(), mobile: mobile.optional(), day: day.optional(), slotStart: slotStart.optional(), note: text(500).optional(), idempotencyKey: z.uuid().optional() }).strict()), controller.walkIn);
businessQueueRoutes.post('/:businessId/broadcast', params('businessId'), validate(z.object({ message: z.string().trim().min(3).max(500) }).strict()), controller.broadcast);
businessQueueRoutes.get('/:businessId/customers', params('businessId'), validate(pagination, 'query'), controller.customers);
businessQueueRoutes.get('/:businessId/analytics', params('businessId'), validate(z.object({ from: day.optional(), to: day.optional() }).strict(), 'query'), controller.analytics);
// Token routes, mounted under /tokens.
export const tokenRoutes = Router();
tokenRoutes.use(authenticate);
tokenRoutes.get('/mine', validate(pagination, 'query'), controller.mine);
tokenRoutes.get('/:tokenId', params('tokenId'), controller.detail);
tokenRoutes.post('/:tokenId/cancel', params('tokenId'), validate(z.object({ reason: text(500).optional() }).strict()), controller.cancel);
tokenRoutes.post('/:tokenId/arrive', params('tokenId'), controller.arrive);
tokenRoutes.post('/:tokenId/call', params('tokenId'), controller.call);
tokenRoutes.post('/:tokenId/reschedule', params('tokenId'), validate(z.object({ day, slot: time.optional(), slotStart: slotStart.optional() }).strict()), controller.reschedule);
for (const action of ['complete', 'skip', 'no-show', 'confirm', 'reject']) tokenRoutes.post(`/:tokenId/${action}`, params('tokenId'), controller.act(action));

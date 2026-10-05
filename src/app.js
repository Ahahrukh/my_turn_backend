import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import pinoHttp from 'pino-http';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { env } from './config/env.js';
import { logger } from './common/logger.js';
import { ApiError } from './common/errors.js';
import { limiter } from './common/rate-limit.js';
import { errorHandler } from './middleware/errors.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { userRoutes } from './modules/users/users.routes.js';
import { providerRoutes } from './modules/providers/providers.routes.js';
import { appointmentRoutes } from './modules/appointments/appointments.routes.js';
import { billingRoutes } from './modules/billing/billing.routes.js';
import { webhook } from './modules/billing/billing.controller.js';
import { createGateway } from './modules/billing/payment.gateway.js';
import { createAI } from './modules/ai/ai.service.js';
import { chatRoutes } from './modules/chat/chat.routes.js';
import { aiRoutes } from './modules/ai/ai.routes.js';
import { adminRoutes } from './modules/admin/admin.routes.js';
import { notificationRoutes } from './modules/notifications/notifications.routes.js';
import { createSmsGateway } from './modules/auth/sms.gateway.js';
import { businessRoutes } from './modules/businesses/businesses.routes.js';
import { tokenRoutes } from './modules/queue/queue.routes.js';
export function createApp({ gateway = createGateway(), ai = createAI(), sms = createSmsGateway() } = {}) {
  const app = express();
  app.locals.gateway = gateway; app.locals.ai = ai; app.locals.sms = sms;
  app.disable('x-powered-by'); app.set('trust proxy', env.TRUST_PROXY);
  app.use(helmet());
  app.use(pinoHttp({ logger, genReqId: () => randomUUID(), serializers: {
    req: req => ({ id: req.id, method: req.method, path: req.url?.split('?')[0] }),
    res: res => ({ statusCode: res.statusCode }),
  }, autoLogging: env.NODE_ENV !== 'test' }));
  app.use((req, res, next) => { res.setHeader('X-Request-Id', req.id); res.setHeader('Cache-Control', 'no-store'); next(); });
  // CORS_ORIGINS='*' (default) lets any website call the API. Safe because auth is a Bearer token, not a
  // cookie, so other sites can't act as a signed-in user. Set a comma-separated list to restrict it again.
  const origins = env.CORS_ORIGINS.split(',').map(v => v.trim()).filter(Boolean);
  const allowAll = origins.includes('*');
  app.use(cors({ origin: (origin, done) => done(!allowAll && origin && !origins.includes(origin) ? new ApiError(403, 'ORIGIN_FORBIDDEN', 'Origin not allowed') : null, true), maxAge: 86400 }));
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/ready', (_req, res) => res.status(mongoose.connection.readyState === 1 ? 200 : 503).json({ ready: mongoose.connection.readyState === 1 }));
  // Signatures must use the unmodified body, before express.json runs.
  app.post('/api/v1/billing/webhook', express.raw({ type: 'application/json', limit: '256kb' }), webhook);
  app.use('/api', limiter({ windowMs: 60000, limit: 200 }));
  app.use(express.json({ limit: '64kb' }));
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/users', userRoutes);
  app.use('/api/v1/providers', providerRoutes);
  app.use('/api/v1/businesses', businessRoutes);
  app.use('/api/v1/tokens', tokenRoutes);
  app.use('/api/v1/appointments', appointmentRoutes);
  app.use('/api/v1/billing', billingRoutes);
  app.use('/api/v1/ai/chats', chatRoutes);
  app.use('/api/v1/ai', aiRoutes);
  app.use('/api/v1/admin', adminRoutes);
  app.use('/api/v1/notifications', notificationRoutes);
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'Endpoint not found')));
  app.use(errorHandler);
  return app;
}

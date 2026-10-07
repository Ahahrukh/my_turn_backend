import { Router } from 'express';
import { z } from 'zod';
import { authenticate, profileRequired } from '../../middleware/auth.js';
import { validate, id, text } from '../../common/http.js';
import { limiter } from '../../common/rate-limit.js';
import * as controller from './ai.controller.js';
export const aiRoutes = Router();
aiRoutes.use(authenticate, profileRequired, limiter({ windowMs: 60000, limit: 10 }));
aiRoutes.post(
  '/questionnaires',
  validate(z.object({ providerId: id, specialty: text(80), useAI: z.boolean().default(false) }).strict()),
  controller.questionnaire,
);
aiRoutes.post(
  '/search',
  validate(z.object({ query: text(300), type: text(80).optional(), useAI: z.boolean().default(false) }).strict()),
  controller.search,
);

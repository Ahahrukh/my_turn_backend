import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { handle, validate } from '../../common/http.js';
import { PINCODE_PATTERN } from './geo.service.js';

export const geoRoutes = Router();
geoRoutes.use(authenticate);
geoRoutes.get(
  '/pincode/:pincode',
  validate(z.object({ pincode: z.string().regex(PINCODE_PATTERN, 'Enter a valid 6-digit pincode.') }), 'params'),
  handle((req) => req.app.locals.geo.pincode(req.input.params.pincode)),
);

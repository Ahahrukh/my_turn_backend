import { handle } from '../../common/http.js';
import { safeUser } from '../auth/auth.service.js';
import * as service from './users.service.js';
export const me = handle(req => ({ ...safeUser(req.user), permissions: [...req.permissions] }));
export const profile = handle(req => service.updateProfile(req.user, req.input.body));
export const updateMe = handle(req => service.updateMe(req.user, req.input.body));
export const eligibility = handle(req => service.bookingEligibility(req.user));

import { handle } from '../../common/http.js';
import * as service from './users.service.js';
export const me = handle((req) => service.me(req.user, req.permissions));
export const profile = handle((req) => service.updateProfile(req.user, req.input.body));
export const updateMe = handle((req) => service.updateMe(req.user, req.input.body));
export const eligibility = handle((req) => service.bookingEligibility(req.user));
export const addFavourite = handle((req) => service.addFavourite(req.user, req.input.body));
export const removeFavourite = handle((req) =>
  service.removeFavourite(req.user, req.params.businessId, req.params.professionalId),
);

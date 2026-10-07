import { handle } from '../../common/http.js';
import * as service from './providers.service.js';
export const apply = handle((req) => service.apply(req.user, req.input.body), 201);
export const mine = handle((req) => service.mine(req.user));
export const catalog = handle(() => service.catalog());
export const search = handle((req) => service.search(req.input.query));
export const detail = handle((req) => service.detail(req.params.providerId, req.input.query));
export const slots = handle((req) => service.listSlots(req.params.providerId, req.input.query));
export const createSlots = handle((req) => service.createSlots(req.user, req.params.providerId, req.input.body), 201);
export const staff = handle((req) => service.setStaff(req.user, req.params.providerId, req.input.body));
export const editSlot = handle((req) =>
  service.editSlot(req.user, req.params.providerId, req.params.slotId, req.input.body),
);

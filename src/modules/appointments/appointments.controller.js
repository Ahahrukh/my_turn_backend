import { handle } from '../../common/http.js';
import * as service from './appointments.service.js';
export const book = handle((req) => service.book(req.user, req.input.body), 201);
export const list = handle((req) => service.list(req.user, req.input.query));
export const detail = handle((req) => service.detail(req.user, req.params.appointmentId, req.input.query));
export const cancel = handle((req) => service.cancel(req.user, req.params.appointmentId, req.input.body));
export const complete = handle((req) => service.complete(req.user, req.params.appointmentId, req.input.body));
export const cancelSlot = handle((req) =>
  service.cancelSlot(req.user, req.params.providerId, req.params.slotId, req.input.body),
);

import { handle } from '../../common/http.js';
import * as service from './businesses.service.js';
export const create = handle(req => service.create(req.user, req.input.body), 201);
export const mine = handle(req => service.mine(req.user));
export const search = handle(req => service.search(req.input.query));
export const detail = handle(req => service.detail(req.params.businessId, req.input.query));
export const byCode = handle(req => service.byCode(req.input.params.code, req.input.query));
export const update = handle(req => service.update(req.user, req.params.businessId, req.input.body));
export const slots = handle(req => service.slots(req.params.businessId, req.input.query));

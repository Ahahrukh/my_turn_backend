import { handle } from '../../common/http.js';
import * as service from './chat.service.js';
export const create = handle((req) => service.create(req.user, req.input.body), 201);
export const list = handle((req) => service.list(req.user, req.input.query));
export const detail = handle((req) => service.detail(req.user, req.params.chatId));
export const remove = handle((req) => service.remove(req.user, req.params.chatId));
export const send = handle((req) => service.send(req.user, req.params.chatId, req.input.body, req.app.locals.ai));

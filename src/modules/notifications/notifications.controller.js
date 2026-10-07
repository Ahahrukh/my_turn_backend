import { handle } from '../../common/http.js';
import * as service from './notifications.service.js';
export const list = handle((req) => service.list(req.user, req.input.query));
export const read = handle((req) => service.read(req.user, req.params.notificationId));

export const unreadCount = handle((req) => service.unreadCount(req.user));
export const readAll = handle((req) => service.readAll(req.user));
export const registerDevice = handle((req) => service.registerDevice(req.user, req.input.body));
export const removeDevice = handle((req) => service.removeDevice(req.user, req.params.deviceId));
export const devices = handle((req) => service.devices(req.user));

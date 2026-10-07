import { handle } from '../../common/http.js';
import * as service from './billing.service.js';
export const plans = handle(() => service.activePlans());
export const orders = handle((req) => service.orders(req.user, req.input.query));
export const subscriptions = handle((req) => service.subscriptions(req.user, req.input.query));
export const createOrder = handle((req) => service.createOrder(req.user, req.input.body, req.app.locals.gateway), 201);
export const verify = handle((req) => service.verifyPayment(req.user, req.input.body, req.app.locals.gateway));
// Replies as soon as the event is verified and stored; processing continues after the response (see receiveWebhook).
export const webhook = handle((req) => service.receiveWebhook(req.body, req.headers, req.app.locals.gateway));

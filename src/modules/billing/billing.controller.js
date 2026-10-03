import { handle, pageOf } from '../../common/http.js';
import { Plan, Subscription, PaymentOrder } from '../../models/index.js';
import * as service from './billing.service.js';
export const plans = handle(() => Plan.find({ active: true }).sort({ amountPaise: 1 }).lean());
export const orders = handle(req => pageOf(PaymentOrder, { user: req.user._id }, req.input.query));
export const subscriptions = handle(req => pageOf(Subscription, { user: req.user._id }, req.input.query));
export const createOrder = handle(req => service.createOrder(req.user, req.input.body, req.app.locals.gateway), 201);
export const verify = handle(req => service.verifyPayment(req.user, req.input.body, req.app.locals.gateway));
export const webhook = handle(req => service.webhook(req.body, req.headers['x-razorpay-signature'], req.app.locals.gateway));

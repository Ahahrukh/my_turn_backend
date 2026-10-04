import { PaymentOrder, Plan, Coupon, Subscription, User, Notification } from '../../models/index.js';
import { transaction } from '../../config/database.js';
import { env } from '../../config/env.js';
import { ensure } from '../../common/errors.js';
import { verifySignature } from './payment.gateway.js';
export const activeSubscription = (user, session) => {
  const now = new Date();
  return Subscription.findOne({ user: user._id, status: 'active', startAt: { $lte: now }, endAt: { $gt: now } }).session(session || null).lean();
};
/** The membership gate for every booking (slot appointments and queue tokens). Off unless REQUIRE_SUBSCRIPTION=true. */
export async function requireMembership(user, session) {
  if (!env.REQUIRE_SUBSCRIPTION) return;
  ensure(await activeSubscription(user, session), 403, 'SUBSCRIPTION_REQUIRED', 'Buy a membership to book');
}
export function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1); result.setUTCMonth(result.getUTCMonth() + months);
  const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, last)); return result;
}
export function discountedAmount(amount, coupon) {
  if (!coupon) return amount;
  return Math.max(100, amount - (coupon.discountType === 'percent' ? Math.floor(amount * coupon.value / 100) : coupon.value));
}
export async function createOrder(user, input, gateway) {
  let order = await PaymentOrder.findOne({ user: user._id, idempotencyKey: input.idempotencyKey });
  if (order) {
    ensure(order.planKey === input.planKey && (order.couponCode || '') === (input.couponCode || ''), 409, 'IDEMPOTENCY_MISMATCH', 'This request key was used with different inputs');
    ensure(order.gatewayOrderId, 409, 'ORDER_UNRESOLVED', 'Order creation is pending or failed; use a new key after checking payment history');
    return { order, keyId: env.RAZORPAY_KEY_ID };
  }
  const plan = await Plan.findOne({ key: input.planKey, active: true });
  ensure(plan, 404, 'PLAN_NOT_FOUND', 'Plan not found');
  let coupon;
  if (input.couponCode) {
    const now = new Date();
    coupon = await Coupon.findOne({ code: input.couponCode, active: true, startsAt: { $lte: now }, endsAt: { $gt: now } });
    ensure(coupon && (!coupon.assignedUsers.length || coupon.assignedUsers.some(id => String(id) === String(user._id))) && (!coupon.planKeys.length || coupon.planKeys.includes(plan.key)), 422, 'INVALID_COUPON', 'Coupon is not available for this user and plan');
  }
  order = await PaymentOrder.create({ user: user._id, plan: plan._id, planKey: plan.key, durationMonths: plan.durationMonths, amountPaise: discountedAmount(plan.amountPaise, coupon), originalAmountPaise: plan.amountPaise, currency: plan.currency, couponCode: coupon?.code, idempotencyKey: input.idempotencyKey });
  try {
    const external = await gateway.createOrder({ amount: order.amountPaise, currency: order.currency, receipt: String(order._id), notes: { localOrderId: String(order._id) } });
    order.gatewayOrderId = external.id; order.status = 'created'; await order.save();
  } catch (error) {
    await PaymentOrder.updateOne({ _id: order._id, status: 'creating' }, { $set: { status: 'failed' } });
    throw error;
  }
  return { order, keyId: env.RAZORPAY_KEY_ID };
}
export async function activatePayment(payment) {
  ensure(payment?.status === 'captured' && payment.captured === true && !payment.amount_refunded, 409, 'PAYMENT_NOT_CAPTURED', 'Payment must be captured and unrefunded before membership activation');
  return transaction(async session => {
    const order = await PaymentOrder.findOne({ gatewayOrderId: payment.order_id }).session(session);
    ensure(order, 404, 'ORDER_NOT_FOUND', 'Payment order not found');
    ensure(payment.amount === order.amountPaise && payment.currency === order.currency, 422, 'PAYMENT_MISMATCH', 'Payment amount or currency does not match the order');
    if (order.status === 'paid') {
      ensure(order.paymentId === payment.id, 409, 'PAYMENT_MISMATCH', 'Order already paid with another payment');
      return Subscription.findOne({ order: order._id }).session(session);
    }
    // User write serializes concurrent purchases so paid subscription periods never overlap.
    await User.updateOne({ _id: order.user }, { $inc: { billingVersion: 1 } }, { session });
    const previous = await Subscription.findOne({ user: order.user, status: 'active', endAt: { $gt: new Date() } }).sort({ endAt: -1 }).session(session);
    const startAt = previous?.endAt || new Date();
    const [subscription] = await Subscription.create([{ user: order.user, order: order._id, plan: order.plan, planKey: order.planKey, startAt, endAt: addMonths(startAt, order.durationMonths), durationMonths: order.durationMonths, couponCode: order.couponCode, amountPaise: order.amountPaise, paymentId: payment.id, paymentMethod: payment.method }], { session });
    order.status = 'paid'; order.paymentId = payment.id; order.method = payment.method;
    await order.save({ session });
    await Notification.create([{ user: order.user, type: 'subscription_activated', title: 'Membership purchased', message: `Your membership runs from ${subscription.startAt.toISOString()} to ${subscription.endAt.toISOString()}.`, resourceId: String(subscription._id) }], { session });
    return subscription;
  });
}
export async function verifyPayment(user, input, gateway) {
  const order = await PaymentOrder.findOne({ _id: input.orderId, user: user._id });
  ensure(order?.gatewayOrderId, 404, 'ORDER_NOT_FOUND', 'Payment order not found');
  ensure(verifySignature(`${order.gatewayOrderId}|${input.razorpay_payment_id}`, input.razorpay_signature, env.RAZORPAY_KEY_SECRET), 400, 'INVALID_SIGNATURE', 'Payment signature is invalid');
  const payment = await gateway.fetchPayment(input.razorpay_payment_id);
  ensure(payment.id === input.razorpay_payment_id && payment.order_id === order.gatewayOrderId, 422, 'PAYMENT_MISMATCH', 'Payment does not belong to this order');
  return activatePayment(payment);
}
export async function webhook(rawBody, signature, gateway) {
  ensure(env.RAZORPAY_WEBHOOK_SECRET, 503, 'WEBHOOK_UNAVAILABLE', 'Webhook has not been configured');
  ensure(Buffer.isBuffer(rawBody) && verifySignature(rawBody, signature, env.RAZORPAY_WEBHOOK_SECRET), 400, 'INVALID_SIGNATURE', 'Webhook signature is invalid');
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { ensure(false, 400, 'INVALID_EVENT', 'Invalid webhook payload'); }
  if (!['payment.captured', 'order.paid'].includes(event.event)) return { received: true, ignored: true };
  const entity = event.payload?.payment?.entity;
  ensure(entity?.id && entity?.order_id, 400, 'INVALID_EVENT', 'Payment data missing');
  // A shared gateway account can emit events for other applications.
  if (!await PaymentOrder.exists({ gatewayOrderId: entity.order_id })) return { received: true, ignored: true };
  const payment = await gateway.fetchPayment(entity.id);
  ensure(payment.id === entity.id && payment.order_id === entity.order_id, 422, 'PAYMENT_MISMATCH', 'Webhook payment mismatch');
  await activatePayment(payment);
  return { received: true };
}

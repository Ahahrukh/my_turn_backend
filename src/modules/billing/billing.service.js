import { createHash } from 'node:crypto';
import { PaymentOrder, Plan, Coupon, Subscription, User, Notification, WebhookEvent } from '../../models/index.js';
import { transaction } from '../../config/database.js';
import { env } from '../../config/env.js';
import { logger } from '../../common/logger.js';
import { ensure } from '../../common/errors.js';
import { pageOf } from '../../common/http.js';
import { verifySignature, createGateway } from './payment.gateway.js';
/** Active membership plans, cheapest first (GET /billing/plans and the booking-eligibility prompt). */
export const activePlans = () => Plan.find({ active: true }).sort({ amountPaise: 1 }).lean();
/** The caller's payment orders and subscriptions, newest first. */
export const orders = (user, query) => pageOf(PaymentOrder, { user: user._id }, query);
export const subscriptions = (user, query) => pageOf(Subscription, { user: user._id }, query);
export const activeSubscription = (user, session) => {
  const now = new Date();
  return Subscription.findOne({ user: user._id, status: 'active', startAt: { $lte: now }, endAt: { $gt: now } })
    .session(session || null)
    .lean();
};
/** The membership gate for every booking (slot appointments and queue tokens). Off unless REQUIRE_SUBSCRIPTION=true. */
export async function requireMembership(user, session) {
  if (!env.REQUIRE_SUBSCRIPTION) return;
  ensure(await activeSubscription(user, session), 403, 'SUBSCRIPTION_REQUIRED', 'Buy a membership to book');
}
export function addMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, last));
  return result;
}
export function discountedAmount(amount, coupon) {
  if (!coupon) return amount;
  return Math.max(
    100,
    amount - (coupon.discountType === 'percent' ? Math.floor((amount * coupon.value) / 100) : coupon.value),
  );
}
export async function createOrder(user, input, gateway) {
  let order = await PaymentOrder.findOne({ user: user._id, idempotencyKey: input.idempotencyKey });
  if (order) {
    ensure(
      order.planKey === input.planKey && (order.couponCode || '') === (input.couponCode || ''),
      409,
      'IDEMPOTENCY_MISMATCH',
      'This request key was used with different inputs',
    );
    ensure(
      order.gatewayOrderId,
      409,
      'ORDER_UNRESOLVED',
      'Order creation is pending or failed; use a new key after checking payment history',
    );
    return { order, keyId: env.RAZORPAY_KEY_ID };
  }
  const plan = await Plan.findOne({ key: input.planKey, active: true });
  ensure(plan, 404, 'PLAN_NOT_FOUND', 'Plan not found');
  let coupon;
  if (input.couponCode) {
    const now = new Date();
    coupon = await Coupon.findOne({
      code: input.couponCode,
      active: true,
      startsAt: { $lte: now },
      endsAt: { $gt: now },
    });
    ensure(
      coupon &&
        (!coupon.assignedUsers.length || coupon.assignedUsers.some((id) => String(id) === String(user._id))) &&
        (!coupon.planKeys.length || coupon.planKeys.includes(plan.key)),
      422,
      'INVALID_COUPON',
      'Coupon is not available for this user and plan',
    );
  }
  order = await PaymentOrder.create({
    user: user._id,
    plan: plan._id,
    planKey: plan.key,
    durationMonths: plan.durationMonths,
    amountPaise: discountedAmount(plan.amountPaise, coupon),
    originalAmountPaise: plan.amountPaise,
    currency: plan.currency,
    couponCode: coupon?.code,
    idempotencyKey: input.idempotencyKey,
  });
  try {
    const external = await gateway.createOrder({
      amount: order.amountPaise,
      currency: order.currency,
      receipt: String(order._id),
      notes: { localOrderId: String(order._id) },
    });
    order.gatewayOrderId = external.id;
    order.status = 'created';
    await order.save();
  } catch (error) {
    await PaymentOrder.updateOne({ _id: order._id, status: 'creating' }, { $set: { status: 'failed' } });
    throw error;
  }
  return { order, keyId: env.RAZORPAY_KEY_ID };
}
export async function activatePayment(payment) {
  ensure(
    payment?.status === 'captured' && payment.captured === true && !payment.amount_refunded,
    409,
    'PAYMENT_NOT_CAPTURED',
    'Payment must be captured and unrefunded before membership activation',
  );
  return transaction(async (session) => {
    const order = await PaymentOrder.findOne({ gatewayOrderId: payment.order_id }).session(session);
    ensure(order, 404, 'ORDER_NOT_FOUND', 'Payment order not found');
    ensure(
      payment.amount === order.amountPaise && payment.currency === order.currency,
      422,
      'PAYMENT_MISMATCH',
      'Payment amount or currency does not match the order',
    );
    if (order.status === 'paid') {
      ensure(order.paymentId === payment.id, 409, 'PAYMENT_MISMATCH', 'Order already paid with another payment');
      return Subscription.findOne({ order: order._id }).session(session);
    }
    // User write serializes concurrent purchases so paid subscription periods never overlap.
    await User.updateOne({ _id: order.user }, { $inc: { billingVersion: 1 } }, { session });
    const previous = await Subscription.findOne({ user: order.user, status: 'active', endAt: { $gt: new Date() } })
      .sort({ endAt: -1 })
      .session(session);
    const startAt = previous?.endAt || new Date();
    const [subscription] = await Subscription.create(
      [
        {
          user: order.user,
          order: order._id,
          plan: order.plan,
          planKey: order.planKey,
          startAt,
          endAt: addMonths(startAt, order.durationMonths),
          durationMonths: order.durationMonths,
          couponCode: order.couponCode,
          amountPaise: order.amountPaise,
          paymentId: payment.id,
          paymentMethod: payment.method,
        },
      ],
      { session },
    );
    order.status = 'paid';
    order.paymentId = payment.id;
    order.method = payment.method;
    await order.save({ session });
    await Notification.create(
      [
        {
          user: order.user,
          type: 'subscription_activated',
          title: 'Membership purchased',
          message: `Your membership runs from ${subscription.startAt.toISOString()} to ${subscription.endAt.toISOString()}.`,
          resourceId: String(subscription._id),
        },
      ],
      { session },
    );
    return subscription;
  });
}
export async function verifyPayment(user, input, gateway) {
  const order = await PaymentOrder.findOne({ _id: input.orderId, user: user._id });
  ensure(order?.gatewayOrderId, 404, 'ORDER_NOT_FOUND', 'Payment order not found');
  ensure(
    verifySignature(
      `${order.gatewayOrderId}|${input.razorpay_payment_id}`,
      input.razorpay_signature,
      env.RAZORPAY_KEY_SECRET,
    ),
    400,
    'INVALID_SIGNATURE',
    'Payment signature is invalid',
  );
  const payment = await gateway.fetchPayment(input.razorpay_payment_id);
  ensure(
    payment.id === input.razorpay_payment_id && payment.order_id === order.gatewayOrderId,
    422,
    'PAYMENT_MISMATCH',
    'Payment does not belong to this order',
  );
  return activatePayment(payment);
}

// ---- Razorpay webhooks ----
// Razorpay wants a 2xx within 5 seconds, otherwise it retries with backoff for 24 hours and then disables the webhook.
// So `receiveWebhook` only verifies, parses and stores the event, and `processWebhookEvent` does the work afterwards.
// Duplicates and out-of-order deliveries are expected; every handler below is idempotent and order-independent.
const WEBHOOK_MAX_ATTEMPTS = 8;
const WEBHOOK_LEASE_MS = 2 * 60000;
const WEBHOOK_RETRY_AFTER_MS = 60000;
const inFlight = new Set();
let fallbackGateway;
const defaultGateway = () => (fallbackGateway ??= createGateway());
const unixDate = (seconds) => (Number.isFinite(seconds) ? new Date(seconds * 1000) : new Date());

/** Fast path for POST /billing/webhook: no gateway calls happen before the reply. */
export async function receiveWebhook(rawBody, headers, gateway) {
  ensure(env.RAZORPAY_WEBHOOK_SECRET, 503, 'WEBHOOK_UNAVAILABLE', 'Webhook has not been configured');
  // During a rotation, retries of older events are still signed with the previous secret.
  const secrets = [env.RAZORPAY_WEBHOOK_SECRET, env.RAZORPAY_WEBHOOK_SECRET_PREVIOUS].filter(Boolean);
  const signature = headers['x-razorpay-signature'];
  ensure(
    Buffer.isBuffer(rawBody) && secrets.some((secret) => verifySignature(rawBody, signature, secret)),
    400,
    'INVALID_SIGNATURE',
    'Webhook signature is invalid',
  );
  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    /* reported below */
  }
  ensure(
    event && typeof event === 'object' && typeof event.event === 'string',
    400,
    'INVALID_EVENT',
    'Invalid webhook payload',
  );
  const header = headers['x-razorpay-event-id'];
  const eventId =
    typeof header === 'string' && header.trim()
      ? header.trim().slice(0, 200)
      : `sha256:${createHash('sha256').update(rawBody).digest('hex')}`;
  const payment = event.payload?.payment?.entity,
    refund = event.payload?.refund?.entity;
  const fields = {
    provider: 'razorpay',
    event: event.event,
    accountId: event.account_id,
    paymentId: payment?.id ?? refund?.payment_id,
    orderId: payment?.order_id ?? event.payload?.order?.entity?.id,
    refundId: refund?.id,
    payload: rawBody.toString('utf8'),
  };
  let stored;
  try {
    const result = await WebhookEvent.updateOne({ eventId }, { $setOnInsert: fields }, { upsert: true });
    if (result.upsertedId) stored = { _id: result.upsertedId, status: 'pending' };
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  stored ??= await WebhookEvent.findOne({ eventId }).select('status').lean();
  if (['processed', 'ignored'].includes(stored.status)) return { received: true, duplicate: true };
  // New, or a redelivery of an event that is still pending or failed: (re)process it after replying.
  scheduleWebhook(stored._id, gateway);
  return { received: true };
}
function scheduleWebhook(id, gateway) {
  const job = new Promise((resolve) => setImmediate(resolve))
    .then(() => processWebhookEvent(id, gateway))
    .catch((error) => logger.error({ webhookEventId: String(id), code: error?.code }, 'Webhook processing crashed'))
    .finally(() => inFlight.delete(job));
  inFlight.add(job);
}
/** Resolves once every webhook scheduled by this process has finished (tests and graceful shutdown). */
export const webhooksSettled = () => Promise.allSettled([...inFlight]);

/** Claims one stored event (a lease guards against parallel runs), handles it and records the outcome. Returns true when it was handled. */
async function processWebhookEvent(id, gateway = defaultGateway()) {
  const now = new Date();
  const claimed = await WebhookEvent.findOneAndUpdate(
    {
      _id: id,
      status: { $in: ['pending', 'failed'] },
      attempts: { $lt: WEBHOOK_MAX_ATTEMPTS },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }],
    },
    { $set: { lockedUntil: new Date(now.getTime() + WEBHOOK_LEASE_MS) }, $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  ).select('+payload');
  if (!claimed) return false;
  const owned = { _id: claimed._id, lockedUntil: claimed.lockedUntil };
  try {
    const event = JSON.parse(claimed.payload);
    const handler = webhookHandlers[event.event];
    const { status, note } = handler ? await handler(event, gateway) : { status: 'ignored', note: 'unhandled_event' };
    await WebhookEvent.updateOne(owned, {
      $set: { status, processedAt: new Date(), ...(note ? { note } : {}) },
      $unset: { lockedUntil: 1, lastError: 1 },
    });
    return true;
  } catch (error) {
    // Exponential backoff: 1, 2, 4 … 64 minutes after attempts 1 … 7; the 8th failure is final.
    const lastError = `${error?.code || error?.name || 'Error'}: ${error?.message || ''}`.slice(0, 500);
    await WebhookEvent.updateOne(owned, {
      $set: {
        status: 'failed',
        lastError,
        nextAttemptAt: new Date(Date.now() + WEBHOOK_RETRY_AFTER_MS * 2 ** (claimed.attempts - 1)),
      },
      $unset: { lockedUntil: 1 },
    });
    logger.warn(
      { eventId: claimed.eventId, event: claimed.event, attempts: claimed.attempts, code: error?.code },
      'Webhook processing failed',
    );
    return false;
  }
}
/** Reprocesses pending/failed events that are over a minute old, under the attempt limit and past their backoff. Run by the notification worker and at server start. */
export async function retryPendingWebhooks(gateway = defaultGateway(), { limit = 50 } = {}) {
  const now = new Date();
  const due = await WebhookEvent.find({
    status: { $in: ['pending', 'failed'] },
    attempts: { $lt: WEBHOOK_MAX_ATTEMPTS },
    nextAttemptAt: { $lte: now },
    receivedAt: { $lte: new Date(now.getTime() - WEBHOOK_RETRY_AFTER_MS) },
    $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }],
  })
    .sort({ receivedAt: 1 })
    .limit(limit)
    .select('_id')
    .lean();
  let handled = 0;
  for (const { _id } of due) if (await processWebhookEvent(_id, gateway)) handled++;
  return { due: due.length, handled };
}

const ignored = (note) => ({ status: 'ignored', note });
const processed = (note) => ({ status: 'processed', note });
// A shared Razorpay account can send events for other applications: anything without a local PaymentOrder is ignored.
const findOrder = ({ orderId, paymentId }) => {
  const or = [orderId && { gatewayOrderId: orderId }, paymentId && { paymentId }].filter(Boolean);
  return or.length ? PaymentOrder.findOne({ $or: or }).lean() : null;
};
// payment.captured / order.paid: fetch the payment (never trust the payload amount) and activate through activatePayment.
async function capturedPayment(event, gateway) {
  const entity = event.payload?.payment?.entity;
  if (!entity?.id || !entity.order_id) return ignored('missing_payment');
  const order = await findOrder({ orderId: entity.order_id });
  if (!order) return ignored('order_not_found');
  if (order.status === 'paid' && order.paymentId === entity.id) return processed('already_paid');
  if (order.status === 'paid') return ignored('order_paid_by_another_payment');
  const payment = await gateway.fetchPayment(entity.id);
  ensure(
    payment?.id === entity.id && payment.order_id === entity.order_id,
    422,
    'PAYMENT_MISMATCH',
    'Webhook payment mismatch',
  );
  // A refund can be processed before a late capture event arrives; such a payment never activates a membership.
  if (payment.amount_refunded) return ignored('payment_refunded');
  await activatePayment(payment);
  return processed('activated');
}
// payment.failed: the customer may retry checkout on the same order, so the order stays open.
async function failedPayment(event) {
  const entity = event.payload?.payment?.entity;
  if (!entity?.id || !entity.order_id) return ignored('missing_payment');
  const order = await findOrder({ orderId: entity.order_id });
  if (!order) return ignored('order_not_found');
  if (order.status === 'paid') return ignored('already_paid');
  const error = {
    paymentId: entity.id,
    code: entity.error_code,
    description: entity.error_description,
    source: entity.error_source,
    step: entity.error_step,
    reason: entity.error_reason,
    at: unixDate(entity.created_at),
  };
  const open = { _id: order._id, status: { $ne: 'paid' } };
  await PaymentOrder.updateOne(
    { ...open, failedPaymentIds: { $ne: entity.id } },
    { $inc: { failedAttempts: 1 }, $push: { failedPaymentIds: entity.id } },
  );
  // Out-of-order safe: an older failure never replaces a newer one.
  await PaymentOrder.updateOne(
    { ...open, $or: [{ lastPaymentError: null }, { 'lastPaymentError.at': { $lte: error.at } }] },
    { $set: { lastPaymentError: error } },
  );
  return processed('failure_recorded');
}
// refund.processed / payment.refunded: record each refund once; a full refund of the paying payment revokes its membership.
async function refundedPayment(event) {
  const refund = event.payload?.refund?.entity,
    payment = event.payload?.payment?.entity;
  const paymentId = refund?.payment_id ?? payment?.id;
  if (!paymentId) return ignored('missing_payment');
  if (refund?.status && refund.status !== 'processed') return ignored('refund_not_processed');
  const order = await findOrder({ orderId: payment?.id === paymentId ? payment.order_id : undefined, paymentId });
  if (!order) return ignored('order_not_found');
  if (refund?.id)
    await PaymentOrder.updateOne(
      { _id: order._id, 'refunds.refundId': { $ne: refund.id } },
      {
        $push: {
          refunds: {
            refundId: refund.id,
            paymentId,
            amountPaise: refund.amount,
            currency: refund.currency,
            at: unixDate(refund.created_at),
          },
        },
      },
    );
  // Refunds of another payment on this order (for example a second, duplicate payment) leave the membership alone.
  if (order.status !== 'paid' || order.paymentId !== paymentId) return processed('refund_recorded');
  const fresh = await PaymentOrder.findById(order._id).select('refunds').lean();
  const recorded = (fresh.refunds || [])
    .filter((item) => item.paymentId === paymentId)
    .reduce((sum, item) => sum + (item.amountPaise || 0), 0);
  const snapshot = payment?.id === paymentId ? payment : undefined;
  const full =
    snapshot?.refund_status === 'full' ||
    Math.max(recorded, snapshot?.amount_refunded || 0) >= (snapshot?.amount || order.amountPaise);
  if (!full) {
    await PaymentOrder.updateOne(
      { _id: order._id, refundStatus: { $ne: 'full' } },
      { $set: { refundStatus: 'partial' } },
    );
    return processed('partial_refund_recorded');
  }
  await transaction(async (session) => {
    await PaymentOrder.updateOne({ _id: order._id }, { $set: { refundStatus: 'full' } }, { session });
    const subscription = await Subscription.findOneAndUpdate(
      { order: order._id, paymentId, status: 'active' },
      { $set: { status: 'revoked', revokedAt: new Date(), revokedReason: 'refunded' } },
      { session, returnDocument: 'after' },
    );
    if (!subscription) return;
    // Same serialization as activatePayment, so a purchase running at the same time sees the revocation.
    await User.updateOne({ _id: order.user }, { $inc: { billingVersion: 1 } }, { session });
    await Notification.create(
      [
        {
          user: order.user,
          type: 'subscription_revoked',
          title: 'Membership refunded',
          message: 'Your payment was refunded in full, so this membership has ended.',
          resourceId: String(subscription._id),
        },
      ],
      { session },
    );
  });
  return processed('subscription_revoked');
}
// payment.authorized: nothing to do until capture; the event is kept for the record.
async function authorizedPayment(event) {
  const entity = event.payload?.payment?.entity;
  return (await findOrder({ orderId: entity?.order_id })) ? processed('recorded') : ignored('order_not_found');
}
const webhookHandlers = {
  'payment.captured': capturedPayment,
  'order.paid': capturedPayment,
  'payment.failed': failedPayment,
  'refund.processed': refundedPayment,
  'payment.refunded': refundedPayment,
  'payment.authorized': authorizedPayment,
};

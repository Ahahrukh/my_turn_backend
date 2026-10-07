// Razorpay webhook: signature (with secret rotation), event-id idempotency, reply-before-processing, out-of-order events,
// failures, refunds and the retry job. The fake gateway serves payments from `payments`; `hooks.fetch` can delay or fail it.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin } from './helpers.js';
const SECRET = 'test-webhook-secret-current',
  PREVIOUS = 'test-webhook-secret-previous';
const payments = new Map(),
  hooks = {};
let fetches = 0;
const gateway = {
  createOrder: async () => ({ id: `order_${randomUUID().replaceAll('-', '')}` }),
  fetchPayment: async (id) => {
    fetches++;
    await hooks.fetch?.(id);
    return payments.get(id);
  },
};
let ctx, service, customer;
const sign = (body, secret = SECRET) => createHmac('sha256', secret).update(body).digest('hex');
const eventId = () => `evt_${randomUUID().replaceAll('-', '').slice(0, 14)}`;
function deliver(event, { id = eventId(), secret = SECRET, signature, raw } = {}) {
  const body = raw ?? JSON.stringify(event);
  const req = request(ctx.app)
    .post(`${api}/billing/webhook`)
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', signature ?? sign(body, secret));
  if (id) req.set('x-razorpay-event-id', id);
  return req.send(body);
}
const paymentEvent = (event, payment) => ({
  entity: 'event',
  account_id: 'acc_test',
  event,
  contains: ['payment'],
  payload: { payment: { entity: payment } },
  created_at: Math.floor(Date.now() / 1000),
});
const refundEvent = (event, payment, refund) => ({
  ...paymentEvent(event, payment),
  contains: ['refund', 'payment'],
  payload: { refund: { entity: refund }, payment: { entity: payment } },
});
const stored = (id) => ctx.models.WebhookEvent.findOne({ eventId: id }).lean();
async function purchase(user = customer) {
  const res = await request(ctx.app)
    .post(`${api}/billing/orders`)
    .set(auth(user))
    .send({ planKey: 'monthly', idempotencyKey: randomUUID() });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const order = res.body.data.order;
  const payment = {
    id: `pay_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
    entity: 'payment',
    order_id: order.gatewayOrderId,
    amount: order.amountPaise,
    currency: 'INR',
    status: 'captured',
    captured: true,
    amount_refunded: 0,
    method: 'upi',
    created_at: Math.floor(Date.now() / 1000),
  };
  payments.set(payment.id, payment);
  return { order, payment };
}
async function delivered(event, options) {
  const res = await deliver(event, options);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await service.webhooksSettled();
  return res.body.data;
}
const subscriptionOf = (order) => ctx.models.Subscription.findOne({ order: order._id }).lean();
before(
  async () => {
    ctx = await start({ RAZORPAY_WEBHOOK_SECRET: SECRET, RAZORPAY_WEBHOOK_SECRET_PREVIOUS: PREVIOUS }, { gateway });
    service = await import('../src/modules/billing/billing.service.js');
    customer = await otpLogin(ctx, '9844444444', 'Webhook Customer');
  },
  { timeout: 240000 },
);
after(async () => {
  await service?.webhooksSettled();
  await stop(ctx?.repl);
});

test('a bad or missing signature is 400 INVALID_SIGNATURE and nothing is stored; a signed non-JSON body is 400 INVALID_EVENT', async () => {
  const { payment } = await purchase();
  const event = paymentEvent('payment.captured', payment),
    id = eventId();
  for (const options of [
    { id, signature: '0'.repeat(64) },
    { id, secret: 'some-other-secret' },
    { id, signature: 'not-hex' },
  ]) {
    const res = await deliver(event, options);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_SIGNATURE');
  }
  const unsigned = await request(ctx.app)
    .post(`${api}/billing/webhook`)
    .set('Content-Type', 'application/json')
    .send(JSON.stringify(event));
  assert.equal(unsigned.status, 400);
  assert.equal(unsigned.body.error.code, 'INVALID_SIGNATURE');
  const garbage = await deliver(null, { raw: '{not json' });
  assert.equal(garbage.status, 400);
  assert.equal(garbage.body.error.code, 'INVALID_EVENT');
  assert.equal(await stored(id), null);
});
test('events signed with the previous secret are still accepted during a rotation', async () => {
  const { order, payment } = await purchase();
  const id = eventId();
  assert.deepEqual(await delivered(paymentEvent('payment.captured', payment), { id, secret: PREVIOUS }), {
    received: true,
  });
  assert.equal((await stored(id)).status, 'processed');
  assert.equal((await subscriptionOf(order)).status, 'active');
});
test('payment.captured activates the subscription and stores the event with its ids', async () => {
  const { order, payment } = await purchase();
  const id = eventId();
  await delivered(paymentEvent('payment.captured', payment), { id });
  const event = await stored(id);
  assert.equal(event.provider, 'razorpay');
  assert.equal(event.event, 'payment.captured');
  assert.equal(event.accountId, 'acc_test');
  assert.equal(event.paymentId, payment.id);
  assert.equal(event.orderId, order.gatewayOrderId);
  assert.equal(event.status, 'processed');
  assert.equal(event.attempts, 1);
  assert.ok(event.processedAt);
  assert.equal(event.payload, undefined);
  const subscription = await subscriptionOf(order);
  assert.equal(subscription.status, 'active');
  assert.equal(subscription.paymentId, payment.id);
  assert.equal((await ctx.models.PaymentOrder.findById(order._id).lean()).status, 'paid');
  assert.ok(
    await ctx.models.Notification.exists({
      user: customer.user._id,
      type: 'subscription_activated',
      resourceId: String(subscription._id),
    }),
  );
});
test('a duplicate event id is processed once, whether it arrives at the same time or later', async () => {
  const { order, payment } = await purchase();
  const id = eventId(),
    event = paymentEvent('payment.captured', payment);
  const before = fetches;
  const first = await Promise.all([deliver(event, { id }), deliver(event, { id })]);
  for (const res of first) assert.equal(res.status, 200, JSON.stringify(res.body));
  await service.webhooksSettled();
  assert.deepEqual(await delivered(event, { id }), { received: true, duplicate: true });
  assert.equal(fetches - before, 1);
  assert.equal(await ctx.models.WebhookEvent.countDocuments({ eventId: id }), 1);
  assert.equal((await stored(id)).attempts, 1);
  assert.equal(await ctx.models.Subscription.countDocuments({ order: order._id }), 1);
});
test('the reply is sent before processing: a slow gateway does not delay the 200', async () => {
  const { order, payment } = await purchase();
  hooks.fetch = () => new Promise((resolve) => setTimeout(resolve, 1500));
  try {
    const startedAt = Date.now();
    const res = await deliver(paymentEvent('payment.captured', payment));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { received: true });
    assert.ok(Date.now() - startedAt < 1000, `reply took ${Date.now() - startedAt} ms`);
    assert.equal(await subscriptionOf(order), null);
    await service.webhooksSettled();
  } finally {
    delete hooks.fetch;
  }
  assert.equal((await subscriptionOf(order)).status, 'active');
});
test('order.paid arriving before payment.captured activates once; the late capture is a no-op', async () => {
  const { order, payment } = await purchase();
  const paid = {
    ...paymentEvent('order.paid', payment),
    contains: ['payment', 'order'],
    payload: {
      payment: { entity: payment },
      order: { entity: { id: order.gatewayOrderId, status: 'paid', amount_paid: payment.amount } },
    },
  };
  const paidId = eventId(),
    capturedId = eventId();
  await delivered(paid, { id: paidId });
  await delivered(paymentEvent('payment.captured', payment), { id: capturedId });
  assert.equal((await stored(paidId)).note, 'activated');
  assert.equal((await stored(capturedId)).status, 'processed');
  assert.equal((await stored(capturedId)).note, 'already_paid');
  assert.equal(await ctx.models.Subscription.countDocuments({ order: order._id }), 1);
});
test('payment.failed is recorded on the order without failing it; the customer can still pay', async () => {
  const { order, payment } = await purchase();
  const failed = {
    ...payment,
    id: `pay_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
    status: 'failed',
    captured: false,
    error_code: 'BAD_REQUEST_ERROR',
    error_description: 'Payment was declined by the bank',
    error_source: 'bank',
    error_step: 'payment_authorization',
    error_reason: 'payment_declined',
  };
  await delivered(paymentEvent('payment.failed', failed));
  await delivered(paymentEvent('payment.failed', failed)); // same payment, new event id: counted once
  let saved = await ctx.models.PaymentOrder.findById(order._id).lean();
  assert.equal(saved.status, 'created');
  assert.equal(saved.failedAttempts, 1);
  assert.equal(saved.lastPaymentError.paymentId, failed.id);
  assert.equal(saved.lastPaymentError.code, 'BAD_REQUEST_ERROR');
  assert.equal(saved.lastPaymentError.reason, 'payment_declined');
  await delivered(paymentEvent('payment.captured', payment));
  assert.equal((await subscriptionOf(order)).status, 'active');
  const late = eventId();
  await delivered(
    paymentEvent('payment.failed', { ...failed, id: `pay_${randomUUID().replaceAll('-', '').slice(0, 14)}` }),
    { id: late },
  );
  assert.equal((await stored(late)).status, 'ignored');
  saved = await ctx.models.PaymentOrder.findById(order._id).lean();
  assert.equal(saved.status, 'paid');
  assert.equal(saved.failedAttempts, 1);
});
test('a partial refund is only recorded; a full refund revokes the membership and tells the customer', async () => {
  const { order, payment } = await purchase();
  await delivered(paymentEvent('payment.captured', payment));
  const partial = {
    id: `rfnd_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
    entity: 'refund',
    payment_id: payment.id,
    amount: 1000,
    currency: 'INR',
    status: 'processed',
    created_at: Math.floor(Date.now() / 1000),
  };
  const partialId = eventId();
  await delivered(
    refundEvent('refund.processed', { ...payment, amount_refunded: 1000, refund_status: 'partial' }, partial),
    { id: partialId },
  );
  assert.equal((await stored(partialId)).refundId, partial.id);
  assert.equal((await stored(partialId)).note, 'partial_refund_recorded');
  assert.equal((await subscriptionOf(order)).status, 'active');
  let saved = await ctx.models.PaymentOrder.findById(order._id).lean();
  assert.equal(saved.refundStatus, 'partial');
  assert.equal(saved.refunds.length, 1);
  const rest = {
    ...partial,
    id: `rfnd_${randomUUID().replaceAll('-', '').slice(0, 14)}`,
    amount: payment.amount - 1000,
  };
  const refundedPayment = { ...payment, status: 'refunded', amount_refunded: payment.amount, refund_status: 'full' };
  await delivered(refundEvent('payment.refunded', refundedPayment, rest));
  await delivered(refundEvent('refund.processed', refundedPayment, rest)); // the same refund again, under its other event
  const subscription = await subscriptionOf(order);
  assert.equal(subscription.status, 'revoked');
  assert.equal(subscription.revokedReason, 'refunded');
  assert.ok(subscription.revokedAt);
  saved = await ctx.models.PaymentOrder.findById(order._id).lean();
  assert.equal(saved.refundStatus, 'full');
  assert.equal(saved.refunds.length, 2);
  assert.equal(
    await ctx.models.Notification.countDocuments({
      user: customer.user._id,
      type: 'subscription_revoked',
      resourceId: String(subscription._id),
    }),
    1,
  );
});
test('events for orders that are not ours, and event types we do not handle, are acknowledged and ignored', async () => {
  const before = fetches;
  const foreign = {
    id: 'pay_foreign0000001',
    entity: 'payment',
    order_id: 'order_someoneelse01',
    amount: 4900,
    currency: 'INR',
    status: 'captured',
    captured: true,
    amount_refunded: 0,
  };
  const foreignId = eventId(),
    unknownId = eventId(),
    authorizedId = eventId();
  assert.deepEqual(await delivered(paymentEvent('payment.captured', foreign), { id: foreignId }), { received: true });
  assert.equal((await stored(foreignId)).status, 'ignored');
  assert.equal((await stored(foreignId)).note, 'order_not_found');
  assert.equal(fetches, before);
  await delivered({ entity: 'event', event: 'subscription.charged', payload: {} }, { id: unknownId });
  assert.equal((await stored(unknownId)).status, 'ignored');
  assert.equal((await stored(unknownId)).note, 'unhandled_event');
  const { order, payment } = await purchase();
  await delivered(paymentEvent('payment.authorized', { ...payment, status: 'authorized', captured: false }), {
    id: authorizedId,
  });
  assert.equal((await stored(authorizedId)).status, 'processed');
  assert.equal(await subscriptionOf(order), null);
  // Without an event id header the body hash is the key, so the identical body is still a duplicate.
  const body = JSON.stringify(paymentEvent('payment.captured', foreign));
  assert.equal((await deliver(null, { raw: body, id: null })).status, 200);
  await service.webhooksSettled();
  assert.deepEqual((await deliver(null, { raw: body, id: null })).body.data, { received: true, duplicate: true });
});
test('a failed event is marked failed and retryPendingWebhooks processes it once its backoff has passed', async () => {
  const { order, payment } = await purchase();
  const id = eventId();
  hooks.fetch = () => {
    throw Object.assign(new Error('Unable to verify payment'), { code: 'GATEWAY_ERROR' });
  };
  try {
    assert.deepEqual(await delivered(paymentEvent('payment.captured', payment), { id }), { received: true });
  } finally {
    delete hooks.fetch;
  }
  let event = await stored(id);
  assert.equal(event.status, 'failed');
  assert.equal(event.attempts, 1);
  assert.match(event.lastError, /GATEWAY_ERROR/);
  assert.equal(await subscriptionOf(order), null);
  assert.equal((await service.retryPendingWebhooks(gateway)).handled, 0); // under a minute old and still backing off
  const past = new Date(Date.now() - 5 * 60000);
  await ctx.models.WebhookEvent.updateOne({ eventId: id }, { $set: { receivedAt: past, nextAttemptAt: past } });
  const result = await service.retryPendingWebhooks(gateway);
  assert.ok(result.handled >= 1, JSON.stringify(result));
  event = await stored(id);
  assert.equal(event.status, 'processed');
  assert.equal(event.attempts, 2);
  assert.equal(event.lastError, undefined);
  assert.equal((await subscriptionOf(order)).status, 'active');
  assert.equal((await service.retryPendingWebhooks(gateway)).due, 0);
});

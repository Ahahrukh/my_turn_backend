import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { closeServers, loopback } from './helpers.js';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-only-secret-with-at-least-32-characters';
process.env.MONGODB_URI = 'mongodb://127.0.0.1/test';
process.env.LOG_LEVEL = 'silent';
process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test-webhook-secret';
// This suite covers the membership-gated slot booking flow, so it runs with the gate on.
process.env.REQUIRE_SUBSCRIPTION = 'true';
let repl, app, models, services, seed, alice, bob, doctor, otherDoctor, admin, provider, provider2;
const payments = new Map();
const api = '/api/v1';
const auth = (user) => ({ Authorization: `Bearer ${user.accessToken}` });
const profile = {
  name: 'Test Patient',
  photoUrl: 'https://example.com/photo.jpg',
  address: { line1: 'Clinic Road', city: 'Delhi', state: 'Delhi', postalCode: '110001', country: 'India' },
  age: 28,
  sex: 'female',
  heightCm: 165,
  weightKg: 60,
  location: { type: 'Point', coordinates: [77.21, 28.61] },
};
async function register(email) {
  const response = await request(app).post(`${api}/auth/register`).send({ email, password: 'Test-password-123' });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}
async function completeProfile(user) {
  const res = await request(app).put(`${api}/users/me/profile`).set(auth(user)).send(profile);
  assert.equal(res.status, 200);
}
async function apply(user, longitude = 77.21) {
  const res = await request(app)
    .post(`${api}/providers/apply`)
    .set(auth(user))
    .send({
      type: 'doctor',
      name: 'Dr Test',
      address: profile.address,
      location: { type: 'Point', coordinates: [longitude, 28.61] },
      clinicPhotoUrls: ['https://example.com/clinic.jpg'],
      certificateUrls: ['https://example.com/private-certificate.pdf'],
      registrationNumber: 'REG123',
      specialties: ['cardiology'],
      experienceYears: 10,
      consultationFeePaise: 50000,
    });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}
async function slot(user = doctor, providerId = provider._id, hour = 0) {
  const startAt = new Date(Date.now() + 86400000 + hour * 3600000).toISOString();
  const res = await request(app)
    .post(`${api}/providers/${providerId}/slots`)
    .set(auth(user))
    .send({ slots: [{ startAt, endAt: new Date(new Date(startAt).getTime() + 1800000).toISOString() }] });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data[0];
}
async function questionnaire(user = alice) {
  const res = await request(app)
    .post(`${api}/ai/questionnaires`)
    .set(auth(user))
    .send({ providerId: provider._id, specialty: 'cardiology', useAI: true });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.questions.length, 5);
  assert.equal(res.body.data.source, 'template');
  return res.body.data;
}
async function bookingInput(user, chosenSlot) {
  return {
    slotId: chosenSlot._id,
    questionnaireId: (await questionnaire(user))._id,
    problem: 'Routine appointment',
    answers: ['One', 'Two', 'Three', 'Four', 'Five'],
    idempotencyKey: randomUUID(),
  };
}
async function purchase(user, overrides = {}) {
  const res = await request(app)
    .post(`${api}/billing/orders`)
    .set(auth(user))
    .send({ planKey: 'monthly', idempotencyKey: randomUUID(), ...overrides });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const order = res.body.data.order;
  const payment = {
    id: `pay_${randomUUID().replaceAll('-', '')}`,
    order_id: order.gatewayOrderId,
    amount: order.amountPaise,
    currency: 'INR',
    status: 'captured',
    captured: true,
    amount_refunded: 0,
    method: 'upi',
  };
  payments.set(payment.id, payment);
  const payload = {
    orderId: order._id,
    razorpay_payment_id: payment.id,
    razorpay_signature: createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${order.gatewayOrderId}|${payment.id}`)
      .digest('hex'),
  };
  return { order, payment, payload };
}
before(
  async () => {
    repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    process.env.MONGODB_URI = repl.getUri('my_turn_test');
    const { connectDatabase } = await import('../src/config/database.js');
    await connectDatabase();
    models = await import('../src/models/index.js');
    ({ seed } = await import('../scripts/seed.js'));
    await seed({ email: 'admin@example.com', password: 'Admin-password-123' });
    const { createApp } = await import('../src/app.js');
    services = await import('../src/modules/billing/billing.service.js');
    app = await loopback(
      createApp({
        gateway: {
          createOrder: async () => ({ id: `order_${randomUUID().replaceAll('-', '')}` }),
          fetchPayment: async (id) => payments.get(id),
        },
        ai: {
          questions: async () => {
            throw new Error('AI unavailable');
          },
          specialty: async () => null,
        },
      }),
    );
    alice = await register('alice@example.com');
    bob = await register('bob@example.com');
    doctor = await register('doctor@example.com');
    otherDoctor = await register('other@example.com');
    const login = await request(app)
      .post(`${api}/auth/login`)
      .send({ email: 'admin@example.com', password: 'Admin-password-123' });
    admin = login.body.data;
    await completeProfile(alice);
    await completeProfile(bob);
    provider = await apply(doctor);
    provider2 = await apply(otherDoctor, 77.31);
  },
  { timeout: 240000 },
);
after(async () => {
  await closeServers();
  await mongoose.disconnect();
  await repl?.stop();
});

test('registration rejects privilege injection and profile rejects role injection', async () => {
  const res = await request(app)
    .post(`${api}/auth/register`)
    .send({ email: 'attack@example.com', password: 'Test-password-123', roles: ['admin'] });
  assert.equal(res.status, 422);
  assert.equal(
    (
      await request(app)
        .put(`${api}/users/me/profile`)
        .set(auth(alice))
        .send({ ...profile, roles: ['admin'] })
    ).status,
    422,
  );
  assert.equal((await request(app).get(`${api}/admin/users`).set(auth(alice))).status, 403);
  assert.equal(alice.user.passwordHash, undefined);
});
test('referrals are linked at registration', async () => {
  const res = await request(app)
    .post(`${api}/auth/register`)
    .send({ email: 'referral@example.com', password: 'Test-password-123', referralCode: alice.user.referralCode });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.user.referredBy, alice.user._id);
});
test('pending providers cannot publish slots or appear in search', async () => {
  const res = await request(app)
    .post(`${api}/providers/${provider._id}/slots`)
    .set(auth(doctor))
    .send({
      slots: [
        {
          startAt: new Date(Date.now() + 86400000).toISOString(),
          endAt: new Date(Date.now() + 90000000).toISOString(),
        },
      ],
    });
  assert.equal(res.status, 404);
  const search = await request(app).get(`${api}/providers?longitude=77.21&latitude=28.61`).set(auth(alice));
  assert.equal(search.status, 200);
  assert.equal(search.body.data.total, 0);
});
test('admin approves doctors and nearby results exclude private credentials', async () => {
  for (const item of [provider, provider2])
    assert.equal(
      (
        await request(app)
          .patch(`${api}/admin/providers/${item._id}/review`)
          .set(auth(admin))
          .send({ status: 'approved', reason: 'Credentials checked' })
      ).status,
      200,
    );
  const res = await request(app)
    .get(`${api}/providers?longitude=77.21&latitude=28.61&specialty=cardiology`)
    .set(auth(alice));
  assert.equal(res.status, 200);
  assert.equal(res.body.data.items[0]._id, provider._id);
  assert.equal(res.body.data.items.length, 2);
  assert.equal(res.body.data.items[0].certificateUrls, undefined);
  assert.ok(res.body.data.items[0].distanceMeters < res.body.data.items[1].distanceMeters);
});
test('profile and subscription gates apply to purchases and bookings', async () => {
  assert.equal(
    (
      await request(app)
        .post(`${api}/billing/orders`)
        .set(auth(doctor))
        .send({ planKey: 'monthly', idempotencyKey: randomUUID() })
    ).status,
    403,
  );
  const chosen = await slot();
  const input = await bookingInput(alice, chosen);
  const res = await request(app).post(`${api}/appointments`).set(auth(alice)).send(input);
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'SUBSCRIPTION_REQUIRED');
});
test('payment verification rejects invalid signatures, wrong ownership and wrong amounts', async () => {
  const { payment, payload } = await purchase(alice);
  assert.equal(
    (
      await request(app)
        .post(`${api}/billing/verify`)
        .set(auth(alice))
        .send({ ...payload, razorpay_signature: '0'.repeat(64) })
    ).status,
    400,
  );
  assert.equal((await request(app).post(`${api}/billing/verify`).set(auth(bob)).send(payload)).status, 404);
  payment.amount = 1;
  assert.equal((await request(app).post(`${api}/billing/verify`).set(auth(alice)).send(payload)).status, 422);
  payment.amount = 4900;
  payment.status = 'authorized';
  payment.captured = false;
  assert.equal((await request(app).post(`${api}/billing/verify`).set(auth(alice)).send(payload)).status, 409);
});
test('concurrent verification and webhook delivery activate one subscription', async () => {
  const { payload, payment, order } = await purchase(alice);
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: payment } } });
  const signature = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
  const results = await Promise.all([
    request(app).post(`${api}/billing/verify`).set(auth(alice)).send(payload),
    request(app)
      .post(`${api}/billing/webhook`)
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signature)
      .send(body),
    request(app)
      .post(`${api}/billing/webhook`)
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signature)
      .send(body),
  ]);
  for (const res of results) assert.equal(res.status, 200, JSON.stringify(res.body));
  await services.webhooksSettled();
  assert.equal(await models.Subscription.countDocuments({ order: order._id }), 1);
  assert.equal(
    (
      await request(app)
        .post(`${api}/billing/webhook`)
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', signature)
        .send(body + ' ')
    ).status,
    400,
  );
});
test('concurrent renewals create consecutive subscription periods', async () => {
  const a = await purchase(bob),
    b = await purchase(bob);
  await Promise.all([services.activatePayment(a.payment), services.activatePayment(b.payment)]);
  const periods = await models.Subscription.find({ user: bob.user._id }).sort({ startAt: 1 });
  assert.equal(periods.length, 2);
  assert.equal(periods[0].endAt.getTime(), periods[1].startAt.getTime());
});
test('assigned coupons cannot be redeemed by a different user', async () => {
  await models.Coupon.create({
    code: 'ALICE20',
    discountType: 'percent',
    value: 20,
    startsAt: new Date(Date.now() - 1000),
    endsAt: new Date(Date.now() + 86400000),
    assignedUsers: [alice.user._id],
    planKeys: ['monthly'],
    active: true,
  });
  const res = await request(app)
    .post(`${api}/billing/orders`)
    .set(auth(bob))
    .send({ planKey: 'monthly', couponCode: 'ALICE20', idempotencyKey: randomUUID() });
  assert.equal(res.status, 422);
  const purchaseResult = await purchase(alice, { couponCode: 'ALICE20' });
  assert.equal(purchaseResult.order.amountPaise, 3920);
});
test('concurrent overlapping schedule writes cannot both succeed', async () => {
  const start = Date.now() + 3 * 86400000;
  const results = await Promise.all(
    [0, 10].map((offset) =>
      request(app)
        .post(`${api}/providers/${provider._id}/slots`)
        .set(auth(doctor))
        .send({
          slots: [
            {
              startAt: new Date(start + offset * 60000).toISOString(),
              endAt: new Date(start + (offset + 30) * 60000).toISOString(),
            },
          ],
        }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
});
test('two patients racing for a slot produce only one booking', async () => {
  const chosen = await slot(doctor, provider._id, 2);
  const a = await bookingInput(alice, chosen),
    b = await bookingInput(bob, chosen);
  const results = await Promise.all([
    request(app).post(`${api}/appointments`).set(auth(alice)).send(a),
    request(app).post(`${api}/appointments`).set(auth(bob)).send(b),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(await models.Appointment.countDocuments({ slot: chosen._id, status: 'booked' }), 1);
  const index = results[0].status === 201 ? 0 : 1;
  const user = index === 0 ? alice : bob,
    input = index === 0 ? a : b;
  const repeated = await request(app).post(`${api}/appointments`).set(auth(user)).send(input);
  assert.equal(repeated.status, 201);
  assert.equal(repeated.body.data._id, results[index].body.data._id);
  const other = index === 0 ? bob : alice;
  assert.equal((await request(app).get(`${api}/appointments/${repeated.body.data._id}`).set(auth(other))).status, 403);
});
test('questionnaires cannot be used by another patient; online mode is gated', async () => {
  const chosen = await slot(doctor, provider._id, 4);
  const input = await bookingInput(alice, chosen);
  assert.equal((await request(app).post(`${api}/appointments`).set(auth(bob)).send(input)).status, 422);
  assert.equal(
    (
      await request(app)
        .post(`${api}/appointments`)
        .set(auth(alice))
        .send({ ...input, mode: 'online' })
    ).status,
    422,
  );
});
test('patient cancellation releases a slot; doctor cancellation closes it and notifies', async () => {
  const chosen = await slot(doctor, provider._id, 6);
  const first = await request(app)
    .post(`${api}/appointments`)
    .set(auth(alice))
    .send(await bookingInput(alice, chosen));
  assert.equal(first.status, 201);
  const cancelled = await request(app)
    .post(`${api}/appointments/${first.body.data._id}/cancel`)
    .set(auth(alice))
    .send({ reason: 'Plans changed' });
  assert.equal(cancelled.status, 200);
  assert.equal((await models.Slot.findById(chosen._id)).status, 'available');
  const second = await request(app)
    .post(`${api}/appointments`)
    .set(auth(bob))
    .send(await bookingInput(bob, chosen));
  assert.equal(second.status, 201);
  const closed = await request(app)
    .post(`${api}/providers/${provider._id}/slots/${chosen._id}/cancel`)
    .set(auth(doctor))
    .send({ reason: 'Clinic closed' });
  assert.equal(closed.status, 200);
  assert.equal((await models.Appointment.findById(second.body.data._id)).status, 'cancelled');
  assert.ok(
    await models.Notification.exists({
      user: bob.user._id,
      resourceId: second.body.data._id,
      title: 'Appointment cancelled by clinic',
    }),
  );
});
test('receptionist privileges are limited to assigned clinic and operations', async () => {
  assert.equal(
    (
      await request(app)
        .put(`${api}/providers/${provider._id}/staff`)
        .set(auth(doctor))
        .send({ userId: bob.user._id, permissions: ['slots.manage'] })
    ).status,
    200,
  );
  await slot(bob, provider._id, 8);
  const start = Date.now() + 4 * 86400000;
  const denied = await request(app)
    .post(`${api}/providers/${provider2._id}/slots`)
    .set(auth(bob))
    .send({ slots: [{ startAt: new Date(start).toISOString(), endAt: new Date(start + 1800000).toISOString() }] });
  assert.equal(denied.status, 403);
  assert.equal((await request(app).get(`${api}/appointments?providerId=${provider._id}`).set(auth(bob))).status, 403);
});
test('admin can create permissions, assign a custom role and generate reports', async () => {
  assert.equal(
    (
      await request(app)
        .post(`${api}/admin/permissions`)
        .set(auth(admin))
        .send({ key: 'custom.read', description: 'Future module permission' })
    ).status,
    201,
  );
  assert.equal(
    (
      await request(app)
        .put(`${api}/admin/roles/analyst/permissions`)
        .set(auth(admin))
        .send({ permissions: ['reports.read'] })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(app)
        .put(`${api}/admin/users/${otherDoctor.user._id}/roles`)
        .set(auth(admin))
        .send({ roles: ['doctor', 'analyst'] })
    ).status,
    200,
  );
  const query = `from=${encodeURIComponent(new Date(Date.now() - 86400000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 7 * 86400000).toISOString())}`;
  const res = await request(app).get(`${api}/admin/reports?${query}`).set(auth(admin));
  assert.equal(res.status, 200);
  assert.ok(res.body.data.usersCreated >= 5);
  assert.ok(res.body.data.capturedPayments[0].grossAmountPaise > 0);
});
test('slot edits validate overlap and forbid moving booked appointments', async () => {
  const chosen = await slot(doctor, provider._id, 12);
  const startAt = new Date(Date.now() + 86400000 + 14 * 3600000).toISOString();
  const endAt = new Date(new Date(startAt).getTime() + 1800000).toISOString();
  const changed = await request(app)
    .put(`${api}/providers/${provider._id}/slots/${chosen._id}`)
    .set(auth(doctor))
    .send({ startAt, endAt });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.data.startAt, startAt);
  const booked = await request(app)
    .post(`${api}/appointments`)
    .set(auth(alice))
    .send(await bookingInput(alice, changed.body.data));
  assert.equal(booked.status, 201);
  assert.equal(
    (
      await request(app)
        .put(`${api}/providers/${provider._id}/slots/${chosen._id}`)
        .set(auth(doctor))
        .send({ startAt, endAt })
    ).status,
    409,
  );
});
test('maps: search, detail and appointments expose public clinic location only', async () => {
  const get = (path, user = alice) => request(app).get(`${api}${path}`).set(auth(user));
  const isPublic = (item) => {
    for (const key of [
      'certificateUrls',
      'registrationNumber',
      'reviewReason',
      'reviewedBy',
      'status',
      'scheduleVersion',
    ])
      assert.equal(item[key], undefined, key);
  };
  const map = await get('/providers?longitude=77.21&latitude=28.61&radiusKm=50&limit=100');
  assert.equal(map.status, 200);
  assert.equal(map.body.data.limit, 100);
  assert.equal(map.body.data.items.length, 2);
  for (const item of map.body.data.items) {
    isPublic(item);
    assert.equal(item.location.type, 'Point');
    assert.equal(typeof item.distanceMeters, 'number');
    assert.deepEqual(Object.keys(item.address).sort(), ['city', 'country', 'line1', 'postalCode', 'state']);
  }
  assert.deepEqual(map.body.data.items[1].location.coordinates, [77.31, 28.61]);
  for (const query of ['limit=101', 'radiusKm=201', 'radiusKm=0'])
    assert.equal((await get(`/providers?longitude=77.21&latitude=28.61&${query}`)).status, 422, query);
  const plain = await get(`/providers/${provider2._id}`);
  assert.equal(plain.status, 200);
  isPublic(plain.body.data);
  assert.equal(plain.body.data.distanceMeters, undefined);
  const near = await get(`/providers/${provider2._id}?longitude=77.21&latitude=28.61`);
  assert.equal(near.status, 200);
  isPublic(near.body.data);
  assert.ok(near.body.data.distanceMeters > 9000 && near.body.data.distanceMeters < 10500);
  assert.equal((await get(`/providers/${provider2._id}?longitude=77.21`)).status, 422);
  const list = await get('/appointments?status=booked&longitude=77.21&latitude=28.61');
  assert.equal(list.status, 200);
  const booked = list.body.data.items.find((item) => item.provider === provider._id);
  assert.ok(booked);
  isPublic(booked.providerDetails);
  assert.equal(booked.providerDetails._id, provider._id);
  assert.deepEqual(booked.providerDetails.location.coordinates, [77.21, 28.61]);
  assert.ok(booked.providerDetails.distanceMeters < 1);
  const review = (status) =>
    request(app)
      .patch(`${api}/admin/providers/${provider._id}/review`)
      .set(auth(admin))
      .send({ status, reason: 'Map visibility check' });
  assert.equal((await review('suspended')).status, 200);
  try {
    assert.equal((await get(`/providers/${provider._id}`)).status, 404);
    const detail = await get(`/appointments/${booked._id}`);
    assert.equal(detail.status, 200);
    isPublic(detail.body.data.providerDetails);
    assert.equal(detail.body.data.providerDetails.address.city, 'Delhi');
    assert.equal(detail.body.data.providerDetails.distanceMeters, undefined);
  } finally {
    assert.equal((await review('approved')).status, 200);
  }
});
test('admin offers validate recipients and create private notifications', async () => {
  const body = {
    code: 'BOB10',
    discountType: 'percent',
    value: 10,
    startsAt: new Date(Date.now() - 1000).toISOString(),
    endsAt: new Date(Date.now() + 86400000).toISOString(),
    assignedUsers: [bob.user._id],
    planKeys: ['monthly'],
  };
  const res = await request(app).post(`${api}/admin/coupons`).set(auth(admin)).send(body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const notification = await models.Notification.findOne({
    user: bob.user._id,
    resourceId: res.body.data._id,
    type: 'coupon',
  });
  assert.ok(notification);
  assert.equal(
    (await request(app).patch(`${api}/notifications/${notification._id}/read`).set(auth(alice))).status,
    404,
  );
  assert.equal((await request(app).patch(`${api}/notifications/${notification._id}/read`).set(auth(bob))).status, 200);
  assert.equal(
    (
      await request(app)
        .post(`${api}/admin/coupons`)
        .set(auth(admin))
        .send({ ...body, code: 'BADUSER', assignedUsers: ['000000000000000000000001'] })
    ).status,
    422,
  );
});
test('payment order retries preserve price and reject changed input', async () => {
  const idempotencyKey = randomUUID();
  const a = await purchase(alice, { idempotencyKey });
  const res = await request(app)
    .post(`${api}/billing/orders`)
    .set(auth(alice))
    .send({ planKey: 'monthly', idempotencyKey });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.order._id, a.order._id);
  assert.equal(
    (await request(app).post(`${api}/billing/orders`).set(auth(alice)).send({ planKey: 'annual', idempotencyKey }))
      .status,
    409,
  );
});
test('refresh tokens rotate once and logout invalidates access tokens', async () => {
  const results = await Promise.all(
    [0, 1].map(() => request(app).post(`${api}/auth/refresh`).send({ refreshToken: alice.refreshToken })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
  const next = results.find((r) => r.status === 200).body.data;
  assert.equal((await request(app).post(`${api}/auth/logout`).set(auth(next))).status, 200);
  assert.equal((await request(app).get(`${api}/users/me`).set(auth(next))).status, 401);
  assert.equal((await request(app).post(`${api}/auth/refresh`).send({ refreshToken: next.refreshToken })).status, 401);
});
test('calendar months clamp correctly and amounts stay integer paise', () => {
  assert.equal(services.addMonths(new Date('2024-01-31T12:00:00Z'), 1).toISOString(), '2024-02-29T12:00:00.000Z');
  assert.equal(services.addMonths(new Date('2025-01-31T12:00:00Z'), 1).toISOString(), '2025-02-28T12:00:00.000Z');
  assert.equal(services.discountedAmount(4900, { discountType: 'percent', value: 33 }), 3283);
});
test('catalog lists provider types in brand order with labels and question-free specialties', async () => {
  const res = await request(app).get(`${api}/providers/catalog`).set(auth(bob));
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.data.types.map((t) => [t.key, t.label, t.sortOrder]),
    [
      ['doctor', 'Clinic', 1],
      ['barber', 'Barber', 2],
      ['salon', 'Salon', 3],
      ['mobile_service', 'Mobile Service', 4],
      ['lab', 'Lab', 5],
    ],
  );
  for (const type of res.body.data.types)
    assert.deepEqual(Object.keys(type).sort(), [
      '_id',
      'defaultServices',
      'key',
      'label',
      'recommendation',
      'requiredDocuments',
      'sortOrder',
    ]);
  const doctor = res.body.data.types.find((t) => t.key === 'doctor');
  assert.equal(
    doctor.recommendation,
    'Please reach 10 minutes before your slot and bring all your previous reports and prescriptions.',
  );
  // BUSINESS_DOCUMENTS_REQUIRED=false (the default for now): the catalog lists the documents, all optional.
  assert.deepEqual(
    doctor.requiredDocuments.map((d) => [d.key, d.required]),
    [
      ['medical_registration', false],
      ['degree_certificate', false],
      ['photo_id', false],
      ['clinic_photo', false],
      ['clinic_registration', false],
    ],
  );
  assert.deepEqual(
    res.body.data.types.find((t) => t.key === 'mobile_service').requiredDocuments.map((d) => [d.key, d.required]),
    [
      ['shop_licence', false],
      ['photo_id', false],
      ['shop_photo', false],
    ],
  );
  const byType = Object.groupBy(res.body.data.specialties, (s) => s.providerType);
  assert.deepEqual(byType.barber.map((s) => s.key).sort(), ['beard_grooming', 'hair_colour', 'haircut']);
  assert.deepEqual(byType.salon.map((s) => s.key).sort(), ['hair_styling', 'nail_care', 'skin_care']);
  assert.deepEqual(byType.mobile_service.map((s) => s.key).sort(), [
    'appliance_repair',
    'laptop_repair',
    'phone_repair',
  ]);
  assert.deepEqual(byType.lab.map((s) => s.key).sort(), ['blood_test', 'health_checkup', 'imaging']);
  for (const s of res.body.data.specialties) assert.equal(s.questions, undefined);
  for (const s of await models.Specialty.find({}).lean()) assert.equal(s.questions.length, 5, s.key);
});
test('apply rejects unknown provider types', async () => {
  const user = await register('unknown-type@example.com');
  const res = await request(app)
    .post(`${api}/providers/apply`)
    .set(auth(user))
    .send({
      type: 'astrologer',
      name: 'Stars',
      address: profile.address,
      location: { type: 'Point', coordinates: [77.2, 28.6] },
      clinicPhotoUrls: ['https://example.com/a.jpg'],
      certificateUrls: ['https://example.com/b.pdf'],
      registrationNumber: 'X1',
      specialties: ['haircut'],
      experienceYears: 1,
      consultationFeePaise: 100,
    });
  assert.equal(res.status, 422);
  assert.equal(res.body.error.code, 'INVALID_TYPE');
});
test('search without type mixes active types; nextSlotAt and typeLabel are on every public provider', async () => {
  const owner = await register('barber@example.com');
  const applied = await request(app)
    .post(`${api}/providers/apply`)
    .set(auth(owner))
    .send({
      type: 'barber',
      name: 'Sharp Cuts',
      address: profile.address,
      location: { type: 'Point', coordinates: [77.25, 28.61] },
      clinicPhotoUrls: ['https://example.com/shop.jpg'],
      certificateUrls: ['https://example.com/licence.pdf'],
      registrationNumber: 'SHOP1',
      specialties: ['haircut'],
      experienceYears: 4,
      consultationFeePaise: 25000,
    });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const barber = applied.body.data;
  assert.equal(
    (
      await request(app)
        .patch(`${api}/admin/providers/${barber._id}/review`)
        .set(auth(admin))
        .send({ status: 'approved', reason: 'Shop verified' })
    ).status,
    200,
  );
  const get = (path) => request(app).get(`${api}${path}`).set(auth(bob));
  const expectedNext = async (providerId) =>
    (
      await models.Slot.findOne({ provider: providerId, status: 'available', startAt: { $gt: new Date() } })
        .sort({ startAt: 1 })
        .lean()
    )?.startAt.toISOString() ?? null;
  const all = await get('/providers?longitude=77.21&latitude=28.61&radiusKm=50');
  assert.equal(all.status, 200);
  assert.equal(all.body.data.total, 3);
  assert.deepEqual(
    all.body.data.items.map((i) => i._id),
    [provider._id, barber._id, provider2._id],
  );
  assert.deepEqual(
    all.body.data.items.map((i) => i.typeLabel),
    ['Clinic', 'Barber', 'Clinic'],
  );
  for (const item of all.body.data.items) {
    assert.ok('nextSlotAt' in item);
    assert.equal(item.nextSlotAt, await expectedNext(item._id));
  }
  assert.ok(all.body.data.items[0].nextSlotAt);
  assert.equal(all.body.data.items[1].nextSlotAt, null);
  const onlyBarbers = await get('/providers?longitude=77.21&latitude=28.61&radiusKm=50&type=barber');
  assert.deepEqual(
    onlyBarbers.body.data.items.map((i) => i._id),
    [barber._id],
  );
  const onlyDoctors = await get('/providers?longitude=77.21&latitude=28.61&radiusKm=50&type=doctor');
  assert.deepEqual(
    onlyDoctors.body.data.items.map((i) => i._id),
    [provider._id, provider2._id],
  );
  await models.ProviderType.updateOne({ key: 'barber' }, { $set: { active: false } });
  try {
    assert.equal((await get('/providers?longitude=77.21&latitude=28.61&radiusKm=50')).body.data.total, 2);
  } finally {
    await models.ProviderType.updateOne({ key: 'barber' }, { $set: { active: true } });
  }
  // Non-doctor booking: template questions come from the barber specialty and five answers are required.
  const chosen = await slot(owner, barber._id, 30);
  const detail = await get(`/providers/${barber._id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.typeLabel, 'Barber');
  assert.equal(detail.body.data.nextSlotAt, chosen.startAt);
  const intake = await request(app)
    .post(`${api}/ai/questionnaires`)
    .set(auth(bob))
    .send({ providerId: barber._id, specialty: 'haircut', useAI: true });
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  assert.equal(intake.body.data.questions.length, 5);
  assert.equal(intake.body.data.source, 'template');
  const input = {
    slotId: chosen._id,
    questionnaireId: intake.body.data._id,
    problem: 'Short back and sides',
    answers: ['One', 'Two', 'Three', 'Four', 'Five'],
    idempotencyKey: randomUUID(),
  };
  assert.equal(
    (
      await request(app)
        .post(`${api}/appointments`)
        .set(auth(bob))
        .send({ ...input, answers: input.answers.slice(0, 4) })
    ).status,
    422,
  );
  const booked = await request(app).post(`${api}/appointments`).set(auth(bob)).send(input);
  assert.equal(booked.status, 201, JSON.stringify(booked.body));
  assert.equal(booked.body.data.specialty, 'haircut');
  const appointment = await get(`/appointments/${booked.body.data._id}`);
  assert.equal(appointment.body.data.providerDetails.typeLabel, 'Barber');
  assert.equal(appointment.body.data.providerDetails.nextSlotAt, null);
  const list = await get('/appointments?status=booked');
  for (const item of list.body.data.items) {
    assert.ok('nextSlotAt' in item.providerDetails);
    assert.equal(typeof item.providerDetails.typeLabel, 'string');
  }
  const aiSearch = await request(app).post(`${api}/ai/search`).set(auth(bob)).send({ query: 'Haircut' });
  assert.equal(aiSearch.status, 200);
  assert.equal(aiSearch.body.data.specialty, 'haircut');
});

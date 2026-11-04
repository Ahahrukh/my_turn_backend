// The turn alert's two actions (2026-11-04): "I've reached" checks a called customer in (the token stays called, with
// arrivedAt), and "Cancel my queue" lets a called customer cancel — the business is told and the counter is free.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
let ctx, owner, customer, business, calledId;
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data;
};
const notices = (user, title) => ctx.models.Notification.find({ user: user.user._id, title }).lean();

before(
  async () => {
    ctx = await start();
    await pinClock('2026-10-05T03:30:00Z');
    owner = await otpLogin(ctx, '9861111111', 'Salon Owner');
    customer = await otpLogin(ctx, '9862222222', 'Ravi');
    business = ok(
      await post('/businesses', owner, {
        type: 'salon',
        name: 'Style Studio',
        phone: '98765 94444',
        address: {
          line1: '1 Mall Road',
          city: 'Dehradun',
          state: 'Uttarakhand',
          postalCode: '248001',
          country: 'India',
        },
        location: { type: 'Point', coordinates: [78.03, 30.32] },
        hours: allDay,
      }),
      201,
    );
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('"I\'ve reached" while being called keeps the token called and records the arrival', async () => {
  const token = ok(
    await post(`/businesses/${business._id}/tokens`, customer, { type: 'queue', idempotencyKey: randomUUID() }),
    201,
  );
  const called = ok(await post(`/businesses/${business._id}/queue/next`, owner)).called;
  assert.equal(called._id, token._id);
  calledId = token._id;
  const reached = ok(await post(`/tokens/${token._id}/arrive`, customer));
  assert.equal(reached.status, 'called');
  assert.ok(reached.arrivedAt);
  // and again is harmless
  assert.equal(ok(await post(`/tokens/${token._id}/arrive`, customer)).status, 'called');
});

test('"Cancel my queue" while being called cancels the token, frees the counter and tells the business', async () => {
  assert.ok(ok(await get(`/businesses/${business._id}/queue`, owner)).nowServing);
  const cancelled = ok(await post(`/tokens/${calledId}/cancel`, customer));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(ok(await get(`/businesses/${business._id}/queue`, owner)).nowServing, null);
  const told = await notices(owner, 'Token cancelled');
  assert.equal(told.length, 1);
  assert.match(told[0].message, /while being called/);
  // the next customer can be called
  ok(await post(`/businesses/${business._id}/tokens`, customer, { type: 'queue', idempotencyKey: randomUUID() }), 201);
  assert.ok(ok(await post(`/businesses/${business._id}/queue/next`, owner)).called);
});

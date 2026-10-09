// Change slot: the customer moves their own token (POST /tokens/:id/reschedule by the token's customer), while the
// same route stays the business's reschedule for the owner and staff. Clock pinned: Monday 2026-10-05 09:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const TODAY = '2026-10-05',
  TOMORROW = '2026-10-06',
  LATER = '2026-10-07';
const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const businessBody = {
  type: 'doctor',
  name: 'Slot Change Clinic',
  phone: '98765 44444',
  address: { line1: 'Mall Road', city: 'Dehradun', state: 'Uttarakhand', postalCode: '248001', country: 'India' },
  location: { type: 'Point', coordinates: [78.04, 30.33] },
  hours: allDay,
};
let ctx, owner, customers, business;
const tokens = {};
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
const book = (user, body = {}) =>
  post(`/businesses/${business._id}/tokens`, user, { idempotencyKey: randomUUID(), ...body });
const change = (user, token, body) => post(`/tokens/${token._id}/reschedule`, user, body);
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data;
};
const fails = (res, status, code, message) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.error.code, code);
  if (message) assert.equal(res.body.error.message, message);
  return res.body.error;
};
/** The newest notification `user` got with `title`. */
const lastNotice = (user, title) =>
  ctx.models.Notification.findOne({ user: user.user._id, title }).sort({ createdAt: -1, _id: -1 }).lean();

before(
  async () => {
    ctx = await start({ TURN_ALERT_AHEAD: '3' });
    await pinClock('2026-10-05T03:30:00Z');
    owner = await otpLogin(ctx, '9844444444', 'Dr Slot');
    customers = [];
    for (let i = 0; i < 6; i++)
      customers.push(await otpLogin(ctx, `96000000${i}0`, `Patient ${String.fromCharCode(65 + i)}`));
    business = ok(await post('/businesses', owner, businessBody), 201);
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('a queue token moves to a later free slot today and stays waiting; the owner is told', async () => {
  const [a] = customers;
  tokens.a = ok(await book(a), 201);
  assert.equal(tokens.a.slot, '09:00');
  const moved = ok(await change(a, tokens.a, { day: TODAY, slotStart: '10:00' }));
  assert.deepEqual(
    [moved.status, moved.type, moved.serviceDay, moved.slot, moved.tokenNumber, moved.tokenCode],
    ['waiting', 'queue', TODAY, '10:00', tokens.a.tokenNumber, tokens.a.tokenCode],
  );
  assert.ok(moved.rescheduledAt);
  // The customer view (like cancel): no business-only `customer` block, and the live position follows the new slot.
  assert.equal('customer' in moved, false);
  assert.equal(moved.live.slotStart, moved.slotStart);
  const notice = await lastNotice(owner, 'Slot changed');
  assert.equal(notice.type, 'queue');
  assert.equal(notice.message, `Patient A moved token ${tokens.a.tokenCode} to 10:00.`);
  assert.equal(notice.resourceId, String(tokens.a._id));
  // The old slot is free again: the next joiner takes 09:00.
  tokens.b = ok(await book(customers[1]), 201);
  assert.equal(tokens.b.slot, '09:00');
});

test('an arrived queue token keeps arrived when it moves within today', async () => {
  const b = customers[1];
  const arrived = ok(await post(`/tokens/${tokens.b._id}/arrive`, b));
  assert.equal(arrived.status, 'arrived');
  const moved = ok(await change(b, tokens.b, { day: TODAY, slot: '10:30' }));
  assert.deepEqual([moved.status, moved.slot], ['arrived', '10:30']);
  assert.equal(moved.arrivedAt, arrived.arrivedAt);
});

test('an appointment moved to tomorrow goes back to pending with a new number; the owner is asked to confirm', async () => {
  const c = customers[2];
  tokens.c = ok(await book(c, { type: 'appointment', day: TODAY, slotStart: '11:00' }), 201);
  const confirmed = ok(await post(`/tokens/${tokens.c._id}/confirm`, owner));
  assert.equal(confirmed.status, 'confirmed');
  assert.ok(confirmed.confirmedAt);
  const moved = ok(await change(c, tokens.c, { day: TOMORROW, slotStart: '12:00' }));
  assert.deepEqual(
    [moved.status, moved.serviceDay, moved.slot, moved.tokenNumber, moved.tokenCode],
    ['pending', TOMORROW, '12:00', 1, tokens.c.tokenCode],
  );
  assert.notEqual(tokens.c.tokenNumber, 1);
  assert.equal(moved.confirmedAt, undefined);
  assert.equal(moved.live, null);
  const notice = await lastNotice(owner, 'Appointment moved');
  assert.equal(notice.type, 'booking');
  assert.equal(
    notice.message,
    `Patient C moved token ${tokens.c.tokenCode} to ${TOMORROW} at 12:00. Please confirm the new time.`,
  );
  // The customer is not notified of their own change.
  assert.equal(await lastNotice(c, 'Appointment moved'), null);
  const stored = await ctx.models.Token.findById(tokens.c._id).lean();
  assert.deepEqual([stored.status, stored.active, stored.confirmedAt], ['pending', true, undefined]);
});

test('an arrived appointment stays arrived within the day and goes back to pending on another day', async () => {
  const d = customers[3];
  tokens.d = ok(await book(d, { type: 'appointment', day: TODAY, slotStart: '12:00' }), 201);
  ok(await post(`/tokens/${tokens.d._id}/confirm`, owner));
  ok(await post(`/tokens/${tokens.d._id}/arrive`, d));
  const sameDay = ok(await change(d, tokens.d, { day: TODAY, slotStart: '12:30' }));
  assert.deepEqual([sameDay.status, sameDay.slot, sameDay.tokenNumber], ['arrived', '12:30', tokens.d.tokenNumber]);
  const nextDay = ok(await change(d, tokens.d, { day: LATER, slotStart: '09:00' }));
  assert.deepEqual([nextDay.status, nextDay.serviceDay, nextDay.tokenNumber], ['pending', LATER, 1]);
  assert.equal(nextDay.arrivedAt, undefined);
  assert.equal(nextDay.confirmedAt, undefined);
});

test("another customer's token is 403; a token from an earlier day or a finished one cannot be changed", async () => {
  fails(await change(customers[4], tokens.a, { day: TODAY, slotStart: '13:00' }), 403, 'FORBIDDEN');
  const stale = await ctx.models.Token.create({
    business: business._id,
    user: customers[4].user._id,
    createdBy: customers[4].user._id,
    customerName: 'Patient E',
    type: 'queue',
    serviceDay: '2026-10-04',
    tokenNumber: 1,
    tokenCode: 'TKN001MT',
    status: 'waiting',
    active: true,
  });
  fails(
    await change(customers[4], stale, { day: TODAY, slotStart: '13:00' }),
    409,
    'INVALID_STATE',
    'This booking can no longer be changed.',
  );
  await ctx.models.Token.updateOne({ _id: stale._id }, { $set: { status: 'completed', active: false } });
  fails(
    await change(customers[4], stale, { day: TODAY, slotStart: '13:00' }),
    409,
    'INVALID_STATE',
    'This booking can no longer be changed.',
  );
});

test('queue tokens stay today; the same slot is SAME_SLOT and a booked one SLOT_TAKEN', async () => {
  const a = customers[0];
  fails(
    await change(a, tokens.a, { day: TOMORROW, slotStart: '10:00' }),
    422,
    'INVALID_DAY',
    'Queue tokens are for today. To come another day, book an appointment.',
  );
  fails(await change(a, tokens.a, { day: TODAY, slotStart: '10:00' }), 409, 'SAME_SLOT', 'This is already your slot.');
  // B holds 10:30.
  const taken = fails(await change(a, tokens.a, { day: TODAY, slotStart: '10:30' }), 409, 'SLOT_TAKEN');
  assert.equal(taken.details.availability.date, TODAY);
  assert.ok(Array.isArray(taken.details.availability.next));
  fails(await change(a, tokens.a, { day: TODAY, slotStart: '10:05' }), 409, 'SLOT_UNAVAILABLE');
  fails(
    await change(customers[2], tokens.c, { day: '2026-10-08', slotStart: '10:00' }),
    422,
    'INVALID_DAY',
    'Appointments can be booked for today and the next two days.',
  );
  // C already holds an appointment tomorrow; a queue token today and a move of that appointment to today clash.
  ok(await book(customers[2]), 201);
  fails(await change(customers[2], tokens.c, { day: TODAY, slotStart: '15:00' }), 409, 'TOKEN_ALREADY_ACTIVE');
  const stored = await ctx.models.Token.findById(tokens.a._id).lean();
  assert.equal(stored.slot, '10:00');
});

test('a paused queue, a switched-off business and a business not taking tokens refuse the change', async () => {
  const a = customers[0];
  ok(await post(`/businesses/${business._id}/queue/pause`, owner, { paused: true }));
  fails(
    await change(a, tokens.a, { day: TODAY, slotStart: '14:00' }),
    409,
    'QUEUE_PAUSED',
    'The queue is paused right now. Please try again in a little while.',
  );
  ok(await post(`/businesses/${business._id}/queue/pause`, owner, { paused: false }));
  ok(
    await request(ctx.app)
      .patch(`${api}/businesses/${business._id}/availability`)
      .set(auth(owner))
      .send({ available: false }),
  );
  fails(await change(a, tokens.a, { day: TODAY, slotStart: '14:00' }), 409, 'NOT_AVAILABLE');
  // Another day needs only an open day.
  assert.equal(ok(await change(customers[3], tokens.d, { day: LATER, slotStart: '09:30' })).slot, '09:30');
  ok(
    await request(ctx.app)
      .patch(`${api}/businesses/${business._id}/availability`)
      .set(auth(owner))
      .send({ available: true }),
  );
  await ctx.models.Provider.updateOne({ _id: business._id }, { $set: { isAcceptingTokens: false } });
  fails(
    await change(a, tokens.a, { day: TODAY, slotStart: '14:00' }),
    409,
    'NOT_ACCEPTING_TOKENS',
    'This business is not accepting tokens right now.',
  );
  await ctx.models.Provider.updateOne({ _id: business._id }, { $set: { isAcceptingTokens: true } });
  assert.equal(ok(await change(a, tokens.a, { day: TODAY, slotStart: '14:00' })).slot, '14:00');
});

test('the business reschedule is unchanged: owner moves the appointment, it is confirmed, the customer is told', async () => {
  const c = customers[2];
  const moved = ok(await change(owner, tokens.c, { day: TOMORROW, slotStart: '13:00' }));
  assert.deepEqual([moved.status, moved.serviceDay, moved.slot], ['confirmed', TOMORROW, '13:00']);
  assert.ok(moved.confirmedAt);
  assert.equal(moved.customer.name, 'Patient C'); // business view
  const notice = await lastNotice(c, 'Appointment rescheduled');
  assert.equal(
    notice.message,
    `Your appointment at ${business.name} has moved to ${TOMORROW} at 13:00. Your token is ${moved.tokenCode}.`,
  );
  fails(
    await change(owner, tokens.a, { day: TODAY, slotStart: '15:00' }),
    409,
    'INVALID_STATE',
    'Only pending or confirmed appointments can be rescheduled.',
  );
  // The token's customer can also move the confirmed appointment; it is pending again.
  assert.equal(ok(await change(c, tokens.c, { day: TOMORROW, slotStart: '13:30' })).status, 'pending');
});

test('once called, the customer cannot change the slot', async () => {
  const a = customers[0];
  const called = ok(await post(`/tokens/${tokens.a._id}/call`, owner));
  assert.equal(called.status, 'called');
  fails(
    await change(a, tokens.a, { day: TODAY, slotStart: '16:00' }),
    409,
    'INVALID_STATE',
    'You are already being served.',
  );
  const mine = ok(await get(`/tokens/${tokens.a._id}`, a));
  assert.equal(mine.slot, '14:00');
});

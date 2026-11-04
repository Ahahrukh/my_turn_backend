// Change slot: the customer moves their own appointment (POST /tokens/:id/reschedule by the token's customer; queue
// tokens are refused with QUEUE_TOKEN_NO_SLOT), while the same route stays the business's reschedule for the owner and
// staff. Clock pinned: Monday 2026-10-05 09:00 IST.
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

test('a queue token cannot change its slot: it gets the next turn automatically', async () => {
  const [a, b] = customers;
  tokens.a = ok(await book(a), 201);
  assert.equal(tokens.a.slot, '09:02'); // an exact turn from the server: free now + the 2-minute buffer
  const refusal = [
    409,
    'QUEUE_TOKEN_NO_SLOT',
    "Queue tokens get the next turn automatically. If you can't make it, use Running late.",
  ];
  fails(await change(a, tokens.a, { day: TODAY, slotStart: '10:00' }), ...refusal);
  fails(await change(a, tokens.a, { day: TODAY }), ...refusal);
  // Arrived queue tokens too; nothing moves and the owner is not told.
  tokens.b = ok(await book(b), 201);
  ok(await post(`/tokens/${tokens.b._id}/arrive`, b));
  fails(await change(b, tokens.b, { day: TODAY, slot: '10:30' }), ...refusal);
  const stored = await ctx.models.Token.find({ _id: { $in: [tokens.a._id, tokens.b._id] } }).lean();
  assert.deepEqual(stored.map((t) => t.slot).sort(), ['09:02', '09:14']);
  assert.ok(stored.every((t) => !t.rescheduledAt));
  assert.equal(await lastNotice(owner, 'Slot changed'), null);
});

test('an appointment moved to tomorrow goes back to pending with a new number; the owner is asked to confirm', async () => {
  const c = customers[2];
  tokens.c = ok(await book(c, { type: 'appointment', day: TODAY, slotStart: '11:00' }), 201);
  const confirmed = ok(await post(`/tokens/${tokens.c._id}/confirm`, owner));
  assert.equal(confirmed.status, 'confirmed');
  assert.ok(confirmed.confirmedAt);
  const moved = ok(await change(c, tokens.c, { day: TOMORROW, slotStart: '12:00' }));
  // a new day gives a new serial, and the code follows it (TKN0001-SL: the first token of tomorrow)
  assert.deepEqual(
    [moved.status, moved.serviceDay, moved.slot, moved.tokenNumber, moved.tokenCode],
    ['pending', TOMORROW, '12:00', 1, 'TKN0001-SL'],
  );
  assert.notEqual(tokens.c.tokenNumber, 1);
  assert.notEqual(moved.tokenCode, tokens.c.tokenCode);
  assert.equal(moved.confirmedAt, undefined);
  assert.equal(moved.live, null);
  const notice = await lastNotice(owner, 'Appointment moved');
  assert.equal(notice.type, 'booking');
  assert.equal(
    notice.message,
    `Patient C moved token ${moved.tokenCode} to ${TOMORROW} at 12:00. Please confirm the new time.`,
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
    type: 'appointment',
    serviceDay: '2026-10-04',
    tokenNumber: 1,
    tokenCode: 'TKN001MT',
    status: 'confirmed',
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

test('the same slot is SAME_SLOT, a booked one SLOT_TAKEN, and the day rules apply', async () => {
  const c = customers[2];
  // C's appointment is tomorrow at 12:00; F books tomorrow 12:30.
  tokens.f = ok(await book(customers[5], { type: 'appointment', day: TOMORROW, slotStart: '12:30' }), 201);
  fails(
    await change(c, tokens.c, { day: TOMORROW, slotStart: '12:00' }),
    409,
    'SAME_SLOT',
    'This is already your slot.',
  );
  const taken = fails(await change(c, tokens.c, { day: TOMORROW, slotStart: '12:30' }), 409, 'SLOT_TAKEN');
  assert.equal(taken.details.availability.date, TOMORROW);
  assert.ok(Array.isArray(taken.details.availability.next));
  fails(await change(c, tokens.c, { day: TOMORROW, slotStart: '12:05' }), 409, 'SLOT_UNAVAILABLE');
  fails(
    await change(c, tokens.c, { day: '2026-10-08', slotStart: '10:00' }),
    422,
    'INVALID_DAY',
    'Appointments can be booked for today and the next two days.',
  );
  // C also joins today's queue; moving the appointment to today would make two active tokens that day.
  ok(await book(c), 201);
  fails(await change(c, tokens.c, { day: TODAY, slotStart: '15:00' }), 409, 'TOKEN_ALREADY_ACTIVE');
  const stored = await ctx.models.Token.findById(tokens.c._id).lean();
  assert.deepEqual([stored.serviceDay, stored.slot], [TOMORROW, '12:00']);
});

test('a paused queue, a switched-off business and a business not taking tokens refuse a move to today', async () => {
  const f = customers[5];
  ok(await post(`/businesses/${business._id}/queue/pause`, owner, { paused: true }));
  fails(await change(f, tokens.f, { day: TODAY, slotStart: '14:00' }), 409, 'NOT_AVAILABLE');
  ok(await post(`/businesses/${business._id}/queue/pause`, owner, { paused: false }));
  ok(
    await request(ctx.app)
      .patch(`${api}/businesses/${business._id}/availability`)
      .set(auth(owner))
      .send({ available: false }),
  );
  fails(await change(f, tokens.f, { day: TODAY, slotStart: '14:00' }), 409, 'NOT_AVAILABLE');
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
    await change(f, tokens.f, { day: TODAY, slotStart: '14:00' }),
    409,
    'NOT_ACCEPTING_TOKENS',
    'This business is not accepting tokens right now.',
  );
  await ctx.models.Provider.updateOne({ _id: business._id }, { $set: { isAcceptingTokens: true } });
  const moved = ok(await change(f, tokens.f, { day: TODAY, slotStart: '14:00' }));
  assert.deepEqual([moved.serviceDay, moved.slot, moved.status], [TODAY, '14:00', 'pending']);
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
  const f = customers[5];
  ok(await post(`/tokens/${tokens.f._id}/confirm`, owner));
  const called = ok(await post(`/tokens/${tokens.f._id}/call`, owner));
  assert.equal(called.status, 'called');
  fails(
    await change(f, tokens.f, { day: TODAY, slotStart: '16:00' }),
    409,
    'INVALID_STATE',
    'You are already being served.',
  );
  const mine = ok(await get(`/tokens/${tokens.f._id}`, f));
  assert.equal(mine.slot, '14:00');
  // A called queue token gets the queue answer.
  ok(await post(`/tokens/${tokens.a._id}/call`, owner));
  fails(await change(customers[0], tokens.a, { day: TODAY, slotStart: '16:00' }), 409, 'QUEUE_TOKEN_NO_SLOT');
});

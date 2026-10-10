// Join Queue without a time picker: the server places each queue token at the first free slot at or after
// now + queue wait + travel + 2 min (queue.logic.queuePlacement), the estimate endpoint shows the same numbers first,
// list cards get a straight-line `queueEstimate`, and queue tokens leave 2 minutes (not 10) before their slot.
// Google (Routes API) is a mock fetch. Clock pinned: Monday 2026-10-05 12:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';
import { QUEUE_BUFFER_MINUTES, queuePlacement } from '../src/modules/queue/queue.logic.js';

/** Monday 2026-10-05 at "HH:MM" IST as an instant. */
const at = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, 5, h, m) - 330 * 60000);
};
const iso = (hhmm) => at(hhmm).toISOString();
const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const clinicBody = {
  type: 'doctor',
  name: 'Placement Clinic',
  phone: '98765 61111',
  address: { line1: '1 Rose Street', city: 'Bengaluru', state: 'Karnataka', postalCode: '560037', country: 'India' },
  location: { type: 'Point', coordinates: [77.62, 12.93] },
  hours: allDay,
};
// Open 12:00–12:30 every day: three slots (12:00, 12:10, 12:20).
const salonBody = {
  type: 'salon',
  name: 'Small Salon',
  phone: '98765 62222',
  address: { line1: '2 Rose Street', city: 'Bengaluru', state: 'Karnataka', postalCode: '560037', country: 'India' },
  location: { type: 'Point', coordinates: [77.621, 12.931] },
  hours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '12:00', close: '12:30' })),
};
// About 2.7 km (straight line × 1.3) from the clinic: 9 minutes by the estimate; Google answers 2300 m / 10 min.
const HOME = { latitude: 12.948, longitude: 77.625 },
  OFFICE = { latitude: 12.91, longitude: 77.6 }; // 4037 m, 13 minutes by the estimate
let ctx, owner, salonOwner, users, clinic, salon, google;
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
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
const join = (user, business, body = {}) =>
  post(`/businesses/${business._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID(), ...body });
const estimate = (user, business, near) =>
  get(
    `/businesses/${business._id}/queue/estimate${near ? `?latitude=${near.latitude}&longitude=${near.longitude}` : ''}`,
    user,
  );
function mockGoogle() {
  const state = { calls: 0, mode: 'ok' };
  state.fetch = async () => {
    state.calls++;
    if (state.mode === 'fail') throw new Error('network down');
    return { ok: true, json: async () => ({ routes: [{ distanceMeters: 2300, duration: '600s' }] }) };
  };
  return state;
}

before(
  async () => {
    google = mockGoogle();
    ctx = await start({ TURN_ALERT_AHEAD: '3' }, async () => {
      const { createTravel } = await import('../src/modules/travel/travel.service.js');
      return { travel: createTravel({ key: 'test-key', fetch: (...args) => google.fetch(...args), timeoutMs: 50 }) };
    });
    await pinClock(iso('12:00'));
    owner = await otpLogin(ctx, '9816100000', 'Dr Place');
    salonOwner = await otpLogin(ctx, '9816200000', 'Salon Owner');
    users = [];
    for (let i = 0; i < 12; i++)
      users.push(
        await otpLogin(ctx, `93000000${String(i).padStart(2, '0')}`, `Patient ${String.fromCharCode(65 + i)}`),
      );
    clinic = ok(await post('/businesses', owner, clinicBody), 201);
    salon = ok(await post('/businesses', salonOwner, salonBody), 201);
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('pure rule: queue wait + travel + 2 min, then the first free slot at or after it', () => {
  const free = (...times) => times.map((t) => ({ start: t, startAt: at(t) }));
  const now = at('12:00');
  const pick = (slots, travel) => {
    const p = queuePlacement(slots, travel, now);
    return p && [p.slot.start, p.queueWaitMinutes, p.travelMinutes, p.bufferMinutes, p.waitMinutes];
  };
  assert.equal(QUEUE_BUFFER_MINUTES, 2);
  // Empty queue: the first free slot starts now; even without travel the 2-minute buffer passes it.
  assert.deepEqual(pick(free('12:00', '12:10', '12:20'), 0), ['12:10', 0, 0, 2, 10]);
  assert.deepEqual(pick(free('12:00', '12:10', '12:20'), null), ['12:10', 0, 0, 2, 10]); // unknown travel counts as 0
  // The spec's example: next free turn in 10 min, travel 10, buffer 2 → target 22 min → the 12:30 slot (30 min).
  assert.deepEqual(pick(free('12:10', '12:20', '12:30', '12:40'), 10), ['12:30', 10, 10, 2, 30]);
  // Taken slots are skipped: the first free one at or after the target.
  assert.deepEqual(pick(free('12:10', '12:50'), 10), ['12:50', 10, 10, 2, 50]);
  // No free slot, or none late enough: no placement.
  assert.equal(pick([], 0), null);
  assert.equal(pick(free('12:00', '12:10'), 10), null);
});

test('estimate with device coordinates on an empty queue: Google travel, no queue wait', async () => {
  const calls = google.calls;
  const e = ok(await estimate(users[0], clinic, HOME));
  assert.deepEqual(e, {
    queueWaitMinutes: 0,
    travelMinutes: 10,
    distanceMeters: 2300,
    travelSource: 'google',
    bufferMinutes: 2,
    waitMinutes: 20,
    turnAt: iso('12:20'),
    slot: '12:20',
    leaveBy: iso('12:08'),
    peopleAhead: 0,
    locationUsed: 'device',
  });
  assert.equal(google.calls, calls + 1);
  // lat/lng aliases work as on the token routes; half a location is refused.
  assert.equal(
    ok(await get(`/businesses/${clinic._id}/queue/estimate?lat=${HOME.latitude}&lng=${HOME.longitude}`, users[0])).slot,
    '12:20',
  );
  fails(await get(`/businesses/${clinic._id}/queue/estimate?latitude=12.9`, users[0]), 422, 'VALIDATION_ERROR');
  fails(await request(ctx.app).get(`${api}/businesses/${clinic._id}/queue/estimate`), 401, 'UNAUTHENTICATED');
});

test('busy queue: the spec example (10 min queue + 10 min travel + 2 min → 30 min); joining matches the estimate', async () => {
  // A walk-in takes 12:00, so the next free turn (12:10) is 10 minutes away.
  assert.equal(
    ok(await post(`/businesses/${clinic._id}/walk-ins`, owner, { customerName: 'Walk-in One' }), 201).slot,
    '12:00',
  );
  const e = ok(await estimate(users[0], clinic, HOME));
  assert.deepEqual(
    [e.queueWaitMinutes, e.travelMinutes, e.bufferMinutes, e.waitMinutes, e.slot, e.peopleAhead, e.leaveBy],
    [10, 10, 2, 30, '12:30', 1, iso('12:18')],
  );
  const token = ok(await join(users[0], clinic, HOME), 201);
  assert.deepEqual(
    [
      token.type,
      token.status,
      token.slot,
      token.slotStart,
      token.travelMinutes,
      token.distanceMeters,
      token.travelSource,
    ],
    ['queue', 'waiting', '12:30', iso('12:30'), 10, 2300, 'google'],
  );
  assert.deepEqual(token.queueEstimate, { queueWaitMinutes: 10, travelMinutes: 10, bufferMinutes: 2, waitMinutes: 30 });
  // Leave by = slot − travel − 2 min; leaveInMinutes follows it.
  assert.equal(token.leaveBy, iso('12:18'));
  assert.deepEqual([token.live.estimatedWaitMinutes, token.live.leaveInMinutes, token.live.peopleAhead], [30, 18, 1]);
  // The running-late fields of a fresh token.
  assert.deepEqual(
    [token.canMoveLate, token.lateMoves, token.lateAt, token.lateOffer, token.offer],
    [false, 0, null, null, null],
  );
  const stored = await ctx.models.Token.findById(token._id).lean();
  assert.deepEqual(stored.queueEstimate, token.queueEstimate);
});

test('without any location travel counts as 0 and locationUsed is none', async () => {
  const e = ok(await estimate(users[1], clinic));
  assert.deepEqual(
    [e.locationUsed, e.travelMinutes, e.distanceMeters, e.travelSource, e.queueWaitMinutes, e.waitMinutes, e.slot],
    ['none', null, null, null, 10, 20, '12:20'],
  );
  assert.equal(e.leaveBy, iso('12:18')); // only the 2-minute buffer
  const token = ok(await join(users[1], clinic), 201);
  assert.equal(token.slot, '12:20');
  assert.deepEqual(
    [token.travelMinutes, token.distanceMeters, token.travelSource, token.leaveBy],
    [null, null, null, null],
  );
  assert.deepEqual(token.queueEstimate, { queueWaitMinutes: 10, travelMinutes: 0, bufferMinutes: 2, waitMinutes: 20 });
  assert.equal(token.live.leaveInMinutes, 18);
});

test('the profile location is the fallback origin; a Google failure falls back to the straight-line estimate', async () => {
  await ctx.models.User.updateOne(
    { _id: users[2].user._id },
    { $set: { location: { type: 'Point', coordinates: [OFFICE.longitude, OFFICE.latitude] } } },
  );
  google.mode = 'fail';
  try {
    const e = ok(await estimate(users[2], clinic));
    // 10 min queue wait + 13 min travel + 2 → 12:25; 12:30 is taken, so 12:40.
    assert.deepEqual(
      [e.locationUsed, e.travelSource, e.travelMinutes, e.distanceMeters, e.waitMinutes, e.slot],
      ['profile', 'estimate', 13, 4037, 40, '12:40'],
    );
    const token = ok(await join(users[2], clinic), 201);
    assert.deepEqual([token.slot, token.travelSource, token.travelMinutes], ['12:40', 'estimate', 13]);
    assert.equal(token.leaveBy, iso('12:25'));
  } finally {
    google.mode = 'ok';
  }
});

test('older apps still send slotStart / slot with a queue join: accepted and ignored, and retries stay idempotent', async () => {
  const key = randomUUID();
  const body = { slotStart: '15:00', idempotencyKey: key, ...HOME };
  const first = ok(await join(users[3], clinic, body), 201);
  assert.equal(first.slot, '12:50'); // 10 + 10 + 2 → 12:22; 12:30 and 12:40 are taken
  assert.equal(ok(await join(users[3], clinic, body), 201)._id, first._id);
  const second = ok(await join(users[4], clinic, { slot: '16:00' }), 201);
  assert.equal(second.slot, '13:00'); // no location: 12:12 → 12:20 … 12:50 are taken
});

test('appointments keep their chosen slot and the 10-minute leave-by buffer', async () => {
  const appointment = ok(
    await post(`/businesses/${clinic._id}/tokens`, users[5], {
      type: 'appointment',
      day: '2026-10-05',
      slotStart: '14:00',
      idempotencyKey: randomUUID(),
      ...HOME,
    }),
    201,
  );
  assert.deepEqual([appointment.slot, appointment.status, appointment.queueEstimate], ['14:00', 'pending', null]);
  assert.equal(appointment.leaveBy, iso('13:40')); // 10 min travel + 10 min early
});

test('the estimate refuses exactly as joining does', async () => {
  const same = async (user, status, code, message) => {
    const e = fails(await estimate(user, salon), status, code, message);
    const j = fails(await join(user, salon), status, code, message);
    assert.equal(e.message, j.message);
  };
  const patch = (body) => request(ctx.app).patch(`${api}/businesses/${salon._id}`).set(auth(salonOwner)).send(body);
  ok(await patch({ isAcceptingTokens: false }));
  await same(users[6], 409, 'NOT_ACCEPTING_TOKENS', 'This business is not accepting tokens right now.');
  ok(await patch({ isAcceptingTokens: true }));
  ok(await post(`/businesses/${salon._id}/queue/pause`, salonOwner, { paused: true }));
  await same(users[6], 409, 'QUEUE_PAUSED', 'The queue is paused right now. Please try again in a little while.');
  ok(await post(`/businesses/${salon._id}/queue/pause`, salonOwner, { paused: false }));
  ok(
    await request(ctx.app)
      .patch(`${api}/businesses/${salon._id}/availability`)
      .set(auth(salonOwner))
      .send({ available: false }),
  );
  await same(
    users[6],
    409,
    'NOT_AVAILABLE',
    'This business is not available right now. Please try again later or book for another day.',
  );
  ok(
    await request(ctx.app)
      .patch(`${api}/businesses/${salon._id}/availability`)
      .set(auth(salonOwner))
      .send({ available: true }),
  );
  ok(await patch({ hours: salonBody.hours.map((d) => (d.day === 1 ? { day: 1, isClosed: true } : d)) }));
  await same(users[6], 409, 'BUSINESS_CLOSED', 'This business is closed today.');
  ok(await patch({ hours: salonBody.hours }));
  fails(await estimate(users[6], { _id: '000000000000000000000001' }), 404, 'BUSINESS_UNAVAILABLE');
  fails(await join(users[6], { _id: '000000000000000000000001' }), 404, 'BUSINESS_UNAVAILABLE');
  // Three slots: two joiners take 12:10 and 12:20; 12:00 is free but inside the buffer, so no turn is left.
  assert.equal(ok(await join(users[6], salon), 201).slot, '12:10');
  assert.equal(ok(await join(users[7], salon), 201).slot, '12:20');
  const noTurns = 'No queue turns are left today. Book an appointment for another day.';
  const error = fails(await estimate(users[8], salon), 409, 'NO_SLOTS_LEFT', noTurns);
  assert.equal(error.details.availability.next[0].start, '12:00');
  fails(await join(users[8], salon), 409, 'NO_SLOTS_LEFT', noTurns);
  // Every slot taken: still no turns.
  assert.equal(
    ok(await post(`/businesses/${salon._id}/walk-ins`, salonOwner, { customerName: 'Offline' }), 201).slot,
    '12:00',
  );
  await same(users[8], 409, 'NO_SLOTS_LEFT', noTurns);
});

test('list cards carry a straight-line queueEstimate when an origin is known (never Google)', async () => {
  const calls = google.calls;
  const list = ok(await get(`/businesses?latitude=${HOME.latitude}&longitude=${HOME.longitude}`, users[9]));
  const card = (id) => list.items.find((b) => b._id === id);
  // Clinic: 10 min queue wait + 9 min straight-line travel + 2 → 12:21; 12:30 … 13:00 are taken, so 13:10 (70 min).
  assert.deepEqual(card(clinic._id).queueEstimate, {
    queueWaitMinutes: 10,
    travelMinutes: 9,
    bufferMinutes: 2,
    waitMinutes: 70,
  });
  assert.equal(card(salon._id).queueEstimate, null); // no turns left today
  assert.equal(google.calls, calls);
  // No coordinates and no profile location: null everywhere; the profile location is the fallback origin.
  assert.ok(ok(await get('/businesses', users[9])).items.every((b) => b.queueEstimate === null));
  const fromProfile = ok(await get('/businesses', users[2])).items.find((b) => b._id === clinic._id);
  assert.equal(fromProfile.queueEstimate.travelMinutes, 13);
  assert.equal(fromProfile.queueEstimate.waitMinutes, 70); // 10 + 13 + 2 → 12:25 → 13:10
  // A paused queue can't be joined: no estimate.
  ok(await post(`/businesses/${clinic._id}/queue/pause`, owner, { paused: true }));
  const paused = ok(await get(`/businesses?latitude=${HOME.latitude}&longitude=${HOME.longitude}`, users[9]));
  assert.equal(paused.items.find((b) => b._id === clinic._id).queueEstimate, null);
  ok(await post(`/businesses/${clinic._id}/queue/pause`, owner, { paused: false }));
  assert.equal(google.calls, calls);
});

// Join Queue without a time picker (spec 1.1a): the server gives each queue token an exact turn, not a grid slot: the
// clinic wait (until the doctor's first free 10 minutes) + travel + 2 min, then the first 10-minute gap from there, at
// any whole minute (queue.logic.queueTurn over slots.firstGap). The estimate endpoint shows the same numbers first,
// list cards get a straight-line `queueEstimate` with `turnAt`, and queue tokens leave 2 minutes (not 10) before their
// turn. Google (Routes API) is a mock fetch. Clock pinned: Monday 2026-10-05 12:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';
import { QUEUE_BUFFER_MINUTES, clinicWaitOf, queueTurn } from '../src/modules/queue/queue.logic.js';
import { firstGap } from '../src/modules/businesses/slots.js';

/** Monday 2026-10-05 at "HH:MM" IST as an instant. */
const at = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, 5, h, m) - 330 * 60000);
};
const iso = (hhmm) => at(hhmm).toISOString();
const DAY = '2026-10-05';
const plus = (date, ms) => new Date(date.getTime() + ms);
/** A booking (slot-holding token) from "HH:MM" to "HH:MM". */
const held = (from, to) => ({ slotStart: at(from), slotEnd: at(to) });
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

test('pure firstGap: the earliest whole minute where 10 minutes fit in a session without overlapping a booking', () => {
  // Monday: two sessions, 10:00–13:00 and 17:00–20:00; Sunday closed.
  const sessions = [
    { start: '10:00', end: '13:00' },
    { start: '17:00', end: '20:00' },
  ];
  const doctor = {
    timezone: 'Asia/Kolkata',
    hours: [0, 1, 2, 3, 4, 5, 6].map((day) =>
      day === 0 ? { day, isClosed: true } : { day, isClosed: false, sessions },
    ),
  };
  const gap = (from, bookings = []) => {
    const found = firstGap(doctor, DAY, bookings, typeof from === 'string' ? at(from) : from);
    return found && found.toISOString();
  };
  // Empty day: the doctor is free at once, at any minute (not on the 10-minute grid); before the first session it is
  // the session start.
  assert.equal(gap('11:21'), iso('11:21'));
  assert.equal(gap('08:00'), iso('10:00'));
  // Doctor busy: a turn that would collide moves to the end of that booking.
  assert.equal(gap('11:21', [held('11:15', '11:25')]), iso('11:25'));
  assert.equal(gap('11:21', [held('11:15', '11:25'), held('11:25', '11:35')]), iso('11:35'));
  // Gaps shorter than 10 minutes are skipped (8 minutes between 11:25 and 11:33); exactly 10 minutes fit.
  assert.equal(gap('11:21', [held('11:15', '11:25'), held('11:33', '11:43')]), iso('11:43'));
  assert.equal(gap('11:21', [held('11:15', '11:25'), held('11:35', '11:45')]), iso('11:25'));
  // Session boundary: a turn must end by the session end, else it moves to the next session's start.
  assert.equal(gap('12:50'), iso('12:50'));
  assert.equal(gap('12:51'), iso('17:00'));
  assert.equal(gap('14:30'), iso('17:00')); // between sessions
  assert.equal(gap('12:51', [held('17:00', '17:10')]), iso('17:10'));
  // End of day: nothing fits → null (also a closed day).
  assert.equal(gap('19:50'), iso('19:50'));
  assert.equal(gap('19:51'), null);
  assert.equal(gap('21:00'), null);
  assert.equal(gap('19:30', [held('19:30', '19:40'), held('19:45', '19:55')]), null);
  assert.equal(firstGap(doctor, '2026-10-04', [], at('11:00')), null);
  // Minute rounding: a start with seconds rounds up to the next whole minute, and so does a booking's odd end.
  assert.equal(gap(plus(at('11:21'), 1)), iso('11:22'));
  assert.equal(gap('11:21', [{ slotStart: at('11:15'), slotEnd: plus(at('11:25'), 30000) }]), iso('11:26'));
});

test('pure queueTurn: clinic wait + travel + 2 min, then the first 10-minute gap (the spec 1.1a example)', () => {
  const clinic = { timezone: 'Asia/Kolkata', hours: allDay };
  const turn = (bookings, travel, now = at('13:21')) => {
    const t = queueTurn(clinic, DAY, bookings, travel, now);
    return (
      t && {
        clinicWaitMinutes: t.clinicWaitMinutes,
        travelMinutes: t.travelMinutes,
        bufferMinutes: t.bufferMinutes,
        target: t.target.toISOString(),
        turnStart: t.turnStart.toISOString(),
        turnEnd: t.turnEnd.toISOString(),
        waitMinutes: t.waitMinutes,
      }
    );
  };
  assert.equal(QUEUE_BUFFER_MINUTES, 2);
  // 1:21 PM, nobody waiting: 0.5 km (2 min) is 0 + 2 + 2 = 4 min → 1:25 PM; 1.4 km (5 min) is 0 + 5 + 2 = 7 min → 1:28 PM.
  assert.deepEqual(turn([], 2), {
    clinicWaitMinutes: 0,
    travelMinutes: 2,
    bufferMinutes: 2,
    target: iso('13:25'),
    turnStart: iso('13:25'),
    turnEnd: iso('13:35'),
    waitMinutes: 4,
  });
  assert.deepEqual([turn([], 5).turnStart, turn([], 5).waitMinutes], [iso('13:28'), 7]);
  // Three people ahead until 1:51 PM: 0.5 km is 30 + 2 + 2 = 34 min → 1:55 PM.
  const three = [held('13:21', '13:31'), held('13:31', '13:41'), held('13:41', '13:51')];
  assert.deepEqual(
    [turn(three, 2).clinicWaitMinutes, turn(three, 2).turnStart, turn(three, 2).waitMinutes],
    [30, iso('13:55'), 34],
  );
  // Unknown travel counts as 0; the buffer still applies.
  assert.deepEqual([turn([], null).travelMinutes, turn([], null).turnStart], [0, iso('13:23')]);
  // Doctor busy until 1:31 (10 min) + 10 min travel + 2 → target 1:43, the turn itself (no rounding to 1:50).
  assert.deepEqual(
    [turn([held('13:15', '13:31')], 10).turnStart, turn([held('13:15', '13:31')], 10).waitMinutes],
    [iso('13:43'), 22],
  );
  // A booking at the target pushes the turn to that booking's end.
  assert.deepEqual(
    [turn([held('13:50', '14:00')], 28).target, turn([held('13:50', '14:00')], 28).turnStart],
    [iso('13:51'), iso('14:00')],
  );
  // Minute rounding: at 1:21:30 now counts as 1:22, so every number stays whole and the parts add up.
  assert.deepEqual(
    [turn([], 2, plus(at('13:21'), 30000)).turnStart, turn([], 2, plus(at('13:21'), 30000)).waitMinutes],
    [iso('13:26'), 4],
  );
  // End of day: no gap at all, or the target leaves no 10 minutes before closing → null.
  const shortDay = {
    timezone: 'Asia/Kolkata',
    hours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '13:00', close: '13:40' })),
  };
  assert.equal(queueTurn(shortDay, DAY, [], 5, at('13:21')).turnStart.toISOString(), iso('13:28'));
  assert.equal(clinicWaitOf(shortDay, DAY, [], at('13:21')), 0);
  assert.equal(queueTurn(shortDay, DAY, [], 9, at('13:21')), null); // target 13:32: 13:42 is past closing
  assert.equal(clinicWaitOf(shortDay, DAY, [held('13:21', '13:40')], at('13:21')), null);
  assert.equal(queueTurn(shortDay, DAY, [held('13:21', '13:40')], 0, at('13:21')), null);
});

test('estimate with device coordinates on an empty queue: Google travel, no clinic wait, an exact turn', async () => {
  const calls = google.calls;
  const e = ok(await estimate(users[0], clinic, HOME));
  // 0 + 10 min travel + 2 → 12:12, not rounded up to the 12:20 slot.
  assert.deepEqual(e, {
    queueWaitMinutes: 0,
    travelMinutes: 10,
    distanceMeters: 2300,
    travelSource: 'google',
    bufferMinutes: 2,
    waitMinutes: 12,
    turnAt: iso('12:12'),
    slot: '12:12',
    leaveBy: iso('12:00'),
    peopleAhead: 0,
    locationUsed: 'device',
    services: [],
    totalDurationMinutes: null,
    totalPricePaise: null,
    holdMinutes: 10,
    professional: null,
    professionals: 0,
    followUp: null,
  });
  assert.equal(google.calls, calls + 1);
  // lat/lng aliases work as on the token routes; half a location is refused.
  assert.equal(
    ok(await get(`/businesses/${clinic._id}/queue/estimate?lat=${HOME.latitude}&lng=${HOME.longitude}`, users[0])).slot,
    '12:12',
  );
  fails(await get(`/businesses/${clinic._id}/queue/estimate?latitude=12.9`, users[0]), 422, 'VALIDATION_ERROR');
  fails(await request(ctx.app).get(`${api}/businesses/${clinic._id}/queue/estimate`), 401, 'UNAUTHENTICATED');
});

test('busy doctor: 10 min clinic wait + 10 min travel + 2 min → a turn in 22 min; joining matches the estimate', async () => {
  // A walk-in takes 12:00 (grid slots stay for walk-ins), so the doctor is free at 12:10, 10 minutes away.
  assert.equal(
    ok(await post(`/businesses/${clinic._id}/walk-ins`, owner, { customerName: 'Walk-in One' }), 201).slot,
    '12:00',
  );
  const e = ok(await estimate(users[0], clinic, HOME));
  assert.deepEqual(
    [e.queueWaitMinutes, e.travelMinutes, e.bufferMinutes, e.waitMinutes, e.slot, e.turnAt, e.peopleAhead, e.leaveBy],
    [10, 10, 2, 22, '12:22', iso('12:22'), 1, iso('12:10')],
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
    ['queue', 'waiting', '12:22', iso('12:22'), 10, 2300, 'google'],
  );
  assert.equal(token.slotEnd, iso('12:32')); // a queue turn holds 10 minutes from its exact start
  assert.deepEqual(token.queueEstimate, { queueWaitMinutes: 10, travelMinutes: 10, bufferMinutes: 2, waitMinutes: 22 });
  // Leave by = turn − travel − 2 min; leaveInMinutes follows it.
  assert.equal(token.leaveBy, iso('12:10'));
  assert.deepEqual([token.live.estimatedWaitMinutes, token.live.leaveInMinutes, token.live.peopleAhead], [22, 10, 1]);
  assert.ok(await ctx.models.Notification.exists({ user: users[0].user._id, message: { $regex: 'for 12:22' } }));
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
  // Free at 12:10 + 0 + 2 → 12:12; 12:12–12:22 ends just as the 12:22 turn starts, so it fits.
  assert.deepEqual(
    [e.locationUsed, e.travelMinutes, e.distanceMeters, e.travelSource, e.queueWaitMinutes, e.waitMinutes, e.slot],
    ['none', null, null, null, 10, 12, '12:12'],
  );
  assert.equal(e.leaveBy, iso('12:10')); // only the 2-minute buffer
  const token = ok(await join(users[1], clinic), 201);
  assert.equal(token.slot, '12:12');
  assert.deepEqual(
    [token.travelMinutes, token.distanceMeters, token.travelSource, token.leaveBy],
    [null, null, null, null],
  );
  assert.deepEqual(token.queueEstimate, { queueWaitMinutes: 10, travelMinutes: 0, bufferMinutes: 2, waitMinutes: 12 });
  assert.equal(token.live.leaveInMinutes, 10);
});

test('the profile location is the fallback origin; a Google failure falls back to the straight-line estimate', async () => {
  await ctx.models.User.updateOne(
    { _id: users[2].user._id },
    { $set: { location: { type: 'Point', coordinates: [OFFICE.longitude, OFFICE.latitude] } } },
  );
  google.mode = 'fail';
  try {
    const e = ok(await estimate(users[2], clinic));
    // The doctor is busy until 12:32 (12:00, 12:12 and 12:22 back to back): 32 + 13 min travel + 2 → 12:47.
    assert.deepEqual(
      [e.locationUsed, e.travelSource, e.travelMinutes, e.distanceMeters, e.queueWaitMinutes, e.waitMinutes, e.slot],
      ['profile', 'estimate', 13, 4037, 32, 47, '12:47'],
    );
    const token = ok(await join(users[2], clinic), 201);
    assert.deepEqual([token.slot, token.travelSource, token.travelMinutes], ['12:47', 'estimate', 13]);
    assert.equal(token.leaveBy, iso('12:32'));
  } finally {
    google.mode = 'ok';
  }
});

test('older apps still send slotStart / slot with a queue join: accepted and ignored, and retries stay idempotent', async () => {
  const key = randomUUID();
  const body = { slotStart: '15:00', idempotencyKey: key, ...HOME };
  const first = ok(await join(users[3], clinic, body), 201);
  // Free at 12:32: 32 + 10 + 2 → 12:44, which would overlap the 12:47 turn, so it moves to that turn's end.
  assert.equal(first.slot, '12:57');
  assert.equal(ok(await join(users[3], clinic, body), 201)._id, first._id);
  const second = ok(await join(users[4], clinic, { slot: '16:00' }), 201);
  assert.equal(second.slot, '12:34'); // no location: 32 + 0 + 2 → 12:34, which still fits before 12:47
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
  // Open 12:00–12:30: two joiners get 12:02–12:12 and 12:14–12:24. The gaps left (12:00–12:02, 12:12–12:14 and
  // 12:24–12:30) are shorter than 10 minutes, so no turn is left.
  assert.equal(ok(await join(users[6], salon), 201).slot, '12:02');
  assert.equal(ok(await join(users[7], salon), 201).slot, '12:14');
  const noTurns = 'No queue turns are left today. Book an appointment for another day.';
  const error = fails(await estimate(users[8], salon), 409, 'NO_SLOTS_LEFT', noTurns);
  assert.deepEqual([error.details.availability.next, error.details.availability.isFull], [[], true]);
  await same(users[8], 409, 'NO_SLOTS_LEFT', noTurns);
  // The two turns overlap all three grid slots, so a walk-in finds no slot either (walk-ins never overlap a turn).
  fails(
    await post(`/businesses/${salon._id}/walk-ins`, salonOwner, { customerName: 'Offline' }),
    409,
    'NO_SLOTS_LEFT',
    'All time slots for this day are booked. Please pick another day.',
  );
});

test('list cards carry a straight-line queueEstimate with the exact turnAt when an origin is known (never Google)', async () => {
  const calls = google.calls;
  const list = ok(await get(`/businesses?latitude=${HOME.latitude}&longitude=${HOME.longitude}`, users[9]));
  const card = (id) => list.items.find((b) => b._id === id);
  // Clinic: turns 12:00 … 13:07 leave only gaps under 10 minutes, so the doctor is free at 13:07 (67 min); + 9 min
  // straight-line travel + 2 → a turn at 13:18 (78 min).
  assert.deepEqual(card(clinic._id).queueEstimate, {
    reachableToday: true,
    queueWaitMinutes: 67,
    travelMinutes: 9,
    bufferMinutes: 2,
    waitMinutes: 78,
    turnAt: iso('13:18'),
  });
  // The live queue's wait is the same clinic wait (not the minutes until the next appointment slot).
  const stats = ok(await get(`/businesses/${clinic._id}/queue`, users[9]));
  assert.deepEqual([stats.estimatedWaitMinutes, stats.nextSlot.start], [67, '13:10']);
  assert.equal(card(salon._id).queueEstimate, null); // no turns left today
  assert.equal(google.calls, calls);
  // No coordinates and no profile location: null everywhere; the profile location is the fallback origin.
  assert.ok(ok(await get('/businesses', users[9])).items.every((b) => b.queueEstimate === null));
  const fromProfile = ok(await get('/businesses', users[2])).items.find((b) => b._id === clinic._id);
  assert.deepEqual(
    [fromProfile.queueEstimate.travelMinutes, fromProfile.queueEstimate.waitMinutes, fromProfile.queueEstimate.turnAt],
    [13, 82, iso('13:22')], // 67 + 13 + 2
  );
  // A paused queue can't be joined: no estimate.
  ok(await post(`/businesses/${clinic._id}/queue/pause`, owner, { paused: true }));
  const paused = ok(await get(`/businesses?latitude=${HOME.latitude}&longitude=${HOME.longitude}`, users[9]));
  assert.equal(paused.items.find((b) => b._id === clinic._id).queueEstimate, null);
  ok(await post(`/businesses/${clinic._id}/queue/pause`, owner, { paused: false }));
  assert.equal(google.calls, calls);
});

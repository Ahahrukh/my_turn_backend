// Exact queue turns (spec 1.1a): a queue token holds 10 minutes from any whole minute (the clinic wait + travel + 2 min,
// then the first 10-minute gap), while appointments and walk-ins keep the 10-minute grid and never overlap a turn.
// The list card, the Join page (estimate) and the token show the same time. Google is switched off (no key), so the
// estimate and joining use the same straight-line travel as the cards. Clock pinned: Monday 2026-10-05 13:21 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const DAY = '2026-10-05',
  TOMORROW = '2026-10-06';
const at = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, 5, h, m) - 330 * 60000);
};
const iso = (hhmm) => at(hhmm).toISOString();
const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const bodyFor = (name, phone) => ({
  type: 'doctor',
  name,
  phone,
  address: { line1: '1 Rose Street', city: 'Bengaluru', state: 'Karnataka', postalCode: '560037', country: 'India' },
  location: { type: 'Point', coordinates: [77.62, 12.93] },
  hours: allDay,
});
// Straight-line road distance (× 1.3) from the clinics at (12.93, 77.62): 500 m = 2 min, 1400 m = 5 min at 20 km/h.
const P05 = { latitude: 12.933456, longitude: 77.62 },
  P14 = { latitude: 12.939682, longitude: 77.62 };
// Origins 1 … 8 minutes away, for the race.
const RACE = [12.92965, 12.927347, 12.925043, 12.922732, 12.920429, 12.918125, 12.915814, 12.913511].map(
  (latitude) => ({ latitude, longitude: 77.62 }),
);
let ctx, owner, owner2, owner3, users, clinic, clinicB, raceClinic;
const tokens = {};
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data;
};
const fails = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.error.code, code);
  return res.body.error;
};
const join = (user, business, near = {}) =>
  post(`/businesses/${business._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID(), ...near });
const appointment = (user, business, day, slotStart) =>
  post(`/businesses/${business._id}/tokens`, user, {
    type: 'appointment',
    day,
    slotStart,
    idempotencyKey: randomUUID(),
  });
const estimate = (user, business, near) =>
  get(`/businesses/${business._id}/queue/estimate?latitude=${near.latitude}&longitude=${near.longitude}`, user);
const card = async (user, business, near) =>
  ok(await get(`/businesses?latitude=${near.latitude}&longitude=${near.longitude}`, user)).items.find(
    (b) => b._id === business._id,
  ).queueEstimate;
const slotsOf = (business) => get(`/businesses/${business._id}/slots?date=${DAY}`, users[0]).then(ok);
const statusOf = (view, hhmm) => view.sessions.flatMap((s) => s.slots).find((s) => s.start === hhmm)?.status;
/** Every slot-holding token of `business` today, by start, checked never to overlap. */
async function assertNoOverlap(business) {
  const held = await ctx.models.Token.find({
    business: business._id,
    serviceDay: DAY,
    status: { $nin: ['cancelled', 'no_show'] },
    slotStart: { $type: 'date' },
  })
    .sort({ slotStart: 1 })
    .lean();
  for (let i = 1; i < held.length; i++)
    assert.ok(
      held[i - 1].slotEnd <= held[i].slotStart,
      `${held[i - 1].slot}–${held[i - 1].slotEnd.toISOString()} overlaps ${held[i].slot}`,
    );
  return held;
}

before(
  async () => {
    ctx = await start({ TURN_ALERT_AHEAD: '3' }, async () => {
      const { createTravel } = await import('../src/modules/travel/travel.service.js');
      const offline = async () => {
        throw new Error('no network in tests');
      };
      return { travel: createTravel({ key: '', fetch: offline }) };
    });
    await pinClock(iso('13:21'));
    owner = await otpLogin(ctx, '9818100000', 'Dr Exact');
    owner2 = await otpLogin(ctx, '9818200000', 'Dr Busy');
    owner3 = await otpLogin(ctx, '9818300000', 'Dr Race');
    users = [];
    for (let i = 0; i < 16; i++)
      users.push(
        await otpLogin(ctx, `91000000${String(i).padStart(2, '0')}`, `Patient ${String.fromCharCode(65 + i)}`),
      );
    clinic = ok(await post('/businesses', owner, bodyFor('Exact Clinic', '98765 81111')), 201);
    clinicB = ok(await post('/businesses', owner2, bodyFor('Busy Clinic', '98765 82222')), 201);
    raceClinic = ok(await post('/businesses', owner3, bodyFor('Race Clinic', '98765 83333')), 201);
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('the spec example at 1:21 PM: 0.5 km → 1:25 PM and 1.4 km → 1:28 PM, the same on the card, the Join page and the token', async () => {
  const near = ok(await estimate(users[0], clinic, P05));
  assert.deepEqual(near, {
    queueWaitMinutes: 0,
    travelMinutes: 2,
    distanceMeters: 500,
    travelSource: 'estimate',
    bufferMinutes: 2,
    waitMinutes: 4, // 0 + 2 + 2
    turnAt: iso('13:25'),
    slot: '13:25',
    leaveBy: iso('13:21'),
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
  const far = ok(await estimate(users[0], clinic, P14));
  assert.deepEqual(
    [far.distanceMeters, far.queueWaitMinutes, far.travelMinutes, far.waitMinutes, far.turnAt, far.slot],
    [1400, 0, 5, 7, iso('13:28'), '13:28'], // 0 + 5 + 2
  );
  // The cards no longer show one rounded wait for everyone: each origin gets its own exact turn.
  assert.deepEqual(await card(users[0], clinic, P05), {
    reachableToday: true,
    queueWaitMinutes: 0,
    travelMinutes: 2,
    bufferMinutes: 2,
    waitMinutes: 4,
    turnAt: iso('13:25'),
  });
  assert.deepEqual(await card(users[0], clinic, P14), {
    reachableToday: true,
    queueWaitMinutes: 0,
    travelMinutes: 5,
    bufferMinutes: 2,
    waitMinutes: 7,
    turnAt: iso('13:28'),
  });
  // The live queue's wait is the clinic wait: the doctor is free now (the next appointment slot is 13:30).
  const detail = ok(await get(`/businesses/${clinic._id}`, users[0]));
  assert.deepEqual([detail.queue.estimatedWaitMinutes, detail.queue.nextSlot.start], [0, '13:30']);
  // Joining gives exactly that turn.
  const token = ok(await join(users[0], clinic, P05), 201);
  assert.deepEqual(
    [token.slot, token.slotStart, token.slotEnd, token.travelMinutes, token.distanceMeters, token.leaveBy],
    ['13:25', iso('13:25'), iso('13:35'), 2, 500, iso('13:21')],
  );
  assert.deepEqual(token.queueEstimate, { queueWaitMinutes: 0, travelMinutes: 2, bufferMinutes: 2, waitMinutes: 4 });
  assert.deepEqual([token.live.estimatedWaitMinutes, token.live.leaveInMinutes, token.live.peopleAhead], [4, 0, 0]);
  const notice = await ctx.models.Notification.findOne({
    user: users[0].user._id,
    title: 'You joined the queue',
  }).lean();
  assert.match(notice.message, /for 13:25\./);
});

test('three people ahead until 1:51 PM: 0.5 km is 30 + 2 + 2 = 34 min, a turn at 1:55 PM', async () => {
  // Three people already hold 13:21–13:51 back to back.
  await ctx.models.Token.create(
    ['13:21', '13:31', '13:41'].map((slot, i) => ({
      business: clinicB._id,
      serviceDay: DAY,
      tokenNumber: 901 + i,
      tokenCode: `TKN90${i}MT`,
      status: 'waiting',
      active: true,
      type: 'queue',
      isWalkIn: true,
      customerName: `Ahead ${i + 1}`,
      slot,
      slotStart: at(slot),
      slotEnd: new Date(at(slot).getTime() + 10 * 60000),
    })),
  );
  const e = ok(await estimate(users[1], clinicB, P05));
  assert.deepEqual(
    [e.queueWaitMinutes, e.travelMinutes, e.bufferMinutes, e.waitMinutes, e.turnAt, e.slot, e.peopleAhead, e.leaveBy],
    [30, 2, 2, 34, iso('13:55'), '13:55', 3, iso('13:51')],
  );
  assert.deepEqual(await card(users[1], clinicB, P05), {
    reachableToday: true,
    queueWaitMinutes: 30,
    travelMinutes: 2,
    bufferMinutes: 2,
    waitMinutes: 34,
    turnAt: iso('13:55'),
  });
  assert.equal(ok(await get(`/businesses/${clinicB._id}/queue`, users[1])).estimatedWaitMinutes, 30);
  // Minute rounding: at 13:21:30 the minutes count from 13:22, so the same turn is 29 + 2 + 2 = 33 min away.
  await pinClock(new Date(at('13:21').getTime() + 30000).toISOString());
  try {
    const later = ok(await estimate(users[1], clinicB, P05));
    assert.deepEqual([later.queueWaitMinutes, later.waitMinutes, later.turnAt], [29, 33, iso('13:55')]);
  } finally {
    await pinClock(iso('13:21'));
  }
  const token = (tokens.near = ok(await join(users[1], clinicB, P05), 201));
  assert.deepEqual([token.slot, token.slotStart, token.slotEnd], ['13:55', iso('13:55'), iso('14:05')]);
  assert.deepEqual(token.queueEstimate, { queueWaitMinutes: 30, travelMinutes: 2, bufferMinutes: 2, waitMinutes: 34 });
  assert.deepEqual([token.live.peopleAhead, token.live.estimatedWaitMinutes, token.live.leaveInMinutes], [3, 34, 30]);
  assert.equal(token.leaveBy, iso('13:51'));
});

test('appointments, walk-ins, the business reschedule and Change slot never overlap a queue turn', async () => {
  // Busy Clinic holds 13:21–13:51 and the 13:55–14:05 queue turn.
  const view = await slotsOf(clinicB);
  assert.deepEqual(
    ['13:20', '13:30', '13:40', '13:50', '14:00', '14:10'].map((t) => statusOf(view, t)),
    ['past', 'taken', 'taken', 'taken', 'taken', 'free'],
  );
  assert.equal(view.next[0].start, '14:10');
  // 62 grid slots are left today (13:30 … 23:40); the four that overlap a turn are not offered.
  assert.equal(view.remainingToday, 62 - 4);
  // Appointments: a grid slot that overlaps the turn is taken.
  fails(await appointment(users[2], clinicB, DAY, '14:00'), 409, 'SLOT_TAKEN');
  fails(await appointment(users[2], clinicB, DAY, '13:50'), 409, 'SLOT_TAKEN');
  const booked = ok(await appointment(users[2], clinicB, DAY, '14:10'), 201);
  assert.deepEqual([booked.slot, booked.status], ['14:10', 'pending']);
  // Walk-ins: the earliest free grid slot, never one a turn overlaps.
  fails(
    await post(`/businesses/${clinicB._id}/walk-ins`, owner2, { customerName: 'Walk-in', slotStart: '14:00' }),
    409,
    'SLOT_TAKEN',
  );
  assert.equal(
    ok(await post(`/businesses/${clinicB._id}/walk-ins`, owner2, { customerName: 'Walk-in' }), 201).slot,
    '14:20',
  );
  // The business reschedule of a confirmed appointment into today.
  const tomorrow = ok(await appointment(users[3], clinicB, TOMORROW, '10:00'), 201);
  ok(await post(`/tokens/${tomorrow._id}/confirm`, owner2));
  for (const slotStart of ['14:00', '13:30'])
    fails(await post(`/tokens/${tomorrow._id}/reschedule`, owner2, { day: DAY, slotStart }), 409, 'SLOT_TAKEN');
  const moved = ok(await post(`/tokens/${tomorrow._id}/reschedule`, owner2, { day: DAY, slotStart: '14:30' }));
  assert.deepEqual([moved.serviceDay, moved.slot, moved.status], [DAY, '14:30', 'confirmed']);
  // The customer's Change slot for an appointment.
  fails(await post(`/tokens/${booked._id}/reschedule`, users[2], { day: DAY, slotStart: '13:50' }), 409, 'SLOT_TAKEN');
  assert.equal(
    ok(await post(`/tokens/${booked._id}/reschedule`, users[2], { day: DAY, slotStart: '14:40' })).slot,
    '14:40',
  );
  // A queue turn fits into the 10 minutes left between the grid bookings: free at 14:05 (44 min) + 0 + 2 → 14:07–14:17.
  const fits = (tokens.fits = ok(await join(users[4], clinicB), 201));
  assert.deepEqual([fits.slot, fits.slotEnd, fits.queueEstimate.queueWaitMinutes], ['14:07', iso('14:17'), 44]);
  const held = await assertNoOverlap(clinicB);
  assert.deepEqual(
    held.map((t) => t.slot),
    ['13:21', '13:31', '13:41', '13:55', '14:07', '14:20', '14:30', '14:40'],
  );
});

test('Call Next, people ahead and the turn alert follow the exact times', async () => {
  const next = () => post(`/businesses/${clinicB._id}/queue/next`, owner2).then(ok);
  assert.deepEqual(
    [(await next()).called.slot, (await next()).called.slot, (await next()).called.slot],
    ['13:21', '13:31', '13:41'],
  );
  const called = (await next()).called;
  assert.deepEqual([called._id, called.slot], [tokens.near._id, '13:55']);
  // 14:07 is next after the one being served: one ahead, so the "almost your turn" alert has gone out.
  const mine = ok(await get(`/tokens/${tokens.fits._id}`, users[4]));
  assert.deepEqual([mine.live.peopleAhead, mine.live.estimatedWaitMinutes, mine.live.leaveInMinutes], [1, 46, 44]);
  assert.ok(await ctx.models.Notification.exists({ user: users[4].user._id, title: "It's almost your turn" }));
});

test('racing joins with different travel times never overlap, even with a walk-in and a reschedule in the race', async () => {
  await pinClock(iso('15:00'));
  try {
    // A confirmed appointment at 16:00 that the business moves to 15:10 during the race. A same-day move takes no new
    // token number, so only the per-business timeline lock (queue.shared.lockTimeline) orders it against the joins.
    const later = ok(await appointment(users[15], raceClinic, DAY, '16:00'), 201);
    ok(await post(`/tokens/${later._id}/confirm`, owner3));
    // Eight joiners 1 … 8 minutes away all aim at 15:03 … 15:10, ten-minute turns that would all overlap each other.
    const [reschedule, walkIn, ...joins] = await Promise.all([
      post(`/tokens/${later._id}/reschedule`, owner3, { day: DAY, slotStart: '15:10' }),
      post(`/businesses/${raceClinic._id}/walk-ins`, owner3, { customerName: 'Racing walk-in' }),
      ...RACE.map((near, i) => join(users[5 + i], raceClinic, near)),
    ]);
    assert.ok([200, 409].includes(reschedule.status), JSON.stringify(reschedule.body));
    if (reschedule.status === 409) assert.equal(reschedule.body.error.code, 'SLOT_TAKEN');
    ok(walkIn, 201);
    for (const [i, res] of joins.entries()) {
      const token = ok(res, 201);
      const travel = i + 1;
      const { queueWaitMinutes, travelMinutes, bufferMinutes, waitMinutes } = token.queueEstimate;
      assert.equal(travelMinutes, travel);
      assert.equal(waitMinutes, (Date.parse(token.slotStart) - at('15:00').getTime()) / 60000);
      assert.ok(waitMinutes >= queueWaitMinutes + travelMinutes + bufferMinutes, JSON.stringify(token.queueEstimate));
      assert.equal(Date.parse(token.slotEnd) - Date.parse(token.slotStart), 10 * 60000);
    }
    const held = await assertNoOverlap(raceClinic);
    assert.equal(held.length, 8 + 1 + 1);
    assert.equal(held.find((t) => String(t._id) === later._id).slot, reschedule.status === 200 ? '15:10' : '16:00');
    // Token numbers stay sequential: the bookings and the move committed one after another.
    assert.deepEqual(
      held.map((t) => t.tokenNumber).sort((a, b) => a - b),
      Array.from({ length: held.length }, (_, i) => i + 1),
    );
  } finally {
    await pinClock(iso('13:21'));
  }
});

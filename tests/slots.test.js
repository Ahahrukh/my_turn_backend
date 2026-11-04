// Automatic 10-minute time slots (businesses/slots.js): every slot listed as free | taken | past, gaps bookable, and the
// business's availability (hours.availabilityNow). Queue joins get exact turns (not grid slots); any grid slot such a
// turn overlaps is taken. The API clock is pinned: Monday 2026-10-05, IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';
import { computeAvailability } from '../src/modules/businesses/slots.js';
import { availabilityNow } from '../src/modules/businesses/hours.js';

const DAY = '2026-10-05',
  TOMORROW = '2026-10-06';
const at = (hhmm, day = 5) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, day, h, m) - 330 * 60000);
}; // IST → instant
const iso = (hhmm, day) => at(hhmm, day).toISOString();
const sessions = [
  { start: '10:00', end: '13:00' },
  { start: '17:00', end: '20:00' },
];
// Monday–Saturday two sessions; Sunday closed.
const hours = [0, 1, 2, 3, 4, 5, 6].map((day) =>
  day === 0 ? { day, isClosed: true } : { day, isClosed: false, sessions },
);
const businessBody = {
  type: 'doctor',
  name: 'Slot Clinic',
  phone: '98765 22222',
  address: { line1: 'Mall Road', city: 'Dehradun', state: 'Uttarakhand', postalCode: '248001', country: 'India' },
  location: { type: 'Point', coordinates: [78.04, 30.33] },
  hours,
};
let ctx, owner, users, business;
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
const book = (user, body = {}) =>
  post(`/businesses/${business._id}/tokens`, user, { idempotencyKey: randomUUID(), ...body });
// Queue tokens are placed by the server, so a customer choosing a time books an appointment for today.
const bookAt = (user, slotStart) => book(user, { type: 'appointment', day: DAY, slotStart });
const walkIn = (body = {}) =>
  post(`/businesses/${business._id}/walk-ins`, owner, { customerName: 'Offline Patient', ...body });
const slots = (date = DAY) => get(`/businesses/${business._id}/slots?date=${date}`, users[0]).then(ok);
const setAvailable = (user, available) =>
  request(ctx.app).patch(`${api}/businesses/${business._id}/availability`).set(auth(user)).send({ available });
const starts = (list) => list.map((slot) => slot.start);
const statusOf = (view, hhmm) => view.sessions.flatMap((s) => s.slots).find((s) => s.start === hhmm)?.status;

before(
  async () => {
    ctx = await start();
    await pinClock(iso('10:00'));
    owner = await otpLogin(ctx, '9811100000', 'Dr Slot');
    users = [];
    for (let i = 0; i < 13; i++)
      users.push(
        await otpLogin(ctx, `96000000${String(i).padStart(2, '0')}`, `Patient ${String.fromCharCode(65 + i)}`),
      );
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('pure rule: every slot has a status, gaps stay bookable, past slots are past, a full day is full', () => {
  const doctor = { hours, timezone: 'Asia/Kolkata', slotMinutes: 30 }; // a stored slot length is ignored: always 10
  const booked = (from, to) => ({ slotStart: at(from), slotEnd: at(to) });
  const view = computeAvailability(doctor, DAY, [], at('10:40'));
  assert.equal(view.slotMinutes, 10);
  assert.equal(view.sessions[0].slots.length, 18);
  assert.deepEqual(
    view.sessions[0].slots.slice(3, 5).map((s) => [s.start, s.status]),
    [
      ['10:30', 'past'],
      ['10:40', 'free'],
    ],
  );
  assert.equal(computeAvailability(doctor, DAY, [], new Date(at('10:40').getTime() + 1000)).next[0].start, '10:50');
  // A lone booking at 11:00 leaves 10:00–10:50 free for anyone.
  const gap = computeAvailability(doctor, DAY, [booked('11:00', '11:10')], at('09:00'));
  assert.deepEqual(starts(gap.next), ['10:00', '10:10', '10:20', '10:30', '10:40']);
  assert.equal(statusOf(gap, '11:00'), 'taken');
  assert.equal(statusOf(gap, '11:10'), 'free');
  assert.equal(gap.remainingToday, 35);
  // An older 20-minute booking holds both 10-minute slots it overlaps.
  const legacy = computeAvailability(doctor, DAY, [booked('12:00', '12:20')], at('09:00'));
  assert.deepEqual(
    ['11:50', '12:00', '12:10', '12:20'].map((t) => statusOf(legacy, t)),
    ['free', 'taken', 'taken', 'free'],
  );
  const all = computeAvailability(doctor, DAY, [], at('09:00'))
    .sessions.flatMap((s) => s.slots)
    .map((s) => ({ slotStart: s.startAt, slotEnd: s.endAt }));
  const full = computeAvailability(doctor, DAY, all, at('09:00'));
  assert.equal(full.isFull, true);
  assert.equal(full.remainingToday, 0);
  assert.deepEqual(full.next, []);
  assert.equal(computeAvailability(doctor, '2026-10-04', [], at('09:00')).isClosed, true);
});

test('pure availability: on inside a session, off between sessions and after the last one, off by hand', () => {
  const doctor = { hours, timezone: 'Asia/Kolkata' };
  assert.deepEqual(availabilityNow(doctor, at('10:05')), {
    isAvailable: true,
    availableNow: true,
    availableUntil: at('13:00'),
    nextAvailableAt: null,
  });
  assert.deepEqual(availabilityNow(doctor, at('14:00')), {
    isAvailable: true,
    availableNow: false,
    availableUntil: null,
    nextAvailableAt: at('17:00'),
  });
  assert.deepEqual(availabilityNow(doctor, at('20:00')).nextAvailableAt, at('10:00', 6));
  assert.deepEqual(availabilityNow(doctor, at('09:00', 4)).nextAvailableAt, at('10:00', 5)); // Sunday closed → Monday
  assert.deepEqual(availabilityNow({ ...doctor, isAvailable: false }, at('10:05')), {
    isAvailable: false,
    availableNow: false,
    availableUntil: null,
    nextAvailableAt: null,
  });
  assert.equal(availabilityNow({ ...doctor, isPaused: true }, at('10:05')).availableNow, false);
});

test('slots are always 10 minutes and sessions are validated', async () => {
  for (const slotMinutes of [5, 20, 4, 7.5]) {
    const error = fails(await post('/businesses', owner, { ...businessBody, slotMinutes }), 422, 'VALIDATION_ERROR');
    assert.equal(error.details[0].message, 'Time slots are always 10 minutes.');
  }
  const overlapping = hours.map((d) =>
    d.isClosed
      ? d
      : {
          ...d,
          sessions: [
            { start: '10:00', end: '13:00' },
            { start: '12:00', end: '14:00' },
          ],
        },
  );
  fails(await post('/businesses', owner, { ...businessBody, hours: overlapping }), 422, 'VALIDATION_ERROR');
  business = ok(await post('/businesses', owner, { ...businessBody, slotMinutes: 10 }), 201);
  assert.equal(business.slotMinutes, 10);
  assert.equal(business.isAvailable, true);
  assert.equal(business.hours[1].open, '10:00');
  assert.equal(business.hours[1].close, '20:00');
  fails(
    await request(ctx.app).patch(`${api}/businesses/${business._id}`).set(auth(owner)).send({ slotMinutes: 15 }),
    422,
    'VALIDATION_ERROR',
  );
});

test('every slot of the remaining sessions is listed with its status; nothing is stored', async () => {
  const view = await slots();
  assert.equal(view.date, DAY);
  assert.equal(view.slotMinutes, 10);
  assert.equal(view.isClosed, false);
  assert.equal(view.isFull, false);
  assert.deepEqual(
    view.sessions.map((s) => [s.start, s.end, s.slots.length]),
    [
      ['10:00', '13:00', 18],
      ['17:00', '20:00', 18],
    ],
  );
  assert.deepEqual(view.sessions[0].slots[0], {
    start: '10:00',
    end: '10:10',
    startAt: '2026-10-05T04:30:00.000Z',
    endAt: '2026-10-05T04:40:00.000Z',
    status: 'free',
  });
  assert.deepEqual(starts(view.next), ['10:00', '10:10', '10:20', '10:30', '10:40']);
  assert.equal(view.remainingToday, 36);
  assert.equal(view.lastBooked, null);
  assert.deepEqual(
    [view.isAvailable, view.availableNow, view.availableUntil, view.nextAvailableAt, view.canBook],
    [true, true, iso('13:00'), null, true],
  );
  assert.equal(await ctx.models.Token.countDocuments({ business: business._id }), 0);
});

test('online and offline share one timeline; offline patients and customers can take any free slot, gaps included', async () => {
  for (let i = 0; i < 7; i++)
    assert.equal(
      ok(await walkIn({ customerName: `Walk-in ${i + 1}` }), 201).slot,
      `${10 + Math.floor(i / 6)}:${String((i % 6) * 10).padStart(2, '0')}`,
    );
  // The doctor puts an offline patient into a later gap.
  const offline = ok(await walkIn({ customerName: 'Mohan', mobile: '9876500001', slotStart: '12:00' }), 201);
  assert.deepEqual(
    [offline.slot, offline.isWalkIn, offline.customerPhone, offline.slotStart],
    ['12:00', true, '+919876500001', '2026-10-05T06:30:00.000Z'],
  );
  let view = await slots();
  assert.deepEqual(starts(view.next), ['11:10', '11:20', '11:30', '11:40', '11:50']);
  assert.deepEqual(
    ['10:30', '11:10', '12:00', '12:10'].map((t) => statusOf(view, t)),
    ['taken', 'free', 'taken', 'free'],
  );
  // A customer joining the queue gets an exact turn from the server: the doctor is first free at 11:10 (70 min away),
  // + 2 min buffer (no location) → 11:12–11:22, off the 10-minute grid. Another customer books the gap before 12:00.
  const online = ok(await book(users[0]), 201);
  assert.deepEqual(
    [online.slot, online.slotStart, online.slotEnd, online.tokenNumber, online.status],
    ['11:12', '2026-10-05T05:42:00.000Z', '2026-10-05T05:52:00.000Z', 9, 'waiting'],
  );
  const appointment = ok(await bookAt(users[1], '11:50'), 201);
  assert.deepEqual([appointment.slot, appointment.status], ['11:50', 'pending']);
  ok(await post(`/tokens/${appointment._id}/confirm`, owner));
  view = await slots();
  // Both grid slots the queue turn overlaps (11:10 and 11:20) are taken, so appointments start again at 11:30.
  assert.deepEqual(
    ['11:00', '11:10', '11:20', '11:30'].map((t) => statusOf(view, t)),
    ['taken', 'taken', 'taken', 'free'],
  );
  assert.equal(view.next[0].start, '11:30');
  assert.equal(view.remainingToday, 36 - 11);
  const list = ok(await get('/businesses?q=slot%20clinic', users[2]));
  const card = list.items[0];
  assert.deepEqual(
    [card.availability.nextSlot.start, card.availability.lastBooked.start, card.availability.remainingToday],
    ['11:30', '12:00', 25],
  );
  assert.equal(card.queueEstimate, null); // no coordinates and no profile location
  assert.equal(card.availability.nextSlots.length, 5);
  assert.deepEqual([card.isAvailable, card.availableNow, card.availableUntil], [true, true, iso('13:00')]);
});

test('slotStart must be a free slot of the day', async () => {
  let error = fails(await bookAt(users[2], '10:30'), 409, 'SLOT_TAKEN');
  assert.equal(error.details.availability.next[0].start, '11:30');
  assert.equal(error.details.availability.sessions[0].slots.length, 18);
  error = fails(await bookAt(users[2], '11:35'), 409, 'SLOT_UNAVAILABLE'); // off the grid
  assert.ok(error.details.availability.next.length);
  fails(await bookAt(users[2], '14:00'), 409, 'SLOT_UNAVAILABLE'); // between sessions
  // Grid slots that overlap the 11:12–11:22 queue turn are taken, for appointments and walk-ins alike.
  fails(await bookAt(users[2], '11:10'), 409, 'SLOT_TAKEN');
  fails(await walkIn({ slotStart: '11:20' }), 409, 'SLOT_TAKEN');
  assert.equal(ok(await bookAt(users[2], '2026-10-05T06:00:00Z'), 201).slot, '11:30'); // ISO form
  // The evening session's slots can be taken too.
  const evening = ok(await bookAt(users[3], '17:00'), 201);
  assert.equal(evening.slot, '17:00');
  ok(await post(`/tokens/${evening._id}/confirm`, owner));
  assert.deepEqual(starts((await slots()).sessions[1].next), ['17:10', '17:20', '17:30', '17:40', '17:50']);
});

test('racing bookings never share a slot', async () => {
  const same = await Promise.all([4, 5].map((i) => bookAt(users[i], '11:40')));
  assert.deepEqual(same.map((r) => r.status).sort(), [201, 409]);
  assert.equal(same.find((r) => r.status === 409).body.error.code, 'SLOT_TAKEN');
  const loser = same.find((r) => r.status === 409) === same[0] ? users[4] : users[5];
  // Racing queue joins are placed one after another: each after the doctor's first free 10-minute gap + 2 min (the
  // 8-minute gap 11:22–11:30 is too short, so the first gap is 12:10 → 12:12, then 12:22 → 12:24 …).
  const racing = await Promise.all([loser, users[6], users[7], users[8]].map((user) => book(user)));
  assert.deepEqual(racing.map((r) => ok(r, 201).slot).sort(), ['12:12', '12:24', '12:36', '12:48']);
  const held = await ctx.models.Token.find({ business: business._id, active: true }).lean();
  assert.equal(new Set(held.map((t) => t.slotStart.toISOString())).size, held.length);
  // No two tokens of the day overlap.
  const byStart = held.filter((t) => t.serviceDay === DAY).sort((a, b) => a.slotStart - b.slotStart);
  for (let i = 1; i < byStart.length; i++) assert.ok(byStart[i - 1].slotEnd <= byStart[i].slotStart, String(i));
  assert.equal(new Set(held.map((t) => t.tokenCode)).size, held.length);
  // The database is the last guard: a second active token in a held slot is refused, and so is a repeated code.
  await assert.rejects(
    ctx.models.Token.create({
      business: business._id,
      serviceDay: DAY,
      tokenNumber: 999,
      status: 'waiting',
      active: true,
      slotStart: held[0].slotStart,
      slotEnd: held[0].slotEnd,
    }),
    { code: 11000 },
  );
  await assert.rejects(
    ctx.models.Token.create({
      business: business._id,
      serviceDay: DAY,
      tokenNumber: 998,
      status: 'cancelled',
      active: false,
      tokenCode: held[0].tokenCode,
    }),
    { code: 11000 },
  );
  // Token numbers stay sequential in booking order.
  assert.deepEqual(
    held.map((t) => t.tokenNumber).sort((a, b) => a - b),
    Array.from({ length: held.length }, (_, i) => i + 1),
  );
});

test('the line, people ahead and the wait follow slot times', async () => {
  const mine = ok(await get('/tokens/mine', users[1])).active[0];
  assert.equal(mine.slot, '11:50');
  let live = ok(await get(`/tokens/${mine._id}`, users[1])).live;
  // Ahead at 11:50 (a confirmed appointment): the seven walk-ins (10:00–11:00) and the queue token at 11:20. Pending
  // appointments (11:10, 11:40) are not in the line.
  assert.deepEqual([live.peopleAhead, live.estimatedWaitMinutes, live.slotStart], [8, 110, '2026-10-05T06:20:00.000Z']);
  const evening = ok(await get('/tokens/mine', users[3])).active[0];
  const eveningLive = ok(await get(`/tokens/${evening._id}`, users[3])).live;
  // Ahead at 17:00: the seven walk-ins, 11:12, 11:50, 12:00 and the four racers (12:12–12:48).
  assert.deepEqual([eveningLive.peopleAhead, eveningLive.estimatedWaitMinutes], [14, 420]);
  // The racers' turns overlap every grid slot from 12:10 to 12:50, so the morning has no appointment slot left and the
  // doctor's next free 10 minutes are 17:10 (the gaps 11:22–11:30 and 12:58–13:00 are too short).
  const stats = ok(await get(`/businesses/${business._id}/queue`, users[0]));
  assert.deepEqual(
    [stats.nextSlot.start, stats.estimatedWaitMinutes, stats.lastBooked.start, stats.availableNow],
    ['17:10', 430, '17:00', true],
  );
  const next = ok(await post(`/businesses/${business._id}/queue/next`, owner));
  assert.equal(next.called.slot, '10:00');
  assert.equal(next.queue.nowServing.slotStart, '2026-10-05T04:30:00.000Z');
  assert.match(next.queue.nowServing.tokenCode, /^TKN\d{4}-[A-Z]{2}$/);
  live = ok(await get(`/tokens/${mine._id}`, users[1])).live;
  assert.equal(live.peopleAhead, 8); // seven in the line before it, plus the one being served
});

test('a cancelled slot becomes a free gap that anyone can book', async () => {
  const mine = ok(await get('/tokens/mine', users[1])).active[0];
  ok(await post(`/tokens/${mine._id}/cancel`, users[1]));
  assert.equal(statusOf(await slots(), '11:50'), 'free');
  assert.equal(ok(await bookAt(users[9], '11:50'), 201).slot, '11:50');
  assert.equal(statusOf(await slots(), '11:50'), 'taken');
});

test('past slots are listed as past and cannot be booked', async () => {
  await pinClock(iso('12:47'));
  let view = await slots();
  // 12:50 has not started, but the 12:48–12:58 queue turn overlaps it.
  assert.deepEqual(
    ['10:20', '12:30', '12:40', '12:50', '17:10'].map((t) => statusOf(view, t)),
    ['past', 'past', 'past', 'taken', 'free'],
  );
  assert.deepEqual(starts(view.next).slice(0, 2), ['17:10', '17:20']);
  await pinClock(new Date(at('12:50').getTime() + 1).toISOString());
  view = await slots();
  assert.equal(view.next[0].start, '17:10');
  assert.equal(view.remainingToday, 17);
  fails(await bookAt(users[10], '12:50'), 409, 'SLOT_UNAVAILABLE');
});

test('availability switch: off blocks online booking for today only; staff keep working; on again', async () => {
  fails(await setAvailable(users[11], false), 403, 'FORBIDDEN');
  const off = ok(await setAvailable(owner, false));
  assert.deepEqual(
    [off.isAvailable, off.availableNow, off.availableUntil, off.nextAvailableAt],
    [false, false, null, null],
  );
  fails(await book(users[10]), 409, 'NOT_AVAILABLE');
  fails(await book(users[10], { type: 'appointment', day: DAY, slotStart: '17:20' }), 409, 'NOT_AVAILABLE');
  const view = await slots();
  assert.deepEqual([view.isAvailable, view.availableNow, view.canBook], [false, false, false]);
  const card = ok(await get(`/businesses/${business._id}`, users[10]));
  assert.deepEqual([card.isAvailable, card.availableNow, card.queue.availableNow], [false, false, false]);
  // Offline patients can still be added and future days stay bookable.
  assert.equal(ok(await walkIn({ customerName: 'Late Walk-in' }), 201).slot, '17:10');
  const tomorrow = ok(await book(users[10], { type: 'appointment', day: TOMORROW }), 201);
  assert.deepEqual([tomorrow.slot, tomorrow.status], ['10:00', 'pending']);
  assert.equal((await slots(TOMORROW)).canBook, true);
  const on = ok(await setAvailable(owner, true));
  assert.deepEqual([on.isAvailable, on.availableNow, on.availableUntil], [true, true, iso('13:00')]);
  // Between sessions the business is off until the evening session starts.
  await pinClock(iso('14:00'));
  const between = await slots();
  assert.deepEqual([between.availableNow, between.nextAvailableAt, between.canBook], [false, iso('17:00'), false]);
  fails(await book(users[11]), 409, 'NOT_AVAILABLE');
  await pinClock(iso('17:05'));
  // 17:00 has started and 17:10 is the walk-in's: the doctor is free at 17:20 (15 min) + 2 min → a turn at 17:22.
  assert.equal(ok(await book(users[11]), 201).slot, '17:22');
});

test('closed days, days outside the window and an ended day', async () => {
  const sunday = await slots('2026-10-11');
  assert.equal(sunday.isClosed, true);
  assert.deepEqual(sunday.sessions, []);
  assert.deepEqual(sunday.next, []);
  fails(await walkIn({ day: '2026-10-11' }), 422, 'INVALID_DAY');
  const far = await slots('2026-10-09');
  assert.equal(far.isBookable, false);
  assert.deepEqual(far.next, []);
  assert.deepEqual(far.sessions[0].slots, []);
  // Tomorrow: the pending appointment (10:00), an offline booking and a customer in a gap share tomorrow's timeline.
  const offline = ok(await walkIn({ day: TOMORROW }), 201);
  assert.deepEqual([offline.slot, offline.status, offline.type], ['10:10', 'confirmed', 'appointment']);
  assert.equal(
    ok(await book(users[12], { type: 'appointment', day: TOMORROW, slotStart: '10:40' }), 201).slot,
    '10:40',
  );
  assert.deepEqual(starts((await slots(TOMORROW)).next), ['10:20', '10:30', '10:50', '11:00', '11:10']);
  // After the last session today's booking is closed; tomorrow stays open.
  await pinClock(iso('20:05'));
  const ended = await slots();
  assert.deepEqual(
    [ended.hasEnded, ended.isFull, ended.availableNow, ended.nextAvailableAt, ended.canBook],
    [true, false, false, iso('10:00', 6), false],
  );
  assert.deepEqual(ended.next, []);
  fails(await book(users[5]), 409, 'NOT_AVAILABLE');
  assert.equal(ok(await book(users[5], { type: 'appointment', day: TOMORROW }), 201).slot, '10:20');
});

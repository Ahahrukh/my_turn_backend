// Automatic time slots with sequential fill (businesses/slots.js). The API clock is pinned: Monday 2026-10-05, IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';
import { computeAvailability } from '../src/modules/businesses/slots.js';

const DAY = '2026-10-05';
const at = hhmm => { const [h, m] = hhmm.split(':').map(Number); return new Date(Date.UTC(2026, 9, 5, h, m) - 330 * 60000); }; // IST → instant
const sessions = [{ start: '10:00', end: '13:00' }, { start: '17:00', end: '20:00' }];
// Monday–Saturday two sessions; Sunday closed.
const hours = [0, 1, 2, 3, 4, 5, 6].map(day => (day === 0 ? { day, isClosed: true } : { day, isClosed: false, sessions }));
const businessBody = { type: 'doctor', name: 'Slot Clinic', phone: '98765 22222', address: { line1: 'Mall Road', city: 'Dehradun', state: 'Uttarakhand', postalCode: '248001', country: 'India' }, location: { type: 'Point', coordinates: [78.04, 30.33] }, hours, slotMinutes: 10 };
let ctx, owner, users, business;
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body.data; };
const fails = (res, status, code) => { assert.equal(res.status, status, JSON.stringify(res.body)); assert.equal(res.body.error.code, code); return res.body.error; };
const book = (user, body = {}) => post(`/businesses/${business._id}/tokens`, user, { idempotencyKey: randomUUID(), ...body });
const walkIn = (body = {}) => post(`/businesses/${business._id}/walk-ins`, owner, { customerName: 'Offline Patient', ...body });
const slots = (date = DAY) => get(`/businesses/${business._id}/slots?date=${date}`, users[0]).then(ok);
const starts = list => list.map(slot => slot.start);

before(async () => {
  ctx = await start();
  await pinClock(at('09:00').toISOString());
  owner = await otpLogin(ctx, '9811100000', 'Dr Slot');
  users = [];
  for (let i = 0; i < 13; i++) users.push(await otpLogin(ctx, `96000000${String(i).padStart(2, '0')}`, `Patient ${String.fromCharCode(65 + i)}`));
}, { timeout: 240000 });
after(async () => { await pinClock(); await stop(ctx?.repl); });

test('pure rule: now rounds up to a slot boundary, gaps before the last booking stay closed, a full day is full', () => {
  const doctor = { hours, slotMinutes: 10, timezone: 'Asia/Kolkata' };
  const booked = (from, to) => ({ slotStart: at(from), slotEnd: at(to) });
  assert.equal(computeAvailability(doctor, DAY, [], at('10:40')).next[0].start, '10:40');
  assert.equal(computeAvailability(doctor, DAY, [], new Date(at('10:40').getTime() + 1000)).next[0].start, '10:50');
  // A lone booking at 11:00 hides 10:00–10:50 for good.
  const gap = computeAvailability(doctor, DAY, [booked('11:00', '11:10')], at('09:00'));
  assert.deepEqual(starts(gap.next), ['11:10', '11:20', '11:30', '11:40', '11:50']);
  assert.deepEqual([gap.lastBooked.start, gap.lastBooked.end], ['11:00', '11:10']);
  assert.equal(gap.remainingToday, 11 + 18);
  const all = [];
  for (const s of sessions) for (let m = Number(s.start.slice(0, 2)) * 60; m < Number(s.end.slice(0, 2)) * 60; m += 10) all.push(booked(`${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, `${String(Math.floor((m + 10) / 60)).padStart(2, '0')}:${String((m + 10) % 60).padStart(2, '0')}`));
  const full = computeAvailability(doctor, DAY, all, at('09:00'));
  assert.equal(full.isFull, true); assert.equal(full.remainingToday, 0); assert.deepEqual(full.next, []);
  assert.equal(computeAvailability(doctor, '2026-10-04', [], at('09:00')).isClosed, true);
});

test('slot length and sessions are validated', async () => {
  for (const slotMinutes of [4, 61, 7.5]) fails(await post('/businesses', owner, { ...businessBody, slotMinutes }), 422, 'VALIDATION_ERROR');
  const overlapping = hours.map(d => (d.isClosed ? d : { ...d, sessions: [{ start: '10:00', end: '13:00' }, { start: '12:00', end: '14:00' }] }));
  fails(await post('/businesses', owner, { ...businessBody, hours: overlapping }), 422, 'VALIDATION_ERROR');
  business = ok(await post('/businesses', owner, businessBody), 201);
  assert.equal(business.slotMinutes, 10);
  assert.equal(business.hours[1].open, '10:00'); assert.equal(business.hours[1].close, '20:00');
});

test('slots are generated from the sessions: the next five, nothing stored', async () => {
  const view = await slots();
  assert.equal(view.date, DAY); assert.equal(view.slotMinutes, 10); assert.equal(view.isClosed, false); assert.equal(view.isFull, false);
  assert.deepEqual(view.sessions.map(s => [s.start, s.end]), [['10:00', '13:00'], ['17:00', '20:00']]);
  assert.equal(view.lastBooked, null);
  assert.deepEqual(starts(view.next), ['10:00', '10:10', '10:20', '10:30', '10:40']);
  assert.deepEqual(view.next[0], { start: '10:00', end: '10:10', startAt: '2026-10-05T04:30:00.000Z', endAt: '2026-10-05T04:40:00.000Z' });
  assert.equal(view.remainingToday, 36);
  assert.equal(await ctx.models.Token.countDocuments({ business: business._id }), 0);
});

test("owner's example: offline bookings fill 10:00–11:10, then online and offline share one timeline", async () => {
  for (let i = 0; i < 7; i++) assert.equal(ok(await walkIn({ customerName: `Walk-in ${i + 1}` }), 201).slot, `${10 + Math.floor(i / 6)}:${String((i % 6) * 10).padStart(2, '0')}`);
  let view = await slots();
  assert.deepEqual([view.lastBooked.start, view.lastBooked.end], ['11:00', '11:10']);
  assert.deepEqual(starts(view.next), ['11:10', '11:20', '11:30', '11:40', '11:50']);
  // The doctor adds one more offline person: it takes 11:10 and the customer list moves to 11:20.
  const offline = ok(await walkIn({ customerName: 'Mohan', mobile: '9876500001' }), 201);
  assert.deepEqual([offline.slot, offline.isWalkIn, offline.customerPhone, offline.slotStart], ['11:10', true, '+919876500001', '2026-10-05T05:40:00.000Z']);
  view = await slots();
  assert.equal(view.next[0].start, '11:20'); assert.equal(view.lastBooked.start, '11:10');
  // A customer booking online without choosing takes the next slot on the same timeline.
  const online = ok(await book(users[0]), 201);
  assert.deepEqual([online.slot, online.slotEnd, online.tokenNumber, online.status], ['11:20', '2026-10-05T06:00:00.000Z', 9, 'waiting']);
  const list = ok(await get('/businesses?q=slot%20clinic', users[1]));
  assert.deepEqual(list.items[0].availability.lastBooked && [list.items[0].availability.lastBooked.start, list.items[0].availability.nextSlot.start], ['11:20', '11:30']);
  assert.equal(list.items[0].availability.nextSlots.length, 5); assert.equal(list.items[0].availability.remainingToday, 36 - 9);
});

test('slotStart must be one of the offered next slots', async () => {
  let error = fails(await book(users[1], { slotStart: '11:10' }), 409, 'SLOT_TAKEN');
  assert.equal(error.details.availability.next[0].start, '11:30');
  fails(await book(users[1], { slotStart: '10:30' }), 409, 'SLOT_TAKEN'); // before the last booking
  error = fails(await book(users[1], { slotStart: '11:35' }), 409, 'SLOT_UNAVAILABLE'); // off the grid
  assert.ok(error.details.availability.next.length);
  fails(await book(users[1], { slotStart: '12:50' }), 409, 'SLOT_UNAVAILABLE'); // not offered yet
  fails(await book(users[1], { slotStart: '14:00' }), 409, 'SLOT_UNAVAILABLE'); // between sessions
  fails(await walkIn({ slotStart: '11:20' }), 409, 'SLOT_TAKEN');
  assert.equal(ok(await book(users[1], { slotStart: '2026-10-05T06:00:00Z' }), 201).slot, '11:30'); // ISO form
  // The evening session offers its own next slots.
  const evening = ok(await book(users[2], { slotStart: '17:00' }), 201);
  assert.equal(evening.slot, '17:00');
  assert.deepEqual(starts((await slots()).sessions[1].next), ['17:10', '17:20', '17:30', '17:40', '17:50']);
});

test('racing bookings never share a slot', async () => {
  const same = await Promise.all([3, 4].map(i => book(users[i], { slotStart: '11:40' })));
  assert.deepEqual(same.map(r => r.status).sort(), [201, 409]);
  assert.equal(same.find(r => r.status === 409).body.error.code, 'SLOT_TAKEN');
  const loser = same.find(r => r.status === 409) === same[0] ? users[3] : users[4];
  const racing = await Promise.all([loser, users[5], users[6], users[7]].map(user => book(user)));
  const taken = racing.map(r => ok(r, 201).slot).sort();
  assert.deepEqual(taken, ['11:50', '12:00', '12:10', '12:20']);
  const held = await ctx.models.Token.find({ business: business._id, active: true }).lean();
  assert.equal(new Set(held.map(t => t.slotStart.toISOString())).size, held.length);
  // The database is the last guard: a second active token in a held slot is refused.
  await assert.rejects(ctx.models.Token.create({ business: business._id, serviceDay: DAY, tokenNumber: 999, status: 'waiting', active: true, slotStart: held[0].slotStart, slotEnd: held[0].slotEnd }), { code: 11000 });
  // Token numbers stay sequential in booking order.
  assert.deepEqual(held.map(t => t.tokenNumber).sort((a, b) => a - b), Array.from({ length: held.length }, (_, i) => i + 1));
});

test('the line and the wait follow slot times', async () => {
  const evening = await ctx.models.Token.findOne({ business: business._id, slot: '17:00' }).lean();
  const late = await ctx.models.Token.findOne({ business: business._id, slot: '12:20' }).lean();
  assert.ok(evening.tokenNumber < late.tokenNumber);
  const eveningLive = ok(await get(`/tokens/${evening._id}`, users[2])).live;
  assert.equal(eveningLive.estimatedWaitMinutes, 8 * 60); assert.equal(eveningLive.slotStart, '2026-10-05T11:30:00.000Z');
  const onlineLive = ok(await get(`/tokens/${ok(await get('/tokens/mine', users[0])).active[0]._id}`, users[0])).live;
  assert.equal(onlineLive.estimatedWaitMinutes, 140); assert.equal(onlineLive.peopleAhead, 8);
  assert.ok(eveningLive.peopleAhead > onlineLive.peopleAhead);
  const stats = ok(await get(`/businesses/${business._id}/queue`, users[0]));
  assert.equal(stats.nextSlot.start, '12:30'); assert.equal(stats.estimatedWaitMinutes, 210); assert.equal(stats.lastBooked.start, '12:20');
  const next = ok(await post(`/businesses/${business._id}/queue/next`, owner));
  assert.equal(next.called.slot, '10:00'); assert.equal(next.queue.nowServing.slotStart, '2026-10-05T04:30:00.000Z');
});

test('past slots are never offered', async () => {
  await pinClock(at('12:47').toISOString());
  let view = await slots();
  assert.deepEqual(starts(view.next).slice(0, 2), ['12:50', '17:10']);
  await pinClock(new Date(at('12:50').getTime() + 1).toISOString());
  view = await slots();
  assert.equal(view.next[0].start, '17:10'); assert.deepEqual([view.lastBooked.start, view.lastBooked.end], ['17:00', '17:10']);
  assert.equal(view.remainingToday, 17);
  fails(await book(users[8], { slotStart: '12:50' }), 409, 'SLOT_UNAVAILABLE');
});

test('cancelling the last booking moves the next slot back; a cancelled earlier slot stays closed', async () => {
  const a = ok(await book(users[8]), 201), b = ok(await book(users[9]), 201);
  assert.deepEqual([a.slot, b.slot], ['17:10', '17:20']);
  ok(await post(`/tokens/${a._id}/cancel`, users[8]));
  assert.equal((await slots()).next[0].start, '17:30');
  ok(await post(`/tokens/${b._id}/cancel`, users[9]));
  const view = await slots();
  assert.equal(view.next[0].start, '17:10'); assert.equal(view.lastBooked.start, '17:00');
});

test('closed days, days outside the window and an ended day offer nothing', async () => {
  const sunday = await slots('2026-10-11');
  assert.equal(sunday.isClosed, true); assert.deepEqual(sunday.sessions, []); assert.deepEqual(sunday.next, []);
  fails(await walkIn({ day: '2026-10-11' }), 422, 'INVALID_DAY');
  const far = await slots('2026-10-09');
  assert.equal(far.isBookable, false); assert.deepEqual(far.next, []);
  // Tomorrow: an appointment (pending) and an offline booking share tomorrow's timeline.
  const tomorrow = ok(await book(users[10], { type: 'appointment', day: '2026-10-06' }), 201);
  assert.deepEqual([tomorrow.slot, tomorrow.status], ['10:00', 'pending']);
  const offline = ok(await walkIn({ day: '2026-10-06' }), 201);
  assert.deepEqual([offline.slot, offline.status, offline.type], ['10:10', 'confirmed', 'appointment']);
  await pinClock(at('20:05').toISOString());
  const ended = await slots();
  assert.equal(ended.hasEnded, true); assert.equal(ended.isFull, false); assert.deepEqual(ended.next, []);
  const error = fails(await book(users[11]), 409, 'NO_SLOTS_LEFT');
  assert.equal(error.details.availability.remainingToday, 0);
});

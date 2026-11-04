// Far-away businesses (spec 1.1b). The straight-line travel estimate drives the first 10 km of road at 20 km/h and the
// rest at 60 km/h. A business whose queue has a turn today without travel, but none the customer can reach before it
// closes, is "too far for today": list cards get `queueEstimate.reachableToday: false` with no wait and no turn, and
// the Join page estimate and joining refuse with 409 TOO_FAR_TODAY (after the business checks, before NO_SLOTS_LEFT).
// Google (Routes API) is a mock fetch that fails unless told otherwise, so the estimate and joining fall back to the
// same straight-line travel as the cards; lists must never call it. Every clinic is open 09:00–18:00.
// Clock pinned: Monday 2026-10-05 10:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';
import { queueReach } from '../src/modules/queue/queue.logic.js';

const DAY = '2026-10-05';
const at = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, 5, h, m) - 330 * 60000);
};
const iso = (hhmm) => at(hhmm).toISOString();
const held = (from, to) => ({ slotStart: at(from), slotEnd: at(to) });
const hours = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '09:00', close: '18:00' }));
// The customer is at HOME; the clinics are due north of it (straight line, road = × 1.3):
//   Near Clinic    1.08 km →     1,400 m of road →     5 min
//   Sixty Clinic   60.0 km →    77,987 m         →    98 min (10 km at 20 km/h = 30, then 67.987 km at 60 km/h)
//   Far Clinic    1,892 km → 2,459,576 m         → 2,480 min (30 + 2,449.6 → 41 h 20 min)
const HOME = { latitude: 12.93, longitude: 77.62 };
const bodyFor = (name, phone, latitude) => ({
  type: 'doctor',
  name,
  phone,
  address: { line1: '1 Rose Street', city: 'Bengaluru', state: 'Karnataka', postalCode: '560037', country: 'India' },
  location: { type: 'Point', coordinates: [77.62, latitude] },
  hours,
});
const NO_TURNS = 'No queue turns are left today. Book an appointment for another day.';
const tooFar = (name) => `You can't reach ${name} before it closes today. Book an appointment for another day.`;
let ctx, owners, users, near, sixty, far, google;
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
const estimate = (user, business, from) =>
  get(
    `/businesses/${business._id}/queue/estimate${from ? `?latitude=${from.latitude}&longitude=${from.longitude}` : ''}`,
    user,
  );
/** The list cards' `queueEstimate` by business, from `from`. */
async function cards(user, from = HOME) {
  const list = ok(await get(`/businesses?latitude=${from.latitude}&longitude=${from.longitude}`, user));
  return (business) => list.items.find((b) => b._id === business._id).queueEstimate;
}
/** A Routes API stand-in: counts calls; `mode` 'fail' (the default: the straight-line fallback) or 'long'. */
function mockGoogle() {
  const state = { calls: 0, mode: 'fail' };
  state.fetch = async () => {
    state.calls++;
    if (state.mode === 'fail') throw new Error('network down');
    // A real long drive: 2,520 km in 38 h 30 min.
    return { ok: true, json: async () => ({ routes: [{ distanceMeters: 2520000, duration: '138600s' }] }) };
  };
  return state;
}

before(
  async () => {
    google = mockGoogle();
    ctx = await start({}, async () => {
      const { createTravel } = await import('../src/modules/travel/travel.service.js');
      return { travel: createTravel({ key: 'test-key', fetch: (...args) => google.fetch(...args), timeoutMs: 50 }) };
    });
    await pinClock(iso('10:00'));
    owners = [];
    for (let i = 0; i < 3; i++)
      owners.push(await otpLogin(ctx, `981930000${i}`, `Dr Far ${String.fromCharCode(65 + i)}`));
    users = [];
    for (let i = 0; i < 8; i++)
      users.push(
        await otpLogin(ctx, `92000000${String(i).padStart(2, '0')}`, `Patient ${String.fromCharCode(65 + i)}`),
      );
    near = ok(await post('/businesses', owners[0], bodyFor('Near Clinic', '98765 91111', 12.939682)), 201);
    sixty = ok(await post('/businesses', owners[1], bodyFor('Sixty Clinic', '98765 92222', 13.4695)), 201);
    far = ok(await post('/businesses', owners[2], bodyFor('Far Clinic', '98765 93333', 29.945)), 201);
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('pure queueReach: a turn today, too far for today, or no turns left at all', () => {
  const clinic = { timezone: 'Asia/Kolkata', hours };
  const reach = (travel, now, bookings = []) => queueReach(clinic, DAY, bookings, travel, at(now));
  // 10:00, nobody waiting, 98 min away: 0 + 98 + 2 → 11:40.
  const early = reach(98, '10:00');
  assert.deepEqual(
    [early.reachableToday, early.clinicWaitMinutes, early.travelMinutes, early.waitMinutes, early.turnStart],
    [true, 0, 98, 100, at('11:40')],
  );
  // The last minute it is reachable: at 16:10 the target 17:50 still fits a turn ending at closing; at 16:11 it does
  // not, though someone already there would get 16:13.
  assert.deepEqual(reach(98, '16:10').turnStart, at('17:50'));
  const tooFarLate = {
    reachableToday: false,
    clinicWaitMinutes: 0,
    travelMinutes: 98,
    bufferMinutes: 2,
    turnStart: null,
    turnEnd: null,
    waitMinutes: null,
  };
  assert.deepEqual(reach(98, '16:11'), tooFarLate);
  assert.deepEqual(reach(98, '16:30'), tooFarLate);
  // A busy doctor: the clinic wait is kept (free at 16:40, + 98 + 2 → 18:20, past closing).
  assert.deepEqual(reach(98, '16:00', [held('15:50', '16:40')]), { ...tooFarLate, clinicWaitMinutes: 40 });
  // 1,892 km is never reachable on the day.
  assert.equal(reach(2480, '09:00').reachableToday, false);
  // No turn left even without travel (17:51 + 2 → 17:53, and 10 minutes don't fit before 18:00) → null.
  assert.equal(reach(98, '17:51'), null);
  assert.equal(reach(0, '17:49'), null);
  assert.equal(reach(null, '17:49'), null);
  assert.deepEqual(reach(0, '17:48').turnStart, at('17:50'));
});

test('list at 10:00: the near and 60 km cards are reachable, the 1,892 km card is too far for today; no Google', async () => {
  const calls = google.calls;
  const card = await cards(users[0]);
  assert.deepEqual(card(near), {
    reachableToday: true,
    queueWaitMinutes: 0,
    travelMinutes: 5,
    bufferMinutes: 2,
    waitMinutes: 7,
    turnAt: iso('10:07'),
  });
  assert.deepEqual(card(sixty), {
    reachableToday: true,
    queueWaitMinutes: 0,
    travelMinutes: 98,
    bufferMinutes: 2,
    waitMinutes: 100,
    turnAt: iso('11:40'),
  });
  // The owner's report: no "Estimated wait 10 min" for a clinic 1,892 km away.
  assert.deepEqual(card(far), {
    reachableToday: false,
    queueWaitMinutes: 0,
    travelMinutes: 2480,
    bufferMinutes: 2,
    waitMinutes: null,
    turnAt: null,
  });
  // The profile location as the origin gives the same cards.
  await ctx.models.User.updateOne(
    { _id: users[7].user._id },
    { $set: { location: { type: 'Point', coordinates: [HOME.longitude, HOME.latitude] } } },
  );
  const fromProfile = ok(await get('/businesses', users[7])).items.find((b) => b._id === far._id);
  assert.deepEqual([fromProfile.queueEstimate.reachableToday, fromProfile.queueEstimate.travelMinutes], [false, 2480]);
  // Long trips are straight-line estimates on lists, never a Google call.
  assert.equal(google.calls, calls);
});

test('the 1,892 km clinic: the estimate and joining refuse with TOO_FAR_TODAY, by the straight line or by Google', async () => {
  const calls = google.calls;
  const error = fails(await estimate(users[1], far, HOME), 409, 'TOO_FAR_TODAY', tooFar('Far Clinic'));
  assert.equal(error.details, undefined);
  fails(await join(users[1], far, HOME), 409, 'TOO_FAR_TODAY', tooFar('Far Clinic'));
  // The Join page and joining do ask Google first (here it fails, so they use the straight line, as the card does).
  assert.equal(google.calls, calls + 2);
  assert.equal(await ctx.models.Token.countDocuments({ business: far._id }), 0);
  // Google answering with a real 38-hour drive gives the same answer.
  google.mode = 'long';
  try {
    fails(await estimate(users[2], far, HOME), 409, 'TOO_FAR_TODAY', tooFar('Far Clinic'));
    fails(await join(users[2], far, HOME), 409, 'TOO_FAR_TODAY', tooFar('Far Clinic'));
  } finally {
    google.mode = 'fail';
  }
  // From the profile location too.
  fails(await estimate(users[7], far), 409, 'TOO_FAR_TODAY', tooFar('Far Clinic'));
  // Without any location travel is 0, so the clinic itself has a turn: 0 + 0 + 2 → 10:02.
  const here = ok(await estimate(users[1], far));
  assert.deepEqual([here.locationUsed, here.slot], ['none', '10:02']);
  // The business checks come first: a paused queue is QUEUE_PAUSED (and no card estimate), not TOO_FAR_TODAY.
  ok(await post(`/businesses/${far._id}/queue/pause`, owners[2], { paused: true }));
  try {
    const paused = 'The queue is paused right now. Please try again in a little while.';
    fails(await estimate(users[1], far, HOME), 409, 'QUEUE_PAUSED', paused);
    fails(await join(users[1], far, HOME), 409, 'QUEUE_PAUSED', paused);
    assert.equal((await cards(users[0]))(far), null);
  } finally {
    ok(await post(`/businesses/${far._id}/queue/pause`, owners[2], { paused: false }));
  }
});

test('the 60 km clinic early in the day: reachable, 98 min of travel, a turn at 11:40 on the Join page and the token', async () => {
  const e = ok(await estimate(users[3], sixty, HOME));
  assert.deepEqual(e, {
    queueWaitMinutes: 0,
    travelMinutes: 98,
    distanceMeters: 77987,
    travelSource: 'estimate',
    bufferMinutes: 2,
    waitMinutes: 100, // 0 + 98 + 2
    turnAt: iso('11:40'),
    slot: '11:40',
    leaveBy: iso('10:00'),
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
  const token = ok(await join(users[3], sixty, HOME), 201);
  assert.deepEqual(
    [token.slot, token.slotStart, token.travelMinutes, token.distanceMeters, token.travelSource, token.leaveBy],
    ['11:40', iso('11:40'), 98, 77987, 'estimate', iso('10:00')],
  );
  assert.deepEqual(token.queueEstimate, { queueWaitMinutes: 0, travelMinutes: 98, bufferMinutes: 2, waitMinutes: 100 });
});

test('the 60 km clinic late in the day: too far for today on the card, the estimate and joining', async () => {
  await pinClock(iso('16:30'));
  try {
    const calls = google.calls;
    const card = await cards(users[4]);
    assert.deepEqual(card(sixty), {
      reachableToday: false,
      queueWaitMinutes: 0,
      travelMinutes: 98,
      bufferMinutes: 2,
      waitMinutes: null,
      turnAt: null,
    });
    assert.deepEqual(card(near), {
      reachableToday: true,
      queueWaitMinutes: 0,
      travelMinutes: 5,
      bufferMinutes: 2,
      waitMinutes: 7,
      turnAt: iso('16:37'),
    });
    assert.equal(google.calls, calls);
    fails(await estimate(users[4], sixty, HOME), 409, 'TOO_FAR_TODAY', tooFar('Sixty Clinic'));
    fails(await join(users[4], sixty, HOME), 409, 'TOO_FAR_TODAY', tooFar('Sixty Clinic'));
    // Someone already there (no location) still gets a turn: 0 + 0 + 2 → 16:32.
    assert.equal(ok(await estimate(users[4], sixty)).slot, '16:32');
    // The near clinic is still joinable from the same place.
    assert.equal(ok(await join(users[4], near, HOME), 201).slot, '16:37');
  } finally {
    await pinClock(iso('10:00'));
  }
});

test('no turn left even without travel stays NO_SLOTS_LEFT with a null card, not TOO_FAR_TODAY', async () => {
  // 17:51: 17:53 + 10 minutes is past 18:00, so nobody gets a turn today, near or far.
  await pinClock(iso('17:51'));
  try {
    const card = await cards(users[5]);
    assert.deepEqual([card(near), card(sixty), card(far)], [null, null, null]);
    const error = fails(await estimate(users[5], far, HOME), 409, 'NO_SLOTS_LEFT', NO_TURNS);
    assert.ok(error.details.availability);
    fails(await join(users[5], far, HOME), 409, 'NO_SLOTS_LEFT', NO_TURNS);
    fails(await estimate(users[5], sixty, HOME), 409, 'NO_SLOTS_LEFT', NO_TURNS);
  } finally {
    await pinClock(iso('10:00'));
  }
});

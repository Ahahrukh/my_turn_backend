// Booking details: TKN###MT token codes, travel time (Google Routes API with a cache, or the estimate), leave-by
// and the recommendation per business type. Google is a mock fetch. Clock pinned: Monday 2026-10-05 12:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';
import { businessInitials, tokenCodeOf, tokenCodeFor, TOKEN_CODE_PATTERN } from '../src/modules/queue/queue.logic.js';
// travel.service reads src/config/env.js, so it is imported only after start() has set the test environment.
let createTravel, estimateMinutes, estimateTravel, haversineMeters;

const NOON = '2026-10-05T06:30:00.000Z';
const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
// The salon is at (lat 12.9300, lng 77.6200); customers come from about 2 km away.
const salonBody = {
  type: 'salon',
  name: 'Glow Test Salon',
  phone: '98765 33333',
  address: { line1: '1 Rose Street', city: 'Bengaluru', state: 'Karnataka', postalCode: '560037', country: 'India' },
  location: { type: 'Point', coordinates: [77.62, 12.93] },
  hours: allDay,
};
const HOME = { latitude: 12.948, longitude: 77.625 },
  OFFICE = { latitude: 12.91, longitude: 77.6 };
let ctx, owner, customers, salon, google;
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
  post(`/businesses/${salon._id}/tokens`, user, { idempotencyKey: randomUUID(), ...body });
/** A Routes API (computeRoutes) stand-in: records calls; `mode` = 'ok' | 'fail' | 'hang' | 'zero'. */
function mockGoogle() {
  const state = { calls: [], mode: 'ok' };
  state.fetch = async (url, { signal, headers, body } = {}) => {
    state.calls.push(String(url));
    state.last = { headers, body: body && JSON.parse(body) };
    if (state.mode === 'fail') throw new Error('network down');
    if (state.mode === 'hang')
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    // Routes API: no route → `{}`; otherwise duration is a "690s" string that already includes live traffic.
    return {
      ok: true,
      json: async () => (state.mode === 'zero' ? {} : { routes: [{ distanceMeters: 2400, duration: '690s' }] }),
    };
  };
  return state;
}

before(
  async () => {
    google = mockGoogle();
    ctx = await start({}, async () => {
      ({ createTravel, estimateMinutes, estimateTravel, haversineMeters } =
        await import('../src/modules/travel/travel.service.js'));
      return {
        travel: createTravel({ key: 'test-server-key', fetch: (...args) => google.fetch(...args), timeoutMs: 50 }),
      };
    });
    await pinClock(NOON);
    owner = await otpLogin(ctx, '9812300000', 'Salon Owner');
    customers = [];
    for (let i = 0; i < 6; i++)
      customers.push(await otpLogin(ctx, `95000000${i}0`, `Guest ${String.fromCharCode(65 + i)}`));
    salon = ok(await post('/businesses', owner, salonBody), 201);
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('token codes: TKN + the day serial (4 digits) + the business name initials, in booking order', () => {
  assert.equal(tokenCodeOf(7, 'RC'), 'TKN0007-RC');
  assert.equal(tokenCodeOf(12345, 'RC'), 'TKN12345-RC');
  assert.equal(businessInitials('Rawat Care Clinic'), 'RA');
  assert.equal(businessInitials('zeta diagnostics'), 'ZE');
  assert.equal(businessInitials('9 Labs'), 'LA');
  assert.equal(businessInitials('X'), 'XM');
  assert.equal(tokenCodeFor({ name: 'City Diagnostics' }, 1), 'TKN0001-CI');
  assert.match(tokenCodeOf(1, 'CI'), TOKEN_CODE_PATTERN);
  assert.match('TKN910MT', TOKEN_CODE_PATTERN); // older codes still search
  assert.doesNotMatch('TKN12MT', TOKEN_CODE_PATTERN);
});

test('travel estimate: straight line × 1.3, the first 10 km at 20 km/h and the rest at 60 km/h; Google is used with a key, cached per place, and falls back', async () => {
  const meters = haversineMeters(HOME, { latitude: 12.93, longitude: 77.62 });
  assert.ok(meters > 1900 && meters < 2100, String(meters));
  const estimate = estimateTravel(HOME, { latitude: 12.93, longitude: 77.62 });
  assert.equal(estimate.distanceMeters, Math.round(meters * 1.3));
  assert.equal(estimate.travelMinutes, Math.ceil((estimate.distanceMeters * 60) / 20000)); // under 10 km: 20 km/h
  assert.equal(estimate.travelSource, 'estimate');
  // Road metres → minutes: at least 1; 20 km/h up to 10 km (30 min), then 60 km/h; rounded up.
  assert.deepEqual(
    [0, 1, 500, 1400, 10000, 10001, 16000, 78000, 2460000].map(estimateMinutes),
    [1, 1, 2, 5, 30, 31, 36, 98, 2480], // 2,460 km = 30 + 2,450 min ≈ 41 h (spec 1.1b)
  );
  // 60 km and 1,892 km in a straight line: 77,987 m of road → 98 min; 2,459,576 m → 2,480 min (41 h 20 min).
  assert.deepEqual(estimateTravel({ latitude: 12.93, longitude: 77.62 }, { latitude: 13.4695, longitude: 77.62 }), {
    distanceMeters: 77987,
    travelMinutes: 98,
    travelSource: 'estimate',
  });
  assert.deepEqual(estimateTravel({ latitude: 12.93, longitude: 77.62 }, { latitude: 29.945, longitude: 77.62 }), {
    distanceMeters: 2459576,
    travelMinutes: 2480,
    travelSource: 'estimate',
  });
  const business = { _id: 'b1', location: { type: 'Point', coordinates: [77.62, 12.93] } };
  assert.equal((await createTravel({ key: '' }).travelFor(HOME, business)).travelSource, 'estimate');
  assert.equal(await createTravel({ key: '' }).travelFor(null, business), null);
  const mock = mockGoogle(),
    travel = createTravel({ key: 'k', fetch: mock.fetch, timeoutMs: 30 });
  const first = await travel.travelFor(HOME, business);
  assert.deepEqual([first.distanceMeters, first.travelMinutes, first.travelSource], [2400, 12, 'google']);
  assert.equal(mock.calls[0], 'https://routes.googleapis.com/directions/v2:computeRoutes');
  assert.equal(mock.last.headers['X-Goog-Api-Key'], 'k');
  assert.equal(mock.last.headers['X-Goog-FieldMask'], 'routes.duration,routes.distanceMeters');
  assert.deepEqual([mock.last.body.travelMode, mock.last.body.routingPreference], ['DRIVE', 'TRAFFIC_AWARE']);
  assert.deepEqual(
    [mock.last.body.origin.location.latLng, mock.last.body.destination.location.latLng],
    [HOME, { latitude: 12.93, longitude: 77.62 }],
  );
  // About 50 m away rounds to the same place: answered from the cache.
  await travel.travelFor({ latitude: 12.9482, longitude: 77.6251 }, business);
  assert.equal(mock.calls.length, 1);
  for (const mode of ['fail', 'hang', 'zero']) {
    mock.mode = mode;
    const result = await travel.travelFor(OFFICE, { ...business, _id: `b-${mode}` });
    assert.equal(result.travelSource, 'estimate', mode);
  }
});

test('booking stores the token code, travel from the sent location, leave-by and the recommendation', async () => {
  const token = ok(await book(customers[0], HOME), 201);
  assert.match(token.tokenCode, TOKEN_CODE_PATTERN);
  assert.deepEqual(
    [token.distanceMeters, token.travelMinutes, token.travelSource, token.travelComputedAt],
    [2400, 12, 'google', NOON],
  );
  // An exact turn from the server: the doctor is free now (0) + 12 min travel + 2 min buffer → 12:14.
  assert.equal(token.slot, '12:14');
  assert.deepEqual(token.queueEstimate, { queueWaitMinutes: 0, travelMinutes: 12, bufferMinutes: 2, waitMinutes: 14 });
  assert.equal(token.leaveBy, new Date(Date.parse(token.slotStart) - 14 * 60000).toISOString()); // 12 min travel + 2 min buffer
  assert.equal(token.recommendation, "Please reach 10 minutes before your slot so you don't lose your turn.");
  assert.equal(google.calls.length, 1);
  assert.ok(
    await ctx.models.Notification.exists({ user: customers[0].user._id, message: { $regex: token.tokenCode } }),
  );
  // Half-sent coordinates are refused.
  fails(await book(customers[1], { latitude: 12.9 }), 422, 'VALIDATION_ERROR');
});

test('the profile location is the fallback origin; without any location travel is unknown', async () => {
  await ctx.models.User.updateOne(
    { _id: customers[1].user._id },
    { $set: { location: { type: 'Point', coordinates: [OFFICE.longitude, OFFICE.latitude] } } },
  );
  google.mode = 'fail';
  const fromProfile = ok(await book(customers[1]), 201);
  assert.equal(fromProfile.travelSource, 'estimate');
  assert.ok(fromProfile.distanceMeters > 3000);
  google.mode = 'ok';
  const unknown = ok(await book(customers[2]), 201);
  assert.deepEqual(
    [unknown.distanceMeters, unknown.travelMinutes, unknown.travelSource, unknown.leaveBy],
    [null, null, null, null],
  );
  assert.match(unknown.tokenCode, TOKEN_CODE_PATTERN);
});

test('GET /tokens/:id and /tokens/mine refresh travel with lat/lng, at most once a minute, using the cache', async () => {
  const mine = ok(await get('/tokens/mine', customers[0])).active[0];
  const calls = google.calls.length;
  // Within a minute of the booking: nothing is recomputed.
  let detail = ok(await get(`/tokens/${mine._id}?lat=${OFFICE.latitude}&lng=${OFFICE.longitude}`, customers[0]));
  assert.equal(detail.travelComputedAt, NOON);
  assert.equal(google.calls.length, calls);
  await pinClock('2026-10-05T06:32:00.000Z');
  // Same place as the booking two minutes later: refreshed from the cache, no new Google call.
  detail = ok(await get(`/tokens/${mine._id}?latitude=${HOME.latitude}&longitude=${HOME.longitude}`, customers[0]));
  assert.equal(detail.travelComputedAt, '2026-10-05T06:32:00.000Z');
  assert.equal(google.calls.length, calls);
  // A new place: one Google call; the stored values follow.
  await pinClock('2026-10-05T06:34:00.000Z');
  const list = ok(await get(`/tokens/mine?latitude=${OFFICE.latitude}&longitude=${OFFICE.longitude}`, customers[0]));
  assert.equal(google.calls.length, calls + 1);
  assert.equal(list.active[0].travelComputedAt, '2026-10-05T06:34:00.000Z');
  assert.equal(
    (await ctx.models.Token.findById(mine._id).lean()).travelComputedAt.toISOString(),
    '2026-10-05T06:34:00.000Z',
  );
  fails(await get(`/tokens/${mine._id}?lat=12.9`, customers[0]), 422, 'VALIDATION_ERROR');
  // The business's view never triggers a refresh for the customer.
  ok(await get(`/tokens/${mine._id}?lat=${HOME.latitude}&lng=${HOME.longitude}`, owner));
  assert.equal(google.calls.length, calls + 1);
});

test('walk-ins get a code too; codes follow the day serial, so they are unique per business per day', async () => {
  const walkIn = ok(await post(`/businesses/${salon._id}/walk-ins`, owner, { customerName: 'Offline Guest' }), 201);
  assert.match(walkIn.tokenCode, TOKEN_CODE_PATTERN);
  assert.equal(walkIn.tokenCode, tokenCodeFor(salon, walkIn.tokenNumber));
  assert.equal(walkIn.recommendation, "Please reach 10 minutes before your slot so you don't lose your turn.");
  const today = await ctx.models.Token.find({ business: salon._id, serviceDay: '2026-10-05' })
    .sort({ tokenNumber: 1 })
    .lean();
  assert.equal(new Set(today.map((t) => t.tokenCode)).size, today.length);
  // in booking order: the first token of the day is TKN0001-<initials>, the n-th is TKN000n
  assert.deepEqual(
    today.map((t) => t.tokenCode),
    today.map((t) => tokenCodeFor(salon, t.tokenNumber)),
  );
  assert.equal(today[0].tokenCode, tokenCodeFor(salon, 1));
  // Rescheduling to another day gives that day's next serial, and the code follows it.
  const appointment = ok(await book(customers[4], { type: 'appointment', day: '2026-10-07' }), 201);
  assert.equal(appointment.tokenCode, tokenCodeFor(salon, 1)); // first booking of that day
  ok(await post(`/tokens/${appointment._id}/confirm`, owner));
  const moved = ok(await post(`/tokens/${appointment._id}/reschedule`, owner, { day: '2026-10-05', slot: '15:00' }));
  assert.equal(moved.tokenCode, tokenCodeFor(salon, moved.tokenNumber));
  assert.equal(moved.tokenNumber, today.length + 1);
});

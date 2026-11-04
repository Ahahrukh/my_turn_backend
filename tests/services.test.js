// Services with a duration and a price (Provider.services): the owner manages them, customers pick one or more when
// booking, and the token holds their summed duration instead of one 10-minute slot (queue turns, appointments and
// walk-ins alike). Clock pinned to Monday 2026-10-05 09:00 IST; the salon is open all day.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const salonBody = {
  type: 'salon',
  name: 'Kamran Salon',
  phone: '98765 71111',
  address: { line1: '5 Mall Road', city: 'Dehradun', state: 'Uttarakhand', postalCode: '248001', country: 'India' },
  location: { type: 'Point', coordinates: [78.03, 30.32] },
  hours: allDay,
};
let ctx, owner, stranger, customers, salon, haircut, facial, colour;
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
const patch = (path, user, body = {}) => request(ctx.app).patch(`${api}${path}`).set(auth(user)).send(body);
const del = (path, user) => request(ctx.app).delete(`${api}${path}`).set(auth(user));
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
  post(`/businesses/${salon._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID(), ...body });
const minutesHeld = (t) => (new Date(t.slotEnd) - new Date(t.slotStart)) / 60000;
/** "HH:MM" IST of an instant. */
const ist = (iso) =>
  new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

before(
  async () => {
    ctx = await start();
    await pinClock('2026-10-05T03:30:00Z');
    owner = await otpLogin(ctx, '9861111111', 'Kamran');
    stranger = await otpLogin(ctx, '9862222222', 'Someone Else');
    customers = [];
    for (let i = 0; i < 5; i++)
      customers.push(await otpLogin(ctx, `98630000${i}0`, `Guest ${String.fromCharCode(65 + i)}`));
    salon = ok(await post('/businesses', owner, salonBody), 201);
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('the owner adds, edits and removes services; customers see them on the business', async () => {
  const path = `/businesses/${salon._id}/services`;
  fails(await post(path, stranger, { name: 'Haircut', durationMinutes: 15, pricePaise: 10000 }), 403, 'OWNER_REQUIRED');
  fails(await post(path, owner, { name: 'Haircut', durationMinutes: 2, pricePaise: 10000 }), 422, 'VALIDATION_ERROR');
  fails(await post(path, owner, { name: 'Haircut', durationMinutes: 15, pricePaise: -1 }), 422, 'VALIDATION_ERROR');
  let view = ok(await post(path, owner, { name: 'Haircut', durationMinutes: 15, pricePaise: 10000 }), 201);
  assert.equal(view.services.length, 1);
  haircut = view.services[0];
  assert.equal(haircut.name, 'Haircut');
  view = ok(await post(path, owner, { name: 'Facial', durationMinutes: 30, pricePaise: 50000 }), 201);
  facial = view.services.find((s) => s.name === 'Facial');
  view = ok(await post(path, owner, { name: 'Hair colour', durationMinutes: 45, pricePaise: 40000 }), 201);
  colour = view.services.find((s) => s.name === 'Hair colour');
  assert.deepEqual(
    view.services.map((s) => s.sortOrder),
    [1, 2, 3],
  );
  // edit a field, keep the others
  view = ok(await patch(`${path}/${haircut._id}`, owner, { pricePaise: 12000 }));
  const edited = view.services.find((s) => s._id === haircut._id);
  assert.equal(edited.pricePaise, 12000);
  assert.equal(edited.durationMinutes, 15);
  fails(await patch(`${path}/${haircut._id}`, owner, {}), 422, 'VALIDATION_ERROR');
  fails(
    await patch(`${path}/${randomUUID().replaceAll('-', '').slice(0, 24)}`, owner, { name: 'X' }),
    404,
    'NOT_FOUND',
  );
  // add one just to delete it
  view = ok(await post(path, owner, { name: 'Shaving', durationMinutes: 15, pricePaise: 6000 }), 201);
  const shaving = view.services.find((s) => s.name === 'Shaving');
  view = ok(await del(`${path}/${shaving._id}`, owner));
  assert.ok(!view.services.some((s) => s._id === shaving._id));
  // the public business carries the list
  const seen = ok(await get(`/businesses/${salon._id}`, customers[0]));
  assert.deepEqual(
    seen.services.map((s) => [s.name, s.durationMinutes, s.pricePaise]),
    [
      ['Haircut', 15, 12000],
      ['Facial', 30, 50000],
      ['Hair colour', 45, 40000],
    ],
  );
});

test('a queue token with services holds their summed duration and the next joiner comes after it', async () => {
  fails(
    await book(customers[0], { services: [randomUUID().replaceAll('-', '').slice(0, 24)] }),
    422,
    'INVALID_SERVICE',
  );
  fails(await book(customers[0], { services: [haircut._id, haircut._id] }), 422, 'VALIDATION_ERROR');
  // the estimate for the same services shows the same length
  const estimate = ok(
    await get(`/businesses/${salon._id}/queue/estimate?services=${haircut._id},${facial._id}`, customers[0]),
  );
  assert.equal(estimate.holdMinutes, 45);
  assert.equal(estimate.totalPricePaise, 62000);
  assert.deepEqual(
    estimate.services.map((s) => s.name),
    ['Haircut', 'Facial'],
  );
  const first = ok(await book(customers[0], { services: [haircut._id, facial._id] }), 201);
  assert.equal(minutesHeld(first), 45);
  assert.equal(first.totalDurationMinutes, 45);
  assert.equal(first.totalPricePaise, 62000);
  assert.equal(ist(first.slotStart), '09:02'); // nobody waiting, no travel: now + 2 min
  assert.deepEqual(
    first.services.map((s) => [s.name, s.durationMinutes, s.pricePaise]),
    [
      ['Haircut', 15, 12000],
      ['Facial', 30, 50000],
    ],
  );
  // same key, same services → the same token; different services → mismatch
  const key = randomUUID();
  const a = ok(await book(customers[1], { idempotencyKey: key, services: [haircut._id] }), 201);
  const again = ok(await book(customers[1], { idempotencyKey: key, services: [haircut._id] }), 201);
  assert.equal(again._id, a._id);
  fails(await book(customers[1], { idempotencyKey: key, services: [facial._id] }), 409, 'IDEMPOTENCY_MISMATCH');
  // the second joiner's turn starts after the 45-minute booking plus the buffer (09:02 + 45 + 2 = 09:49)
  assert.equal(minutesHeld(a), 15);
  assert.equal(ist(a.slotStart), '09:49');
  // without services a token still holds 10 minutes
  const plain = ok(await book(customers[2]), 201);
  assert.equal(minutesHeld(plain), 10);
  assert.equal(plain.services, undefined);
  assert.equal(ist(plain.slotStart), '10:06'); // 09:49 + 15 + 2
  // the business list shows the services on each token
  const list = ok(await get(`/businesses/${salon._id}/tokens`, owner));
  const mine = list.items.find((t) => t._id === first._id);
  assert.equal(mine.totalDurationMinutes, 45);
});

test('appointments and walk-ins with services take as many grid slots as they need', async () => {
  // tomorrow is empty: a 45-minute appointment at 10:00 covers 10:00, 10:10, 10:20, 10:30 and half of 10:40
  const day = '2026-10-06';
  const slots = ok(await get(`/businesses/${salon._id}/slots?date=${day}&services=${colour._id}`, customers[3]));
  assert.equal(slots.holdMinutes, 45);
  const appointment = ok(
    await book(customers[3], { type: 'appointment', day, slotStart: '10:00', services: [colour._id] }),
    201,
  );
  assert.equal(minutesHeld(appointment), 45);
  assert.equal(appointment.status, 'pending');
  const after = ok(await get(`/businesses/${salon._id}/slots?date=${day}`, customers[3]));
  const status = (hhmm) => after.sessions[0].slots.find((s) => s.start === hhmm).status;
  assert.deepEqual(['09:50', '10:00', '10:10', '10:20', '10:30', '10:40', '10:50'].map(status), [
    'free',
    'taken',
    'taken',
    'taken',
    'taken',
    'taken',
    'free',
  ]);
  // a 30-minute booking at 09:40 would run into 10:00: it is refused, and the slot list for 30 minutes says so
  const forFacial = ok(await get(`/businesses/${salon._id}/slots?date=${day}&minutes=30`, customers[4]));
  const fit = (hhmm) => forFacial.sessions[0].slots.find((s) => s.start === hhmm).status;
  assert.deepEqual(['09:20', '09:30', '09:40', '09:50'].map(fit), ['free', 'free', 'taken', 'taken']);
  const refused = fails(
    await book(customers[4], { type: 'appointment', day, slotStart: '09:40', services: [facial._id] }),
    409,
    'SLOT_TAKEN',
  );
  assert.equal(refused.details.availability.sessions[0].slots.find((s) => s.start === '09:40').status, 'taken');
  // "take the next slot" skips to where it fits
  const next = ok(await book(customers[4], { type: 'appointment', day, services: [facial._id] }), 201);
  assert.equal(minutesHeld(next), 30);
  // a walk-in with services, added by the owner
  const walkIn = ok(
    await post(`/businesses/${salon._id}/walk-ins`, owner, {
      customerName: 'Walk-in Raj',
      day,
      slotStart: '10:50',
      services: [haircut._id, facial._id],
    }),
    201,
  );
  assert.equal(minutesHeld(walkIn), 45);
  assert.equal(walkIn.totalPricePaise, 62000);
  // a booking that would run past closing is unavailable: the last session ends 23:59
  fails(
    await book(customers[0], { type: 'appointment', day, slotStart: '23:30', services: [colour._id] }),
    409,
    'SLOT_TAKEN',
  );
});

test('giving a turn between tokens of different lengths keeps each length, or refuses when it would overlap', async () => {
  // today's line: 09:02 Guest A (45 min), 09:49 Guest B (15 min), 10:06 Guest C (10 min)
  const tokens = ok(await get(`/businesses/${salon._id}/tokens?day=2026-10-05`, owner)).items;
  const byName = (name) => tokens.find((t) => t.customerName === name);
  const long = byName('Guest A'),
    second = byName('Guest B'),
    third = byName('Guest C');
  // Guest A's turn to Guest B: Guest A would hold 09:49–10:34 and overlap Guest C at 10:06
  fails(await post(`/tokens/${long._id}/give-turn`, owner, { toTokenId: second._id }), 409, 'SWAP_NOT_POSSIBLE');
  // Guest A's turn to Guest C: Guest C takes 09:02–09:12, Guest A takes 10:06–10:51 (nothing after it)
  const swapped = ok(await post(`/tokens/${long._id}/give-turn`, owner, { toTokenId: third._id }));
  assert.equal(ist(swapped.called.slotStart), '09:02');
  assert.equal(minutesHeld(swapped.called), 10);
  assert.equal(ist(swapped.given.slotStart), '10:06');
  assert.equal(minutesHeld(swapped.given), 45);
  assert.equal(swapped.given.totalDurationMinutes, 45);
});

test('a customer saves their location on the profile', async () => {
  const user = ok(await patch('/users/me', customers[0], { location: { type: 'Point', coordinates: [78.04, 30.33] } }));
  assert.deepEqual(user.location.coordinates, [78.04, 30.33]);
  fails(await patch('/users/me', customers[0], { location: { coordinates: [200, 0] } }), 422, 'VALIDATION_ERROR');
});

test("a new business gets its type's standard menu once, and only the names it does not list yet", async () => {
  const barber = await otpLogin(ctx, '9864444444', 'Barber Bhai');
  const shop = ok(
    await post('/businesses', barber, { ...salonBody, type: 'barber', name: 'Bhai Salon', phone: '98765 72222' }),
    201,
  );
  assert.equal(shop.services, undefined);
  // the catalog carries the menu the wizard adds
  const catalog = ok(await get('/providers/catalog', barber));
  const menu = catalog.types.find((t) => t.key === 'barber').defaultServices;
  assert.ok(menu.length >= 5);
  assert.deepEqual(menu[0], { name: 'Hair Cut', durationMinutes: 15, pricePaise: 10000, isFollowUp: false });
  // the owner adds one by hand first; the defaults skip that name (case-insensitive)
  ok(
    await post(`/businesses/${shop._id}/services`, barber, {
      name: 'hair cut',
      durationMinutes: 20,
      pricePaise: 15000,
    }),
    201,
  );
  const filled = ok(await post(`/businesses/${shop._id}/services/defaults`, barber));
  assert.equal(filled.addedServices, menu.length - 1);
  assert.equal(filled.services.length, menu.length);
  assert.equal(filled.services[0].pricePaise, 15000); // the hand-made one is kept as is
  assert.ok(filled.services.some((s) => s.name === 'Beard Trim' && s.pricePaise === 5000));
  // nothing is added twice
  const again = ok(await post(`/businesses/${shop._id}/services/defaults`, barber));
  assert.equal(again.addedServices, 0);
  assert.equal(again.services.length, menu.length);
  fails(await post(`/businesses/${shop._id}/services/defaults`, stranger), 403, 'OWNER_REQUIRED');
});

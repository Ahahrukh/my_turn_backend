// Several barbers (or doctors) under one business, one line each (spec 2026-11-02): "any available" places two
// customers with two barbers at the same time, a named barber keeps their own line, Call Next is per barber, turns
// never swap across lines, favourites are starred, and appointments on "any" go to whoever has the slot free.
// Clock pinned to Monday 2026-10-05 09:00 IST; the salon is open all day.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const salonBody = {
  type: 'barber',
  name: 'Two Chairs',
  phone: '98765 81111',
  address: { line1: '7 Mall Road', city: 'Dehradun', state: 'Uttarakhand', postalCode: '248001', country: 'India' },
  location: { type: 'Point', coordinates: [78.03, 30.32] },
  hours: allDay,
};
let ctx, owner, stranger, customers, salon, kamran, arif;
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
const patch = (path, user, body = {}) => request(ctx.app).patch(`${api}${path}`).set(auth(user)).send(body);
const put = (path, user, body = {}) => request(ctx.app).put(`${api}${path}`).set(auth(user)).send(body);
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
const join = (user, body = {}) =>
  post(`/businesses/${salon._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID(), ...body });
const ist = (iso) =>
  new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });
const byName = (list, name) => list.find((p) => p.name === name);

before(
  async () => {
    ctx = await start({ TURN_ALERT_AHEAD: '3' });
    await pinClock('2026-10-05T03:30:00Z');
    owner = await otpLogin(ctx, '9881111111', 'Owner Bhai');
    stranger = await otpLogin(ctx, '9882222222', 'Someone Else');
    customers = [];
    for (let i = 0; i < 6; i++)
      customers.push(await otpLogin(ctx, `98830000${i}0`, `Guest ${String.fromCharCode(65 + i)}`));
    salon = ok(await post('/businesses', owner, salonBody), 201);
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('the owner adds the team; customers see each person with their waiting count', async () => {
  const path = `/businesses/${salon._id}/professionals`;
  fails(await post(path, stranger, { name: 'Kamran' }), 403, 'OWNER_REQUIRED');
  fails(await post(path, owner, {}), 422, 'VALIDATION_ERROR');
  let view = ok(await post(path, owner, { name: 'Kamran', role: 'Senior barber' }), 201);
  kamran = byName(view.professionals, 'Kamran');
  view = ok(await post(path, owner, { name: 'Arif' }), 201);
  arif = byName(view.professionals, 'Arif');
  assert.deepEqual(
    view.professionals.map((p) => [p.name, p.role, p.sortOrder, p.isAvailable]),
    [
      ['Kamran', 'Senior barber', 1, true],
      ['Arif', null, 2, true],
    ],
  );
  view = ok(await patch(`${path}/${arif._id}`, owner, { role: 'Barber' }));
  assert.equal(byName(view.professionals, 'Arif').role, 'Barber');
  fails(await patch(`${path}/${arif._id}`, owner, {}), 422, 'VALIDATION_ERROR');
  const seen = ok(await get(`/businesses/${salon._id}`, customers[0]));
  assert.deepEqual(
    seen.professionals.map((p) => [p.name, p.waitingCount, p.currentToken]),
    [
      ['Kamran', 0, null],
      ['Arif', 0, null],
    ],
  );
  assert.equal(seen.queue.professionals.length, 2);
  assert.equal(seen.queue.professionals[0].estimatedWaitMinutes, 0);
});

test('"any available" sends two customers to two barbers at the same time; a named barber keeps their own line', async () => {
  // the estimate for "any" names whoever is soonest
  const first = ok(await get(`/businesses/${salon._id}/queue/estimate`, customers[0]));
  assert.equal(first.professional.name, 'Kamran');
  assert.equal(first.professionals, 2);
  const a = ok(await join(customers[0]), 201);
  const b = ok(await join(customers[1]), 201);
  assert.equal(a.professionalName, 'Kamran');
  assert.equal(b.professionalName, 'Arif');
  assert.equal(String(a.professional), String(kamran._id));
  assert.equal(ist(a.slotStart), '09:02'); // both at 09:02: two chairs, two customers
  assert.equal(ist(b.slotStart), '09:02');
  assert.deepEqual([a.tokenNumber, b.tokenNumber], [1, 2]); // numbers stay sequential per business
  // the third goes to whoever is free first (both at 09:14 → fewer bookings tie → Kamran, listed first)
  const c = ok(await join(customers[2]), 201);
  assert.equal(c.professionalName, 'Kamran');
  assert.equal(ist(c.slotStart), '09:14');
  // a named barber: Arif's line only (the estimate first, then the token agree)
  const forArif = ok(await get(`/businesses/${salon._id}/queue/estimate?professional=${arif._id}`, customers[3]));
  assert.equal(forArif.professional.name, 'Arif');
  assert.equal(forArif.slot, '09:14');
  assert.equal(forArif.peopleAhead, 1);
  const d = ok(await join(customers[3], { professional: arif._id }), 201);
  assert.equal(d.professionalName, 'Arif');
  assert.equal(ist(d.slotStart), '09:14');
  fails(
    await join(customers[4], { professional: randomUUID().replaceAll('-', '').slice(0, 24) }),
    422,
    'INVALID_PROFESSIONAL',
  );
  // each line's position: D is first with Arif, B is "being served" only once called
  assert.equal(d.live.peopleAhead, 1);
  const stats = ok(await get(`/businesses/${salon._id}/queue`, owner));
  assert.deepEqual(
    stats.professionals.map((p) => [p.name, p.waitingCount]),
    [
      ['Kamran', 2],
      ['Arif', 2],
    ],
  );
  const list = ok(await get(`/businesses/${salon._id}/tokens?professional=${arif._id}`, owner));
  assert.deepEqual(
    list.items.map((t) => t.customerName),
    ['Guest B', 'Guest D'],
  );
});

test('Call Next is per barber, two customers are served at once, and turns never swap across lines', async () => {
  fails(await post(`/businesses/${salon._id}/queue/next`, owner), 422, 'PROFESSIONAL_REQUIRED');
  const k = ok(await post(`/businesses/${salon._id}/queue/next`, owner, { professionalId: kamran._id }));
  assert.equal(k.called.customerName, 'Guest A');
  const ar = ok(await post(`/businesses/${salon._id}/queue/next`, owner, { professionalId: arif._id }));
  assert.equal(ar.called.customerName, 'Guest B');
  assert.equal(ar.completed, null); // Kamran's customer is still being served
  const stats = ok(await get(`/businesses/${salon._id}/queue`, owner));
  assert.deepEqual(
    stats.professionals.map((p) => [p.name, p.nowServing?.tokenNumber, p.currentToken, p.waitingCount]),
    [
      ['Kamran', 1, 1, 1],
      ['Arif', 2, 2, 1],
    ],
  );
  // Guest D (with Arif) can't give a turn to Guest C (with Kamran)
  const tokens = ok(await get(`/businesses/${salon._id}/tokens`, owner)).items;
  const c = tokens.find((t) => t.customerName === 'Guest C'),
    d = tokens.find((t) => t.customerName === 'Guest D');
  fails(await post(`/tokens/${d._id}/give-turn`, owner, { toTokenId: c._id }), 422, 'INVALID_TOKEN');
  // Kamran's next completes only Kamran's customer
  const again = ok(await post(`/businesses/${salon._id}/queue/next`, owner, { professionalId: kamran._id }));
  assert.equal(again.completed.customerName, 'Guest A');
  assert.equal(again.called.customerName, 'Guest C');
  const b = ok(await get(`/tokens/${tokens.find((t) => t.customerName === 'Guest B')._id}`, customers[1]));
  assert.equal(b.status, 'called');
  assert.equal(b.live.currentToken, 2); // Arif's current token, not Kamran's
});

test('favourites: a barber of this business can be starred and unstarred', async () => {
  fails(
    await put('/users/me/favourites/professionals', customers[0], {
      businessId: salon._id,
      professionalId: randomUUID().replaceAll('-', '').slice(0, 24),
    }),
    422,
    'INVALID_PROFESSIONAL',
  );
  let user = ok(
    await put('/users/me/favourites/professionals', customers[0], {
      businessId: salon._id,
      professionalId: kamran._id,
    }),
  );
  assert.deepEqual(
    user.favouriteProfessionals.map((f) => [String(f.business), String(f.professional)]),
    [[String(salon._id), String(kamran._id)]],
  );
  user = ok(
    await put('/users/me/favourites/professionals', customers[0], {
      businessId: salon._id,
      professionalId: kamran._id,
    }),
  );
  assert.equal(user.favouriteProfessionals.length, 1); // once
  user = ok(await del(`/users/me/favourites/professionals/${salon._id}/${kamran._id}`, customers[0]));
  assert.deepEqual(user.favouriteProfessionals, []);
});

test('appointments on "any" go to whoever has the slot free; the slot list is the union of the lines', async () => {
  const day = '2026-10-06';
  const at = (user, body) =>
    post(`/businesses/${salon._id}/tokens`, user, {
      type: 'appointment',
      day,
      slotStart: '10:00',
      idempotencyKey: randomUUID(),
      ...body,
    });
  const first = ok(await at(customers[0]), 201);
  const second = ok(await at(customers[1]), 201);
  assert.deepEqual([first.professionalName, second.professionalName], ['Kamran', 'Arif']);
  fails(await at(customers[2]), 409, 'SLOT_TAKEN');
  fails(await at(customers[2], { professional: kamran._id }), 409, 'SLOT_TAKEN');
  const union = ok(await get(`/businesses/${salon._id}/slots?date=${day}`, customers[2]));
  const status = (list, hhmm) => list.sessions[0].slots.find((s) => s.start === hhmm).status;
  assert.deepEqual(
    ['09:50', '10:00', '10:10'].map((h) => status(union, h)),
    ['free', 'taken', 'free'],
  );
  assert.equal(union.professional, null);
  const kamranDay = ok(
    await get(`/businesses/${salon._id}/slots?date=${day}&professional=${kamran._id}`, customers[2]),
  );
  assert.equal(kamranDay.professional.name, 'Kamran');
  assert.equal(status(kamranDay, '10:00'), 'taken');
  // a walk-in on "any" with no time takes the earliest slot with whoever has it
  const walkIn = ok(await post(`/businesses/${salon._id}/walk-ins`, owner, { customerName: 'Walk-in Raju', day }), 201);
  assert.equal(walkIn.slot, '00:00');
  assert.ok(walkIn.professionalName);
});

test('a busy barber cannot be deleted but can be retired, after which "any" skips them', async () => {
  const path = `/businesses/${salon._id}/professionals`;
  fails(await del(`${path}/${arif._id}`, owner), 409, 'PROFESSIONAL_BUSY');
  ok(await patch(`${path}/${arif._id}`, owner, { isActive: false }));
  fails(
    await get(`/businesses/${salon._id}/queue/estimate?professional=${arif._id}`, customers[4]),
    422,
    'INVALID_PROFESSIONAL',
  );
  const any = ok(await get(`/businesses/${salon._id}/queue/estimate`, customers[4]));
  assert.equal(any.professional.name, 'Kamran');
  const seen = ok(await get(`/businesses/${salon._id}`, customers[4]));
  assert.deepEqual(
    seen.professionals.map((p) => p.name),
    ['Kamran'],
  );
  // switched off for the day: a named request is refused, "any" uses the others
  ok(await patch(`${path}/${kamran._id}`, owner, { isAvailable: false }));
  fails(
    await get(`/businesses/${salon._id}/queue/estimate?professional=${kamran._id}`, customers[4]),
    409,
    'PROFESSIONAL_UNAVAILABLE',
  );
  fails(await get(`/businesses/${salon._id}/queue/estimate`, customers[4]), 409, 'NO_SLOTS_LEFT');
  ok(await patch(`${path}/${kamran._id}`, owner, { isAvailable: true }));
});

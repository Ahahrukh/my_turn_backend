// Follow-ups (spec 2026-11-02): the patient can't pick the cheaper "Follow-up visit" by hand; the doctor sets "come
// back in 10 days" after a visit; the patient is reminded the day before; a booking inside the window around the due
// day is booked as the follow-up visit at its fee without picking anything; cancelling it frees the follow-up; past
// the window it is missed. Clock pinned to Monday 2026-10-05 09:00 IST; the clinic is open all day.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const clinicBody = {
  type: 'doctor',
  name: 'Sharma Heart Clinic',
  phone: '98765 91111',
  address: { line1: '9 Civil Lines', city: 'Roorkee', state: 'Uttarakhand', postalCode: '247667', country: 'India' },
  location: { type: 'Point', coordinates: [77.89, 29.86] },
  hours: allDay,
};
let ctx, doctor, patient, other, clinic, consultation, followUpVisit, sweep;
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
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
  post(`/businesses/${clinic._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID(), ...body });
const notices = (user, title) => ctx.models.Notification.find({ user: user.user._id, title }).lean();
let visit, followUp;

before(
  async () => {
    ctx = await start({ TURN_ALERT_AHEAD: '3' });
    await pinClock('2026-10-05T03:30:00Z');
    doctor = await otpLogin(ctx, '9891111111', 'Dr Sharma');
    patient = await otpLogin(ctx, '9892222222', 'Ramesh');
    other = await otpLogin(ctx, '9893333333', 'Suresh');
    clinic = ok(await post('/businesses', doctor, clinicBody), 201);
    const withMenu = ok(await post(`/businesses/${clinic._id}/services/defaults`, doctor));
    consultation = withMenu.services.find((s) => s.name === 'Consultation');
    followUpVisit = withMenu.services.find((s) => s.name === 'Follow-up visit');
    ({ sweepFollowUps: sweep } = await import('../src/modules/queue/follow-ups.service.js'));
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('the standard menu marks the follow-up visit as follow-up only, and a patient cannot pick it', async () => {
  assert.equal(consultation.isFollowUp, false);
  assert.equal(followUpVisit.isFollowUp, true);
  assert.equal(followUpVisit.pricePaise, 20000);
  fails(await book(patient, { services: [followUpVisit._id] }), 422, 'FOLLOW_UP_ONLY');
  // the first visit is a consultation at the full fee
  visit = ok(await book(patient, { services: [consultation._id] }), 201);
  assert.equal(visit.totalPricePaise, 30000);
  assert.equal(visit.isFollowUp, false);
  assert.equal(visit.followUpSet, null);
});

test('the doctor sets "come back in 10 days" on the visit; the patient is told and sees it in their follow-ups', async () => {
  // only once the patient has been seen
  fails(await post(`/tokens/${visit._id}/follow-up`, doctor, { afterDays: 10 }), 409, 'INVALID_STATE');
  fails(await post(`/tokens/${visit._id}/follow-up`, patient, { afterDays: 10 }), 403, 'FORBIDDEN');
  ok(await post(`/businesses/${clinic._id}/queue/next`, doctor));
  fails(await post(`/tokens/${visit._id}/follow-up`, doctor, {}), 422, 'VALIDATION_ERROR');
  followUp = ok(
    await post(`/tokens/${visit._id}/follow-up`, doctor, { afterDays: 10, note: 'Bring the ECG report' }),
    201,
  );
  assert.equal(followUp.dueDay, '2026-10-15');
  assert.equal(followUp.status, 'pending');
  assert.deepEqual(followUp.window, { from: '2026-10-14', to: '2026-10-18' });
  assert.equal(followUp.serviceName, 'Follow-up visit');
  assert.equal(followUp.servicePricePaise, 20000);
  assert.equal(followUp.dueNow, false);
  assert.equal((await notices(patient, 'Follow-up set')).length, 1);
  // it shows on the visit for the business and in the patient's list
  const seen = ok(await get(`/tokens/${visit._id}`, patient));
  assert.equal(seen.followUpSet.dueDay, '2026-10-15');
  const mine = ok(await get(`/users/me/follow-ups?business=${clinic._id}`, patient));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].businessDetails.name, 'Sharma Heart Clinic');
  assert.equal(ok(await get('/users/me/follow-ups', other)).length, 0);
  const forClinic = ok(await get(`/businesses/${clinic._id}/follow-ups`, doctor));
  assert.deepEqual(
    forClinic.map((f) => [f.customerName, f.dueDay]),
    [['Ramesh', '2026-10-15']],
  );
  // setting it again replaces the open one
  const again = ok(await post(`/tokens/${visit._id}/follow-up`, doctor, { dueDay: '2026-10-16' }), 201);
  assert.equal(ok(await get(`/users/me/follow-ups`, patient)).length, 1);
  assert.equal(ok(await get(`/users/me/follow-ups`, patient))[0].dueDay, '2026-10-16');
  followUp = again;
});

test('too early the booking is a normal consultation; the reminder goes out the day before', async () => {
  // the next day (6 Oct): no follow-up is due yet
  await pinClock('2026-10-06T03:30:00Z');
  const early = ok(await get(`/businesses/${clinic._id}/queue/estimate`, patient));
  assert.equal(early.followUp, null);
  // the day before the due day at 09:00: the sweeper reminds the patient once
  await pinClock('2026-10-15T03:30:00Z');
  assert.deepEqual(await sweep(), { reminded: 1, missed: 0, labReferralsExpired: 0 });
  assert.deepEqual(await sweep(), { reminded: 0, missed: 0, labReferralsExpired: 0 });
  const [reminder] = await notices(patient, 'Follow-up tomorrow');
  assert.match(reminder.message, /tomorrow, 16 Oct 2026/);
  assert.equal(ok(await get(`/users/me/follow-ups`, patient))[0].status, 'reminded');
});

test('on the due day the visit is booked as the follow-up visit at its fee, whatever the patient picked', async () => {
  await pinClock('2026-10-16T03:30:00Z');
  const estimate = ok(await get(`/businesses/${clinic._id}/queue/estimate?services=${consultation._id}`, patient));
  assert.equal(estimate.followUp.applied, true);
  assert.deepEqual(
    estimate.services.map((s) => [s.name, s.pricePaise]),
    [['Follow-up visit', 20000]],
  );
  const token = ok(await book(patient, { services: [consultation._id] }), 201);
  assert.equal(token.isFollowUp, true);
  assert.equal(token.totalPricePaise, 20000);
  assert.deepEqual(
    token.services.map((s) => s.name),
    ['Follow-up visit'],
  );
  assert.equal(ok(await get(`/users/me/follow-ups`, patient)).length, 0); // used
  // another patient the same day pays the full fee
  const plain = ok(await book(other, { services: [consultation._id] }), 201);
  assert.equal(plain.isFollowUp, false);
  assert.equal(plain.totalPricePaise, 30000);
  // cancelling the follow-up visit frees the follow-up, and booking again uses it once more
  ok(await post(`/tokens/${token._id}/cancel`, patient));
  assert.equal(ok(await get(`/users/me/follow-ups`, patient)).length, 1);
  const retry = ok(await book(patient), 201);
  assert.equal(retry.isFollowUp, true);
  assert.equal(retry.totalPricePaise, 20000);
});

test('a follow-up nobody used is missed after the window; the patient or the clinic can cancel an open one', async () => {
  // a second follow-up on the follow-up visit itself, 7 days later
  ok(await post(`/businesses/${clinic._id}/queue/next`, doctor)); // calls Suresh? the line: whoever is first
  const list = ok(await get(`/businesses/${clinic._id}/tokens`, doctor)).items;
  const ramesh = list.find((t) => t.customerName === 'Ramesh' && t.status !== 'cancelled');
  ok(await post(`/tokens/${ramesh._id}/call`, doctor));
  const next = ok(await post(`/tokens/${ramesh._id}/follow-up`, doctor, { afterDays: 7 }), 201);
  assert.equal(next.dueDay, '2026-10-23');
  // the window closes three days after the due day: 27 Oct it is missed
  await pinClock('2026-10-27T03:30:00Z');
  assert.deepEqual(await sweep(), { reminded: 1, missed: 1, labReferralsExpired: 0 });
  assert.equal(ok(await get(`/users/me/follow-ups`, patient)).length, 0);
  assert.equal(ok(await get(`/businesses/${clinic._id}/follow-ups?status=missed`, doctor)).length, 1);
  // cancel: the patient on their own, the clinic on any
  const fresh = ok(await post(`/tokens/${ramesh._id}/follow-up`, doctor, { afterDays: 30 }), 201);
  fails(await del(`/follow-ups/${fresh._id}`, other), 403, 'FORBIDDEN');
  assert.equal(ok(await del(`/follow-ups/${fresh._id}`, patient)).status, 'cancelled');
});

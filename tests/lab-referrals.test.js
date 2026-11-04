// Lab referrals (spec 2026-11-03): the doctor refers a patient to a lab on My Turn from the visit; the patient is told
// and sees that lab first ("Recommended by Dr …") in lists and on its page; booking there is booked as referred at
// once (the doctor and the lab are told); cancelling the booking reopens the referral; the patient or the doctor can
// cancel it; unbooked referrals expire after 30 days. Clock pinned to Monday 2026-10-05 09:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const place = (type, name, phone, lng = 77.89) => ({
  type,
  name,
  phone,
  address: { line1: '9 Civil Lines', city: 'Roorkee', state: 'Uttarakhand', postalCode: '247667', country: 'India' },
  location: { type: 'Point', coordinates: [lng, 29.86] },
  hours: allDay,
});
let ctx, doctor, patient, other, labOwner, otherLabOwner, clinic, labZ, labA, thyroid, visit, referral, sweep;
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
const book = (user, business, body = {}) =>
  post(`/businesses/${business._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID(), ...body });
const notices = (user, title) => ctx.models.Notification.find({ user: user.user._id, title }).lean();

before(
  async () => {
    ctx = await start();
    await pinClock('2026-10-05T03:30:00Z');
    doctor = await otpLogin(ctx, '9881111111', 'Dr Sharma');
    patient = await otpLogin(ctx, '9882222222', 'Ramesh');
    other = await otpLogin(ctx, '9883333333', 'Suresh');
    labOwner = await otpLogin(ctx, '9884444444', 'Zeta Owner');
    otherLabOwner = await otpLogin(ctx, '9885555555', 'Alpha Owner');
    clinic = ok(await post('/businesses', doctor, place('doctor', 'Sharma Heart Clinic', '98765 91111')), 201);
    labA = ok(await post('/businesses', otherLabOwner, place('lab', 'Alpha Lab', '98765 92222', 77.88)), 201);
    labZ = ok(await post('/businesses', labOwner, place('lab', 'Zeta Diagnostics', '98765 93333', 77.9)), 201);
    thyroid = ok(
      await post(`/businesses/${labZ._id}/services`, labOwner, {
        name: 'Thyroid Profile',
        durationMinutes: 10,
        pricePaise: 50000,
      }),
      201,
    ).services[0];
    ({ sweepFollowUps: sweep } = await import('../src/modules/queue/follow-ups.service.js'));
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('the doctor refers a seen patient to a lab on My Turn; the patient is told', async () => {
  visit = ok(await book(patient, clinic), 201);
  const body = { labId: labZ._id, tests: ['Thyroid Profile', 'CBC'], note: 'Fasting sample' };
  fails(await post(`/tokens/${visit._id}/refer-lab`, doctor, body), 409, 'INVALID_STATE'); // not seen yet
  ok(await post(`/businesses/${clinic._id}/queue/next`, doctor));
  fails(await post(`/tokens/${visit._id}/refer-lab`, other, body), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${visit._id}/refer-lab`, doctor, { ...body, labId: clinic._id }), 422, 'INVALID_LAB');
  fails(await post(`/tokens/${visit._id}/refer-lab`, doctor, { ...body, extra: 1 }), 422, 'VALIDATION_ERROR');
  referral = ok(await post(`/tokens/${visit._id}/refer-lab`, doctor, body), 201);
  assert.equal(referral.status, 'sent');
  assert.equal(referral.labName, 'Zeta Diagnostics');
  assert.equal(referral.labDetails.name, 'Zeta Diagnostics');
  assert.deepEqual(referral.tests, ['Thyroid Profile', 'CBC']);
  assert.ok(referral.doctorName);
  assert.equal(String(referral.clinic), String(clinic._id));
  const told = await notices(patient, 'Lab referral');
  assert.equal(told.length, 1);
  assert.equal(told[0].resourceId, String(labZ._id)); // tapping it opens the lab
  assert.match(told[0].message, /Zeta Diagnostics for Thyroid Profile, CBC/);
  // the patient's open referrals, with the lab's public record
  const mine = ok(await get('/users/me/lab-referrals', patient));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].labDetails.name, 'Zeta Diagnostics');
  assert.deepEqual(ok(await get('/users/me/lab-referrals', other)), []);
  // the clinic's visit shows the referral
  const seen = ok(await get(`/businesses/${clinic._id}/tokens`, doctor)).items.find((t) => t._id === visit._id);
  assert.equal(seen.labReferral.status, 'sent');
  assert.equal(seen.labReferral.labName, 'Zeta Diagnostics');
});

test('the recommended lab comes first, marked "referred by", in lists and on its page — only for that patient', async () => {
  const labs = ok(await get('/businesses?type=lab', patient));
  assert.equal(labs.items[0].name, 'Zeta Diagnostics');
  assert.equal(labs.items[0].referredBy.doctorName, referral.doctorName);
  assert.deepEqual(labs.items[0].referredBy.tests, ['Thyroid Profile', 'CBC']);
  assert.equal(labs.items[1]._id, labA._id); // the nearer lab, normally first, now second
  assert.equal(labs.items[1].referredBy, undefined);
  const all = ok(await get('/businesses', patient));
  assert.equal(all.items[0].name, 'Zeta Diagnostics');
  const forOther = ok(await get('/businesses?type=lab', other));
  assert.equal(forOther.items[0].name, 'Alpha Lab'); // the usual order
  assert.equal(
    forOther.items.some((b) => b.referredBy),
    false,
  );
  assert.equal(ok(await get(`/businesses/${labZ._id}`, patient)).referredBy.referralId, referral._id);
  assert.equal(ok(await get(`/businesses/${labZ._id}`, other)).referredBy, undefined);
});

test('booking at the recommended lab is booked as referred; the doctor and the lab are told; cancelling reopens it', async () => {
  const token = ok(await book(patient, labZ, { services: [thyroid._id] }), 201);
  assert.equal(token.referral.status, 'accepted');
  assert.equal(String(token.referral.doctorBusiness), String(clinic._id));
  assert.equal(token.referral.labReferral, referral._id);
  assert.equal((await ctx.models.LabReferral.findById(referral._id).lean()).status, 'booked');
  assert.equal((await notices(doctor, 'Referral booked')).length, 1);
  assert.equal((await notices(doctor, 'Referral request')).length, 0); // nothing to confirm: it was the doctor's referral
  assert.equal((await notices(labOwner, 'Referred booking')).length, 1);
  const labView = ok(await get(`/businesses/${labZ._id}/tokens`, labOwner)).items[0];
  assert.equal(labView.referral.status, 'accepted');
  const sent = ok(await get(`/businesses/${clinic._id}/lab-referrals`, doctor));
  assert.equal(sent.items[0].status, 'booked');
  assert.equal(sent.items[0].bookedToken, token._id);
  assert.deepEqual(ok(await get('/users/me/lab-referrals', patient)), []); // booked: no longer recommended
  // cancelling the lab booking opens the referral again
  ok(await post(`/tokens/${token._id}/cancel`, patient));
  assert.equal((await ctx.models.LabReferral.findById(referral._id).lean()).status, 'sent');
  assert.equal(ok(await get('/users/me/lab-referrals', patient)).length, 1);
});

test('the patient (or the doctor) cancels an open referral; unbooked referrals expire after 30 days', async () => {
  fails(await del(`/lab-referrals/${referral._id}`, other), 403, 'FORBIDDEN');
  assert.equal(ok(await del(`/lab-referrals/${referral._id}`, patient)).status, 'cancelled');
  assert.deepEqual(ok(await get('/users/me/lab-referrals', patient)), []);
  // a new referral from the same visit, left unbooked
  const again = ok(await post(`/tokens/${visit._id}/refer-lab`, doctor, { labId: labZ._id, tests: ['CBC'] }), 201);
  await pinClock('2026-11-06T03:30:00Z');
  const swept = await sweep();
  assert.equal(swept.labReferralsExpired, 1);
  assert.equal((await ctx.models.LabReferral.findById(again._id).lean()).status, 'expired');
  await pinClock('2026-10-05T03:30:00Z');
});

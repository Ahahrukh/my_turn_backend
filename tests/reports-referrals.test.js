// Lab reports on WhatsApp and the referring doctor (spec 2026-11-02): the lab uploads a report for a booking (presign
// → PUT → attach), the customer is told and opens it, the lab gets a wa.me link whose signed download works without
// signing in for 7 days; a customer names the referring doctor by name or My Turn Doctor ID, the doctor accepts or
// rejects, and the lab sees the status. Local upload driver; clock pinned to Monday 2026-10-05 09:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const place = (type, name, phone) => ({
  type,
  name,
  phone,
  address: { line1: '1 Lab Road', city: 'Dehradun', state: 'Uttarakhand', postalCode: '248001', country: 'India' },
  location: { type: 'Point', coordinates: [78.03, 30.32] },
  hours: allDay,
});
let ctx, root, labOwner, doctorOwner, patient, stranger, lab, clinic, test1, token;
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
const book = (user, business, body = {}) =>
  post(`/businesses/${business._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID(), ...body });
const notices = (user, title) => ctx.models.Notification.find({ user: user.user._id, title }).lean();

before(
  async () => {
    root = await mkdtemp(join(tmpdir(), 'my-turn-reports-'));
    ctx = await start({ UPLOAD_DRIVER: 'local' }, async () => {
      const { createStorage } = await import('../src/modules/uploads/storage.js');
      return { storage: createStorage({ driver: 'local', root }) };
    });
    await pinClock('2026-10-05T03:30:00Z');
    labOwner = await otpLogin(ctx, '9901111111', 'Lab Owner');
    doctorOwner = await otpLogin(ctx, '9902222222', 'Dr Mehta');
    patient = await otpLogin(ctx, '9903333333', 'Ramesh');
    stranger = await otpLogin(ctx, '9904444444', 'Stranger');
    lab = ok(await post('/businesses', labOwner, place('lab', 'City Diagnostics', '98765 10001')), 201);
    clinic = ok(await post('/businesses', doctorOwner, place('doctor', 'Mehta Clinic', '98765 10002')), 201);
    test1 = ok(
      await post(`/businesses/${lab._id}/services`, labOwner, {
        name: 'Thyroid Profile',
        durationMinutes: 10,
        pricePaise: 50000,
      }),
      201,
    ).services[0];
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
  await rm(root, { recursive: true, force: true });
});

test('a lab customer names the referring doctor by My Turn ID; the doctor is asked and accepts; the lab sees it', async () => {
  fails(await book(patient, lab, { referral: { doctorCode: 'MTD999999' } }), 422, 'INVALID_DOCTOR_CODE');
  fails(await book(patient, lab, { referral: {} }), 422, 'VALIDATION_ERROR');
  token = ok(await book(patient, lab, { services: [test1._id], referral: { doctorCode: clinic.doctorCode } }), 201);
  assert.equal(token.referral.status, 'pending');
  assert.equal(token.referral.doctorName, 'Dr Mehta');
  assert.equal(token.referral.clinicName, 'Mehta Clinic');
  assert.equal(String(token.referral.doctorBusiness), String(clinic._id));
  assert.equal((await notices(doctorOwner, 'Referral request')).length, 1);
  // the clinic lists it; a stranger can't answer; the doctor accepts
  const pending = ok(await get(`/businesses/${clinic._id}/referrals?status=pending`, doctorOwner));
  assert.deepEqual(
    pending.items.map((t) => t.customerName),
    ['Ramesh'],
  );
  fails(await post(`/tokens/${token._id}/referral/accept`, stranger), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/referral/accept`, labOwner), 403, 'FORBIDDEN');
  const accepted = ok(await post(`/tokens/${token._id}/referral/accept`, doctorOwner));
  assert.equal(accepted.referral.status, 'accepted');
  assert.equal((await notices(labOwner, 'Referral accepted')).length, 1);
  assert.equal((await notices(patient, 'Referral confirmed')).length, 1);
  const seenByLab = ok(await get(`/businesses/${lab._id}/tokens`, labOwner)).items[0];
  assert.equal(seenByLab.referral.status, 'accepted');
  // a doctor named only by name is just recorded
  const named = ok(await book(stranger, lab, { referral: { doctorName: 'Dr Unknown' } }), 201);
  assert.equal(named.referral.status, 'named');
  assert.equal(named.referral.doctorBusiness, undefined);
});

test('the lab uploads the report, the customer is told and can open it; the WhatsApp link downloads without sign-in', async () => {
  const file = Buffer.from('%PDF-1.4 fake report');
  const body = {
    purpose: 'report',
    tokenId: token._id,
    contentType: 'application/pdf',
    sizeBytes: file.length,
    fileName: 'thyroid.pdf',
  };
  fails(await post('/uploads/presign', patient, body), 403, 'FORBIDDEN');
  fails(await post('/uploads/presign', labOwner, { ...body, contentType: 'text/plain' }), 422, 'UNSUPPORTED_FILE_TYPE');
  const target = ok(await post('/uploads/presign', labOwner, body));
  assert.equal(target.driver, 'local');
  assert.match(target.key, new RegExp(`businesses/${lab._id}/report_${token._id}/`));
  const put = await request(ctx.app)
    .put(new URL(target.uploadUrl).pathname + new URL(target.uploadUrl).search)
    .set('Content-Type', 'application/pdf')
    .send(file);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  // nobody has seen the report yet
  fails(await get(`/tokens/${token._id}/report`, patient), 404, 'NOT_FOUND');
  const attached = ok(
    await post(`/tokens/${token._id}/report`, labOwner, {
      key: target.key,
      fileName: 'thyroid.pdf',
      contentType: 'application/pdf',
      sizeBytes: file.length,
    }),
    201,
  );
  assert.equal(attached.report.ready, true);
  assert.equal(attached.report.fileName, 'thyroid.pdf');
  assert.equal(attached.report.key, undefined); // never exposed
  assert.equal((await notices(patient, 'Your report is ready')).length, 1);
  // the customer opens it (local driver: an authenticated API path), a stranger cannot
  const link = ok(await get(`/tokens/${token._id}/report`, patient));
  assert.match(link.url, /\/uploads\/local\//);
  assert.match(link.download, /\/reports\/[a-f\d]{24}\/download\?exp=\d+&sig=/); // the app opens this one
  const opened = await request(ctx.app).get(new URL(link.url).pathname).set(auth(patient));
  assert.equal(opened.status, 200);
  assert.equal(opened.headers['content-type'], 'application/pdf');
  fails(await get(`/tokens/${token._id}/report`, stranger), 403, 'FORBIDDEN');
  // WhatsApp: the wa.me link to the customer's number, with a signed download link inside
  const wa = ok(await get(`/tokens/${token._id}/report/whatsapp`, labOwner));
  assert.equal(wa.phone, '+919903333333');
  assert.match(wa.url, /^https:\/\/wa\.me\/919903333333\?text=/);
  assert.match(wa.message, /City Diagnostics \(Thyroid Profile\)/);
  const download = new URL(wa.link);
  const fetched = await request(ctx.app).get(download.pathname + download.search); // no sign-in
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers['content-type'], 'application/pdf');
  assert.equal((await ctx.models.Token.findById(token._id).lean()).report.sentCount, 1);
  // a tampered or expired link is refused
  const tampered = await request(ctx.app).get(`${download.pathname}?exp=${download.searchParams.get('exp')}&sig=nope`);
  assert.equal(tampered.status, 404);
  await pinClock('2026-10-20T03:30:00Z');
  const expired = await request(ctx.app).get(download.pathname + download.search);
  assert.equal(expired.status, 410);
  await pinClock('2026-10-05T03:30:00Z');
});

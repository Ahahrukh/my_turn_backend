// What people actually do, not the happy path: double taps, actions in the wrong order, the wrong person pressing a
// button, sloppy typing (spaces, lower case, wrong formats), bodies that are missing or malformed, stale screens and
// links, and setup slips by owners. Every case must end in a clear 4xx with a code the apps can show — never a 500,
// never a silent duplicate, never a leak of another person's data. Clock pinned to Monday 2026-10-05 09:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const place = (type, name, phone, lng = 77.89, hours = allDay) => ({
  type,
  name,
  phone,
  address: { line1: '9 Civil Lines', city: 'Roorkee', state: 'Uttarakhand', postalCode: '247667', country: 'India' },
  location: { type: 'Point', coordinates: [lng, 29.86] },
  hours,
});
let ctx, doctor, patient, other, labOwner, salonOwner, reception, manager, clinic, lab, salon, thyroid;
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
  assert.equal(res.body.error.code, code, JSON.stringify(res.body));
  return res.body.error;
};
/** The validation message for one field (422 VALIDATION_ERROR). */
const fieldError = (res, field) => {
  const error = fails(res, 422, 'VALIDATION_ERROR');
  const issue = error.details.find((d) => d.field === field) ?? error.details[0];
  return issue.message;
};
const book = (user, business, body = {}) =>
  post(`/businesses/${business._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID(), ...body });
const walkIn = (business, name, body = {}) =>
  post(`/businesses/${business._id}/walk-ins`, doctor, { customerName: name, ...body });
const notices = (user, title) => ctx.models.Notification.find({ user: user.user._id, title }).lean();
const addStaff = (business, staff, permissions) =>
  request(ctx.app)
    .put(`${api}/providers/${business._id}/staff`)
    .set(auth(doctor))
    .send({ userId: staff.user._id, permissions });
/** A fresh waiting queue token for `user` at the clinic (any token left by an earlier case is cancelled first), called
 *  when `called` is set. */
async function visit(user, { called = false } = {}) {
  for (const left of ok(await get('/tokens/mine', user)).active.filter((t) => t.business === clinic._id))
    await post(`/tokens/${left._id}/cancel`, user);
  const token = ok(await book(user, clinic), 201);
  if (called) ok(await post(`/tokens/${token._id}/call`, doctor));
  return token;
}
/** Cancel so the next test starts from an empty line. */
const clear = async (user, token) => ok(await post(`/tokens/${token._id}/cancel`, user));

before(
  async () => {
    ctx = await start();
    await pinClock('2026-10-05T03:30:00Z');
    doctor = await otpLogin(ctx, '9871111111', 'Dr Sharma');
    patient = await otpLogin(ctx, '9872222222', 'Ramesh');
    other = await otpLogin(ctx, '9873333333', 'Suresh');
    labOwner = await otpLogin(ctx, '9874444444', 'Zeta Owner');
    salonOwner = await otpLogin(ctx, '9875555555', 'Glow Owner');
    reception = await otpLogin(ctx, '9876666666', 'Front Desk');
    manager = await otpLogin(ctx, '9877777777', 'Manager');
    clinic = ok(
      await post('/businesses', doctor, place('doctor', "  Dr. Sharma's   Heart Clinic ", '98765 91111')),
      201,
    );
    lab = ok(await post('/businesses', labOwner, place('lab', 'Zeta Diagnostics', '98765 93333', 77.9)), 201);
    // the salon is closed on Tuesdays (tomorrow), so "book for a closed day" has a day inside the booking window
    salon = ok(
      await post(
        '/businesses',
        salonOwner,
        place(
          'salon',
          'Glow Salon',
          '98765 94444',
          77.91,
          allDay.map((d) => (d.day === 2 ? { day: 2, isClosed: true } : d)),
        ),
      ),
      201,
    );
    thyroid = ok(
      await post(`/businesses/${lab._id}/services`, labOwner, {
        name: 'Thyroid Profile',
        durationMinutes: 10,
        pricePaise: 50000,
      }),
      201,
    ).services[0];
    ok(await addStaff(clinic, reception, ['appointments.read']));
    ok(await addStaff(clinic, manager, ['queue.manage']));
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('malformed and oversized requests get a clear 4xx, never a 500', async () => {
  const raw = (body, type = 'application/json') =>
    request(ctx.app)
      .post(`${api}/businesses/${clinic._id}/tokens`)
      .set(auth(patient))
      .set('Content-Type', type)
      .send(body);
  fails(await raw('{"type": "queue",'), 400, 'BAD_REQUEST'); // a cut-off JSON body
  fails(await raw('type=queue', 'application/x-www-form-urlencoded'), 422, 'VALIDATION_ERROR'); // a form, not JSON
  fails(await raw(JSON.stringify({ idempotencyKey: randomUUID(), note: 'x'.repeat(70000) })), 413, 'PAYLOAD_TOO_LARGE');
  // a field the API does not know (a typo in the app) is refused, naming it
  const unknown = fails(await book(patient, clinic, { notes: 'typo' }), 422, 'VALIDATION_ERROR');
  assert.ok(
    unknown.details.some((d) => /notes/.test(d.message) || d.field === 'notes'),
    JSON.stringify(unknown),
  );
  fails(await get('/tokens/not-an-id', patient), 422, 'VALIDATION_ERROR'); // a mangled link
  fails(await get('/businesses/' + '0'.repeat(24), patient), 404, 'NOT_FOUND'); // a well-formed id nobody has
  fails(await get('/no-such-endpoint', patient), 404, 'NOT_FOUND');
  fails(await request(ctx.app).get(`${api}/tokens/mine`), 401, 'UNAUTHENTICATED');
  fails(
    await request(ctx.app).get(`${api}/tokens/mine`).set('Authorization', 'Bearer not.a.jwt'),
    401,
    'INVALID_TOKEN',
  );
  // an access token that expired while the phone was in a pocket
  const expired = jwt.sign({ version: 0 }, process.env.JWT_SECRET, {
    subject: String(patient.user._id),
    algorithm: 'HS256',
    expiresIn: '-1m',
    issuer: 'my-turn',
    audience: 'my-turn-api',
  });
  fails(
    await request(ctx.app).get(`${api}/tokens/mine`).set('Authorization', `Bearer ${expired}`),
    401,
    'INVALID_TOKEN',
  );
  fails(await get('/tokens/mine?page=0', patient), 422, 'VALIDATION_ERROR');
  fails(await get('/tokens/mine?limit=1000', patient), 422, 'VALIDATION_ERROR');
  // every error carries the request id the support team asks for
  const res = await get('/no-such-endpoint', patient);
  assert.equal(typeof res.body.error.requestId, 'string');
  assert.equal(res.headers['x-request-id'], res.body.error.requestId);
});

test('action endpoints work without a body (curl, Postman, an older app build)', async () => {
  const token = await visit(patient);
  const bare = (path, user) => request(ctx.app).post(`${api}${path}`).set(auth(user));
  assert.equal(ok(await bare(`/tokens/${token._id}/arrive`, patient)).status, 'arrived');
  assert.equal(ok(await bare(`/businesses/${clinic._id}/queue/next`, doctor)).called.status, 'called');
  assert.equal(ok(await bare(`/tokens/${token._id}/complete`, doctor)).status, 'completed');
  const another = await visit(patient);
  assert.equal(ok(await bare(`/tokens/${another._id}/cancel`, patient)).status, 'cancelled');
  // a body that is required still says what is missing instead of "expected object"
  const missing = fieldError(await bare(`/businesses/${clinic._id}/queue/pause`, doctor), 'paused');
  assert.match(missing, /paused|boolean|required|expected/i);
});

test('typing slips: spaces, lower case, old formats and the wrong number of digits', async () => {
  const token = await visit(patient);
  // the business name was typed with extra spaces and punctuation: the code still uses its first two letters
  assert.match(token.tokenCode, /^TKN\d{4}-DR$/);
  // the receptionist types the code in lower case with spaces around it
  const found = ok(
    await get(
      `/businesses/${clinic._id}/tokens?code=${encodeURIComponent(`  ${token.tokenCode.toLowerCase()} `)}`,
      doctor,
    ),
  );
  assert.equal(found.items[0]._id, token._id);
  // just the digits, or the old prefix without the letters, is told what a code looks like
  assert.match(fieldError(await get(`/businesses/${clinic._id}/tokens?code=0001`, doctor), 'code'), /TKN0001-RC/);
  assert.match(fieldError(await get(`/businesses/${clinic._id}/tokens?code=TKN1-DR`, doctor), 'code'), /TKN0001-RC/);
  // walk-in phone numbers in every common spelling end up as one stored number
  for (const spelling of ['98765 43210', '+91-98765-43210', '098765 43210', '91 98765 43210']) {
    const walk = ok(await walkIn(clinic, `Walk ${spelling}`, { mobile: spelling }), 201);
    assert.equal(walk.customerPhone, '+919876543210');
    ok(await post(`/tokens/${walk._id}/call`, doctor));
    ok(await post(`/tokens/${walk._id}/complete`, doctor));
  }
  assert.equal(
    fieldError(await walkIn(clinic, 'Short', { mobile: '12345' }), 'mobile'),
    'Enter your 10-digit mobile number.',
  );
  assert.equal(
    fieldError(await walkIn(clinic, 'Landline', { mobile: '5876543210' }), 'mobile'),
    'Mobile number should start with 6, 7, 8 or 9.',
  );
  // names: emoji only is refused, stray spaces are collapsed
  const emoji = await request(ctx.app).post(`${api}/auth/otp/request`).send({ mobile: '9879999999' });
  ok(emoji);
  const code = ctx.sent.get('+919879999999');
  assert.equal(
    fieldError(
      await request(ctx.app)
        .post(`${api}/auth/otp/verify`)
        .send({ mobile: '9879999999', code, name: '🙂🙂', age: 30, sex: 'other' }),
      'name',
    ),
    'Please enter your full name.',
  );
  const spaced = ok(
    await request(ctx.app)
      .post(`${api}/auth/otp/verify`)
      .send({ mobile: '9879999999', code, name: '  Priya   Nair ', age: 30, sex: 'other' }),
  );
  assert.equal(spaced.user.name, 'Priya Nair');
  // dates and times typed by hand
  assert.equal(
    fieldError(await book(patient, clinic, { type: 'appointment', day: '2026-1-6' }), 'day'),
    'Use YYYY-MM-DD',
  );
  assert.equal(
    fieldError(await book(patient, clinic, { type: 'appointment', day: '2026-02-30' }), 'day'),
    'Invalid date',
  );
  assert.equal(
    fieldError(await book(patient, clinic, { type: 'appointment', day: '2026-10-06', slot: '9:00' }), 'slot'),
    'Use HH:MM (24-hour)',
  );
  await clear(patient, token);
});

test('double taps are harmless: one token, one cancel, one arrival, one completion, one referral', async () => {
  // Join Queue twice (two taps, two keys): one token, the second tap is told why
  const first = ok(await book(patient, clinic), 201);
  fails(await book(patient, clinic), 409, 'TOKEN_ALREADY_ACTIVE');
  // the same tap retried by the app (same key) returns the same token
  const key = randomUUID();
  const a = ok(await book(other, clinic, { idempotencyKey: key }), 201);
  const b = ok(await book(other, clinic, { idempotencyKey: key }), 201);
  assert.equal(a._id, b._id);
  // "I've reached" twice: one notification to the business
  ok(await post(`/tokens/${first._id}/arrive`, patient));
  ok(await post(`/tokens/${first._id}/arrive`, patient));
  assert.equal((await notices(doctor, 'Customer has arrived')).filter((n) => n.resourceId === first._id).length, 1);
  // Complete twice (the doctor taps again while the screen refreshes)
  ok(await post(`/tokens/${first._id}/call`, doctor));
  assert.equal(ok(await post(`/tokens/${first._id}/complete`, doctor)).status, 'completed');
  assert.equal(ok(await post(`/tokens/${first._id}/complete`, doctor)).status, 'completed');
  // Refer to the same lab twice from one visit: one open referral, the earlier one is replaced
  ok(await post(`/tokens/${first._id}/refer-lab`, doctor, { labId: lab._id, tests: ['CBC'] }), 201);
  ok(await post(`/tokens/${first._id}/refer-lab`, doctor, { labId: lab._id, tests: ['CBC'] }), 201);
  const open = await ctx.models.LabReferral.find({ fromToken: first._id }).lean();
  assert.equal(open.filter((r) => r.status === 'sent').length, 1);
  assert.equal(open.filter((r) => r.status === 'cancelled').length, 1);
  assert.equal(ok(await get('/users/me/lab-referrals', patient)).length, 1);
  // "Come back in 10 days" twice: one open follow-up
  ok(await post(`/tokens/${first._id}/follow-up`, doctor, { afterDays: 10 }), 201);
  ok(await post(`/tokens/${first._id}/follow-up`, doctor, { afterDays: 10 }), 201);
  assert.equal(ok(await get('/users/me/follow-ups', patient)).filter((f) => f.status === 'pending').length, 1);
  // Cancel twice: the second is a no-op, the owner is told once
  ok(await post(`/tokens/${a._id}/cancel`, other));
  assert.equal(ok(await post(`/tokens/${a._id}/cancel`, other)).status, 'cancelled');
  assert.equal((await notices(doctor, 'Token cancelled')).filter((n) => n.resourceId === a._id).length, 1);
  // mark a notification read twice; someone else's notification is not found
  const [notice] = await notices(patient, 'You joined the queue');
  ok(await patch(`/notifications/${notice._id}/read`, patient));
  ok(await patch(`/notifications/${notice._id}/read`, patient));
  fails(await patch(`/notifications/${notice._id}/read`, other), 404, 'NOT_FOUND');
  await ctx.models.LabReferral.deleteMany({ fromToken: first._id });
  await ctx.models.FollowUp.deleteMany({ user: patient.user._id });
});

test('actions in the wrong order are refused with a reason, and the token is unchanged', async () => {
  const token = await visit(patient);
  const refused = async (path, user, body) => fails(await post(path, user, body), 409, 'INVALID_STATE').message;
  assert.match(await refused(`/tokens/${token._id}/complete`, doctor), /called/);
  assert.match(await refused(`/tokens/${token._id}/skip`, doctor), /called/);
  assert.match(await refused(`/tokens/${token._id}/no-show`, doctor), /called or skipped/);
  assert.match(await refused(`/tokens/${token._id}/confirm`, doctor), /pending/);
  assert.match(await refused(`/tokens/${token._id}/follow-up`, doctor, { afterDays: 7 }), /seen/);
  assert.match(await refused(`/tokens/${token._id}/refer-lab`, doctor, { labId: lab._id }), /arrived or been seen/);
  assert.equal(ok(await get(`/tokens/${token._id}`, patient)).status, 'waiting');
  // an appointment the business has not confirmed yet cannot be checked in; tomorrow's cannot be checked in today
  const appt = ok(await book(other, salon, { type: 'appointment', day: '2026-10-07' }), 201);
  assert.equal(appt.status, 'pending');
  assert.match(await refused(`/tokens/${appt._id}/arrive`, other), /not confirmed/);
  ok(await post(`/tokens/${appt._id}/confirm`, salonOwner));
  assert.match(await refused(`/tokens/${appt._id}/arrive`, other), /day of your token/);
  assert.match(await refused(`/tokens/${appt._id}/reject`, salonOwner), /pending/); // confirmed: too late to reject
  // finished tokens stay finished
  ok(await post(`/tokens/${token._id}/call`, doctor));
  ok(await post(`/tokens/${token._id}/complete`, doctor));
  assert.match(await refused(`/tokens/${token._id}/cancel`, patient), /no longer be cancelled/);
  assert.match(await refused(`/tokens/${token._id}/call`, doctor), /cannot be called/);
  assert.match(await refused(`/tokens/${token._id}/arrive`, patient), /cannot be checked in/);
  await clear(other, appt);
});

test('the wrong person: customers, other businesses and read-only staff cannot act', async () => {
  const token = await visit(patient);
  // a customer pressing business buttons
  fails(await post(`/businesses/${clinic._id}/queue/next`, patient), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/call`, patient), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/complete`, patient), 403, 'FORBIDDEN');
  fails(await get(`/businesses/${clinic._id}/tokens`, patient), 403, 'FORBIDDEN');
  fails(await get(`/businesses/${clinic._id}/customers`, patient), 403, 'FORBIDDEN');
  fails(await get(`/businesses/${clinic._id}/lab-referrals`, patient), 403, 'FORBIDDEN');
  fails(await walkIn(clinic, 'X').set(auth(patient)), 403, 'FORBIDDEN');
  // another customer reading or touching the token
  fails(await get(`/tokens/${token._id}`, other), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/cancel`, other), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/arrive`, other), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/late`, other), 403, 'FORBIDDEN');
  // another business's owner on the clinic's token
  fails(await get(`/tokens/${token._id}`, labOwner), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/call`, labOwner), 403, 'FORBIDDEN');
  ok(await post(`/tokens/${token._id}/call`, doctor));
  fails(await post(`/tokens/${token._id}/follow-up`, labOwner, { afterDays: 7 }), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/refer-lab`, labOwner, { labId: lab._id }), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/complete`, salonOwner), 403, 'FORBIDDEN');
  // the receptionist may read the lists but not run the queue; the manager may
  ok(await get(`/businesses/${clinic._id}/tokens`, reception));
  fails(await post(`/businesses/${clinic._id}/queue/next`, reception), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/complete`, reception), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${token._id}/refer-lab`, reception, { labId: lab._id }), 403, 'FORBIDDEN');
  fails(await walkIn(clinic, 'X').set(auth(reception)), 403, 'FORBIDDEN');
  fails(
    await post(`/businesses/${clinic._id}/broadcast`, reception, { message: 'Running 20 minutes late' }),
    403,
    'FORBIDDEN',
  );
  const referral = ok(await post(`/tokens/${token._id}/refer-lab`, manager, { labId: lab._id, tests: ['CBC'] }), 201);
  // the lab the referral went to cannot cancel it; the salon cannot; the patient and the clinic can
  fails(await del(`/lab-referrals/${referral._id}`, labOwner), 403, 'FORBIDDEN');
  fails(await del(`/lab-referrals/${referral._id}`, salonOwner), 403, 'FORBIDDEN');
  fails(await del(`/lab-referrals/${referral._id}`, other), 403, 'FORBIDDEN');
  fails(await del(`/lab-referrals/${referral._id}`, reception), 403, 'FORBIDDEN'); // read-only staff
  assert.equal(ok(await del(`/lab-referrals/${referral._id}`, patient)).status, 'cancelled');
  // the patient cannot accept a referral request in the doctor's name
  const booking = ok(
    await book(patient, lab, { services: [thyroid._id], referral: { doctorCode: clinic.businessCode } }),
    201,
  );
  fails(await post(`/tokens/${booking._id}/referral/accept`, patient), 403, 'FORBIDDEN');
  fails(await post(`/tokens/${booking._id}/referral/accept`, labOwner), 403, 'FORBIDDEN');
  assert.equal(ok(await post(`/tokens/${booking._id}/referral/accept`, doctor)).referral.status, 'accepted');
  ok(await post(`/tokens/${token._id}/complete`, doctor));
  await clear(patient, booking);
});

test('lab referral misuse: only a clinic refers, only to an approved lab, only a customer with an account', async () => {
  const token = await visit(patient, { called: true });
  fails(await post(`/tokens/${token._id}/refer-lab`, doctor, { labId: clinic._id }), 422, 'INVALID_LAB'); // a clinic is not a lab
  fails(await post(`/tokens/${token._id}/refer-lab`, doctor, { labId: salon._id }), 422, 'INVALID_LAB');
  fails(await post(`/tokens/${token._id}/refer-lab`, doctor, { labId: '0'.repeat(24) }), 422, 'INVALID_LAB');
  // a lab still under review
  const pendingOwner = await otpLogin(ctx, '9878888888', 'Pending Owner');
  await ctx.models.User.updateOne({ _id: pendingOwner.user._id }, { $set: { profileCompleted: true } });
  const draft = ok(await post('/businesses/onboarding', pendingOwner, { type: 'lab', name: 'Draft Lab' }), 201);
  fails(await post(`/tokens/${token._id}/refer-lab`, doctor, { labId: draft._id }), 422, 'INVALID_LAB');
  // too many tests, blank test names, a note that is only spaces
  fails(
    await post(`/tokens/${token._id}/refer-lab`, doctor, { labId: lab._id, tests: Array(11).fill('CBC') }),
    422,
    'VALIDATION_ERROR',
  );
  fails(
    await post(`/tokens/${token._id}/refer-lab`, doctor, { labId: lab._id, tests: ['   '] }),
    422,
    'VALIDATION_ERROR',
  );
  fails(await post(`/tokens/${token._id}/refer-lab`, doctor, { labId: lab._id, note: '   ' }), 422, 'VALIDATION_ERROR');
  // a walk-in without an account has nowhere to receive the referral
  const walk = ok(await walkIn(clinic, 'Offline Patient'), 201);
  ok(await post(`/tokens/${walk._id}/call`, doctor));
  fails(await post(`/tokens/${walk._id}/refer-lab`, doctor, { labId: lab._id }), 422, 'NO_ACCOUNT');
  ok(await post(`/tokens/${walk._id}/complete`, doctor));
  // a salon or a lab "referring" a customer to a lab is not a thing
  const cut = ok(await book(other, salon), 201);
  ok(await post(`/tokens/${cut._id}/call`, salonOwner));
  fails(await post(`/tokens/${cut._id}/refer-lab`, salonOwner, { labId: lab._id }), 422, 'NOT_A_CLINIC');
  ok(await post(`/tokens/${cut._id}/complete`, salonOwner));
  // the patient books at a different lab: the referral stays open and that booking is not "referred"
  const referral = ok(await post(`/tokens/${token._id}/refer-lab`, doctor, { labId: lab._id, tests: ['CBC'] }), 201);
  const otherLabOwner = await otpLogin(ctx, '9870000001', 'Other Lab');
  const otherLab = ok(await post('/businesses', otherLabOwner, place('lab', 'Omega Lab', '98765 95555', 77.95)), 201);
  const elsewhere = ok(await book(patient, otherLab), 201);
  assert.equal(elsewhere.referral, undefined);
  assert.equal((await ctx.models.LabReferral.findById(referral._id).lean()).status, 'sent');
  await clear(patient, elsewhere);
  // the lab rejects the referred appointment: the referral opens again, so the patient can book another time
  const appt = ok(await book(patient, lab, { type: 'appointment', day: '2026-10-06', services: [thyroid._id] }), 201);
  assert.equal(appt.referral.status, 'accepted');
  assert.equal((await ctx.models.LabReferral.findById(referral._id).lean()).status, 'booked');
  ok(await post(`/tokens/${appt._id}/reject`, labOwner));
  assert.equal((await ctx.models.LabReferral.findById(referral._id).lean()).status, 'sent');
  // the doctor cancels after the patient booked: nothing changes, the answer says so
  const again = ok(await book(patient, lab, { services: [thyroid._id] }), 201);
  assert.equal(ok(await del(`/lab-referrals/${referral._id}`, doctor)).status, 'booked');
  assert.equal(ok(await get(`/tokens/${again._id}`, patient)).referral.status, 'accepted');
  // a cancelled referral: booking at that lab is a plain booking, nobody is told about a referral
  const before = (await notices(doctor, 'Referral booked')).length;
  await clear(patient, again); // reopens it
  ok(await del(`/lab-referrals/${referral._id}`, patient));
  const plain = ok(await book(patient, lab, { services: [thyroid._id] }), 201);
  assert.equal(plain.referral, undefined);
  assert.equal((await notices(doctor, 'Referral booked')).length, before);
  await clear(patient, plain);
  ok(await post(`/tokens/${token._id}/complete`, doctor));
});

test('booking for the wrong day or time, and with the wrong services', async () => {
  fails(await book(patient, clinic, { day: '2026-10-06' }), 422, 'INVALID_DAY'); // a queue token is for today
  fails(await book(patient, clinic, { type: 'appointment' }), 422, 'DAY_REQUIRED');
  fails(await book(patient, clinic, { type: 'appointment', day: '2026-10-04' }), 422, 'INVALID_DAY'); // yesterday
  fails(await book(patient, clinic, { type: 'appointment', day: '2026-10-09' }), 422, 'INVALID_DAY'); // too far ahead
  fails(await book(patient, salon, { type: 'appointment', day: '2026-10-06' }), 409, 'BUSINESS_CLOSED'); // the salon's day off
  const off = fails(
    await book(patient, clinic, { type: 'appointment', day: '2026-10-06', slot: '10:05' }),
    409,
    'SLOT_UNAVAILABLE',
  );
  assert.ok(Array.isArray(off.details.availability.next)); // the app can show the free slots straight away
  fails(
    await book(patient, clinic, { type: 'appointment', day: '2026-10-05', slot: '08:00' }),
    409,
    'SLOT_UNAVAILABLE',
  ); // already past
  // services of another business, the same service twice, 21 services
  fails(await book(patient, clinic, { services: [thyroid._id] }), 422, 'INVALID_SERVICE');
  assert.equal(
    fieldError(await book(patient, lab, { services: [thyroid._id, thyroid._id] }), 'services'),
    'Send each service once',
  );
  fails(
    await book(patient, lab, {
      services: Array.from({ length: 21 }, () => randomUUID().replace(/-/g, '').slice(0, 24)),
    }),
    422,
    'VALIDATION_ERROR',
  );
  // a walk-in for next week, a follow-up for today or with 0 days
  fails(await walkIn(clinic, 'Next week', { day: '2026-10-12' }), 422, 'INVALID_DAY');
  const seen = await visit(patient, { called: true });
  fails(await post(`/tokens/${seen._id}/follow-up`, doctor, { dueDay: '2026-10-05' }), 422, 'INVALID_DAY');
  fails(await post(`/tokens/${seen._id}/follow-up`, doctor, { afterDays: 0 }), 422, 'VALIDATION_ERROR');
  fails(
    await post(`/tokens/${seen._id}/follow-up`, doctor, { afterDays: 7, dueDay: '2026-10-20' }),
    422,
    'VALIDATION_ERROR',
  );
  fails(await post(`/tokens/${seen._id}/follow-up`, doctor, {}), 422, 'VALIDATION_ERROR');
  ok(await post(`/tokens/${seen._id}/complete`, doctor));
});

test('owner setup slips: hours, breaks, services, timezone and phone are checked with plain messages', async () => {
  const hours = (changes) => allDay.map((d) => (d.day === 1 ? { ...d, ...changes } : d));
  const update = (body) => patch(`/businesses/${clinic._id}`, doctor, body);
  assert.equal(
    fieldError(await update({ hours: hours({ open: '18:00', close: '09:00' }) }), 'hours.1'),
    'Closing time must be after opening time.',
  );
  assert.equal(
    fieldError(await update({ hours: allDay.map((d) => ({ day: d.day, isClosed: true })) }), 'hours'),
    'Please keep at least one day open.',
  );
  assert.equal(
    fieldError(
      await update({ hours: hours({ open: '09:00', close: '17:00', breakStart: '18:00', breakEnd: '19:00' }) }),
      'hours.1',
    ),
    'The break must start and end within opening hours.',
  );
  assert.equal(
    fieldError(
      await update({
        hours: hours({
          sessions: [
            { start: '10:00', end: '13:00' },
            { start: '12:00', end: '15:00' },
          ],
        }),
      }),
      'hours.1',
    ),
    'Sessions must be in order and must not overlap.',
  );
  assert.match(fieldError(await update({ hours: allDay.slice(0, 6) }), 'hours'), /7/);
  assert.equal(fieldError(await update({ timezone: 'Asia/Kolkatta' }), 'timezone'), 'Invalid timezone');
  assert.equal(fieldError(await update({ phone: '98765' }), 'phone'), 'Enter your 10-digit mobile number.');
  assert.equal(fieldError(await update({}), ''), 'Send at least one field');
  fails(
    await post(`/businesses/${clinic._id}/services`, doctor, { name: 'Consult', durationMinutes: 0, pricePaise: 100 }),
    422,
    'VALIDATION_ERROR',
  );
  fails(
    await post(`/businesses/${clinic._id}/services`, doctor, { name: 'Consult', durationMinutes: 10, pricePaise: -1 }),
    422,
    'VALIDATION_ERROR',
  );
  fails(
    await post(`/businesses/${clinic._id}/services`, doctor, { name: '   ', durationMinutes: 10, pricePaise: 100 }),
    422,
    'VALIDATION_ERROR',
  );
  // the business still works after all those refused edits
  assert.equal(ok(await get(`/businesses/${clinic._id}`, patient)).hours.length, 7);
});

test('a paused or switched-off business still serves the people already in line', async () => {
  const token = await visit(patient);
  ok(await post(`/businesses/${clinic._id}/queue/pause`, doctor, { paused: true }));
  fails(await book(other, clinic), 409, 'QUEUE_PAUSED');
  assert.equal(ok(await post(`/tokens/${token._id}/arrive`, patient)).status, 'arrived'); // "I've reached" still works
  fails(await post(`/businesses/${clinic._id}/queue/next`, doctor), 409, 'QUEUE_PAUSED');
  assert.equal(ok(await post(`/tokens/${token._id}/call`, doctor)).status, 'called'); // calling by hand does
  ok(await post(`/businesses/${clinic._id}/queue/pause`, doctor, { paused: false }));
  ok(await patch(`/businesses/${clinic._id}`, doctor, { isAcceptingTokens: false }));
  fails(await book(other, clinic), 409, 'NOT_ACCEPTING_TOKENS');
  assert.equal(ok(await post(`/tokens/${token._id}/complete`, doctor)).status, 'completed');
  ok(await patch(`/businesses/${clinic._id}`, doctor, { isAcceptingTokens: true }));
  assert.equal(ok(await get(`/businesses/${clinic._id}/queue`, patient)).isAcceptingTokens, true);
});

test('a token from yesterday is history: it cannot be checked in, called or moved, and cancelling it is quiet', async () => {
  const token = await visit(patient);
  await pinClock('2026-10-06T03:30:00Z'); // the next morning
  const mine = ok(await get('/tokens/mine', patient));
  assert.equal(mine.active.length, 0);
  assert.equal(mine.history.items[0]._id, token._id);
  assert.equal(mine.history.items[0].isExpired, true);
  fails(await post(`/tokens/${token._id}/arrive`, patient), 409, 'INVALID_STATE');
  fails(await post(`/tokens/${token._id}/call`, doctor), 409, 'INVALID_STATE');
  fails(await post(`/tokens/${token._id}/late`, patient), 409, 'LATE_NOT_ALLOWED');
  const before = (await notices(doctor, 'Token cancelled')).length;
  assert.equal(ok(await post(`/tokens/${token._id}/cancel`, patient)).status, 'cancelled');
  assert.equal((await notices(doctor, 'Token cancelled')).length, before); // nothing for the business to act on
  await pinClock('2026-10-05T03:30:00Z');
});

test('shared report links: a changed or expired link opens nothing', async () => {
  const token = await visit(patient, { called: true });
  ok(await post(`/tokens/${token._id}/complete`, doctor));
  const sign = (id, exp) =>
    createHmac('sha256', process.env.JWT_SECRET).update(`report:${id}:${exp}`).digest('base64url');
  const future = Math.floor(Date.parse('2026-10-05T03:30:00Z') / 1000) + 86400;
  const download = (id, exp, sig) => request(ctx.app).get(`${api}/reports/${id}/download?exp=${exp}&sig=${sig}`);
  // a correctly signed link for a booking with no report yet
  assert.match(
    fails(await download(token._id, future, sign(token._id, future)), 404, 'NOT_FOUND').message,
    /No report/,
  );
  // the link was edited (another token id, or a changed expiry) or forwarded after it expired
  fails(await download(token._id, future, sign('0'.repeat(24), future)), 404, 'NOT_FOUND');
  fails(await download(token._id, future + 1, sign(token._id, future)), 404, 'NOT_FOUND');
  const past = future - 2 * 86400;
  fails(await download(token._id, past, sign(token._id, past)), 410, 'LINK_EXPIRED');
  fails(await download(token._id, 'soon', 'x'), 404, 'NOT_FOUND');
  fails(await download(token._id, future, ''), 404, 'NOT_FOUND');
  // nobody can read a report that does not exist, and the lab cannot send one on WhatsApp before uploading it
  fails(await get(`/tokens/${token._id}/report`, patient), 404, 'NOT_FOUND');
  fails(await get(`/tokens/${token._id}/report/whatsapp`, doctor), 404, 'NOT_FOUND');
});

test('sign-in slips: wrong password, both identifiers, a wrong code, a made-up refresh token', async () => {
  const login = (body) => request(ctx.app).post(`${api}/auth/login`).send(body);
  fails(await login({ mobile: '9872222222', password: 'wrong-pass-1' }), 409, 'PASSWORD_NOT_SET'); // a code-only account
  fails(
    await login({ email: 'admin@example.com', mobile: '9872222222', password: 'Admin-password-123' }),
    422,
    'VALIDATION_ERROR',
  );
  fails(await login({ email: 'admin@example.com', password: 'nope' }), 401, 'INVALID_CREDENTIALS');
  fails(await login({ email: 'admin@example.com', password: 'nope' }), 401, 'INVALID_CREDENTIALS');
  ok(await login({ email: 'admin@example.com', password: 'Admin-password-123' })); // a few wrong tries do not lock the account
  assert.equal(
    fieldError(await login({ email: 'admin@example.com', password: '' }), 'password'),
    'Please enter your password.',
  );
  // a wrong code says how many tries are left; a code for another number is just wrong
  ok(await request(ctx.app).post(`${api}/auth/otp/request`).send({ mobile: '9870000002' }));
  const wrong = fails(
    await request(ctx.app).post(`${api}/auth/otp/verify`).send({ mobile: '9870000002', code: '000000' }),
    401,
    'OTP_INVALID',
  );
  assert.equal(wrong.details.attemptsLeft, 4);
  fails(
    await request(ctx.app)
      .post(`${api}/auth/otp/verify`)
      .send({ mobile: '9870000003', code: ctx.sent.get('+919870000002') }),
    401,
    'OTP_INVALID',
  );
  assert.equal(
    fieldError(
      await request(ctx.app).post(`${api}/auth/otp/verify`).send({ mobile: '9870000002', code: '12345' }),
      'code',
    ),
    'Enter the 6-digit code.',
  );
  // asking for a second code straight away
  fails(await request(ctx.app).post(`${api}/auth/otp/request`).send({ mobile: '9870000002' }), 429, 'OTP_COOLDOWN');
  // refresh with something that is not a token, and with a token nobody issued
  fails(await request(ctx.app).post(`${api}/auth/refresh`).send({ refreshToken: 'abc' }), 422, 'VALIDATION_ERROR');
  fails(
    await request(ctx.app)
      .post(`${api}/auth/refresh`)
      .send({ refreshToken: 'a'.repeat(96) }),
    401,
    'INVALID_REFRESH_TOKEN',
  );
  // a password with a space at the end, or without a number, at sign-up
  ok(await request(ctx.app).post(`${api}/auth/otp/request`).send({ mobile: '9870000004', purpose: 'signup' }));
  const signup = (password) =>
    request(ctx.app)
      .post(`${api}/auth/otp/verify`)
      .send({
        mobile: '9870000004',
        code: ctx.sent.get('+919870000004'),
        name: 'New User',
        age: 25,
        sex: 'female',
        password,
      });
  assert.equal(fieldError(await signup('Secret12 '), 'password'), "Password can't start or end with a space.");
  assert.equal(fieldError(await signup('onlyletters'), 'password'), 'Use at least one letter and one number.');
  assert.equal(fieldError(await signup('Ab1'), 'password'), 'Password must be at least 8 characters.');
});

test("a customer's own data never shows up in another customer's screens", async () => {
  const token = await visit(patient);
  // the live queue is public but names and numbers are not in it
  const queue = ok(await get(`/businesses/${clinic._id}/queue`, other));
  assert.equal(JSON.stringify(queue).includes('Ramesh'), false);
  assert.equal(JSON.stringify(queue).includes('98722'), false);
  // the business card and search results carry no customer details either
  const card = ok(await get(`/businesses/${clinic._id}`, other));
  assert.equal(JSON.stringify(card).includes('Ramesh'), false);
  // the patient's own token view has no business-only fields (other customers' names, offers to others)
  const own = ok(await get(`/tokens/${token._id}`, patient));
  assert.equal(own.customer, undefined);
  assert.equal(own.idempotencyKey, undefined);
  // the business view shows the customer, but never the account's internal fields
  const [business] = ok(await get(`/businesses/${clinic._id}/tokens`, doctor)).items;
  assert.deepEqual(Object.keys(business.customer).sort(), ['_id', 'mobile', 'myTurnId', 'name']);
  // /users/me never returns the password hash or the session version
  const me = ok(await get('/users/me', patient));
  assert.equal(me.passwordHash, undefined);
  assert.equal(me.sessionVersion, undefined);
  await clear(patient, token);
});

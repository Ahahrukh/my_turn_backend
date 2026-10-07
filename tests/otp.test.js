import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { start, stop, api, auth, otpLogin } from './helpers.js';
let ctx, first;
const post = (path, body) => request(ctx.app).post(`${api}${path}`).send(body);
const back = (mobile, fields) => ctx.models.OtpChallenge.updateOne({ mobile }, { $set: fields });
const past = (seconds) => new Date(Date.now() - seconds * 1000);
before(
  async () => {
    ctx = await start();
  },
  { timeout: 240000 },
);
after(() => stop(ctx?.repl));

// TEMPORARY (owner decision 2026-10-06, commit 269c518): no SMS service yet, so every OTP response includes `otp`.
// Before launch, remove `otp` from requestOtp's return in src/modules/auth/otp.service.js and restore these checks
// (exact data without `otp`, and "never returns the code").
test('OTP request normalises the number, returns the code (temporary: no SMS yet) and enforces the resend cooldown', async () => {
  for (const mobile of ['12345', '5876543210', '98765'])
    assert.equal((await post('/auth/otp/request', { mobile })).status, 422, mobile);
  const res = await post('/auth/otp/request', { mobile: '+91 98765-43210' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { otp, ...data } = res.body.data;
  assert.deepEqual(data, { mobile: '+919876543210', expiresIn: 300, resendIn: 30, isNewUser: true });
  assert.match(ctx.sent.get('+919876543210'), /^\d{6}$/);
  assert.equal(otp, ctx.sent.get('+919876543210')); // TEMPORARY: see the note above
  const stored = await ctx.models.OtpChallenge.findOne({ mobile: '+919876543210' }).select('+codeHash').lean();
  assert.notEqual(stored.codeHash, ctx.sent.get('+919876543210'));
  assert.equal(stored.codeHash.length, 64);
  const again = await post('/auth/otp/request', { mobile: '09876543210' });
  assert.equal(again.status, 429);
  assert.equal(again.body.error.code, 'OTP_COOLDOWN');
  assert.ok(again.body.error.details.retryAfterSeconds > 0);
});
test('new numbers must send the sign-up details; the code survives until the account is created, then is single-use', async () => {
  const mobile = '9876543210',
    code = ctx.sent.get('+919876543210');
  const wrong = await post('/auth/otp/verify', { mobile, code: code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.code, 'OTP_INVALID');
  assert.equal(wrong.body.error.details.attemptsLeft, 4);
  const bare = await post('/auth/otp/verify', { mobile, code });
  assert.equal(bare.status, 422);
  assert.equal(bare.body.error.code, 'SIGNUP_DETAILS_REQUIRED');
  assert.deepEqual(bare.body.error.details, { missing: ['name', 'age', 'sex'], isNewUser: true });
  const partial = await post('/auth/otp/verify', { mobile, code, name: 'Asha Rawat' });
  assert.equal(partial.status, 422);
  assert.deepEqual(partial.body.error.details.missing, ['age', 'sex']);
  for (const bad of [
    { age: 0 },
    { age: 121 },
    { gender: 'unknown' },
    { email: 'not-an-email' },
    { sex: 'male', gender: 'female' },
  ]) {
    const res = await post('/auth/otp/verify', { mobile, code, name: 'Asha Rawat', age: 30, sex: 'female', ...bad });
    assert.equal(res.status, 422, JSON.stringify(bad));
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  }
  const taken = await post('/auth/otp/verify', {
    mobile,
    code,
    name: 'Asha Rawat',
    age: 30,
    gender: 'female',
    email: 'ADMIN@example.com',
  });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, 'EMAIL_TAKEN');
  assert.equal(await ctx.models.User.countDocuments({ mobile: '+919876543210' }), 0);
  const res = await post('/auth/otp/verify', {
    mobile,
    code,
    name: 'Asha Rawat',
    age: 30,
    gender: 'female',
    email: 'Asha@Example.com',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  first = res.body.data;
  assert.equal(first.isNewUser, true);
  assert.equal(first.user.mobile, '+919876543210');
  assert.equal(first.user.name, 'Asha Rawat');
  assert.equal(first.user.age, 30);
  assert.equal(first.user.sex, 'female');
  assert.equal(first.user.email, 'asha@example.com');
  assert.equal(first.user.profileCompleted, true);
  assert.match(first.user.myTurnId, /^MT\d{6}$/);
  assert.equal(first.user.passwordHash, undefined);
  assert.ok(first.accessToken && /^[a-f\d]{96}$/.test(first.refreshToken) && first.expiresIn > 0);
  const me = await request(ctx.app).get(`${api}/users/me`).set(auth(first));
  assert.equal(me.status, 200);
  assert.equal(me.body.data.mobile, '+919876543210');
  const reused = await post('/auth/otp/verify', { mobile, code, name: 'Asha Rawat' });
  assert.equal(reused.status, 401);
  assert.equal(reused.body.error.code, 'OTP_INVALID');
  assert.equal(await ctx.models.User.countDocuments({ mobile: '+919876543210' }), 1);
});
test('a returning number signs in to the same account without a name', async () => {
  await back('+919876543210', { lastSentAt: past(31) });
  const requested = await post('/auth/otp/request', { mobile: '9876543210', intent: 'login' });
  assert.equal(requested.status, 200);
  assert.equal(requested.body.data.isNewUser, false);
  const res = await post('/auth/otp/verify', { mobile: '9876543210', code: ctx.sent.get('+919876543210') });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.isNewUser, false);
  assert.equal(res.body.data.user._id, first.user._id);
});
test('email is optional at sign-up and the new account is ready to book', async () => {
  const mobile = '9988776655';
  const data = await otpLogin(ctx, mobile, 'Ravi Kumar', { age: 41, sex: 'male' });
  assert.equal(data.isNewUser, true);
  assert.equal(data.user.email, undefined);
  assert.equal(data.user.profileCompleted, true);
  const eligibility = await request(ctx.app).get(`${api}/users/me/booking-eligibility`).set(auth(data));
  assert.equal(eligibility.body.data.profileCompleted, true);
  assert.equal(eligibility.body.data.canBook, true);
  // Taking someone else's email later is a 409 too.
  const clash = await request(ctx.app).patch(`${api}/users/me`).set(auth(data)).send({ email: 'asha@example.com' });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.error.code, 'EMAIL_TAKEN');
});
test('expired codes and too many attempts are rejected', async () => {
  const mobile = '9123456780',
    normalized = '+919123456780';
  assert.equal((await post('/auth/otp/request', { mobile })).status, 200);
  await back(normalized, { expiresAt: past(1) });
  const expired = await post('/auth/otp/verify', { mobile, code: ctx.sent.get(normalized), name: 'Late' });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error.code, 'OTP_EXPIRED');
  await back(normalized, { lastSentAt: past(31) });
  assert.equal((await post('/auth/otp/request', { mobile })).status, 200);
  const code = ctx.sent.get(normalized),
    bad = code === '999999' ? '888888' : '999999';
  for (let i = 0; i < 4; i++) assert.equal((await post('/auth/otp/verify', { mobile, code: bad })).status, 401);
  const fifth = await post('/auth/otp/verify', { mobile, code: bad });
  assert.equal(fifth.status, 429);
  assert.equal(fifth.body.error.code, 'OTP_TOO_MANY_ATTEMPTS');
  const right = await post('/auth/otp/verify', { mobile, code, name: 'Too Late' });
  assert.equal(right.status, 429);
  assert.equal(right.body.error.code, 'OTP_TOO_MANY_ATTEMPTS');
});
test('each number gets a limited number of codes per hour', async () => {
  await back('+919123456780', { lastSentAt: past(31), sendsInWindow: 5, windowStartedAt: past(600) });
  const res = await post('/auth/otp/request', { mobile: '9123456780' });
  assert.equal(res.status, 429);
  assert.equal(res.body.error.code, 'OTP_RATE_LIMITED');
});
test('email accounts and mobile accounts coexist; profile edits and preferences save', async () => {
  const registered = await post('/auth/register', { email: 'owner@example.com', password: 'Test-password-123' });
  assert.equal(registered.status, 201);
  assert.match(registered.body.data.user.myTurnId, /^MT\d{6}$/);
  assert.equal((await post('/auth/login', { email: 'owner@example.com', password: 'Test-password-123' })).status, 200);
  assert.equal((await post('/auth/login', { email: 'admin@example.com', password: 'Admin-password-123' })).status, 200);
  const edited = await request(ctx.app)
    .patch(`${api}/users/me`)
    .set(auth(first))
    .send({ name: 'Asha R', city: 'Dehradun', preferences: { turnAlerts: false } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.city, 'Dehradun');
  assert.equal(edited.body.data.preferences.turnAlerts, false);
  assert.equal(
    (
      await request(ctx.app)
        .patch(`${api}/users/me`)
        .set(auth(first))
        .send({ roles: ['admin'] })
    ).status,
    422,
  );
});
test('SMS failures do not leave a usable code or a cooldown', async () => {
  const original = ctx.sms.sendOtp;
  ctx.sms.sendOtp = async () => {
    const { ApiError } = await import('../src/common/errors.js');
    throw new ApiError(502, 'SMS_FAILED', 'down');
  };
  try {
    assert.equal((await post('/auth/otp/request', { mobile: '9000000001' })).status, 502);
  } finally {
    ctx.sms.sendOtp = original;
  }
  assert.equal((await post('/auth/otp/request', { mobile: '9000000001' })).status, 200);
});
test('per-IP limits stop bulk code requests', async () => {
  let limited;
  for (let i = 0; i < 25 && !limited; i++) {
    const res = await post('/auth/otp/request', { mobile: `70000000${String(i).padStart(2, '0')}` });
    if (res.status === 429) limited = res;
  }
  assert.ok(limited, 'expected a 429');
});
test('SMS_PROVIDER=response (test mode) returns the code as testCode and it signs the user in', async () => {
  const { createSmsGateway } = await import('../src/modules/auth/sms.gateway.js');
  const { requestOtp } = await import('../src/modules/auth/otp.service.js');
  const testMode = createSmsGateway('response');
  const res = await requestOtp({ mobile: '+919811122233', purpose: 'signup' }, testMode);
  assert.match(res.testCode, /^\d{6}$/);
  assert.equal(res.isNewUser, true);
  const verify = await post('/auth/otp/verify', {
    mobile: '9811122233',
    code: res.testCode,
    name: 'Test Mode',
    age: 30,
    gender: 'male',
    password: 'Secret123',
  });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  assert.ok(verify.body.data.accessToken);
  // Other drivers never expose the code.
  assert.equal('testCode' in (await requestOtp({ mobile: '+919811144455' }, ctx.sms)), false);
});

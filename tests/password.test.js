// Mobile + password accounts: sign-up with a "signup" code, login by mobile, "Forgot password" with a "reset" code,
// and the shared field rules (common/http.js) whose messages the web and Android apps show word for word.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { start, stop, api, auth, otpLogin } from './helpers.js';
import { mobile, newPassword, optionalEmail, personName, age, MESSAGES } from '../src/common/http.js';
let ctx, legacy, created;
const post = (path, body) => request(ctx.app).post(`${api}${path}`).send(body);
const past = (seconds) => new Date(Date.now() - seconds * 1000);
// Lets a number ask for another code at once (skips the 30-second resend cooldown).
const cooled = (number) => ctx.models.OtpChallenge.updateOne({ mobile: number }, { $set: { lastSentAt: past(31) } });
const me = (session) => request(ctx.app).get(`${api}/users/me`).set(auth(session));
const fieldErrors = (res) => Object.fromEntries(res.body.error.details.map((d) => [d.field, d.message]));
const issue = (schema, value) => {
  const r = schema.safeParse(value);
  return r.success ? null : r.error.issues.map((i) => i.message);
};
const PASSWORD = 'Asha-pass-2026',
  NEW_PASSWORD = 'Brand-new-pass-7';
before(
  async () => {
    ctx = await start();
  },
  { timeout: 240000 },
);
after(() => stop(ctx?.repl));

test('field rules: mobile, password, email, name and age give one shared message each', () => {
  for (const value of ['+91 98765 43210', '+919876543210', '98765 43210', '98765-43210', '09876543210', '919876543210'])
    assert.equal(mobile.parse(value), '+919876543210', value);
  for (const value of ['12345', '98765432101', '', '+91 98765 43210 1234567890', undefined, 9876543210])
    assert.deepEqual(issue(mobile, value), [MESSAGES.mobileLength], String(value));
  for (const value of ['5876543210', '0987654321', '+91 58765 43210'])
    assert.deepEqual(issue(mobile, value), [MESSAGES.mobileStart], value);
  assert.equal(MESSAGES.mobileLength, 'Enter your 10-digit mobile number.');
  assert.equal(MESSAGES.mobileStart, 'Mobile number should start with 6, 7, 8 or 9.');

  for (const value of ['abcdefg1', 'a1'.repeat(36), 'Pass word 9', 'पासवर्ड1234'])
    assert.equal(newPassword.parse(value), value);
  for (const value of ['abc12', '', undefined])
    assert.deepEqual(issue(newPassword, value), ['Password must be at least 8 characters.'], String(value));
  for (const value of ['abcdefgh', '12345678', '--------'])
    assert.deepEqual(issue(newPassword, value), ['Use at least one letter and one number.'], value);
  assert.deepEqual(issue(newPassword, 'a1'.repeat(37)), ['Password must be at most 72 characters.']);
  assert.deepEqual(issue(newPassword, ' abcdefg1'), ["Password can't start or end with a space."]);
  assert.deepEqual(issue(newPassword, 'abcdefg1 '), ["Password can't start or end with a space."]);

  assert.equal(optionalEmail.parse(' Asha@Example.COM '), 'asha@example.com');
  for (const value of ['', '   ', undefined]) assert.equal(optionalEmail.parse(value), undefined);
  for (const value of ['not-an-email', 'asha@example', 'a@b.c', 'asha@@example.com', `${'a'.repeat(250)}@x.com`])
    assert.deepEqual(
      issue(optionalEmail, value),
      ["This email doesn't look right. Check it or leave it empty."],
      value,
    );

  assert.equal(personName.parse('  asha   rawat '), 'asha rawat');
  for (const value of ["D'Souza-Smith Jr.", 'आशा देवी']) assert.equal(personName.parse(value), value);
  for (const value of ['', '   ', 'Asha123', '-Asha', undefined])
    assert.deepEqual(issue(personName, value), ['Please enter your full name.'], String(value));
  for (const value of ['A', 'A.'])
    assert.deepEqual(issue(personName, value), ['Name should be at least 2 letters.'], value);

  assert.deepEqual(issue(age, 0), ['Age should be between 1 and 120.']);
  assert.deepEqual(issue(age, 2.5), ['Age should be between 1 and 120.']);
  assert.deepEqual(issue(age, '30'), ['Please enter your age.']);
});

test('signup purpose with a number that already has an account → 409 MOBILE_TAKEN, no code sent', async () => {
  legacy = await otpLogin(ctx, '9811100001', 'Old Account');
  const before = await ctx.models.OtpChallenge.findOne({ mobile: '+919811100001' }).lean();
  ctx.sent.delete('+919811100001');
  await cooled('+919811100001');
  const res = await post('/auth/otp/request', { mobile: '98111 00001', purpose: 'signup' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'MOBILE_TAKEN');
  assert.equal(res.body.error.message, 'This number already has an account. Please log in.');
  assert.equal(ctx.sent.has('+919811100001'), false);
  const after = await ctx.models.OtpChallenge.findOne({ mobile: '+919811100001' }).select('+codeHash').lean();
  assert.equal(after.sendsInWindow, before.sendsInWindow);
  assert.ok(after.consumedAt);
});

test('reset purpose with an unknown number → 404 ACCOUNT_NOT_FOUND, no code sent', async () => {
  const res = await post('/auth/otp/request', { mobile: '9811100002', purpose: 'reset' });
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'ACCOUNT_NOT_FOUND');
  assert.equal(res.body.error.message, "We couldn't find an account with this number. Create one instead.");
  assert.equal(ctx.sent.has('+919811100002'), false);
  assert.equal(await ctx.models.OtpChallenge.countDocuments({ mobile: '+919811100002' }), 0);
  const bad = await post('/auth/otp/request', { mobile: '9811100002', purpose: 'login' });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
});

test('sign-up with a "signup" code needs a password; the code survives errors; the account stores a bcrypt hash', async () => {
  const requested = await post('/auth/otp/request', { mobile: '+91 98113 00003', purpose: 'signup' });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  // TEMPORARY (owner decision 2026-10-06, commit 269c518): every OTP response includes `otp` until SMS is set up.
  const { otp, ...requestedData } = requested.body.data;
  assert.deepEqual(requestedData, { mobile: '+919811300003', expiresIn: 300, resendIn: 30, isNewUser: true });
  assert.equal(otp, ctx.sent.get('+919811300003'));
  const mobileNumber = '9811300003',
    code = ctx.sent.get('+919811300003');
  const details = { mobile: mobileNumber, code, name: 'Asha Rawat', age: 30, gender: 'female' };
  const noPassword = await post('/auth/otp/verify', details);
  assert.equal(noPassword.status, 422);
  assert.equal(noPassword.body.error.code, 'SIGNUP_DETAILS_REQUIRED');
  assert.deepEqual(noPassword.body.error.details, { missing: ['password'], isNewUser: true });
  assert.equal(
    noPassword.body.error.message,
    'Please enter your name, age, gender and a password to create your account.',
  );
  const bare = await post('/auth/otp/verify', { mobile: mobileNumber, code });
  assert.deepEqual(bare.body.error.details.missing, ['name', 'age', 'sex', 'password']);
  const challenge = await ctx.models.OtpChallenge.findOne({ mobile: '+919811300003' }).lean();
  assert.equal(challenge.consumedAt, undefined);
  assert.equal(challenge.purpose, 'signup');
  // Bad values are 422 VALIDATION_ERROR with the shared field message (checked before the code, so no attempt is used).
  const cases = [
    [{ password: 'short1' }, 'password', 'Password must be at least 8 characters.'],
    [{ password: 'abcdefgh' }, 'password', 'Use at least one letter and one number.'],
    [{ password: ' abcdefg1' }, 'password', "Password can't start or end with a space."],
    [{ password: PASSWORD, name: 'A' }, 'name', 'Name should be at least 2 letters.'],
    [{ password: PASSWORD, name: 'Asha 2' }, 'name', 'Please enter your full name.'],
    [
      { password: PASSWORD, email: 'asha@example' },
      'email',
      "This email doesn't look right. Check it or leave it empty.",
    ],
    [{ password: PASSWORD, age: 0 }, 'age', 'Age should be between 1 and 120.'],
    [{ password: PASSWORD, gender: 'unknown' }, 'gender', 'Please choose one.'],
    [{ password: PASSWORD, mobile: '5811300003' }, 'mobile', 'Mobile number should start with 6, 7, 8 or 9.'],
    [{ password: PASSWORD, code: '12345' }, 'code', 'Enter the 6-digit code.'],
  ];
  for (const [change, field, message] of cases) {
    const res = await post('/auth/otp/verify', { ...details, ...change });
    assert.equal(res.status, 422, JSON.stringify(change));
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
    assert.equal(fieldErrors(res)[field], message, JSON.stringify(change));
  }
  const res = await post('/auth/otp/verify', { ...details, email: '  ', password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  created = res.body.data;
  assert.equal(created.isNewUser, true);
  assert.equal(created.user.mobile, '+919811300003');
  assert.equal(created.user.profileCompleted, true);
  assert.ok(created.user.mobileVerifiedAt);
  assert.equal(created.user.email, undefined);
  assert.equal(created.user.passwordHash, undefined);
  assert.ok(created.accessToken && /^[a-f\d]{96}$/.test(created.refreshToken) && created.expiresIn > 0);
  const stored = await ctx.models.User.findById(created.user._id).select('+passwordHash').lean();
  assert.match(stored.passwordHash, /^\$2[aby]\$12\$/);
  assert.ok(await bcrypt.compare(PASSWORD, stored.passwordHash));
});

test('login by mobile + password; wrong details are one 401; email login still works', async () => {
  for (const spelling of ['9811300003', '+91 98113 00003', '098113-00003']) {
    const res = await post('/auth/login', { mobile: spelling, password: PASSWORD });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.user._id, created.user._id);
    assert.ok(res.body.data.accessToken && res.body.data.refreshToken && res.body.data.expiresIn > 0);
    assert.equal(res.body.data.user.passwordHash, undefined);
  }
  for (const body of [
    { mobile: '9811300003', password: 'Wrong-pass-1' },
    { mobile: '9811300003', password: 'x' },
    { mobile: '9811399999', password: PASSWORD },
  ]) {
    const res = await post('/auth/login', body);
    assert.equal(res.status, 401, JSON.stringify(body));
    assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
    assert.equal(res.body.error.message, 'Mobile number or password is incorrect.');
  }
  for (const body of [
    { password: PASSWORD },
    { mobile: '9811300003', email: 'admin@example.com', password: PASSWORD },
    { mobile: '9811300003', password: '' },
    { mobile: '12345', password: PASSWORD },
  ]) {
    const res = await post('/auth/login', body);
    assert.equal(res.status, 422, JSON.stringify(body));
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  }
  assert.equal(
    fieldErrors(await post('/auth/login', { mobile: '9811300003', password: '' })).password,
    'Please enter your password.',
  );
  assert.equal((await post('/auth/login', { email: 'admin@example.com', password: 'Admin-password-123' })).status, 200);
  const wrongEmail = await post('/auth/login', { email: 'admin@example.com', password: 'Wrong-password-1' });
  assert.equal(wrongEmail.status, 401);
  assert.equal(wrongEmail.body.error.message, 'Email or password is incorrect');
});

test('an account made with a code only gets 409 PASSWORD_NOT_SET at mobile login', async () => {
  const res = await post('/auth/login', { mobile: '9811100001', password: 'Any-pass-123' });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'PASSWORD_NOT_SET');
  assert.equal(res.body.error.message, "Set a password to continue. We'll send a code to your mobile.");
});

test('reset sets the password, ends the other sessions and signs in', async () => {
  assert.equal((await me(legacy)).status, 200);
  await cooled('+919811100001');
  const requested = await post('/auth/otp/request', { mobile: '9811100001', purpose: 'reset' });
  assert.equal(requested.status, 200);
  assert.equal(requested.body.data.isNewUser, false);
  const code = ctx.sent.get('+919811100001');
  const weak = await post('/auth/password/reset', { mobile: '9811100001', code, password: 'password' });
  assert.equal(weak.status, 422);
  assert.equal(fieldErrors(weak).password, 'Use at least one letter and one number.');
  const missing = await post('/auth/password/reset', { mobile: '9811100001', code });
  assert.equal(missing.status, 422);
  assert.equal(fieldErrors(missing).password, 'Password must be at least 8 characters.');
  const wrong = await post('/auth/password/reset', {
    mobile: '9811100001',
    code: code === '000000' ? '111111' : '000000',
    password: NEW_PASSWORD,
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.error.code, 'OTP_INVALID');
  assert.equal(wrong.body.error.details.attemptsLeft, 4);
  const res = await post('/auth/password/reset', { mobile: '9811100001', code, password: NEW_PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const session = res.body.data;
  assert.equal(session.user._id, legacy.user._id);
  assert.equal(session.user.passwordHash, undefined);
  assert.ok(session.accessToken && /^[a-f\d]{96}$/.test(session.refreshToken) && session.expiresIn > 0);
  assert.equal((await me(session)).status, 200);
  const oldAccess = await me(legacy);
  assert.equal(oldAccess.status, 401);
  assert.equal(oldAccess.body.error.code, 'INVALID_TOKEN');
  const oldRefresh = await post('/auth/refresh', { refreshToken: legacy.refreshToken });
  assert.equal(oldRefresh.status, 401);
  assert.equal(oldRefresh.body.error.code, 'INVALID_REFRESH_TOKEN');
  assert.equal((await post('/auth/refresh', { refreshToken: session.refreshToken })).status, 200);
  assert.equal((await post('/auth/login', { mobile: '9811100001', password: NEW_PASSWORD })).status, 200);
  const reused = await post('/auth/password/reset', { mobile: '9811100001', code, password: 'Another-pass-8' });
  assert.equal(reused.status, 401);
  assert.equal(reused.body.error.code, 'OTP_INVALID');
});

test('codes are scoped by purpose: reset codes cannot sign in, signup and legacy codes cannot reset', async () => {
  await cooled('+919811300003');
  assert.equal((await post('/auth/otp/request', { mobile: '9811300003', purpose: 'reset' })).status, 200);
  const resetCode = ctx.sent.get('+919811300003');
  const asLogin = await post('/auth/otp/verify', { mobile: '9811300003', code: resetCode });
  assert.equal(asLogin.status, 401);
  assert.equal(asLogin.body.error.code, 'OTP_INVALID');
  // The refused use did not spend the reset code.
  assert.equal(
    (await post('/auth/password/reset', { mobile: '9811300003', code: resetCode, password: NEW_PASSWORD })).status,
    200,
  );

  assert.equal((await post('/auth/otp/request', { mobile: '9811300004', purpose: 'signup' })).status, 200);
  const signupCode = ctx.sent.get('+919811300004');
  const asReset = await post('/auth/password/reset', {
    mobile: '9811300004',
    code: signupCode,
    password: NEW_PASSWORD,
  });
  assert.equal(asReset.status, 401);
  assert.equal(asReset.body.error.code, 'OTP_INVALID');
  assert.equal(
    (
      await post('/auth/otp/verify', {
        mobile: '9811300004',
        code: signupCode,
        name: 'Ravi Kumar',
        age: 41,
        gender: 'male',
        password: PASSWORD,
      })
    ).status,
    200,
  );

  // A code requested without a purpose (older clients) still signs in, but cannot reset.
  await cooled('+919811300003');
  assert.equal((await post('/auth/otp/request', { mobile: '9811300003' })).status, 200);
  const legacyCode = ctx.sent.get('+919811300003');
  assert.equal((await ctx.models.OtpChallenge.findOne({ mobile: '+919811300003' }).lean()).purpose, undefined);
  const legacyReset = await post('/auth/password/reset', {
    mobile: '9811300003',
    code: legacyCode,
    password: PASSWORD,
  });
  assert.equal(legacyReset.status, 401);
  assert.equal(legacyReset.body.error.code, 'OTP_INVALID');
  const legacyLogin = await post('/auth/otp/verify', { mobile: '9811300003', code: legacyCode });
  assert.equal(legacyLogin.status, 200);
  assert.equal(legacyLogin.body.data.isNewUser, false);
  assert.equal(legacyLogin.body.data.user._id, created.user._id);
});

// Admin accounts are signed in on one device at a time: a new sign-in ends every other session of the account, whose
// access tokens then fail with 401 SESSION_REPLACED (and refresh with INVALID_REFRESH_TOKEN). Customers and businesses
// keep every device signed in.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { start, stop, api, auth, otpLogin } from './helpers.js';

let ctx;
const login = () =>
  request(ctx.app).post(`${api}/auth/login`).send({ email: 'admin@example.com', password: 'Admin-password-123' });
const me = (user) => request(ctx.app).get(`${api}/users/me`).set(auth(user));
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data;
};
const fails = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.error.code, code);
  return res.body.error;
};

before(
  async () => {
    ctx = await start();
  },
  { timeout: 240000 },
);
after(() => stop(ctx?.repl));

test('an admin signing in on a second device signs the first one out (SESSION_REPLACED); refresh fails too', async () => {
  const first = ok(await login());
  ok(await me(first));
  const second = ok(await login());
  ok(await me(second));
  const replaced = fails(await me(first), 401, 'SESSION_REPLACED');
  assert.match(replaced.message, /signed in on another device/);
  fails(
    await request(ctx.app).post(`${api}/auth/refresh`).send({ refreshToken: first.refreshToken }),
    401,
    'INVALID_REFRESH_TOKEN',
  );
  ok(await me(second)); // the newest device keeps working
});

test('a customer signed in on two devices keeps both sessions', async () => {
  const phoneA = await otpLogin(ctx, '9870000001', 'Two Phones');
  // a second session for the same account (here through refresh: the OTP route has a 30 s cooldown)
  const phoneB = ok(await request(ctx.app).post(`${api}/auth/refresh`).send({ refreshToken: phoneA.refreshToken }));
  ok(await me(phoneA)); // the first device is still signed in
  ok(await me(phoneB));
});

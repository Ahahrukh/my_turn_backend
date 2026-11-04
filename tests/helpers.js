// Shared setup for the OTP and queue suites: in-memory replica set, seeded catalog, app with a capturing SMS gateway.
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
export const api = '/api/v1';
export const auth = (user) => ({ Authorization: `Bearer ${user.accessToken}` });
const servers = new Set();
/**
 * The app on its own server, listening on 127.0.0.1 only. supertest's `request(app)` listens on the `::` wildcard and
 * then connects to 127.0.0.1; on macOS that port may already be bound on 127.0.0.1 by another local process (a dev
 * server, Gradle…), which then answers instead (empty `{}` 404s). Binding 127.0.0.1 itself rules that out. The server
 * keeps `locals`, so tests can still reach `app.locals`. Closed by `closeServers()` (and `stop()`).
 */
export async function loopback(app) {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.locals = app.locals;
  servers.add(server);
  return server;
}
export async function closeServers() {
  await Promise.all(
    [...servers].map((server) => {
      servers.delete(server);
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
}
/** In-memory replica set + seeded catalog + app. Never import src modules that read src/config/env.js before this runs. */
export async function start(env = {}, adapters = {}) {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    JWT_SECRET: 'test-queue-secret-with-at-least-32-characters',
    LOG_LEVEL: 'silent',
    API_RATE_LIMIT_PER_MINUTE: '100000', // every suite calls from 127.0.0.1; the sign-in limiters still apply
    ...env,
  });
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGODB_URI = repl.getUri('my_turn_queue_test');
  // Safety: if src/config/env.js was imported before this point (a test file importing an env-reading module at the
  // top level), it parsed .env's MONGODB_URI and the suite would talk to that database. Refuse to run.
  const { env: parsed } = await import('../src/config/env.js');
  if (parsed.MONGODB_URI !== process.env.MONGODB_URI || parsed.NODE_ENV !== 'test') {
    await repl.stop();
    throw new Error(
      'src/config/env.js was loaded before the test environment was set; import env-reading modules inside the test (after start()).',
    );
  }
  const { connectDatabase } = await import('../src/config/database.js');
  await connectDatabase();
  const { seed } = await import('../scripts/seed.js');
  await seed({ email: 'admin@example.com', password: 'Admin-password-123' });
  const { createApp } = await import('../src/app.js');
  const sent = new Map();
  const sms = {
    sendOtp: async (mobile, code) => {
      sent.set(mobile, code);
    },
  };
  // `adapters` may be a function, called once the test environment is set (so it can import env-reading modules).
  const app = createApp({
    sms,
    gateway: { createOrder: async () => ({ id: 'order_test' }), fetchPayment: async () => null },
    ai: {},
    ...(typeof adapters === 'function' ? await adapters() : adapters),
  });
  return {
    repl,
    app: await loopback(app),
    sent,
    sms,
    models: await import('../src/models/index.js'),
    env: (await import('../src/config/env.js')).env,
  };
}
/** Pins the API clock (src/common/time.js) to `iso`; call with no argument to restore the real clock. */
export async function pinClock(iso) {
  const { setClock } = await import('../src/common/time.js');
  setClock(iso ? () => new Date(iso) : undefined);
}
export async function stop(repl) {
  await closeServers();
  await mongoose.disconnect();
  await repl?.stop();
}
/** Signs a mobile number in (or up, with `name`: age and sex default to 30 / "other") through the real OTP endpoints. */
export async function otpLogin(ctx, mobile, name, details = {}) {
  const requested = await request(ctx.app).post(`${api}/auth/otp/request`).send({ mobile });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  const normalized = requested.body.data.mobile;
  const verified = await request(ctx.app)
    .post(`${api}/auth/otp/verify`)
    .send({ mobile, code: ctx.sent.get(normalized), ...(name ? { name, age: 30, sex: 'other', ...details } : {}) });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified.body.data;
}

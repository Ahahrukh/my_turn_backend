// Shared setup for the OTP and queue suites: in-memory replica set, seeded catalog, app with a capturing SMS gateway.
import assert from 'node:assert/strict';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
export const api = '/api/v1';
export const auth = user => ({ Authorization: `Bearer ${user.accessToken}` });
export async function start(env = {}) {
  Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'test-queue-secret-with-at-least-32-characters', LOG_LEVEL: 'silent', ...env });
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGODB_URI = repl.getUri('my_turn_queue_test');
  const { connectDatabase } = await import('../src/config/database.js'); await connectDatabase();
  const { seed } = await import('../scripts/seed.js'); await seed({ email: 'admin@example.com', password: 'Admin-password-123' });
  const { createApp } = await import('../src/app.js');
  const sent = new Map();
  const sms = { sendOtp: async (mobile, code) => { sent.set(mobile, code); } };
  const app = createApp({ sms, gateway: { createOrder: async () => ({ id: 'order_test' }), fetchPayment: async () => null }, ai: {} });
  return { repl, app, sent, sms, models: await import('../src/models/index.js'), env: (await import('../src/config/env.js')).env };
}
/** Pins the API clock (src/common/time.js) to `iso`; call with no argument to restore the real clock. */
export async function pinClock(iso) {
  const { setClock } = await import('../src/common/time.js');
  setClock(iso ? () => new Date(iso) : undefined);
}
export async function stop(repl) { await mongoose.disconnect(); await repl?.stop(); }
/** Signs a mobile number in (or up, with `name`: age and sex default to 30 / "other") through the real OTP endpoints. */
export async function otpLogin(ctx, mobile, name, details = {}) {
  const requested = await request(ctx.app).post(`${api}/auth/otp/request`).send({ mobile });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  const normalized = requested.body.data.mobile;
  const verified = await request(ctx.app).post(`${api}/auth/otp/verify`).send({ mobile, code: ctx.sent.get(normalized), ...(name ? { name, age: 30, sex: 'other', ...details } : {}) });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified.body.data;
}

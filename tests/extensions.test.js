import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { closeServers, loopback } from './helpers.js';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-extensions-secret-more-than-32-characters';
process.env.MONGODB_URI = 'mongodb://127.0.0.1/test';
process.env.LOG_LEVEL = 'silent';
let repl,
  app,
  models,
  admin,
  patient,
  stranger,
  aiCalls = [],
  failAI = false,
  chatGate;
const auth = (user) => ({ Authorization: `Bearer ${user.accessToken}` });
const api = '/api/v1';
async function login(email, password = 'Testing-password-123') {
  const res = await request(app).post(`${api}/auth/login`).send({ email, password });
  assert.equal(res.status, 200);
  return res.body.data;
}
async function register(email) {
  const res = await request(app).post(`${api}/auth/register`).send({ email, password: 'Testing-password-123' });
  assert.equal(res.status, 201);
  return res.body.data;
}
before(async () => {
  repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGODB_URI = repl.getUri();
  const { connectDatabase } = await import('../src/config/database.js');
  await connectDatabase();
  models = await import('../src/models/index.js');
  const { seed } = await import('../scripts/seed.js');
  await seed({ email: 'root@example.com', password: 'Testing-password-123' });
  const { createApp } = await import('../src/app.js');
  app = await loopback(
    createApp({
      ai: {
        chat: async (history) => {
          aiCalls.push(history);
          if (chatGate) await chatGate;
          if (failAI) throw new Error('upstream');
          return 'Complete your profile, then select a membership.';
        },
      },
    }),
  );
  admin = await login('root@example.com');
  patient = await register('patient@example.com');
  stranger = await register('stranger@example.com');
});
after(async () => {
  await closeServers();
  await mongoose.disconnect();
  await repl?.stop();
});
test('AI help works before profile completion, preserves history, and reuses request IDs', async () => {
  assert.equal((await request(app).post(`${api}/ai/chats`).set(auth(patient)).send({ consent: false })).status, 422);
  const created = await request(app)
    .post(`${api}/ai/chats`)
    .set(auth(patient))
    .send({ consent: true, title: 'Booking help' });
  assert.equal(created.status, 201);
  const chatId = created.body.data._id;
  const input = { message: 'How do I book?', requestId: randomUUID() };
  const send = () => request(app).post(`${api}/ai/chats/${chatId}/messages`).set(auth(patient)).send(input);
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal(aiCalls.length, 1);
  const next = await request(app)
    .post(`${api}/ai/chats/${chatId}/messages`)
    .set(auth(patient))
    .send({ message: 'What comes next?', requestId: randomUUID() });
  assert.equal(next.status, 200);
  assert.equal(aiCalls[1].length, 3);
  assert.equal(aiCalls[1][1].role, 'assistant');
  assert.equal(
    (
      await request(app)
        .post(`${api}/ai/chats/${chatId}/messages`)
        .set(auth(patient))
        .send({ ...input, message: 'Changed' })
    ).status,
    409,
  );
  assert.equal((await request(app).get(`${api}/ai/chats/${chatId}`).set(auth(stranger))).status, 404);
  assert.equal((await request(app).delete(`${api}/ai/chats/${chatId}`).set(auth(stranger))).status, 404);
  assert.equal((await request(app).delete(`${api}/ai/chats/${chatId}`).set(auth(patient))).status, 200);
  assert.equal((await request(app).get(`${api}/ai/chats/${chatId}`).set(auth(patient))).status, 404);
});
test('AI errors release the lease and failed turns can be retried', async () => {
  const created = await request(app).post(`${api}/ai/chats`).set(auth(stranger)).send({ consent: true });
  const id = created.body.data._id,
    input = { message: 'Help please', requestId: randomUUID() };
  failAI = true;
  assert.equal((await request(app).post(`${api}/ai/chats/${id}/messages`).set(auth(stranger)).send(input)).status, 503);
  assert.equal((await models.Chat.findById(id)).turns.length, 0);
  failAI = false;
  assert.equal((await request(app).post(`${api}/ai/chats/${id}/messages`).set(auth(stranger)).send(input)).status, 200);
});
test('concurrent chat sends cannot corrupt conversation order', async () => {
  const { send } = await import('../src/modules/chat/chat.service.js');
  const user = await models.User.findById(patient.user._id);
  const chat = await models.Chat.create({ user: user._id, consentAt: new Date() });
  let release, started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  chatGate = new Promise((resolve) => {
    release = resolve;
  });
  const first = send(
    user,
    String(chat._id),
    { message: 'First', requestId: randomUUID() },
    {
      chat: async () => {
        started();
        await chatGate;
        return 'First reply';
      },
    },
  );
  await entered;
  await assert.rejects(
    send(user, String(chat._id), { message: 'Second', requestId: randomUUID() }, app.locals.ai),
    (error) => error.code === 'CHAT_BUSY',
  );
  release();
  await first;
  chatGate = undefined;
  assert.equal((await models.Chat.findById(chat._id)).turns.length, 1);
});
test('notifications support unread counts, mark all and private device management', async () => {
  await models.Notification.create({ user: patient.user._id, type: 'test', title: 'Private', message: 'Hello' });
  const count = await request(app).get(`${api}/notifications/unread-count`).set(auth(patient));
  assert.ok(count.body.data.count >= 1);
  assert.equal((await request(app).patch(`${api}/notifications/read-all`).set(auth(patient))).status, 200);
  assert.equal((await request(app).get(`${api}/notifications?unreadOnly=true`).set(auth(patient))).body.data.total, 0);
  const device = await request(app)
    .put(`${api}/notifications/devices`)
    .set(auth(patient))
    .send({ token: 'test-device-token-long-enough', platform: 'android' });
  assert.equal(device.status, 200);
  assert.equal(device.body.data.token, undefined);
  assert.equal(
    (await request(app).delete(`${api}/notifications/devices/${device.body.data.id}`).set(auth(stranger))).status,
    404,
  );
  assert.equal(
    (await request(app).delete(`${api}/notifications/devices/${device.body.data.id}`).set(auth(patient))).status,
    200,
  );
});
test('push worker retries only failed devices and removes invalid tokens', async () => {
  const { deliverNext } = await import('../src/modules/notifications/push.service.js');
  await models.Notification.updateMany({}, { $set: { pushStatus: 'skipped' } });
  await models.Device.create([
    { user: patient.user._id, token: 'valid-token', platform: 'ios' },
    { user: patient.user._id, token: 'retry-token', platform: 'web' },
    { user: patient.user._id, token: 'invalid-token', platform: 'android' },
  ]);
  const notification = await models.Notification.create({
    user: patient.user._id,
    type: 'test',
    title: 'Test',
    message: 'Sensitive details',
  });
  const seen = [];
  const gateway = {
    send: async (tokens) => {
      seen.push(tokens);
      return tokens.map((token) =>
        token === 'invalid-token'
          ? { success: false, code: 'messaging/registration-token-not-registered' }
          : token === 'retry-token' && seen.length === 1
            ? { success: false, code: 'messaging/server-unavailable' }
            : { success: true },
      );
    },
  };
  assert.equal(await deliverNext(gateway), true);
  assert.equal((await models.Notification.findById(notification._id)).pushStatus, 'pending');
  assert.equal(await models.Device.countDocuments({ token: 'invalid-token' }), 0);
  await models.Notification.updateOne({ _id: notification._id }, { $set: { pushAvailableAt: new Date(0) } });
  await deliverNext(gateway);
  assert.deepEqual(seen[1], ['retry-token']);
  assert.equal((await models.Notification.findById(notification._id)).pushStatus, 'sent');
  assert.equal(await deliverNext(gateway), false);
});
test('notification claims prevent concurrent workers from sending the same job', async () => {
  const { deliverNext } = await import('../src/modules/notifications/push.service.js');
  await models.Notification.create({ user: patient.user._id, type: 'test', message: 'Concurrent' });
  let calls = 0;
  await Promise.all([
    deliverNext({
      send: async (tokens) => {
        calls++;
        return tokens.map(() => ({ success: true }));
      },
    }),
    deliverNext({
      send: async () => {
        calls++;
        return [];
      },
    }),
  ]);
  assert.equal(calls, 1);
});
test('existing administrators can add more admins; ordinary users cannot', async () => {
  const second = await register('secondadmin@example.com');
  assert.equal(
    (await request(app).post(`${api}/admin/admins`).set(auth(patient)).send({ userId: second.user._id })).status,
    403,
  );
  const promoted = await request(app).post(`${api}/admin/admins`).set(auth(admin)).send({ userId: second.user._id });
  assert.equal(promoted.status, 200);
  assert.ok(promoted.body.data.roles.includes('admin'));
  const newAdmin = await login('secondadmin@example.com');
  const list = await request(app).get(`${api}/admin/admins`).set(auth(newAdmin));
  assert.equal(list.status, 200);
  assert.equal(list.body.data.total, 2);
  assert.equal(
    (
      await request(app)
        .put(`${api}/admin/users/${newAdmin.user._id}/roles`)
        .set(auth(newAdmin))
        .send({ roles: ['user'] })
    ).status,
    409,
  );
});
test('concurrent mutual admin removal preserves at least one administrator', async () => {
  const { setRoles } = await import('../src/modules/admin/admin.service.js');
  const admins = await models.User.find({ roles: 'admin' });
  const results = await Promise.allSettled([
    setRoles(admins[0], String(admins[1]._id), { roles: ['user'] }),
    setRoles(admins[1], String(admins[0]._id), { roles: ['user'] }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await models.User.countDocuments({ roles: 'admin', active: true }), 1);
});
test('custom role managers cannot promote themselves or others to admin', async () => {
  await models.Role.create({ key: 'manager', permissions: ['roles.manage'] });
  await models.User.updateOne({ _id: patient.user._id }, { $set: { roles: ['manager'] } });
  const { setRoles } = await import('../src/modules/admin/admin.service.js');
  const actor = await models.User.findById(patient.user._id);
  await assert.rejects(
    setRoles(actor, stranger.user._id, { roles: ['admin'] }),
    (error) => error.code === 'ADMIN_REQUIRED',
  );
});

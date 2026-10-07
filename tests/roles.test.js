// Customer and business roles (user, doctor, provider) never carry admin permissions: stored ones are ignored and the
// Roles & access endpoint refuses to grant any. Also: documents after submit (optional mode) and PUBLIC_API_URL parsing.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import request from 'supertest';
import { start, stop, api, auth, otpLogin } from './helpers.js';

let ctx, admin, doctor, staffer;
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data;
};
const fails = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.error.code, code);
  return res.body.error;
};
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const put = (path, user, body) => request(ctx.app).put(`${api}${path}`).set(auth(user)).send(body);

before(
  async () => {
    ctx = await start();
    admin = ok(
      await request(ctx.app)
        .post(`${api}/auth/login`)
        .send({ email: 'admin@example.com', password: 'Admin-password-123' }),
    );
    doctor = await otpLogin(ctx, '9814400001', 'Doc Holiday', { accountType: 'business' });
    await ctx.models.User.updateOne({ _id: doctor.user._id }, { $set: { roles: ['doctor'] } });
    staffer = await otpLogin(ctx, '9814400002', 'Support Person');
  },
  { timeout: 240000 },
);
after(() => stop(ctx?.repl));

test('admin permissions stored on the doctor role are ignored: no admin data, no permissions in /users/me', async () => {
  // Simulate the 2026-10-05 incident: users.read written straight onto the doctor role.
  await ctx.models.Role.updateOne({ key: 'doctor' }, { $set: { permissions: ['users.read', 'providers.review'] } });
  try {
    fails(await get('/admin/users', doctor), 403, 'FORBIDDEN');
    fails(await get('/admin/providers?status=pending', doctor), 403, 'FORBIDDEN');
    assert.deepEqual(ok(await get('/users/me', doctor)).permissions, []);
  } finally {
    await ctx.models.Role.updateOne({ key: 'doctor' }, { $set: { permissions: [] } });
  }
});

test('Roles & access refuses admin permissions for user, doctor and provider; staff roles work; roles list says which are assignable', async () => {
  for (const key of ['user', 'doctor', 'provider']) {
    const error = fails(
      await put(`/admin/roles/${key}/permissions`, admin, { permissions: ['users.read'] }),
      422,
      'ROLE_NOT_ASSIGNABLE',
    );
    assert.match(error.message, /cannot have admin permissions/);
    ok(await put(`/admin/roles/${key}/permissions`, admin, { permissions: [] })); // clearing is always allowed
  }
  const doctorRole = await ctx.models.Role.findOne({ key: 'doctor' }).lean();
  assert.deepEqual(doctorRole.permissions, []);
  // A staff role can be granted admin permissions and works.
  ok(await put('/admin/roles/support/permissions', admin, { permissions: ['users.read'] }));
  await ctx.models.User.updateOne({ _id: staffer.user._id }, { $set: { roles: ['user', 'support'] } });
  assert.deepEqual(ok(await get('/users/me', staffer)).permissions, ['users.read']);
  ok(await get('/admin/users', staffer));
  fails(await get('/admin/providers?status=pending', staffer), 403, 'FORBIDDEN');
  const roles = ok(await get('/admin/roles?limit=100', admin)).items;
  const assignable = Object.fromEntries(roles.map((r) => [r.key, r.assignable]));
  assert.deepEqual(
    [assignable.admin, assignable.user, assignable.doctor, assignable.provider, assignable.support],
    [false, false, false, false, true],
  );
});

test('optional documents can be added, replaced and removed after submitting; not while paused', async () => {
  const owner = await otpLogin(ctx, '9814400003', 'Salon Owner', { accountType: 'business' });
  const created = ok(
    await request(ctx.app).post(`${api}/businesses/onboarding`).set(auth(owner)).send({ type: 'salon' }),
    201,
  );
  const details = {
    name: 'After Submit Salon',
    address: { line1: '1 Main Road', city: 'Pune', state: 'Maharashtra', postalCode: '411001', country: 'India' },
    location: { type: 'Point', coordinates: [73.85, 18.52] },
    hours: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '09:00', close: '18:00' })),
  };
  ok(await request(ctx.app).patch(`${api}/businesses/${created._id}`).set(auth(owner)).send(details));
  assert.equal(
    ok(await request(ctx.app).post(`${api}/businesses/${created._id}/submit`).set(auth(owner))).status,
    'pending',
  );
  const presigned = ok(
    await request(ctx.app).post(`${api}/uploads/presign`).set(auth(owner)).send({
      purpose: 'business_document',
      documentType: 'photo_id',
      contentType: 'image/png',
      sizeBytes: 8,
      fileName: 'id.png',
    }),
  );
  const url = new URL(presigned.uploadUrl);
  ok(await request(ctx.app).put(`${url.pathname}${url.search}`).set(presigned.headers).send(Buffer.from('PNGBYTES')));
  const list = ok(
    await request(ctx.app).post(`${api}/businesses/${created._id}/documents`).set(auth(owner)).send({
      documentType: 'photo_id',
      key: presigned.key,
      fileName: 'id.png',
      contentType: 'image/png',
      sizeBytes: 8,
    }),
    201,
  );
  assert.equal(list.items.length, 1);
  assert.ok(
    await ctx.models.Notification.exists({ user: admin.user._id, title: 'Document added', resourceId: created._id }),
  );
  // Optional (the default), so it can be removed even though the business is pending.
  ok(await request(ctx.app).delete(`${api}/businesses/${created._id}/documents/${list.items[0]._id}`).set(auth(owner)));
  // Paused businesses can't change documents.
  await ctx.models.Provider.updateOne({ _id: created._id }, { $set: { status: 'suspended' } });
  fails(
    await request(ctx.app).post(`${api}/uploads/presign`).set(auth(owner)).send({
      purpose: 'business_document',
      documentType: 'photo_id',
      contentType: 'image/png',
      sizeBytes: 8,
      fileName: 'id.png',
    }),
    409,
    'INVALID_STATE',
  );
});

test('PUBLIC_API_URL takes only the origin: a copied /api/v1 base is stripped, other paths stop startup', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const parse = (value) => {
    try {
      return execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "const { env } = await import('./src/config/env.js'); process.stdout.write(String(env.PUBLIC_API_URL))",
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            DOTENV_CONFIG_PATH: '/dev/null',
            NODE_ENV: 'test',
            MONGODB_URI: 'mongodb://127.0.0.1:1/x',
            JWT_SECRET: 'x'.repeat(40),
            PUBLIC_API_URL: value,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      ).toString();
    } catch (error) {
      return `ERROR ${String(error.stderr).match(/PUBLIC_API_URL: [^;\n]*/)?.[0]}`;
    }
  };
  assert.equal(parse(''), 'undefined');
  assert.equal(parse('https://api.myturnindia.com'), 'https://api.myturnindia.com');
  assert.equal(parse('https://api.myturnindia.com/'), 'https://api.myturnindia.com');
  assert.equal(parse('https://api.myturnindia.com/api/v1/'), 'https://api.myturnindia.com');
  assert.match(parse('https://api.myturnindia.com/other'), /^ERROR PUBLIC_API_URL: Use only the origin/);
  assert.match(parse('ftp://api.myturnindia.com'), /^ERROR PUBLIC_API_URL/);
});

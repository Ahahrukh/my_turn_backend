// "Joining as", business onboarding (draft → documents → submit → admin approve/reject → resubmit), uploads with the
// local driver (presign → PUT → attach → view), permission checks and public visibility. Clock pinned: Monday 12:00 IST.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';

const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const details = {
  name: 'Clear Path Lab',
  address: { line1: '4 Lab Lane', city: 'Pune', state: 'Maharashtra', postalCode: '411001', country: 'India' },
  location: { type: 'Point', coordinates: [73.85, 18.52] },
  hours: allDay,
  bio: 'Blood tests',
  consultationFeePaise: 30000,
};
const PDF = Buffer.from('%PDF-1.4 test licence'),
  PNG = Buffer.from('\x89PNG test id'),
  JPG = Buffer.from('\xff\xd8\xff test photo');
let ctx, root, admin, owner, customer, stranger, lab;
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
  assert.equal(res.body.error.code, code);
  return res.body.error;
};
const pathOf = (url) => {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
};
const presign = (user, documentType, contentType, sizeBytes, extra = {}) =>
  post('/uploads/presign', user, {
    purpose: 'business_document',
    documentType,
    contentType,
    sizeBytes,
    fileName: `${documentType}.bin`,
    ...extra,
  });
/** presign → PUT the bytes → attach. Returns the document list. */
async function upload(user, business, documentType, contentType, body) {
  const signed = ok(await presign(user, documentType, contentType, body.length));
  ok(await request(ctx.app).put(pathOf(signed.uploadUrl)).set(signed.headers).send(body));
  return ok(
    await post(`/businesses/${business._id}/documents`, user, {
      documentType,
      key: signed.key,
      fileName: `${documentType}.file`,
      contentType,
      sizeBytes: body.length,
    }),
    201,
  );
}

before(
  async () => {
    root = await mkdtemp(join(tmpdir(), 'myturn-uploads-'));
    // These tests check the full rules, so documents are required here; the optional default is tested at the end.
    ctx = await start({ BUSINESS_DOCUMENTS_REQUIRED: 'true', PUBLIC_API_URL: '' }, async () => {
      const { createLocalStorage } = await import('../src/modules/uploads/storage.js');
      return { storage: createLocalStorage({ root }) };
    });
    await pinClock('2026-10-05T06:30:00.000Z');
    admin = ok(
      await request(ctx.app)
        .post(`${api}/auth/login`)
        .send({ email: 'admin@example.com', password: 'Admin-password-123' }),
    );
    owner = await otpLogin(ctx, '9813300000', 'Lab Owner', { accountType: 'business' });
    customer = await otpLogin(ctx, '9813300001', 'Lab Customer');
    stranger = await otpLogin(ctx, '9813300002', 'Someone Else');
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
  await rm(root, { recursive: true, force: true });
});

test('"Joining as" is stored as accountIntent (customer by default)', async () => {
  assert.equal(owner.user.accountIntent, 'business');
  assert.equal(customer.user.accountIntent, 'customer');
  const requested = ok(await request(ctx.app).post(`${api}/auth/otp/request`).send({ mobile: '9813300009' }));
  fails(
    await request(ctx.app)
      .post(`${api}/auth/otp/verify`)
      .send({
        mobile: '9813300009',
        code: ctx.sent.get(requested.mobile),
        name: 'Bad Type',
        age: 30,
        sex: 'other',
        accountType: 'admin',
      }),
    422,
    'VALIDATION_ERROR',
  );
});

test('a draft starts from the type; it is resumable and never public', async () => {
  fails(await post('/businesses/onboarding', owner, { name: 'No type' }), 422, 'VALIDATION_ERROR');
  fails(await post('/businesses/onboarding', owner, { type: 'spa' }), 422, 'INVALID_TYPE');
  lab = ok(await post('/businesses/onboarding', owner, { type: 'lab' }), 201);
  assert.deepEqual(
    [lab.status, lab.phone, lab.ownerName, lab.slotMinutes],
    ['draft', '+919813300000', 'Lab Owner', 10],
  );
  assert.match(lab.businessCode, /^BUS\d{6}$/);
  assert.deepEqual(lab.onboarding.missingDetails, ['name', 'address', 'location']);
  assert.deepEqual(
    lab.onboarding.missingDocuments.map((d) => d.key),
    ['lab_licence', 'photo_id', 'lab_photo'],
  );
  assert.equal(lab.onboarding.canSubmit, false);
  assert.equal(lab.onboarding.canEdit, true);
  const again = fails(await post('/businesses/onboarding', owner, { type: 'salon' }), 409, 'BUSINESS_EXISTS');
  assert.deepEqual(again.details, { businessId: lab._id, status: 'draft' });
  assert.equal(ok(await get('/businesses/mine', owner)).owned[0].status, 'draft');
  // Not public, not bookable, and the dashboard endpoints need approval.
  fails(await get(`/businesses/${lab._id}`, customer), 404, 'NOT_FOUND');
  fails(await get(`/businesses/${lab._id}/slots`, customer), 404, 'NOT_FOUND');
  fails(
    await post(`/businesses/${lab._id}/tokens`, customer, { idempotencyKey: randomUUID() }),
    404,
    'BUSINESS_UNAVAILABLE',
  );
  fails(await get(`/businesses/${lab._id}/tokens`, owner), 404, 'PROVIDER_UNAVAILABLE');
  fails(await patch(`/businesses/${lab._id}/availability`, owner, { available: false }), 404, 'PROVIDER_UNAVAILABLE');
});

test('required documents come from the type; submit lists what is missing', async () => {
  const required = ok(await get(`/businesses/${lab._id}/required-documents`, owner));
  assert.equal(required.typeLabel, 'Lab');
  assert.deepEqual(
    required.requiredDocuments.map((d) => [d.key, d.required, d.uploaded]),
    [
      ['lab_licence', true, false],
      ['photo_id', true, false],
      ['lab_photo', true, false],
    ],
  );
  assert.ok(required.requiredDocuments.every((d) => d.label && d.help));
  fails(await get(`/businesses/${lab._id}/required-documents`, stranger), 403, 'FORBIDDEN');
  const missingDetails = fails(await post(`/businesses/${lab._id}/submit`, owner), 422, 'DETAILS_MISSING');
  assert.deepEqual(missingDetails.details.missing, ['name', 'address', 'location']);
  lab = ok(await patch(`/businesses/${lab._id}`, owner, details));
  assert.deepEqual(lab.onboarding.missingDetails, []);
  const missingDocs = fails(await post(`/businesses/${lab._id}/submit`, owner), 422, 'DOCUMENTS_MISSING');
  assert.deepEqual(
    missingDocs.details.missing.map((d) => d.key),
    ['lab_licence', 'photo_id', 'lab_photo'],
  );
  assert.match(missingDocs.message, /^Please upload: Lab registration/);
});

test('presign validates the purpose, type, size and document type, and only for your own editable business', async () => {
  fails(
    await post('/uploads/presign', owner, {
      purpose: 'avatar',
      documentType: 'photo_id',
      contentType: 'image/png',
      sizeBytes: 10,
      fileName: 'x.png',
    }),
    422,
    'VALIDATION_ERROR',
  );
  fails(await presign(owner, 'photo_id', 'image/gif', 10), 422, 'UNSUPPORTED_FILE_TYPE');
  fails(await presign(owner, 'photo_id', 'image/png', 10 * 1024 * 1024 + 1), 422, 'FILE_TOO_LARGE');
  fails(await presign(owner, 'medical_registration', 'application/pdf', 10), 422, 'INVALID_DOCUMENT_TYPE');
  fails(await presign(stranger, 'photo_id', 'image/png', 10), 404, 'BUSINESS_NOT_FOUND');
  fails(await presign(stranger, 'photo_id', 'image/png', 10, { businessId: lab._id }), 403, 'OWNER_REQUIRED');
  fails(await request(ctx.app).post(`${api}/uploads/presign`).send({}), 401, 'UNAUTHENTICATED');
  const signed = ok(await presign(owner, 'lab_licence', 'application/pdf', PDF.length));
  assert.deepEqual(
    [signed.driver, signed.method, signed.expiresIn, signed.maxBytes, signed.businessId],
    ['local', 'PUT', 300, 10485760, lab._id],
  );
  assert.deepEqual(signed.headers, { 'Content-Type': 'application/pdf' });
  assert.match(signed.key, new RegExp(`^businesses/${lab._id}/lab_licence/[0-9a-f-]{36}\\.pdf$`));
});

test('local driver round trip: signed PUT, attach after verifying the file, view with permission checks', async () => {
  const signed = ok(await presign(owner, 'lab_licence', 'application/pdf', PDF.length));
  const url = pathOf(signed.uploadUrl);
  fails(
    await request(ctx.app)
      .put(url.replace(/signature=[^&]+/, 'signature=forged'))
      .set('Content-Type', 'application/pdf')
      .send(PDF),
    403,
    'INVALID_UPLOAD_URL',
  );
  fails(await request(ctx.app).put(url).set('Content-Type', 'image/png').send(PDF), 403, 'INVALID_UPLOAD_URL');
  const attach = (body) =>
    post(`/businesses/${lab._id}/documents`, owner, {
      documentType: 'lab_licence',
      key: signed.key,
      fileName: 'licence.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
      ...body,
    });
  fails(await attach(), 422, 'UPLOAD_NOT_FOUND');
  ok(await request(ctx.app).put(url).set(signed.headers).send(PDF));
  fails(await attach({ sizeBytes: PDF.length + 1 }), 422, 'UPLOAD_MISMATCH');
  fails(await attach({ documentType: 'photo_id' }), 422, 'INVALID_UPLOAD_KEY');
  fails(
    await post(`/businesses/${lab._id}/documents`, stranger, {
      documentType: 'lab_licence',
      key: signed.key,
      fileName: 'x.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.length,
    }),
    403,
    'OWNER_REQUIRED',
  );
  const list = ok(await attach(), 201);
  assert.equal(list.items.length, 1);
  const [doc] = list.items;
  assert.deepEqual(
    [doc.documentType, doc.label, doc.required, doc.fileName, doc.contentType, doc.sizeBytes, doc.urlExpiresIn],
    [
      'lab_licence',
      'Lab registration or licence (or NABL certificate)',
      true,
      'licence.pdf',
      'application/pdf',
      PDF.length,
      300,
    ],
  );
  // The view URL needs the Bearer token of the owner or a reviewer.
  const viewed = await request(ctx.app)
    .get(pathOf(doc.url))
    .set(auth(owner))
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  assert.equal(viewed.status, 200);
  assert.equal(viewed.headers['content-type'], 'application/pdf');
  assert.deepEqual(viewed.body, PDF);
  assert.equal((await request(ctx.app).get(pathOf(doc.url)).set(auth(admin))).status, 200);
  fails(await request(ctx.app).get(pathOf(doc.url)).set(auth(stranger)), 403, 'FORBIDDEN');
  fails(await request(ctx.app).get(pathOf(doc.url)), 401, 'UNAUTHENTICATED');
  fails(await get('/uploads/local/businesses/../../etc/passwd', owner), 404, 'NOT_FOUND');
  // The document list: owner and reviewers only.
  assert.equal(ok(await get(`/businesses/${lab._id}/documents`, admin)).items.length, 1);
  fails(await get(`/businesses/${lab._id}/documents`, stranger), 403, 'FORBIDDEN');
});

test('documents can be replaced and removed while the business is a draft', async () => {
  const before = ok(await get(`/businesses/${lab._id}/documents`, owner)).items[0];
  const oldKey = (await ctx.models.Provider.findById(lab._id).select('+documents').lean()).documents[0].key;
  let list = await upload(owner, lab, 'lab_licence', 'application/pdf', Buffer.from('%PDF-1.4 newer licence'));
  assert.equal(list.items.length, 1);
  assert.notEqual(list.items[0]._id, before._id);
  assert.equal(await ctx.app.locals.storage.head(oldKey), null); // the replaced file is deleted
  await upload(owner, lab, 'photo_id', 'image/png', PNG);
  list = await upload(owner, lab, 'lab_photo', 'image/jpeg', JPG);
  assert.deepEqual(list.items.map((d) => d.documentType).sort(), ['lab_licence', 'lab_photo', 'photo_id']);
  const photo = list.items.find((d) => d.documentType === 'lab_photo');
  list = ok(await del(`/businesses/${lab._id}/documents/${photo._id}`, owner));
  assert.equal(list.items.length, 2);
  fails(await post(`/businesses/${lab._id}/submit`, owner), 422, 'DOCUMENTS_MISSING');
  await upload(owner, lab, 'lab_photo', 'image/jpeg', JPG);
  const required = ok(await get(`/businesses/${lab._id}/required-documents`, owner));
  assert.equal(required.canSubmit, true);
  assert.ok(required.requiredDocuments.every((d) => d.uploaded));
});

test('submit → pending (reviewers notified, details locked, documents can still be added) → admin sees documents → reject with a reason', async () => {
  const pending = ok(await post(`/businesses/${lab._id}/submit`, owner));
  assert.equal(pending.status, 'pending');
  assert.equal(pending.submittedAt, '2026-10-05T06:30:00.000Z');
  assert.ok(
    await ctx.models.Notification.exists({ user: admin.user._id, type: 'provider_application', resourceId: lab._id }),
  );
  fails(await patch(`/businesses/${lab._id}`, owner, { bio: 'changed' }), 409, 'UNDER_REVIEW');
  // Documents can still be added or replaced after submitting (reviewers are told); a required one can't be removed.
  assert.equal(ok(await get('/businesses/mine', owner)).owned[0].onboarding.canEditDocuments, true);
  await upload(owner, lab, 'photo_id', 'image/png', PNG);
  assert.ok(
    await ctx.models.Notification.exists({ user: admin.user._id, title: 'Document added', resourceId: lab._id }),
  );
  const doc = ok(await get(`/businesses/${lab._id}/documents`, owner)).items[0];
  fails(await del(`/businesses/${lab._id}/documents/${doc._id}`, owner), 409, 'DOCUMENT_REQUIRED');
  assert.equal(ok(await get('/businesses?q=clear%20path', customer)).total, 0);
  // Admin review list and detail.
  fails(await get('/admin/providers?status=pending', owner), 403, 'FORBIDDEN');
  const queue = ok(await get('/admin/providers?status=pending', admin));
  const item = queue.items.find((b) => b._id === lab._id);
  assert.equal(item.documents.length, 3);
  assert.ok(item.documents.every((d) => d.url && d.label));
  assert.deepEqual(
    [
      item.onboarding.status,
      item.onboarding.missingDocuments.length,
      item.ownerAccount.mobile,
      item.ownerAccount.accountIntent,
    ],
    ['pending', 0, '+919813300000', 'business'],
  );
  const detail = ok(await get(`/admin/providers/${lab._id}`, admin));
  assert.equal(detail.documents.length, 3);
  assert.equal(detail.type, 'lab');
  fails(await patch(`/admin/providers/${lab._id}/review`, admin, { status: 'rejected' }), 422, 'VALIDATION_ERROR');
  ok(
    await patch(`/admin/providers/${lab._id}/review`, admin, {
      status: 'rejected',
      reason: 'The licence photo is blurry.',
    }),
  );
  const notice = await ctx.models.Notification.findOne({ user: owner.user._id, type: 'provider_review' }).lean();
  assert.equal(notice.title, 'Your business needs changes');
  assert.match(notice.message, /The licence photo is blurry\./);
  const mine = ok(await get('/businesses/mine', owner)).owned[0];
  assert.deepEqual(
    [mine.status, mine.reviewReason, mine.onboarding.canEdit],
    ['rejected', 'The licence photo is blurry.', true],
  );
  fails(await get(`/businesses/${lab._id}`, customer), 404, 'NOT_FOUND');
});

test('a rejected business is fixed and resubmitted, then approved: it goes live and the dashboard works', async () => {
  ok(await patch(`/businesses/${lab._id}`, owner, { bio: 'Blood tests and health check-ups' }));
  await upload(owner, lab, 'lab_licence', 'application/pdf', Buffer.from('%PDF-1.4 sharp licence'));
  const resubmitted = ok(await post(`/businesses/${lab._id}/submit`, owner));
  assert.equal(resubmitted.status, 'pending');
  assert.equal(resubmitted.reviewReason, undefined);
  ok(await patch(`/admin/providers/${lab._id}/review`, admin, { status: 'approved' }));
  const notice = await ctx.models.Notification.findOne({ user: owner.user._id, type: 'provider_review' })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  assert.equal(notice.title, 'Your business is approved');
  assert.ok((await ctx.models.User.findById(owner.user._id)).roles.includes('provider'));
  // Public, bookable, and the owner's dashboard endpoints work.
  const found = ok(await get('/businesses?q=clear%20path', customer));
  assert.equal(found.total, 1);
  assert.equal(found.items[0].documents, undefined);
  assert.equal(found.items[0].availableNow, true);
  const token = ok(await post(`/businesses/${lab._id}/tokens`, customer, { idempotencyKey: randomUUID() }), 201);
  assert.match(token.tokenCode, /^TKN\d{4}-[A-Z]{2}$/);
  assert.equal(
    token.recommendation,
    "Please reach 10 minutes before your slot. Follow any fasting instructions and carry your doctor's prescription.",
  );
  assert.equal(ok(await get(`/businesses/${lab._id}/tokens`, owner)).items.length, 1);
  assert.equal(ok(await patch(`/businesses/${lab._id}/availability`, owner, { available: false })).isAvailable, false);
  // Approved: documents can still be added (e.g. a renewed licence; reviewers are told); submit is a no-op.
  ok(await presign(owner, 'photo_id', 'image/png', 10));
  assert.equal(ok(await post(`/businesses/${lab._id}/submit`, owner)).status, 'approved');
});

test('drafts cannot be reviewed; a type change drops documents the new type does not use; auto-approve off makes drafts', async () => {
  const draft = ok(
    await post('/businesses/onboarding', stranger, { type: 'doctor', ...details, name: 'Dr Draft Clinic' }),
    201,
  );
  fails(await patch(`/admin/providers/${draft._id}/review`, admin, { status: 'approved' }), 409, 'INVALID_STATE');
  await upload(stranger, draft, 'clinic_photo', 'image/jpeg', JPG);
  await upload(stranger, draft, 'photo_id', 'image/png', PNG);
  const salon = ok(await patch(`/businesses/${draft._id}`, stranger, { type: 'salon' }));
  assert.deepEqual(
    salon.onboarding.requiredDocuments.filter((d) => d.uploaded).map((d) => d.key),
    ['photo_id'],
  );
  assert.deepEqual(
    ok(await get(`/businesses/${draft._id}/documents`, stranger)).items.map((d) => d.documentType),
    ['photo_id'],
  );
  ctx.env.BUSINESS_AUTO_APPROVE = false;
  try {
    const someone = await otpLogin(ctx, '9813300003', 'Setup User');
    const created = ok(
      await post('/businesses', someone, { type: 'barber', phone: '9813300003', ...details, name: 'Trim Draft' }),
      201,
    );
    assert.equal(created.status, 'draft');
    assert.deepEqual(
      created.onboarding.missingDocuments.map((d) => d.key),
      ['shop_licence', 'photo_id', 'shop_photo'],
    );
  } finally {
    ctx.env.BUSINESS_AUTO_APPROVE = true;
  }
});

test('S3 driver: presigned PUT with the content type, HeadObject verification, presigned GET', async () => {
  const { createS3Storage } = await import('../src/modules/uploads/storage.js');
  const sent = [],
    signed = [];
  const client = {
    send: async (command) => {
      sent.push(command);
      if (command.input.Key === 'missing') {
        const error = new Error('NotFound');
        error.name = 'NotFound';
        throw error;
      }
      return { ContentLength: 42, ContentType: 'image/png' };
    },
  };
  const storage = createS3Storage({
    client,
    bucket: 'test-bucket',
    sign: async (_client, command, options) => {
      signed.push([command.constructor.name, command.input, options]);
      return `https://test-bucket.s3.example/${command.input.Key}?signed`;
    },
  });
  const put = await storage.presignPut({ key: 'businesses/a/photo_id/x.png', contentType: 'image/png' });
  assert.deepEqual([put.method, put.expiresIn, put.headers], ['PUT', 300, { 'Content-Type': 'image/png' }]);
  assert.deepEqual(signed[0], [
    'PutObjectCommand',
    { Bucket: 'test-bucket', Key: 'businesses/a/photo_id/x.png', ContentType: 'image/png' },
    { expiresIn: 300 },
  ]);
  assert.deepEqual(await storage.head('businesses/a/photo_id/x.png'), { sizeBytes: 42, contentType: 'image/png' });
  assert.equal(await storage.head('missing'), null);
  const view = await storage.presignGet('businesses/a/photo_id/x.png', {
    fileName: 'id card.png',
    contentType: 'image/png',
  });
  assert.equal(view.expiresIn, 300);
  assert.deepEqual(
    [signed[1][0], signed[1][1].ResponseContentDisposition],
    ['GetObjectCommand', 'inline; filename="id card.png"'],
  );
});

test('BUSINESS_DOCUMENTS_REQUIRED=false (the default for now): every document is optional and a business can submit with no uploads', async () => {
  ctx.env.BUSINESS_DOCUMENTS_REQUIRED = false;
  try {
    const clinicOwner = await otpLogin(ctx, '9813300077', 'Clinic Owner', { accountType: 'business' });
    let clinic = ok(await post('/businesses/onboarding', clinicOwner, { type: 'doctor' }), 201);
    // The list is still offered (owners can upload), but nothing is required or missing.
    assert.deepEqual(clinic.onboarding.missingDocuments, []);
    const listed = ok(await get(`/businesses/${clinic._id}/required-documents`, clinicOwner));
    assert.ok(listed.requiredDocuments.length >= 4, JSON.stringify(listed.requiredDocuments));
    assert.ok(listed.requiredDocuments.every((d) => d.required === false && d.uploaded === false));
    assert.deepEqual(listed.missingDocuments, []);
    // Uploading still works while optional.
    ok(await presign(clinicOwner, 'photo_id', 'image/png', PNG.length));
    // Details are still required.
    fails(await post(`/businesses/${clinic._id}/submit`, clinicOwner), 422, 'DETAILS_MISSING');
    clinic = ok(await patch(`/businesses/${clinic._id}`, clinicOwner, { ...details, name: 'Optional Docs Clinic' }));
    assert.equal(clinic.onboarding.canSubmit, true);
    const submitted = ok(await post(`/businesses/${clinic._id}/submit`, clinicOwner));
    assert.equal(submitted.status, 'pending');
    // The admin review shows the documents as optional too.
    const queue = ok(await get('/admin/providers?status=pending', admin));
    const item = queue.items.find((b) => b._id === clinic._id);
    assert.deepEqual(
      [item.onboarding.status, item.onboarding.missingDocuments.length, item.documents.length],
      ['pending', 0, 0],
    );
    assert.ok(item.onboarding.requiredDocuments.every((d) => d.required === false));
  } finally {
    ctx.env.BUSINESS_DOCUMENTS_REQUIRED = true;
  }
});

test('upload links use https behind a TLS proxy: PUBLIC_API_URL first, then X-Forwarded-Proto, else the request scheme', async () => {
  const urlOwner = await otpLogin(ctx, '9813300078', 'Url Owner', { accountType: 'business' });
  ok(await post('/businesses/onboarding', urlOwner, { type: 'salon' }), 201);
  const signedUrl = async (headers) => {
    const res = await request(ctx.app).post(`${api}/uploads/presign`).set(auth(urlOwner)).set(headers).send({
      purpose: 'business_document',
      documentType: 'photo_id',
      contentType: 'image/png',
      sizeBytes: 10,
      fileName: 'id.png',
    });
    return ok(res).uploadUrl;
  };
  assert.match(await signedUrl({}), /^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/uploads\/local\//);
  // nginx terminates TLS and forwards plain http: the link must still be https, or an https page blocks it.
  assert.match(
    await signedUrl({ 'X-Forwarded-Proto': 'https', Host: 'api.myturnindia.com' }),
    /^https:\/\/api\.myturnindia\.com\/api\/v1\/uploads\/local\//,
  );
  assert.match(await signedUrl({ 'X-Forwarded-Proto': 'https, http' }), /^https:\/\//);
  assert.match(await signedUrl({ 'X-Forwarded-Proto': 'gopher' }), /^http:\/\//);
  ctx.env.PUBLIC_API_URL = 'https://api.example.test';
  try {
    const url = await signedUrl({ 'X-Forwarded-Proto': 'http' });
    assert.match(url, /^https:\/\/api\.example\.test\/api\/v1\/uploads\/local\//);
    // The signature does not cover the scheme or host, so the https link still uploads.
    ok(await request(ctx.app).put(pathOf(url)).set({ 'Content-Type': 'image/png' }).send(PNG));
  } finally {
    delete ctx.env.PUBLIC_API_URL;
  }
});

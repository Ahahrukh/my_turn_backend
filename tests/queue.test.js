import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';
let ctx,
  owner,
  staff,
  stranger,
  customers,
  business,
  tokens = {};
// Open around the clock every day, and the API clock is pinned to Monday 2026-10-05 09:00 IST, so the suite does not
// depend on when it runs. Slots are 10 minutes. Queue tokens get exact turns from the server: without a location the
// doctor's first free 10 minutes + 2 min, so the first joiners get 09:02, 09:14, 09:26… (2-minute gaps between turns).
const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const businessBody = {
  type: 'doctor',
  name: 'Rawat Care Clinic',
  phone: '98765 11111',
  address: { line1: 'Rajpur Road', city: 'Dehradun', state: 'Uttarakhand', postalCode: '248001', country: 'India' },
  location: { type: 'Point', coordinates: [78.03, 30.32] },
  bio: 'Family clinic',
  hours: allDay,
  avgServiceMinutes: 12,
};
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
const book = (user, body = {}) =>
  post(`/businesses/${business._id}/tokens`, user, { idempotencyKey: randomUUID(), ...body });
const notified = (user, title) => ctx.models.Notification.exists({ user: user.user._id, title });
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data;
};
const fails = (res, status, code) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.error.code, code);
};
before(
  async () => {
    ctx = await start({ TURN_ALERT_AHEAD: '3' });
    await pinClock('2026-10-05T03:30:00Z');
    owner = await otpLogin(ctx, '9811111111', 'Dr Rawat');
    staff = await otpLogin(ctx, '9822222222', 'Front Desk');
    stranger = await otpLogin(ctx, '9833333333', 'Stranger');
    customers = [];
    for (let i = 0; i < 6; i++)
      customers.push(await otpLogin(ctx, `97000000${i}0`, `Customer ${String.fromCharCode(65 + i)}`));
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('owners create one live business with a public code; only the owner can edit it', async () => {
  fails(
    await post('/businesses', owner, { ...businessBody, hours: allDay.map((d) => ({ ...d, isClosed: true })) }),
    422,
    'VALIDATION_ERROR',
  );
  business = ok(await post('/businesses', owner, businessBody), 201);
  assert.match(business.businessCode, /^BUS\d{6}$/);
  assert.equal(business.doctorCode, business.businessCode.replace('BUS', 'MTD'));
  assert.equal(business.status, 'approved');
  assert.equal(business.phone, '+919876511111');
  assert.equal(business.ownerName, 'Dr Rawat');
  assert.equal(business.isOpenNow, true);
  assert.equal(business.waitingCount, 0);
  assert.equal(business.currentToken, null);
  fails(await post('/businesses', owner, businessBody), 409, 'BUSINESS_EXISTS');
  fails(
    await request(ctx.app)
      .patch(`${api}/businesses/${business._id}`)
      .set(auth(stranger))
      .send({ avgServiceMinutes: 5 }),
    403,
    'OWNER_REQUIRED',
  );
  const edited = ok(
    await request(ctx.app).patch(`${api}/businesses/${business._id}`).set(auth(owner)).send({ avgServiceMinutes: 10 }),
  );
  assert.equal(edited.avgServiceMinutes, 10);
  const mine = ok(await get('/businesses/mine', owner));
  assert.equal(mine.owned.length, 1);
  assert.equal(mine.owned[0]._id, business._id);
  assert.ok((await ctx.models.User.findById(owner.user._id)).roles.includes('doctor'));
});
test('discovery: search by text and type, nearest first, by code, with hours and live queue fields', async () => {
  const found = ok(await get('/businesses?q=rajpur', stranger));
  assert.equal(found.total, 1);
  assert.equal(found.items[0]._id, business._id);
  assert.equal(found.items[0].hours.length, 7);
  assert.equal(found.items[0].status, undefined);
  assert.equal(found.items[0].certificateUrls, undefined);
  assert.equal(ok(await get('/businesses?q=clinic&type=doctor', stranger)).total, 1);
  assert.equal(ok(await get('/businesses?type=salon', stranger)).total, 0);
  const near = ok(await get('/businesses?latitude=30.33&longitude=78.03&openNow=true', stranger));
  assert.ok(near.items[0].distanceMeters > 0);
  assert.equal(near.items[0].isOpenNow, true);
  assert.equal(ok(await get(`/businesses/by-code/${business.businessCode}`, stranger))._id, business._id);
  assert.equal(ok(await get(`/businesses/by-code/${business.doctorCode}`, stranger))._id, business._id);
  const detail = ok(await get(`/businesses/${business._id}`, stranger));
  assert.deepEqual(Object.keys(detail.queue).sort(), [
    'arrivedCount',
    'availableNow',
    'availableUntil',
    'avgServiceMinutes',
    'businessId',
    'currentToken',
    'day',
    'estimatedWaitMinutes',
    'isAcceptingTokens',
    'isAvailable',
    'isOpenNow',
    'isPaused',
    'issuedToday',
    'lastBooked',
    'nextAvailableAt',
    'nextSlot',
    'nowServing',
    'professionals',
    'remainingToday',
    'slotMinutes',
    'updatedAt',
    'waitingCount',
  ]);
  assert.deepEqual([detail.isAvailable, detail.availableNow, detail.queue.availableNow], [true, true, true]);
  assert.equal(detail.availability.nextSlot.start, '09:00');
  assert.equal(detail.availability.lastBooked, null);
  assert.equal(found.items[0].availability.nextSlots.length, 5);
  // Legacy route still works for the existing web and app.
  assert.equal(ok(await get(`/providers/${business._id}`, stranger))._id, business._id);
});
test('parallel bookings get unique sequential token numbers', async () => {
  const results = await Promise.all(customers.slice(0, 5).map((user) => book(user)));
  const numbers = results.map((res) => ok(res, 201).tokenNumber).sort((a, b) => a - b);
  assert.deepEqual(numbers, [1, 2, 3, 4, 5]);
  // Each was placed in booking order: number n holds 09:02 + 12 × (n − 1), each turn 10 minutes + the 2-minute buffer.
  for (const res of results)
    assert.equal(res.body.data.slot, `09:${String(res.body.data.tokenNumber * 12 - 10).padStart(2, '0')}`);
  assert.equal(results[0].body.data.queueEstimate.bufferMinutes, 2);
  for (const [i, res] of results.entries()) tokens[i] = res.body.data;
  assert.equal(tokens[0].tokenLabel, `A${tokens[0].tokenNumber}`);
  assert.equal(tokens[0].status, 'waiting');
  // Every token gets a TKN###MT code, unique for the business and day.
  assert.ok(Object.values(tokens).every((t) => /^TKN\d{4}-[A-Z]{2}$/.test(t.tokenCode)));
  assert.equal(new Set(Object.values(tokens).map((t) => t.tokenCode)).size, 5);
  assert.equal(
    tokens[0].recommendation,
    'Please reach 10 minutes before your slot and bring all your previous reports and prescriptions.',
  );
  assert.ok(await notified(customers[0], 'You joined the queue'));
  // Index by token number from here on: tokens[n] belongs to byNumber[n].
  const byNumber = {};
  for (const [i, res] of results.entries())
    byNumber[res.body.data.tokenNumber] = { user: customers[i], token: res.body.data };
  tokens = byNumber;
});
test('one active token per customer per business per day; retries with the same key are idempotent', async () => {
  const { user } = tokens[1];
  fails(await book(user), 409, 'TOKEN_ALREADY_ACTIVE');
  const key = randomUUID();
  const racing = await Promise.all([0, 1].map(() => book(customers[5], { idempotencyKey: key })));
  assert.deepEqual(
    racing.map((r) => r.status),
    [201, 201],
  );
  assert.equal(racing[0].body.data._id, racing[1].body.data._id);
  tokens[6] = { user: customers[5], token: racing[0].body.data };
  fails(
    await book(customers[5], {
      idempotencyKey: key,
      type: 'appointment',
      day: tokens[6].token.serviceDay,
      slot: '09:50',
    }),
    409,
    'IDEMPOTENCY_MISMATCH',
  );
});
test('people ahead and the wait estimate follow the queue', async () => {
  const live = ok(await get(`/tokens/${tokens[3].token._id}`, tokens[3].user)).live;
  assert.deepEqual(
    { ahead: live.peopleAhead, wait: live.estimatedWaitMinutes, leave: live.leaveInMinutes },
    { ahead: 2, wait: 26, leave: 24 }, // 09:26; no travel known, so leave 2 minutes (the queue buffer) before
  );
  assert.equal(live.isAlmostYourTurn, true);
  fails(await get(`/tokens/${tokens[3].token._id}`, stranger), 403, 'FORBIDDEN');
  const stats = ok(await get(`/businesses/${business._id}/queue`, stranger));
  assert.equal(stats.waitingCount, 6);
  // Six turns (09:02 … 09:50 and 10:02) overlap every grid slot up to 10:10, so appointments start at 10:20; the doctor's
  // first free 10 minutes are at 10:12 (the 2-minute gaps between turns are too short).
  assert.equal(stats.nextSlot.start, '10:20');
  assert.equal(stats.estimatedWaitMinutes, 72);
  assert.equal(stats.currentToken, null);
});
test('only the owner or permitted staff run the queue; Call Next completes the current customer and alerts those close', async () => {
  fails(await post(`/businesses/${business._id}/queue/next`, stranger), 403, 'FORBIDDEN');
  fails(await post(`/businesses/${business._id}/queue/next`, tokens[1].user), 403, 'FORBIDDEN');
  const first = ok(await post(`/businesses/${business._id}/queue/next`, owner));
  assert.equal(first.called.tokenNumber, 1);
  assert.equal(first.completed, null);
  assert.equal(first.queue.currentToken, 1);
  assert.equal(first.called.customer.mobile, tokens[1].user.user.mobile);
  assert.equal(ok(await get(`/businesses/${business._id}`, stranger)).queue.currentToken, 1);
  assert.ok(await notified(tokens[1].user, "It's your turn now"));
  // Line is now 2,3,4,5,6 with token 1 being served: 2, 3 and 4 have three or fewer ahead.
  for (const n of [2, 3, 4]) assert.ok(await notified(tokens[n].user, "It's almost your turn"), `token ${n}`);
  assert.ok(!(await notified(tokens[5].user, "It's almost your turn")));
  assert.equal(ok(await get(`/tokens/${tokens[3].token._id}`, tokens[3].user)).live.peopleAhead, 2);
  const second = ok(await post(`/businesses/${business._id}/queue/next`, owner));
  assert.equal(second.completed.tokenNumber, 1);
  assert.equal(second.completed.status, 'completed');
  assert.equal(second.called.tokenNumber, 2);
  assert.ok(await notified(tokens[5].user, "It's almost your turn"));
  assert.equal(
    await ctx.models.Notification.countDocuments({ user: tokens[2].user.user._id, title: "It's almost your turn" }),
    1,
  );
  ok(
    await request(ctx.app)
      .put(`${api}/providers/${business._id}/staff`)
      .set(auth(owner))
      .send({ userId: staff.user._id, permissions: ['queue.manage'] }),
  );
  assert.equal(ok(await get(`/businesses/${business._id}/tokens`, staff)).items.length, 6);
});
test('the line follows time slots; arrived customers can be called out of turn; skip, recall, no-show and complete follow the rules', async () => {
  const arrived = ok(await post(`/tokens/${tokens[5].token._id}/arrive`, tokens[5].user));
  assert.equal(arrived.status, 'arrived');
  assert.ok(await notified(owner, 'Customer has arrived'));
  // Arriving early does not jump the line: token 3 (09:26) is still next after the one being served.
  assert.equal(ok(await get(`/tokens/${tokens[3].token._id}`, tokens[3].user)).live.peopleAhead, 1);
  const next = ok(await post(`/tokens/${tokens[5].token._id}/call`, staff));
  assert.equal(next.status, 'called');
  assert.equal((await ctx.models.Token.findById(tokens[2].token._id)).status, 'completed');
  fails(await post(`/tokens/${tokens[3].token._id}/complete`, owner), 409, 'INVALID_STATE');
  assert.equal(ok(await post(`/tokens/${tokens[5].token._id}/skip`, owner)).status, 'skipped');
  assert.ok(await notified(tokens[5].user, 'Your token was skipped'));
  const recalled = ok(await post(`/tokens/${tokens[5].token._id}/call`, owner));
  assert.equal(recalled.status, 'called');
  assert.ok(await notified(tokens[5].user, 'You are being called again'));
  assert.equal(ok(await post(`/tokens/${tokens[5].token._id}/no-show`, owner)).status, 'no_show');
  assert.ok(await notified(tokens[5].user, 'Marked as no-show'));
  assert.equal(ok(await post(`/tokens/${tokens[3].token._id}/arrive`, owner)).status, 'arrived');
  assert.equal(ok(await post(`/tokens/${tokens[3].token._id}/call`, owner)).status, 'called');
  assert.equal(ok(await post(`/tokens/${tokens[3].token._id}/complete`, staff)).status, 'completed');
  fails(await post(`/tokens/${tokens[3].token._id}/skip`, stranger), 403, 'FORBIDDEN');
});
test('customers cancel their own tokens; a stranger cannot', async () => {
  fails(await post(`/tokens/${tokens[4].token._id}/cancel`, stranger), 403, 'FORBIDDEN');
  ok(await post(`/tokens/${tokens[4].token._id}/call`, owner));
  // a called customer may still cancel ("Cancel my queue" on the turn alert): turn-alert-actions.test.js
  const cancelled = ok(await post(`/tokens/${tokens[6].token._id}/cancel`, tokens[6].user, { reason: 'Running late' }));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.live, null);
  assert.ok(await notified(owner, 'Token cancelled'));
  // Cancelling frees the day: the customer may book again (a new number). Token 6 held 10:02 and token 5 (09:50) is a
  // no-show, so both are free again: the doctor is first free for 10 minutes at 09:48, + 2 min → 09:50.
  const again = ok(await book(tokens[6].user, { slotStart: '11:00' }), 201); // an older app's slotStart is ignored
  assert.equal(again.tokenNumber, 7);
  assert.equal(again.slot, '09:50');
});
test('pausing blocks Join Queue and Call Next; walk-ins and broadcasts still work', async () => {
  assert.equal(ok(await post(`/businesses/${business._id}/queue/pause`, owner, { paused: true })).isPaused, true);
  fails(await book(stranger), 409, 'QUEUE_PAUSED');
  fails(await post(`/businesses/${business._id}/queue/next`, owner), 409, 'QUEUE_PAUSED');
  fails(await post(`/businesses/${business._id}/walk-ins`, stranger, { customerName: 'Ravi' }), 403, 'FORBIDDEN');
  const walkIn = ok(
    await post(`/businesses/${business._id}/walk-ins`, owner, {
      customerName: 'Ravi Kumar',
      customerPhone: '9888888888',
    }),
    201,
  );
  assert.equal(walkIn.tokenNumber, 8);
  // Walk-ins still take the earliest free grid slot that overlaps no queue turn: 10:00 (token 6's, freed).
  assert.equal(walkIn.slot, '10:00');
  assert.equal(walkIn.isWalkIn, true);
  assert.equal(walkIn.user, undefined);
  assert.equal(walkIn.customer, null);
  assert.match(walkIn.tokenCode, /^TKN\d{4}-[A-Z]{2}$/);
  assert.equal(walkIn.travelMinutes, null);
  // Staff find a token by its code (any day unless one is given).
  const found = ok(await get(`/businesses/${business._id}/tokens?code=${walkIn.tokenCode.toLowerCase()}`, staff));
  assert.deepEqual(
    found.items.map((t) => t._id),
    [walkIn._id],
  );
  fails(await get(`/businesses/${business._id}/tokens?code=TKN12MT`, owner), 422, 'VALIDATION_ERROR');
  const sent = ok(await post(`/businesses/${business._id}/broadcast`, owner, { message: 'Running 20 minutes late' }));
  assert.equal(sent.sent, 2); // token 4 (being served) and token 7; the walk-in has no account.
  assert.ok(
    await ctx.models.Notification.exists({
      user: tokens[6].user.user._id,
      type: 'broadcast',
      message: 'Running 20 minutes late',
    }),
  );
  fails(await post(`/businesses/${business._id}/broadcast`, owner, { message: 'hi' }), 422, 'VALIDATION_ERROR');
  ok(await post(`/businesses/${business._id}/queue/pause`, owner, { paused: false }));
  const next = ok(await post(`/businesses/${business._id}/queue/next`, owner));
  assert.equal(next.called.tokenNumber, 7); // call order follows the exact times: token 7 (09:50) before 10:00
});
test('closed days block Join Queue; appointments are requested, confirmed and rescheduled', async () => {
  const today = ok(await get(`/businesses/${business._id}/queue`, owner)).day;
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const closedToday = allDay.map((d) =>
    d.day === weekday
      ? { day: d.day, isClosed: true }
      : { ...d, open: '09:00', close: '18:00', breakStart: '13:00', breakEnd: '14:00' },
  );
  ok(await request(ctx.app).patch(`${api}/businesses/${business._id}`).set(auth(owner)).send({ hours: closedToday }));
  fails(await book(stranger), 409, 'BUSINESS_CLOSED');
  const slotView = ok(await get(`/businesses/${business._id}/slots`, stranger));
  assert.equal(slotView.isClosed, true);
  assert.deepEqual(slotView.next, []);
  const slots = slotView.days;
  assert.equal(slots.length, 3);
  assert.equal(slots[0].isOpen, false);
  assert.deepEqual(slots[0].slots, []);
  // Legacy list: every free start time of the day (09:00–13:00 and 14:00–18:00 in 10-minute slots).
  assert.equal(slots[1].slots.length, 48);
  assert.deepEqual(
    [slots[1].slots[0], slots[1].slots[23], slots[1].slots[24], slots[1].slots.at(-1)],
    ['09:00', '12:50', '14:00', '17:50'],
  );
  fails(await book(stranger, { type: 'appointment', day: slots[1].day, slot: '13:00' }), 409, 'SLOT_UNAVAILABLE');
  fails(await book(stranger, { type: 'appointment', day: today, slot: '10:00' }), 409, 'BUSINESS_CLOSED');
  const requested = ok(
    await book(stranger, { type: 'appointment', day: slots[1].day, slot: '09:00', note: 'Fever' }),
    201,
  );
  assert.equal(requested.status, 'pending');
  assert.equal(requested.tokenNumber, 1);
  assert.equal(requested.live, null);
  assert.ok(await notified(owner, 'New appointment request'));
  fails(await post(`/tokens/${requested._id}/arrive`, stranger), 409, 'INVALID_STATE');
  assert.equal(ok(await post(`/tokens/${requested._id}/confirm`, owner)).status, 'confirmed');
  assert.ok(await notified(stranger, 'Appointment confirmed'));
  fails(
    await post(`/tokens/${requested._id}/reschedule`, owner, { day: slots[2].day, slot: '13:30' }),
    409,
    'SLOT_UNAVAILABLE',
  ); // the break
  const moved = ok(await post(`/tokens/${requested._id}/reschedule`, owner, { day: slots[2].day, slot: '14:00' }));
  assert.equal(moved.serviceDay, slots[2].day);
  assert.equal(moved.slot, '14:00');
  assert.equal(moved.tokenNumber, 1);
  const rejected = ok(await book(customers[0], { type: 'appointment', day: slots[2].day, slot: '09:00' }), 201);
  assert.equal(rejected.tokenNumber, 2);
  assert.equal(ok(await post(`/tokens/${rejected._id}/reject`, owner)).status, 'cancelled');
  ok(await request(ctx.app).patch(`${api}/businesses/${business._id}`).set(auth(owner)).send({ hours: allDay }));
});
test('membership flag: off by default, and on it blocks booking without a subscription', async () => {
  assert.equal(ctx.env.REQUIRE_SUBSCRIPTION, false);
  assert.equal(ok(await get('/users/me/booking-eligibility', stranger)).canBookTokens, true);
  ctx.env.REQUIRE_SUBSCRIPTION = true;
  try {
    fails(await book(stranger), 403, 'SUBSCRIPTION_REQUIRED');
    assert.equal(ok(await get('/users/me/booking-eligibility', stranger)).canBookTokens, false);
  } finally {
    ctx.env.REQUIRE_SUBSCRIPTION = false;
  }
  assert.equal(ok(await book(stranger), 201).status, 'waiting');
});
test('my tokens, business lists, customers and analytics', async () => {
  const mine = ok(await get('/tokens/mine', tokens[1].user));
  assert.equal(mine.active.length, 0);
  assert.ok(mine.history.items.some((t) => t.status === 'completed' && t._id === tokens[1].token._id));
  const strangerTokens = ok(await get('/tokens/mine', stranger));
  assert.equal(strangerTokens.active.length, 2);
  assert.ok(strangerTokens.active.some((t) => t.live?.peopleAhead >= 0));
  const list = ok(await get(`/businesses/${business._id}/tokens?status=completed,no_show`, owner));
  assert.deepEqual(list.items.map((t) => t.status).sort(), [
    'completed',
    'completed',
    'completed',
    'completed',
    'no_show',
  ]);
  fails(await get(`/businesses/${business._id}/tokens`, stranger), 403, 'FORBIDDEN');
  const people = ok(await get(`/businesses/${business._id}/customers`, owner));
  assert.ok(people.items.some((row) => row.isWalkIn && row.customerName === 'Ravi Kumar'));
  assert.equal(people.items.find((row) => row.customer?._id === stranger.user._id).visitCount, 2);
  const stats = ok(await get(`/businesses/${business._id}/analytics`, owner));
  assert.equal(stats.daily.length, 7);
  assert.equal(stats.today.completed, 4);
  assert.equal(stats.today.noShow, 1);
  assert.ok(stats.allTimeIssued >= 10);
  assert.equal(typeof stats.avgServiceMinutes, 'number');
  assert.ok(stats.busiestHours.length >= 1);
  fails(await get(`/businesses/${business._id}/analytics`, stranger), 403, 'FORBIDDEN');
  const broadcasts = ok(await get(`/notifications?type=broadcast&resourceId=${tokens[6].token._id}`, tokens[6].user));
  assert.equal(broadcasts.total, 0); // the broadcast went to the customer's newer token
});
test("demo seed fills hours and today's queues and is idempotent", { timeout: 120000 }, async () => {
  const { seedDemo } = await import('../scripts/seed-demo.js');
  const firstRun = await seedDemo();
  assert.ok(firstRun.liveQueues >= 12, JSON.stringify(firstRun)); // every doctor, plus every third business open today
  const tokensAfterFirst = await ctx.models.Token.countDocuments();
  const secondRun = await seedDemo();
  assert.equal(secondRun.liveQueues, 0);
  assert.equal(secondRun.slotsAdded, 0);
  assert.equal(await ctx.models.Token.countDocuments(), tokensAfterFirst);
  const demo = await ctx.models.Provider.findOne({ name: 'Dr. Ananya Rao' }).lean();
  assert.equal(demo.hours.length, 7);
  assert.match(demo.businessCode, /^BUS\d{6}$/);
  assert.equal(demo.slotMinutes, 10);
  assert.equal(demo.status, 'approved');
  assert.equal(demo.isAvailable, true);
  assert.equal(await ctx.models.Provider.countDocuments({ owner: { $exists: true }, slotMinutes: { $ne: 10 } }), 0);
  const demoTokens = await ctx.models.Token.find({ business: demo._id }).lean();
  assert.ok(demoTokens.length && demoTokens.every((t) => /^TKN\d{4}-[A-Z]{2}$/.test(t.tokenCode) && t.recommendation));
  assert.equal(new Set(demoTokens.map((t) => t.tokenCode)).size, demoTokens.length);
  // Clock is 09:00: offline bookings fill 10:00–11:10 and 17:00–17:30, all still waiting.
  const stats = ok(await get(`/businesses/${demo._id}/queue`, stranger));
  assert.equal(stats.waitingCount, 10);
  assert.equal(stats.currentToken, null);
  const slots = ok(await get(`/businesses/${demo._id}/slots`, stranger));
  assert.deepEqual(
    slots.sessions.map((s) => `${s.start}-${s.end}`),
    ['10:00-13:00', '17:00-20:00'],
  );
  assert.deepEqual(slots.lastBooked && [slots.lastBooked.start, slots.lastBooked.end], ['11:00', '11:10']);
  assert.equal(slots.next[0].start, '11:10');
  assert.equal(ok(await get(`/businesses/${demo._id}`, stranger)).availability.nextSlot.start, '11:10');
});

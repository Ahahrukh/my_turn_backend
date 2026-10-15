// Running late and turn offers: "Running late" (POST /tokens/:id/late) offers the turn to the next people in the line
// one at a time; they take it (swap) or keep their time; the sweeper moves an unanswered offer on after 3 minutes; the
// business can give a turn to anyone in the line, and Call Next skips a late customer with an open offer.
// Clock pinned: Monday 2026-10-05 IST; nobody sends a location, so joiners at 12:00 get exact turns 12:02, 12:14,
// 12:26… (10 minutes each plus the 2-minute buffer); swaps exchange those 10-minute turns.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { start, stop, api, auth, otpLogin, pinClock } from './helpers.js';
import { lateRefusal } from '../src/modules/queue/queue.logic.js';

const at = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, 5, h, m) - 330 * 60000);
};
const iso = (hhmm) => at(hhmm).toISOString();
const allDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, isClosed: false, open: '00:00', close: '23:59' }));
const bodyFor = (name, phone) => ({
  type: 'doctor',
  name,
  phone,
  address: { line1: 'Mall Road', city: 'Dehradun', state: 'Uttarakhand', postalCode: '248001', country: 'India' },
  location: { type: 'Point', coordinates: [78.04, 30.33] },
  hours: allDay,
});
let ctx, owner, owner2, stranger, people, clinic, second, createOfferSweeper;
const t = {}; // tokens by letter
const get = (path, user) => request(ctx.app).get(`${api}${path}`).set(auth(user));
const post = (path, user, body = {}) => request(ctx.app).post(`${api}${path}`).set(auth(user)).send(body);
const ok = (res, status = 200) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res.body.data;
};
const fails = (res, status, code, message) => {
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.equal(res.body.error.code, code);
  if (message) assert.equal(res.body.error.message, message);
  return res.body.error;
};
const join = (user, business) =>
  post(`/businesses/${business._id}/tokens`, user, { type: 'queue', idempotencyKey: randomUUID() });
const late = (user, token) => post(`/tokens/${token._id}/late`, user);
const accept = (user, token) => post(`/tokens/${token._id}/offer/accept`, user);
const decline = (user, token) => post(`/tokens/${token._id}/offer/decline`, user);
const mine = (user, token) => get(`/tokens/${token._id}`, user).then(ok);
const offerOf = (token) => ctx.models.TurnOffer.findOne({ lateToken: token._id }).sort({ createdAt: -1 }).lean();
const lastNotice = (user, title) =>
  ctx.models.Notification.findOne({ user: user.user._id, title }).sort({ createdAt: -1, _id: -1 }).lean();
const OFFER_GONE = [409, 'OFFER_GONE', 'This turn has already been taken or the offer has ended.'];
const NEARLY = [409, 'LATE_NOT_ALLOWED', "You can do this when it's nearly your turn."];

before(
  async () => {
    ctx = await start({ TURN_ALERT_AHEAD: '3' });
    ({ createOfferSweeper } = await import('../src/modules/queue/queue.service.js'));
    await pinClock(iso('12:00'));
    owner = await otpLogin(ctx, '9817100000', 'Dr Offer');
    owner2 = await otpLogin(ctx, '9817200000', 'Dr Second');
    stranger = await otpLogin(ctx, '9817300000', 'Stranger');
    people = {};
    for (const [i, letter] of [...'ABCDEXYZU'].entries())
      people[letter] = await otpLogin(ctx, `92000000${String(i).padStart(2, '0')}`, `Patient ${letter}`);
    clinic = ok(await post('/businesses', owner, bodyFor('Offer Clinic', '98765 71111')), 201);
    second = ok(await post('/businesses', owner2, bodyFor('Second Clinic', '98765 72222')), 201);
    for (const letter of 'ABCDE') t[letter] = ok(await join(people[letter], clinic), 201);
  },
  { timeout: 240000 },
);
after(async () => {
  await pinClock();
  await stop(ctx?.repl);
});

test('the line is placed 12:02 … 12:50 and only the first in line (or the one called) may run late', async () => {
  assert.deepEqual(
    [...'ABCDE'].map((l) => t[l].slot),
    ['12:02', '12:14', '12:26', '12:38', '12:50'],
  );
  assert.equal((await mine(people.A, t.A)).canMoveLate, true);
  assert.equal((await mine(people.B, t.B)).canMoveLate, false);
  fails(await late(people.B, t.B), ...NEARLY);
  fails(await late(people.B, t.A), 403, 'FORBIDDEN');
  fails(await late(owner, t.A), 403, 'FORBIDDEN');
  // The pure rule's other answers.
  const order = { line: [{ _id: 'x' }] };
  const today = '2026-10-05';
  const base = { _id: 'x', serviceDay: today, type: 'queue', status: 'waiting', lateMoves: 0 };
  assert.equal(lateRefusal(base, order, today), null);
  assert.equal(lateRefusal({ ...base, status: 'arrived' }, order, today), "You're already checked in.");
  assert.equal(lateRefusal({ ...base, lateMoves: 1 }, order, today), 'You can only move once per token.');
  assert.equal(lateRefusal({ ...base, status: 'completed' }, order, today), 'This booking can no longer be changed.');
  assert.equal(
    lateRefusal({ ...base, serviceDay: '2026-10-06' }, order, today),
    'This booking can no longer be changed.',
  );
  assert.equal(lateRefusal({ ...base, type: 'appointment', status: 'pending' }, order, today), NEARLY[2]);
  assert.equal(lateRefusal({ ...base, type: 'appointment', status: 'confirmed' }, order, today), null);
  assert.equal(lateRefusal({ ...base, _id: 'y', status: 'called' }, order, today), null);
});

test('running late offers the turn to the next person for 3 minutes and tells everyone; once per token', async () => {
  const view = ok(await late(people.A, t.A));
  assert.deepEqual(
    [view.status, view.slot, view.lateMoves, view.lateAt, view.canMoveLate],
    ['waiting', '12:02', 1, iso('12:00'), false],
  );
  assert.deepEqual(view.lateOffer, { status: 'open', expiresAt: iso('12:03') });
  const offer = await offerOf(t.A);
  assert.deepEqual(
    [offer.status, String(offer.offeredTo), offer.slotStart.toISOString(), offer.expiresAt.toISOString()],
    ['open', t.B._id, iso('12:02'), iso('12:03')],
  );
  const toB = await lastNotice(people.B, 'A turn is free now');
  assert.deepEqual(
    [toB.type, toB.message, toB.resourceId],
    ['offer', 'A turn at Offer Clinic is free now. Do you want it? You have 3 minutes.', t.B._id],
  );
  assert.equal(
    (await lastNotice(people.A, 'Running late noted')).message,
    "We're offering your turn to the next person. If they take it, you get their time.",
  );
  const toOwner = await lastNotice(owner, 'Running late');
  assert.deepEqual(
    [toOwner.type, toOwner.message],
    ['queue', `Patient A (${t.A.tokenCode}) is running late. Offering the turn to the next person.`],
  );
  // B sees the offer; C does not.
  assert.deepEqual((await mine(people.B, t.B)).offer, {
    expiresAt: iso('12:03'),
    turnAt: iso('12:02'),
    businessName: 'Offer Clinic',
  });
  assert.equal((await mine(people.C, t.C)).offer, null);
  // The business view: the late row with who is being offered the turn.
  const list = ok(await get(`/businesses/${clinic._id}/tokens`, owner)).items;
  const row = list.find((r) => r._id === t.A._id);
  assert.equal(row.lateAt, iso('12:00'));
  assert.deepEqual(row.offer, { offeredToName: 'Patient B', expiresAt: iso('12:03') });
  assert.equal(list.find((r) => r._id === t.B._id).offer, null);
  fails(await late(people.A, t.A), 409, 'LATE_NOT_ALLOWED', 'You can only move once per token.');
});

test('declining keeps the time and moves the offer down the line; a second answer is OFFER_GONE', async () => {
  const kept = ok(await decline(people.B, t.B));
  assert.deepEqual([kept.slot, kept.offer], ['12:14', null]);
  const offer = await offerOf(t.A);
  assert.deepEqual([offer.status, String(offer.offeredTo), offer.declined.map(String)], ['open', t.C._id, [t.B._id]]);
  assert.ok(await lastNotice(people.C, 'A turn is free now'));
  fails(await decline(people.B, t.B), ...OFFER_GONE);
  fails(await accept(people.B, t.B), ...OFFER_GONE);
  fails(await accept(people.D, t.C), 403, 'FORBIDDEN');
});

test('an unanswered offer times out: a late tap is OFFER_GONE, and the sweeper moves it on', async () => {
  await pinClock(iso('12:04'));
  fails(await accept(people.C, t.C), ...OFFER_GONE); // expired at 12:03, before any sweep
  assert.equal((await mine(people.C, t.C)).offer, null);
  // The in-process sweeper with an injected clock and a short interval; stop() waits for a running sweep.
  const sweeper = createOfferSweeper({ intervalMs: 10, now: () => at('12:04') }).start();
  try {
    for (let i = 0; i < 200 && String((await offerOf(t.A)).offeredTo) !== t.D._id; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    await sweeper.stop();
  }
  assert.equal(sweeper.running, false);
  const offer = await offerOf(t.A);
  assert.deepEqual(
    [offer.status, String(offer.offeredTo), offer.declined.map(String), offer.expiresAt.toISOString()],
    ['open', t.D._id, [t.B._id, t.C._id], iso('12:07')],
  );
  assert.ok(await lastNotice(people.D, 'A turn is free now'));
  // Nothing else is due: another sweep moves nothing.
  assert.equal(await createOfferSweeper({ now: () => at('12:04') }).sweep(), 0);
});

test('accepting swaps the two times; the late customer gets the taker’s time', async () => {
  const taken = ok(await accept(people.D, t.D));
  assert.deepEqual(
    [taken.slot, taken.slotStart, taken.tokenNumber, taken.tokenCode, taken.offer],
    ['12:02', iso('12:02'), t.D.tokenNumber, t.D.tokenCode, null],
  );
  const lateView = await mine(people.A, t.A);
  assert.deepEqual(
    [lateView.slot, lateView.slotEnd, lateView.tokenNumber, lateView.tokenCode],
    ['12:38', iso('12:48'), t.A.tokenNumber, t.A.tokenCode],
  );
  assert.ok(lateView.rescheduledAt);
  assert.deepEqual(lateView.lateOffer, { status: 'taken', endedReason: 'taken' });
  const stored = await ctx.models.Token.findById(t.D._id).lean();
  assert.equal(stored.rescheduledAt, undefined); // only the late token shows "Slot changed"
  const offer = await offerOf(t.A);
  assert.deepEqual([offer.status, String(offer.takenBy), offer.endedReason], ['taken', t.D._id, 'taken']);
  assert.equal(
    (await lastNotice(people.A, 'Your new time')).message,
    `Patient D took your turn. Your new time is 12:38 PM. Token ${t.A.tokenCode}.`,
  );
  const next = await lastNotice(people.D, "You're next");
  assert.deepEqual([next.type, next.message], ['turn', "You're next at Offer Clinic. Please head there now."]);
  assert.equal((await lastNotice(owner, 'Turn swapped')).message, "Patient D took Patient A's turn.");
  // The line now runs D, B, C, A, E with no two tokens in one slot, and no two turns overlapping.
  const held = await ctx.models.Token.find({ business: clinic._id, active: true }).sort({ slotStart: 1 }).lean();
  assert.equal(new Set(held.map((h) => h.slotStart.toISOString())).size, held.length);
  for (let i = 1; i < held.length; i++) assert.ok(held[i - 1].slotEnd <= held[i].slotStart);
  fails(await accept(people.D, t.D), ...OFFER_GONE);
});

test('two accepts racing: one wins, the other gets OFFER_GONE', async () => {
  ok(await late(people.D, t.D)); // D is first in line now; B is the first candidate of this new offer
  assert.equal(String((await offerOf(t.D)).offeredTo), t.B._id);
  const racing = await Promise.all([accept(people.B, t.B), accept(people.B, t.B)]);
  assert.deepEqual(racing.map((r) => r.status).sort(), [200, 409]);
  assert.equal(racing.find((r) => r.status === 409).body.error.code, 'OFFER_GONE');
  assert.equal((await mine(people.B, t.B)).slot, '12:02');
  assert.equal((await mine(people.D, t.D)).slot, '12:14');
});

test('declined all the way down (a candidate who cancels counts as declining): nobody, and the place is kept', async () => {
  // Line: B 12:02, D 12:14, C 12:26, A 12:38, E 12:50. B runs late: D, C, A decline, E cancels.
  ok(await late(people.B, t.B));
  for (const letter of 'DCA') {
    assert.equal(String((await offerOf(t.B)).offeredTo), t[letter]._id, letter);
    ok(await decline(people[letter], t[letter]));
  }
  assert.equal(String((await offerOf(t.B)).offeredTo), t.E._id);
  ok(await post(`/tokens/${t.E._id}/cancel`, people.E));
  const offer = await offerOf(t.B);
  assert.deepEqual(
    [offer.status, offer.endedReason, offer.declined.map(String)],
    ['ended', 'nobody', [t.D._id, t.C._id, t.A._id, t.E._id]],
  );
  assert.equal(
    (await lastNotice(people.B, 'Your place is kept')).message,
    'Nobody could take your turn. Please come as soon as you can.',
  );
  const b = await mine(people.B, t.B);
  assert.deepEqual([b.slot, b.lateOffer], ['12:02', { status: 'ended', endedReason: 'nobody' }]);
});

test('running late while called puts the token back in the line; Call Next then gives its turn to the next in line', async () => {
  const next = () => post(`/businesses/${clinic._id}/queue/next`, owner).then(ok);
  assert.equal((await next()).called._id, t.B._id); // B's offer has ended, so B is called as usual
  assert.equal((await next()).called._id, t.D._id);
  assert.equal((await next()).called._id, t.C._id);
  const c = ok(await late(people.C, t.C));
  assert.deepEqual([c.status, c.calledAt, c.slot], ['waiting', undefined, '12:26']);
  const stats = ok(await get(`/businesses/${clinic._id}/queue`, owner));
  assert.deepEqual([stats.currentToken, stats.nowServing], [null, null]);
  assert.equal(String((await offerOf(t.C)).offeredTo), t.A._id);
  // Call Next: C is first in line with an open offer, so A is called in C's place and they swap times.
  const result = await next();
  assert.deepEqual(
    [result.called._id, result.called.slot, result.called.status, result.completed],
    [t.A._id, '12:26', 'called', null],
  );
  const offer = await offerOf(t.C);
  assert.deepEqual([offer.status, offer.endedReason], ['ended', 'given']);
  const lateView = await mine(people.C, t.C);
  assert.deepEqual(
    [lateView.slot, lateView.status, lateView.lateOffer],
    ['12:38', 'waiting', { status: 'ended', endedReason: 'given' }],
  );
  assert.equal(
    (await lastNotice(people.C, 'Your new time')).message,
    `Offer Clinic gave your turn to another customer. Your new time is 12:38 PM. Token ${t.C.tokenCode}.`,
  );
  assert.equal(result.queue.currentToken, t.A.tokenNumber);
});

test('with nobody who can answer (walk-ins are skipped) the place is kept; the business can give the turn to a walk-in', async () => {
  await pinClock(iso('13:00'));
  t.X = ok(await join(people.X, second), 201);
  assert.equal(t.X.slot, '13:02');
  const walkIn = ok(
    await post(`/businesses/${second._id}/walk-ins`, owner2, { customerName: 'Walk-in W', slotStart: '13:20' }),
    201,
  );
  const x = ok(await late(people.X, t.X));
  assert.deepEqual([x.lateMoves, x.lateOffer], [1, { status: 'ended', endedReason: 'nobody' }]);
  assert.equal(await ctx.models.TurnOffer.countDocuments({ lateToken: t.X._id }), 0);
  assert.equal(
    (await lastNotice(people.X, 'Your place is kept')).message,
    'Nobody else is waiting, so your place is kept. Please come as soon as you can.',
  );
  // Give-turn errors: only the first in line / called can give their turn, to another token in today's line.
  const give = (user, from, to) => post(`/tokens/${from._id}/give-turn`, user, { toTokenId: to._id });
  fails(await give(stranger, t.X, walkIn), 403, 'FORBIDDEN');
  fails(await give(owner2, walkIn, t.X), 409, 'INVALID_STATE');
  fails(await give(owner2, t.X, t.X), 422, 'INVALID_TOKEN', "Choose another customer in today's line.");
  fails(await give(owner2, t.X, t.A), 422, 'INVALID_TOKEN'); // another business's token
  fails(await post(`/tokens/${t.X._id}/give-turn`, owner2, {}), 422, 'VALIDATION_ERROR');
  const given = ok(await give(owner2, t.X, walkIn));
  assert.deepEqual(
    [given.given._id, given.given.slot, given.given.status, given.called._id, given.called.slot, given.called.status],
    [t.X._id, '13:20', 'waiting', walkIn._id, '13:02', 'called'],
  );
  assert.equal(given.called.customer, null); // business views
  assert.equal(
    (await lastNotice(people.X, 'Your new time')).message,
    `Second Clinic gave your turn to another customer. Your new time is 1:20 PM. Token ${t.X.tokenCode}.`,
  );
  // A called customer's turn can be given away too: back in the line with the other's time.
  t.Y = ok(await join(people.Y, second), 201);
  assert.equal(t.Y.slot, '13:32'); // free at 13:30 (13:12–13:20 is too short) + 2
  const back = ok(await give(owner2, walkIn, t.X));
  assert.deepEqual(
    [back.given.status, back.given.slot, back.called._id, back.called.slot],
    ['waiting', '13:20', t.X._id, '13:02'],
  );
});

test('arriving or cancelling ends the late customer’s open offer', async () => {
  // Line at Second Clinic: W 13:20, Y 13:32 (X is being called). W is first.
  t.Z = ok(await join(people.Z, second), 201);
  t.U = ok(await join(people.U, second), 201);
  assert.deepEqual([t.Z.slot, t.U.slot], ['13:44', '13:56']);
  ok(await post(`/businesses/${second._id}/queue/next`, owner2)); // X done; the walk-in (13:20) is called
  ok(await late(people.Y, t.Y)); // Y is first in line now
  assert.equal(String((await offerOf(t.Y)).offeredTo), t.Z._id);
  ok(await post(`/tokens/${t.Y._id}/arrive`, people.Y));
  assert.deepEqual([(await offerOf(t.Y)).status, (await offerOf(t.Y)).endedReason], ['ended', 'arrived']);
  assert.equal((await mine(people.Z, t.Z)).offer, null);
  fails(await accept(people.Z, t.Z), ...OFFER_GONE);
  fails(await late(people.Y, t.Y), 409, 'LATE_NOT_ALLOWED', "You're already checked in.");
  ok(await post(`/businesses/${second._id}/queue/next`, owner2)); // walk-in done; Y is called
  ok(await late(people.Z, t.Z)); // Z first in line
  assert.equal(String((await offerOf(t.Z)).offeredTo), t.U._id);
  ok(await post(`/tokens/${t.Z._id}/cancel`, people.Z));
  assert.deepEqual([(await offerOf(t.Z)).status, (await offerOf(t.Z)).endedReason], ['ended', 'cancelled']);
  assert.equal((await mine(people.U, t.U)).offer, null);
  // A finished token can't run late.
  fails(await late(people.Z, t.Z), 409, 'LATE_NOT_ALLOWED', 'This booking can no longer be changed.');
});

test('offer notifications are pushed as time-critical, like turn alerts', async () => {
  const { pushMessage } = await import('../src/modules/notifications/push.gateway.js');
  const offer = pushMessage(['device'], { _id: 'n1', type: 'offer', title: 'A turn is free now', resourceId: 't1' });
  assert.deepEqual(
    [offer.notification.body, offer.android.priority, offer.data.type, offer.data.resourceId],
    ['A turn is free now', 'high', 'offer', 't1'],
  );
  const booking = pushMessage(['device'], { _id: 'n2', type: 'booking', title: 'Your new time', resourceId: 't1' });
  assert.deepEqual(
    [booking.notification.body, booking.android.priority],
    ['You have a new notification. Open My Turn to view it.', undefined],
  );
});

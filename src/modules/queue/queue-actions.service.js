// Running the queue (owner or staff with queue.manage): Call Next, call / recall, give a turn to another customer, the
// token transitions (complete, skip, no-show, confirm, reject), reschedule, pause, the availability switch and
// broadcasts. Every change to the line goes through queueChange, which serializes it per business and sends the
// "almost your turn" alerts.
import { Provider, Token } from '../../models/index.js';
import { ApiError, ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { now as clockNow } from '../../common/time.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { bookableDays, isOpenDayFor } from '../businesses/hours.js';
import { WAITING_STATUSES, clockLabel, displayCode, lineOf, queueOrder, todayOf } from './queue.logic.js';
import { hasProfessionals, professionalFor, sameLine } from '../businesses/professionals.js';
import {
  MANAGE,
  endOpenOffer,
  findToken,
  invalidState,
  liveTokens,
  moveToken,
  notify,
  openOfferOf,
  queueChange,
  setStatus,
  swapSlots,
} from './queue.shared.js';
import { queueStats, view } from './queue.views.js';
import { release as releaseFollowUp } from './follow-ups.service.js';
import { release as releaseLabReferral } from './lab-referrals.service.js';

// POST /tokens/:id/<action>: allowed `from` statuses, the new status, its timestamp and the customer's notification.
const ACTIONS = {
  complete: { from: ['called'], to: 'completed', at: 'completedAt' },
  skip: {
    from: ['called'],
    to: 'skipped',
    at: 'skippedAt',
    notice: (t, b) => ({
      type: 'queue',
      title: 'Your token was skipped',
      message: `Token ${displayCode(t)} was skipped at ${b.name}. Please check in at the counter.`,
    }),
  },
  'no-show': {
    from: ['called', 'skipped'],
    to: 'no_show',
    at: 'noShowAt',
    notice: (t, b) => ({
      type: 'queue',
      title: 'Marked as no-show',
      message: `Token ${displayCode(t)} was marked as a no-show at ${b.name}.`,
    }),
  },
  confirm: {
    from: ['pending'],
    to: 'confirmed',
    at: 'confirmedAt',
    notice: (t, b) => ({
      type: 'booking',
      title: 'Appointment confirmed',
      message: `${b.name} confirmed your token ${displayCode(t)}.`,
    }),
  },
  reject: {
    from: ['pending'],
    to: 'cancelled',
    at: 'cancelledAt',
    notice: (t, b) => ({
      type: 'booking',
      title: 'Appointment declined',
      message: `${b.name} could not take token ${displayCode(t)}. Please book another slot.`,
    }),
  },
};
export async function act(user, tokenId, action) {
  const rule = ACTIONS[action];
  const found = await findToken(tokenId);
  const token = await queueChange(found.business, async (business, session) => {
    await requireProviderAccess(user, business._id, MANAGE, session);
    const token = await findToken(tokenId, session);
    if (token.status === rule.to) return token;
    if (!rule.from.includes(token.status))
      throw invalidState(`Only ${rule.from.join(' or ')} tokens can be marked ${rule.to.replace('_', '-')}.`);
    setStatus(token, rule.to, {
      [rule.at]: new Date(),
      ...(action === 'reject' ? { cancelledBy: user._id, cancellationReason: 'Declined by the business' } : {}),
    });
    await token.save({ session });
    if (action === 'skip' || action === 'no-show') await endOpenOffer(token._id, 'cancelled', session);
    if (action === 'reject') {
      await releaseFollowUp(token, session);
      await releaseLabReferral(token, session);
    }
    if (rule.notice)
      await notify([{ user: token.user, resourceId: token._id, ...rule.notice(token, business) }], session);
    return token;
  });
  return view(token, { forBusiness: true });
}
/**
 * Ends the current service (auto-complete), then calls `token`: it becomes today's current token. A running-late
 * customer who is called after all ends their open turn offer (`arrived`).
 */
async function callToken(business, token, session) {
  const now = new Date();
  const recalled = token.status === 'skipped';
  await endOpenOffer(token._id, 'arrived', session);
  // one customer in service per line: the previously called of the same professional (or of the single line)
  await Token.updateMany(
    {
      business: business._id,
      serviceDay: token.serviceDay,
      status: 'called',
      _id: { $ne: token._id },
      ...(token.professional ? { professional: token.professional } : {}),
    },
    { $set: { status: 'completed', active: false, completedAt: now } },
    { session },
  );
  setStatus(token, 'called', { calledAt: now });
  await token.save({ session });
  const current = { currentToken: token.tokenNumber, currentTokenDay: token.serviceDay, currentTokenId: token._id };
  await Provider.updateOne({ _id: business._id }, { $set: current }, { session });
  if (token.professional)
    await Provider.updateOne(
      { _id: business._id, 'professionals._id': token.professional },
      { $set: Object.fromEntries(Object.entries(current).map(([k, v]) => [`professionals.$.${k}`, v])) },
      { session },
    );
  await notify(
    [
      {
        user: token.user,
        type: 'turn',
        resourceId: token._id,
        ...(recalled
          ? {
              title: 'You are being called again',
              message: `Token ${displayCode(token)} has been recalled at ${business.name}. Please head to the counter.`,
            }
          : {
              title: "It's your turn now",
              message: `Token ${displayCode(token)} is being called at ${business.name}. Please head to the counter.`,
            }),
      },
    ],
    session,
  );
}
/**
 * Gives `from`'s turn (the customer being called or first in line) to `to` (another token in today's line): ends
 * from's open turn offer (`given`), puts `from` back in the line if it was being called, swaps the two slots (from gets
 * to's time and is told so), then calls `to`.
 */
async function giveTurnIn(business, from, to, session) {
  const at = clockNow();
  if (from.status === 'called')
    setStatus(from, from.type === 'appointment' ? 'confirmed' : 'waiting', { calledAt: undefined });
  Object.assign(from, { rescheduledAt: at, alertSentAt: undefined });
  to.alertSentAt = undefined;
  await endOpenOffer(from._id, 'given', session);
  await swapSlots(from, to, session, business);
  await callToken(business, to, session);
  await notify(
    [
      {
        user: from.user,
        type: 'booking',
        title: 'Your new time',
        message: `${business.name} gave your turn to another customer. Your new time is ${clockLabel(from.slot)}. Token ${displayCode(from)}.`,
        resourceId: from._id,
      },
    ],
    session,
  );
}
/**
 * Call Next: completes whoever is being served, then calls the first in line (by time slot). When the first in line is
 * running late with an open turn offer, their turn goes to the next in line instead (giveTurnIn: swap + call).
 */
export async function next(user, businessId, { professionalId } = {}) {
  const result = await queueChange(businessId, async (business, session) => {
    await requireProviderAccess(user, businessId, MANAGE, session);
    ensure(!business.isPaused, 409, 'QUEUE_PAUSED', 'Resume the queue before calling the next customer.');
    const day = todayOf(business);
    // a business with several doctors or barbers calls the next customer of one of them
    let line;
    if (hasProfessionals(business)) {
      ensure(professionalId, 422, 'PROFESSIONAL_REQUIRED', 'Choose whose next customer to call.');
      line = professionalFor(business, professionalId)._id;
    }
    const order = queueOrder(await liveTokens(business._id, day, session), line);
    const first = order.line[0];
    if (!first) {
      ensure(order.serving, 409, 'QUEUE_EMPTY', 'Nobody is waiting in the queue right now.');
      await Token.updateOne(
        { _id: order.serving._id, status: 'called' },
        { $set: { status: 'completed', active: false, completedAt: new Date() } },
        { session },
      );
      return { completedId: order.serving._id, calledId: null };
    }
    const second = order.line[1];
    if (first.lateAt && second && (await openOfferOf(first._id, session))) {
      const late = await findToken(first._id, session),
        to = await findToken(second._id, session);
      if (late.slotStart && to.slotStart) {
        await giveTurnIn(business, late, to, session);
        return { completedId: order.serving?._id ?? null, calledId: to._id };
      }
    }
    await callToken(business, await findToken(first._id, session), session);
    return { completedId: order.serving?._id ?? null, calledId: first._id };
  });
  const [completed, called] = await Promise.all([
    result.completedId && Token.findById(result.completedId).lean(),
    result.calledId && Token.findById(result.calledId).lean(),
  ]);
  return {
    completed: completed ? await view(completed, { forBusiness: true }) : null,
    called: called ? await view(called, { forBusiness: true }) : null,
    queue: await queueStats(await Provider.findById(businessId).lean()),
  };
}
/** Call (an arrived customer out of turn) or Recall (a skipped one, or the current one again). Today's tokens only. */
export async function call(user, tokenId) {
  const found = await findToken(tokenId);
  const token = await queueChange(found.business, async (business, session) => {
    await requireProviderAccess(user, business._id, MANAGE, session);
    const token = await findToken(tokenId, session);
    if (!['waiting', 'confirmed', 'arrived', 'skipped', 'called'].includes(token.status))
      throw invalidState('This token cannot be called.');
    if (token.serviceDay !== todayOf(business)) throw invalidState("Only today's tokens can be called.");
    await callToken(business, token, session);
    return token;
  });
  return view(token, { forBusiness: true });
}
/**
 * POST /tokens/:id/give-turn { toTokenId }: the doctor gives the turn of the customer being called or first in line
 * (usually one running late) to any other token in today's line, walk-ins included (giveTurnIn). Returns the business
 * views `{ given, called }`. 409 INVALID_STATE when `tokenId` is not being called or first in line today; 422
 * INVALID_TOKEN when `toTokenId` is not another token in today's line.
 */
export async function giveTurn(user, tokenId, { toTokenId }) {
  const found = await findToken(tokenId);
  const ids = await queueChange(found.business, async (business, session) => {
    await requireProviderAccess(user, business._id, MANAGE, session);
    const from = await findToken(tokenId, session);
    const today = todayOf(business);
    const first = lineOf(await liveTokens(business._id, today, session), from).line[0];
    const turnNow = from.status === 'called' || (first && sameId(first._id, from._id));
    if (from.serviceDay !== today || !turnNow || !from.slotStart)
      throw invalidState('Only the customer being called or first in line can give their turn to someone else.');
    const to = sameId(toTokenId, from._id) ? null : await Token.findById(toTokenId).session(session);
    if (
      !to ||
      !sameId(to.business, business._id) ||
      to.serviceDay !== today ||
      !WAITING_STATUSES.includes(to.status) ||
      !to.slotStart ||
      !sameLine(from, to)
    )
      throw new ApiError(422, 'INVALID_TOKEN', "Choose another customer in today's line.");
    await giveTurnIn(business, from, to, session);
    return { givenId: from._id, calledId: to._id };
  });
  const given = await Token.findById(ids.givenId).lean(),
    called = await Token.findById(ids.calledId).lean();
  return { given: await view(given, { forBusiness: true }), called: await view(called, { forBusiness: true }) };
}
/**
 * Moves a pending or confirmed appointment to a free slot of another (or the same) bookable day; it is then confirmed.
 * Availability is not required. The slot move itself (numbering, code, clashes) is queue.shared.moveToken.
 */
export async function reschedule(user, tokenId, input) {
  const token = await moveToken(tokenId, input, {
    check: async (business, token, session) => {
      await requireProviderAccess(user, business._id, MANAGE, session);
      if (!['pending', 'confirmed'].includes(token.status) || token.type !== 'appointment')
        throw invalidState('Only pending or confirmed appointments can be rescheduled.');
      ensure(
        bookableDays(business).includes(input.day),
        422,
        'INVALID_DAY',
        'Appointments can be moved to today or the next two days.',
      );
      ensure(
        isOpenDayFor(business, input.day),
        409,
        'BUSINESS_CLOSED',
        'This business is closed on that date. Please pick another day.',
      );
    },
    update: (token, { business, slot }) => {
      setStatus(token, 'confirmed', { confirmedAt: token.confirmedAt ?? new Date() });
      return [
        {
          user: token.user,
          type: 'booking',
          title: 'Appointment rescheduled',
          message: `Your appointment at ${business.name} has moved to ${token.serviceDay} at ${slot.start}. Your token is ${displayCode(token)}.`,
          resourceId: token._id,
        },
      ];
    },
  });
  return view(token, { forBusiness: true });
}
export async function pause(user, businessId, { paused }) {
  await requireProviderAccess(user, businessId, MANAGE);
  const business = await Provider.findByIdAndUpdate(
    businessId,
    { $set: { isPaused: paused } },
    { returnDocument: 'after' },
  ).lean();
  return queueStats(business);
}
/** The "Available / Not available" switch (owner or staff with queue.manage). Existing tokens are kept. */
export async function setAvailability(user, businessId, { available }) {
  await requireProviderAccess(user, businessId, MANAGE);
  const business = await Provider.findByIdAndUpdate(
    businessId,
    { $set: { isAvailable: available } },
    { returnDocument: 'after' },
  ).lean();
  return queueStats(business);
}
/** Sends `message` to every registered customer holding an active token today. */
export async function broadcast(user, businessId, { message }) {
  const business = await requireProviderAccess(user, businessId, MANAGE);
  const tokens = await Token.find({
    business: business._id,
    serviceDay: todayOf(business),
    active: true,
    user: { $exists: true },
  })
    .select('_id user')
    .sort({ tokenNumber: 1 })
    .lean();
  const perUser = [...new Map(tokens.map((t) => [String(t.user), t])).values()];
  const sent = await notify(
    perUser.map((t) => ({ user: t.user, type: 'broadcast', title: business.name, message, resourceId: t._id })),
  );
  return { sent };
}

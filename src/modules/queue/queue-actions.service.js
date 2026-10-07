// Running the queue (owner or staff with queue.manage): Call Next, call / recall, the token transitions (complete,
// skip, no-show, confirm, reject), reschedule, pause, the availability switch and broadcasts. Every change to the line
// goes through queueChange, which serializes it per business and sends the "almost your turn" alerts.
import { Provider, Token } from '../../models/index.js';
import { ensure } from '../../common/errors.js';
import { nextSequence, prepareTokenCounter } from '../../common/counters.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { bookableDays, isOpenDayFor } from '../businesses/hours.js';
import { availabilityFor } from '../businesses/slots.js';
import { displayCode, queueOrder, todayOf } from './queue.logic.js';
import {
  MANAGE,
  alreadyActive,
  approvedBusiness,
  findToken,
  freeTokenCode,
  hasActiveToken,
  invalidState,
  isSlotClash,
  liveTokens,
  notify,
  pickSlot,
  queueChange,
  requestedStart,
  setStatus,
  slotError,
} from './queue.shared.js';
import { queueStats, view } from './queue.views.js';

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
    if (rule.notice)
      await notify([{ user: token.user, resourceId: token._id, ...rule.notice(token, business) }], session);
    return token;
  });
  return view(token, { forBusiness: true });
}
/** Ends the current service (auto-complete), then calls `token`: it becomes today's current token. */
async function callToken(business, token, session) {
  const now = new Date();
  const recalled = token.status === 'skipped';
  await Token.updateMany(
    { business: business._id, serviceDay: token.serviceDay, status: 'called', _id: { $ne: token._id } },
    { $set: { status: 'completed', active: false, completedAt: now } },
    { session },
  );
  setStatus(token, 'called', { calledAt: now });
  await token.save({ session });
  await Provider.updateOne(
    { _id: business._id },
    { $set: { currentToken: token.tokenNumber, currentTokenDay: token.serviceDay, currentTokenId: token._id } },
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
/** Call Next: completes whoever is being served, then calls the first in line (arrived first, then by number). */
export async function next(user, businessId) {
  const result = await queueChange(businessId, async (business, session) => {
    await requireProviderAccess(user, businessId, MANAGE, session);
    ensure(!business.isPaused, 409, 'QUEUE_PAUSED', 'Resume the queue before calling the next customer.');
    const day = todayOf(business);
    const order = queueOrder(await liveTokens(business._id, day, session));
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
/** Moves a pending or confirmed appointment to a free slot of another (or the same) bookable day; it is then confirmed. */
export async function reschedule(user, tokenId, input) {
  const found = await findToken(tokenId);
  const counterKey = await prepareTokenCounter(found.business, input.day);
  try {
    const token = await queueChange(found.business, async (business, session) => {
      await requireProviderAccess(user, business._id, MANAGE, session);
      const token = await findToken(tokenId, session);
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
      // The new time must be a free slot of that day (the token's own slot does not count as booked).
      const slot = pickSlot(
        await availabilityFor(business, input.day, { session, exceptId: token._id }),
        requestedStart(business, input.day, input.slotStart ?? input.slot),
      );
      if (token.user && (await hasActiveToken(business._id, token.user, input.day, session, token._id)))
        throw alreadyActive();
      // A different day means a number from that day's sequence, and the code is kept unless that day already uses it.
      const moved = input.day !== token.serviceDay;
      const tokenNumber = moved ? await nextSequence(counterKey, { session }) : token.tokenNumber;
      const tokenCode = moved
        ? await freeTokenCode(business._id, input.day, session, token.tokenCode)
        : token.tokenCode;
      setStatus(token, 'confirmed', {
        serviceDay: input.day,
        slot: slot.start,
        slotStart: slot.startAt,
        slotEnd: slot.endAt,
        tokenNumber,
        tokenCode,
        rescheduledAt: new Date(),
        confirmedAt: token.confirmedAt ?? new Date(),
        alertSentAt: undefined,
      });
      await token.save({ session });
      await notify(
        [
          {
            user: token.user,
            type: 'booking',
            title: 'Appointment rescheduled',
            message: `Your appointment at ${business.name} has moved to ${input.day} at ${slot.start}. Your token is ${displayCode(token)}.`,
            resourceId: token._id,
          },
        ],
        session,
      );
      return token;
    });
    return view(token, { forBusiness: true });
  } catch (error) {
    if (isSlotClash(error))
      throw slotError(
        'SLOT_TAKEN',
        'That time slot has just been booked. Please pick another one.',
        await availabilityFor(await approvedBusiness(found.business), input.day),
      );
    if (error.code === 11000) throw alreadyActive();
    throw error;
  }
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

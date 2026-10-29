// Database helpers shared by the queue services (booking, customer, queue-actions, turn-offers, business-reads, views):
// the day's live tokens, notifications and turn alerts, the per-business serialized queue change, token lookup and
// state changes, the customer booking rules, choosing a free time slot (and placing a queue joiner at an exact turn),
// moving a token to another slot, swapping two tokens' slots and ending turn offers. Pure rules (no database) live in
// queue.logic.js.
import { Provider, Token, TurnOffer, User, Notification } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { nextSequence, prepareTokenCounter } from '../../common/counters.js';
import { localNow, toMinutes, toTime, zonedDate } from '../../common/time.js';
import { availabilityNow, bookableDays, isOpenDayFor, timezoneOf } from '../businesses/hours.js';
import { allSlots, availabilityFor } from '../businesses/slots.js';
import {
  ACTIVE_STATUSES,
  LIVE_STATUSES,
  displayCode,
  pickTokenCode,
  positionOf,
  queueOrder,
  queueReach,
  todayOf,
} from './queue.logic.js';

/** Staff permission to run the queue; READ also lets receptionists with appointments.read see the lists. */
export const MANAGE = 'queue.manage';
export const READ = { $in: ['queue.manage', 'appointments.read'] };

export const liveTokens = (businessId, day, session) =>
  Token.find({ business: businessId, serviceDay: day, status: { $in: LIVE_STATUSES } })
    .select('_id tokenNumber tokenCode status user alertSentAt slotStart slotEnd lateAt')
    .session(session || null)
    .lean();

// ---------- Notifications ----------
/** Creates inbox notifications (pushed by the notification worker). Turn alerts skip push when the user turned them off. */
export async function notify(rows, session) {
  const list = rows.filter((row) => row.user);
  if (!list.length) return 0;
  const turnUsers = list.filter((row) => row.type === 'turn').map((row) => row.user);
  const muted = new Set(
    turnUsers.length
      ? (
          await User.find({ _id: { $in: turnUsers }, 'preferences.turnAlerts': false })
            .select('_id')
            .session(session || null)
            .lean()
        ).map((u) => String(u._id))
      : [],
  );
  await Notification.create(
    list.map(({ user, type, title, message, resourceId }) => ({
      user,
      type,
      title,
      message,
      resourceId: String(resourceId),
      ...(type === 'turn' && muted.has(String(user)) ? { pushStatus: 'skipped' } : {}),
    })),
    { session, ordered: true },
  );
  return list.length;
}
/** After the line moves: one "almost your turn" alert per token once TURN_ALERT_AHEAD or fewer people are ahead. */
async function alertNearTurn(business, session) {
  const day = todayOf(business);
  const order = queueOrder(await liveTokens(business._id, day, session));
  const due = order.line.filter(
    (token) =>
      token.user && !token.alertSentAt && positionOf(token, order, business).peopleAhead <= env.TURN_ALERT_AHEAD,
  );
  if (!due.length) return;
  await Token.updateMany({ _id: { $in: due.map((t) => t._id) } }, { $set: { alertSentAt: new Date() } }, { session });
  await notify(
    due.map((token) => ({
      user: token.user,
      type: 'turn',
      title: "It's almost your turn",
      message: `Token ${displayCode(token)} · ${business.name}. Leave home now — your turn is approaching.`,
      resourceId: token._id,
    })),
    session,
  );
}

// ---------- Queue changes ----------
/**
 * Bumps the business's `queueVersion` inside `session`. Every transaction that changes the business's timeline (queue
 * changes, slot moves and swaps, and every new booking: booking.service.bookSlot) does this first, so two of them never
 * both commit from the same snapshot: the later one meets a write conflict and is retried on fresh data. This is what
 * keeps exact (off-grid) queue turns from overlapping, since the unique {business, slotStart} index only catches equal
 * starts.
 */
export const lockTimeline = (businessId, session) =>
  Provider.findOneAndUpdate({ _id: businessId }, { $inc: { queueVersion: 1 } }, { returnDocument: 'after', session });
/** Runs a queue mutation in a transaction serialized per business (concurrent Call Next / Skip cannot interleave). */
export async function queueChange(businessId, work) {
  return transaction(async (session) => {
    const business = await lockTimeline(businessId, session).lean();
    ensure(business, 404, 'NOT_FOUND', 'Business not found');
    const result = await work(business, session);
    await alertNearTurn(await Provider.findById(businessId).session(session).lean(), session);
    return result;
  });
}
export async function findToken(tokenId, session) {
  const token = await Token.findById(tokenId).session(session || null);
  ensure(token, 404, 'NOT_FOUND', 'Token not found');
  return token;
}
export const setStatus = (token, status, fields = {}) =>
  Object.assign(token, { status, active: ACTIVE_STATUSES.includes(status), ...fields });
export const invalidState = (message) => new ApiError(409, 'INVALID_STATE', message);

// ---------- Booking checks ----------
export async function approvedBusiness(businessId, session) {
  const business = await Provider.findOne({ _id: businessId, status: 'approved' })
    .session(session || null)
    .lean();
  ensure(business, 404, 'BUSINESS_UNAVAILABLE', 'This business is not taking tokens');
  return business;
}
/** A random token code still free on `day` (409 TOKEN_CODES_EXHAUSTED when all 1000 are used). `keep` is kept when free. */
export async function freeTokenCode(businessId, day, session, keep) {
  const used = await Token.distinct('tokenCode', {
    business: businessId,
    serviceDay: day,
    tokenCode: { $type: 'string' },
  }).session(session || null);
  if (keep && !used.includes(keep)) return keep;
  const code = pickTokenCode(used);
  ensure(
    code,
    409,
    'TOKEN_CODES_EXHAUSTED',
    'This business has no token codes left for this day. Please pick another day.',
  );
  return code;
}
export const hasActiveToken = (businessId, userId, day, session, exceptId) =>
  Token.exists({
    business: businessId,
    user: userId,
    serviceDay: day,
    active: true,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  }).session(session || null);
export const alreadyActive = () => new ApiError(409, 'TOKEN_ALREADY_ACTIVE', 'You already have a token here today.');
export const ensureAcceptingTokens = (business) =>
  ensure(
    business.isAcceptingTokens !== false,
    409,
    'NOT_ACCEPTING_TOKENS',
    'This business is not accepting tokens right now.',
  );
const notAvailable = () =>
  new ApiError(
    409,
    'NOT_AVAILABLE',
    'This business is not available right now. Please try again later or book for another day.',
  );
/**
 * The day rules for a customer's token of `type` on `day` (Join Queue / Book Appointment and the customer's slot
 * change). Queue tokens are for today only, while the queue is not paused; appointments are for today … today + 2.
 * Either needs an open day, and today also needs the business to be available now (switched on, inside a session, not
 * paused: hours.availabilityNow). The caller checks isAcceptingTokens first (ensureAcceptingTokens).
 */
export function checkBookingDay(business, type, day) {
  const today = todayOf(business);
  if (type === 'queue') {
    ensure(day === today, 422, 'INVALID_DAY', 'Queue tokens are for today. To come another day, book an appointment.');
    ensure(
      !business.isPaused,
      409,
      'QUEUE_PAUSED',
      'The queue is paused right now. Please try again in a little while.',
    );
    ensure(isOpenDayFor(business, today), 409, 'BUSINESS_CLOSED', 'This business is closed today.');
    if (!availabilityNow(business).availableNow) throw notAvailable();
    return;
  }
  ensure(
    bookableDays(business).includes(day),
    422,
    'INVALID_DAY',
    'Appointments can be booked for today and the next two days.',
  );
  ensure(
    isOpenDayFor(business, day),
    409,
    'BUSINESS_CLOSED',
    'This business is closed on that date. Please pick another day.',
  );
  if (day === today && !availabilityNow(business).availableNow) throw notAvailable();
}

// ---------- Time slots ----------
/** 409 with the day's fresh availability, so the client can show the new next slots straight away. */
export const slotError = (code, message, availability) => new ApiError(409, code, message, { availability });
const noSlotsLeft = (availability) =>
  slotError(
    'NO_SLOTS_LEFT',
    availability.hasEnded
      ? 'Booking has closed for this day. Please pick another day.'
      : 'All time slots for this day are booked. Please pick another day.',
    availability,
  );
/** `slotStart` as sent ("HH:MM" on `day`, or an ISO date-time) → epoch milliseconds, or null for "take the next slot". */
export function requestedStart(business, day, value) {
  if (value == null) return null;
  return typeof value === 'string' ? zonedDate(day, toMinutes(value), timezoneOf(business)).getTime() : value.getTime();
}
/**
 * The slot a booking takes: the requested one if it is free (any free slot of the day, gaps included), otherwise
 * the earliest free slot. A requested slot that is already booked is SLOT_TAKEN; anything else (off the 10-minute grid,
 * in the past, outside the sessions, not a bookable day) is SLOT_UNAVAILABLE.
 */
export function pickSlot(availability, requested) {
  if (requested == null) {
    if (!availability.next[0]) throw noSlotsLeft(availability);
    return availability.next[0];
  }
  const slot = allSlots(availability).find((s) => s.startAt.getTime() === requested);
  if (slot?.status === 'free') return slot;
  if (slot?.status === 'taken')
    throw slotError('SLOT_TAKEN', 'That time slot has just been booked. Please pick another free slot.', availability);
  throw slotError('SLOT_UNAVAILABLE', 'That time is not available. Please pick one of the free slots.', availability);
}
/** No queue turn left today for someone joining now (Join Queue and the queue estimate). */
const noQueueTurns = (availability) =>
  slotError('NO_SLOTS_LEFT', 'No queue turns are left today. Book an appointment for another day.', availability);
/** The joiner's travel pushes their turn past closing, though the queue still has turns today (spec 1.1b). */
const tooFarToday = (business) =>
  new ApiError(
    409,
    'TOO_FAR_TODAY',
    `You can't reach ${business.name} before it closes today. Book an appointment for another day.`,
  );
/**
 * The exact turn of a queue joiner (queue.logic.queueReach) on today's `timeline` (`{ bookings, availability }`, see
 * slots.timelineFor), as `{ turn, slot }` where `slot` is what the token stores: `{ start: "HH:MM", startAt, endAt }`.
 * Too far for today (a turn exists without travel, but not with it) → 409 TOO_FAR_TODAY; no turn left even without
 * travel → 409 NO_SLOTS_LEFT with the day's availability. The callers run the business checks first.
 */
export function placeInQueue(business, day, { bookings, availability }, travelMinutes) {
  const turn = queueReach(business, day, bookings, travelMinutes);
  if (turn && !turn.reachableToday) throw tooFarToday(business);
  if (!turn) throw noQueueTurns(availability);
  const start = toTime(localNow(timezoneOf(business), turn.turnStart).minutes);
  return { turn, slot: { start, startAt: turn.turnStart, endAt: turn.turnEnd } };
}
/** The customer's origin for travel time: the coordinates sent with the request, else the profile location. */
export const originOf = (user, near) =>
  near?.latitude !== undefined && near?.longitude !== undefined
    ? { latitude: near.latitude, longitude: near.longitude }
    : user?.location?.coordinates?.length === 2
      ? { longitude: user.location.coordinates[0], latitude: user.location.coordinates[1] }
      : null;
/** A duplicate-key error on the unique {business, slotStart} index of active tokens. */
export const isSlotClash = (error) =>
  error?.code === 11000 && (error.keyPattern?.slotStart || /slotStart/.test(error.message ?? ''));

// ---------- Moving a token to another slot ----------
const sameSlotError = () => new ApiError(409, 'SAME_SLOT', 'This is already your slot.');
/**
 * Moves a token to a free slot of `input.day` (`slotStart` or `slot`, else the day's earliest free slot) in a queue
 * change; the business's reschedule and the customer's slot change both use it.
 *   check(business, token, session)          access, status and day rules, run before a slot is picked
 *   update(token, { business, slot, moved }) sets the new status (`moved` = another day); returns the notifications
 * The token's own slot does not count as booked; with `refuseSameSlot` keeping it is 409 SAME_SLOT. The holder may not
 * have another active token that day (TOKEN_ALREADY_ACTIVE). Another day means a number from that day's sequence, and
 * the code is kept unless that day already uses it. A clash on the slot index is SLOT_TAKEN with fresh availability.
 */
export async function moveToken(tokenId, input, { check, update, refuseSameSlot = false }) {
  const found = await findToken(tokenId);
  const counterKey = await prepareTokenCounter(found.business, input.day);
  try {
    return await queueChange(found.business, async (business, session) => {
      const token = await findToken(tokenId, session);
      await check(business, token, session);
      const requested = requestedStart(business, input.day, input.slotStart ?? input.slot);
      const isCurrent = (start) => start != null && token.slotStart?.getTime() === start;
      if (refuseSameSlot && isCurrent(requested)) throw sameSlotError();
      const slot = pickSlot(await availabilityFor(business, input.day, { session, exceptId: token._id }), requested);
      if (refuseSameSlot && isCurrent(slot.startAt.getTime())) throw sameSlotError();
      if (token.user && (await hasActiveToken(business._id, token.user, input.day, session, token._id)))
        throw alreadyActive();
      const moved = input.day !== token.serviceDay;
      const tokenNumber = moved ? await nextSequence(counterKey, { session }) : token.tokenNumber;
      const tokenCode = moved
        ? await freeTokenCode(business._id, input.day, session, token.tokenCode)
        : token.tokenCode;
      Object.assign(token, {
        serviceDay: input.day,
        slot: slot.start,
        slotStart: slot.startAt,
        slotEnd: slot.endAt,
        tokenNumber,
        tokenCode,
        rescheduledAt: new Date(),
        alertSentAt: undefined,
      });
      const notices = update(token, { business, slot, moved });
      await token.save({ session });
      await notify(notices, session);
      return token;
    });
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

// ---------- Swapping turns and ending turn offers ----------
/**
 * Swaps the time slots (`slot`, `slotStart`, `slotEnd`) of two tokens of one day and saves both documents, with any
 * other changes already made to them; numbers and codes stay. Both hold 10 minutes (a grid slot or an exact queue
 * turn), so the day keeps the same set of held intervals and a swap can never create an overlap. The unique
 * {business, slotStart} index of active tokens
 * is checked on every write, even inside a transaction, so `a` is parked first (its slotStart unset, which takes it out
 * of the partial index), then `b` takes a's slot, then `a` takes b's.
 */
export async function swapSlots(a, b, session) {
  const slotOf = (t) => ({ slot: t.slot, slotStart: t.slotStart, slotEnd: t.slotEnd });
  const [fromA, fromB] = [slotOf(a), slotOf(b)];
  await Token.updateOne({ _id: a._id }, { $unset: { slotStart: '' } }, { session });
  Object.assign(b, fromA);
  await b.save({ session });
  Object.assign(a, fromB);
  await a.save({ session });
}
/** Ends the open turn offer of a late token, if there is one (`reason`: TurnOffer endedReason). */
export const endOpenOffer = (lateTokenId, reason, session) =>
  TurnOffer.updateOne(
    { lateToken: lateTokenId, status: 'open' },
    { $set: { status: 'ended', endedReason: reason } },
    { session },
  );
/** The open offer of a late token (or null). */
export const openOfferOf = (lateTokenId, session) =>
  TurnOffer.findOne({ lateToken: lateTokenId, status: 'open' })
    .session(session || null)
    .lean();

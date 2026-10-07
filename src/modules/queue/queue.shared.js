// Database helpers shared by the queue services (booking, customer, queue-actions, business-reads, views):
// the day's live tokens, notifications and turn alerts, the per-business serialized queue change, token lookup and
// state changes, and choosing a free time slot. Pure rules (no database) live in queue.logic.js.
import { Provider, Token, User, Notification } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { toMinutes, zonedDate } from '../../common/time.js';
import { timezoneOf } from '../businesses/hours.js';
import { allSlots } from '../businesses/slots.js';
import {
  ACTIVE_STATUSES,
  LIVE_STATUSES,
  displayCode,
  pickTokenCode,
  positionOf,
  queueOrder,
  todayOf,
} from './queue.logic.js';

/** Staff permission to run the queue; READ also lets receptionists with appointments.read see the lists. */
export const MANAGE = 'queue.manage';
export const READ = { $in: ['queue.manage', 'appointments.read'] };

export const liveTokens = (businessId, day, session) =>
  Token.find({ business: businessId, serviceDay: day, status: { $in: LIVE_STATUSES } })
    .select('_id tokenNumber tokenCode status user alertSentAt slotStart slotEnd')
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
/** Runs a queue mutation in a transaction serialized per business (concurrent Call Next / Skip cannot interleave). */
export async function queueChange(businessId, work) {
  return transaction(async (session) => {
    const business = await Provider.findOneAndUpdate(
      { _id: businessId },
      { $inc: { queueVersion: 1 } },
      { returnDocument: 'after', session },
    ).lean();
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
/** A duplicate-key error on the unique {business, slotStart} index of active tokens. */
export const isSlotClash = (error) =>
  error?.code === 11000 && (error.keyPattern?.slotStart || /slotStart/.test(error.message ?? ''));

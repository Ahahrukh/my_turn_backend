// Database helpers shared by the queue services (booking, customer, queue-actions, turn-offers, business-reads, views):
// the day's live tokens, notifications and turn alerts, the per-business serialized queue change, token lookup and
// state changes, the customer booking rules, choosing a free time slot (and placing a queue joiner at an exact turn),
// moving a token to another slot, swapping two tokens' slots and ending turn offers. Pure rules (no database) live in
// queue.logic.js.
import { Provider, Token, TurnOffer, User, Notification } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { nextSequence, prepareTokenCounter } from '../../common/counters.js';
import { localNow, toMinutes, toTime, zonedDate } from '../../common/time.js';
import { availabilityNow, bookableDays, isOpenDayFor, timezoneOf } from '../businesses/hours.js';
import { SLOT_MINUTES, allSlots, availabilityFor, bookingsFor, fitsFrom, forDuration } from '../businesses/slots.js';
export { dayTimelines, professionalFields };
import { sessionsFor } from '../businesses/hours.js';
import {
  ACTIVE_STATUSES,
  LIVE_STATUSES,
  displayCode,
  holdMinutesOf,
  holdOf,
  linesOf,
  pickTokenCode,
  positionOf,
  queueOrder,
  queueReach,
  todayOf,
} from './queue.logic.js';
import {
  bookableProfessionals,
  dayTimelines,
  hasProfessionals,
  professionalFields,
  sameLine,
  timelineOf,
} from '../businesses/professionals.js';

/** Staff permission to run the queue; READ also lets receptionists with appointments.read see the lists. */
export const MANAGE = 'queue.manage';
export const READ = { $in: ['queue.manage', 'appointments.read'] };

export const liveTokens = (businessId, day, session) =>
  Token.find({ business: businessId, serviceDay: day, status: { $in: LIVE_STATUSES } })
    .select('_id tokenNumber tokenCode status user alertSentAt slotStart slotEnd lateAt professional professionalName')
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
/** After a line moves: one "almost your turn" alert per token once TURN_ALERT_AHEAD or fewer people are ahead (per line). */
async function alertNearTurn(business, session) {
  const day = todayOf(business);
  const tokens = await liveTokens(business._id, day, session);
  const due = linesOf(tokens).flatMap((line) => {
    const order = queueOrder(tokens, line);
    return order.line.filter(
      (token) =>
        token.user && !token.alertSentAt && positionOf(token, order, business).peopleAhead <= env.TURN_ALERT_AHEAD,
    );
  });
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
 * The slot a booking of `minutes` (default SLOT_MINUTES) takes: the requested grid slot if it is free and the whole
 * length fits from it (slots.fitsFrom: the following slots are free too and it ends inside the session), otherwise the
 * earliest slot where it fits. A requested slot that is booked (or where the length no longer fits) is SLOT_TAKEN;
 * anything else (off the 10-minute grid, in the past, outside the sessions, not a bookable day) is SLOT_UNAVAILABLE.
 * Returns `{ start, startAt, endAt }` with `endAt` = `startAt` + `minutes`.
 */
export function pickSlot(availability, requested, minutes = SLOT_MINUTES) {
  const held = (slot) => ({
    start: slot.start,
    startAt: slot.startAt,
    endAt: new Date(slot.startAt.getTime() + minutes * 60000),
  });
  const fitted = forDuration(availability, minutes);
  if (requested == null) {
    if (!fitted.next[0]) throw noSlotsLeft(fitted);
    return held(fitted.next[0]);
  }
  const slot = allSlots(availability).find((s) => s.startAt.getTime() === requested);
  if (slot?.status === 'free' && fitsFrom(availability, slot, minutes)) return held(slot);
  if (slot?.status === 'taken' || slot?.status === 'free')
    throw slotError('SLOT_TAKEN', 'That time slot has just been booked. Please pick another free slot.', fitted);
  throw slotError('SLOT_UNAVAILABLE', 'That time is not available. Please pick one of the free slots.', fitted);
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
 * The exact turn of `minutes` (default SLOT_MINUTES) for a queue joiner (queue.logic.queueReach) on today's `timeline`
 * (`{ bookings, availability }`, see slots.timelineFor), as `{ turn, slot }` where `slot` is what the token stores:
 * `{ start: "HH:MM", startAt, endAt }`.
 * Too far for today (a turn exists without travel, but not with it) → 409 TOO_FAR_TODAY; no turn left even without
 * travel → 409 NO_SLOTS_LEFT with the day's availability. The callers run the business checks first.
 */
export function placeInQueue(business, day, { bookings, availability }, travelMinutes, minutes = SLOT_MINUTES) {
  const turn = queueReach(business, day, bookings, travelMinutes, undefined, minutes);
  if (turn && !turn.reachableToday) throw tooFarToday(business);
  if (!turn) throw noQueueTurns(availability);
  const start = toTime(localNow(timezoneOf(business), turn.turnStart).minutes);
  return { turn, slot: { start, startAt: turn.turnStart, endAt: turn.turnEnd } };
}
// ---------- Services ----------
/**
 * The business's services for the ids a booking sends (`serviceIds`, unique), as the token snapshots them
 * (`{ service, name, durationMinutes, pricePaise }`), with the totals. 422 INVALID_SERVICE for an id the business does
 * not offer. Without ids: `{ services: undefined, totalDurationMinutes: undefined, totalPricePaise: undefined,
 * minutes: SLOT_MINUTES }`.
 */
export function bookedServices(business, serviceIds, { allowFollowUp = false } = {}) {
  if (!serviceIds?.length)
    return { services: undefined, totalDurationMinutes: undefined, totalPricePaise: undefined, minutes: SLOT_MINUTES };
  const offered = new Map((business.services ?? []).map((s) => [String(s._id), s]));
  const services = serviceIds.map((id) => {
    const found = offered.get(String(id));
    ensure(found, 422, 'INVALID_SERVICE', 'Choose services this business offers.');
    // the cheaper follow-up visit is never picked by hand: the doctor's follow-up books it when it is due
    ensure(
      allowFollowUp || !found.isFollowUp,
      422,
      'FOLLOW_UP_ONLY',
      `${found.name} is booked automatically when your follow-up is due.`,
    );
    return {
      service: found._id,
      name: found.name,
      durationMinutes: found.durationMinutes,
      pricePaise: found.pricePaise,
    };
  });
  return {
    services,
    totalDurationMinutes: services.reduce((sum, s) => sum + s.durationMinutes, 0),
    totalPricePaise: services.reduce((sum, s) => sum + s.pricePaise, 0),
    minutes: holdMinutesOf(services),
  };
}
/** Whether two bookings name the same services (order ignored), for idempotent retries. */
export const sameServices = (token, serviceIds) => {
  const stored = (token.services ?? []).map((s) => String(s.service)).sort();
  const sent = (serviceIds ?? []).map(String).sort();
  return stored.length === sent.length && stored.every((id, i) => id === sent[i]);
};

/** A professional who switched themselves off for the day was chosen by name. */
const professionalUnavailable = (professional) =>
  new ApiError(
    409,
    'PROFESSIONAL_UNAVAILABLE',
    `${professional.name} is not available right now. Choose someone else or "Any available".`,
  );
/**
 * Where a queue joiner goes on a business with professionals (spec 2026-11-02), from `dayTimelines`:
 *   a named `professional`      their line (409 PROFESSIONAL_UNAVAILABLE when switched off), as placeInQueue;
 *   null ("any available")      the professional whose earliest reachable turn is soonest (ties: fewer bookings
 *                               that day); too far for every line → TOO_FAR_TODAY; no turn anywhere → NO_SLOTS_LEFT.
 * Without professionals it is placeInQueue on the business line. Returns `{ turn, slot, professional }`.
 */
export function placeInLine(business, day, timelines, professional, travelMinutes, minutes = SLOT_MINUTES) {
  if (!hasProfessionals(business))
    return { ...placeInQueue(business, day, timelines, travelMinutes, minutes), professional: null };
  if (professional) {
    if (professional.isAvailable === false) throw professionalUnavailable(professional);
    return {
      ...placeInQueue(business, day, timelineOf(timelines, professional), travelMinutes, minutes),
      professional,
    };
  }
  const options = bookableProfessionals(business).map((candidate) => {
    const timeline = timelineOf(timelines, candidate);
    return {
      professional: candidate,
      bookings: timeline.bookings,
      turn: queueReach(business, day, timeline.bookings, travelMinutes, undefined, minutes),
    };
  });
  const reachable = options
    .filter((o) => o.turn?.reachableToday)
    .sort((a, b) => a.turn.turnStart - b.turn.turnStart || a.bookings.length - b.bookings.length);
  if (reachable.length) {
    const [best] = reachable;
    const start = toTime(localNow(timezoneOf(business), best.turn.turnStart).minutes);
    return {
      turn: best.turn,
      slot: { start, startAt: best.turn.turnStart, endAt: best.turn.turnEnd },
      professional: best.professional,
    };
  }
  if (options.some((o) => o.turn && !o.turn.reachableToday)) throw tooFarToday(business);
  throw noQueueTurns(timelines.availability);
}
/**
 * The grid slot an appointment or walk-in takes on a business with professionals: a named `professional`'s line
 * (pickSlot on their availability), or for "any" the professional who has the requested slot free (fewest
 * bookings first; SLOT_TAKEN when everyone has it booked, SLOT_UNAVAILABLE off the grid), or without a request the
 * earliest slot across the professionals taking bookings. Returns `{ slot, professional }`; without professionals
 * `professional` is null and the business line is used.
 */
export function pickSlotInLine(business, timelines, professional, requested, minutes = SLOT_MINUTES) {
  if (!hasProfessionals(business))
    return { slot: pickSlot(timelines.availability, requested, minutes), professional: null };
  if (professional) {
    if (professional.isAvailable === false) throw professionalUnavailable(professional);
    return { slot: pickSlot(timelineOf(timelines, professional).availability, requested, minutes), professional };
  }
  const options = bookableProfessionals(business).map((candidate) => ({
    professional: candidate,
    timeline: timelineOf(timelines, candidate),
  }));
  if (!options.length) throw noSlotsLeft(timelines.availability);
  const fewestFirst = (a, b) => a.timeline.bookings.length - b.timeline.bookings.length;
  if (requested == null) {
    const earliest = options
      .map((o) => ({ ...o, next: forDuration(o.timeline.availability, minutes).next[0] }))
      .filter((o) => o.next)
      .sort((a, b) => a.next.startAt - b.next.startAt || fewestFirst(a, b))[0];
    if (!earliest) throw noSlotsLeft(timelines.availability);
    return { slot: pickSlot(earliest.timeline.availability, null, minutes), professional: earliest.professional };
  }
  const fits = options
    .filter((o) => {
      const slot = allSlots(o.timeline.availability).find((s) => s.startAt.getTime() === requested);
      return slot?.status === 'free' && fitsFrom(o.timeline.availability, slot, minutes);
    })
    .sort(fewestFirst);
  if (fits.length)
    return { slot: pickSlot(fits[0].timeline.availability, requested, minutes), professional: fits[0].professional };
  // nobody has it: the merged availability says whether it was ever a slot
  pickSlot(timelines.availability, requested, minutes); // throws SLOT_TAKEN or SLOT_UNAVAILABLE
  throw slotError(
    'SLOT_TAKEN',
    'That time slot has just been booked. Please pick another free slot.',
    timelines.availability,
  );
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
      const slot = pickSlot(
        await availabilityFor(business, input.day, { session, exceptId: token._id, professional: token.professional }),
        requested,
        holdOf(token),
      );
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
        await availabilityFor(await approvedBusiness(found.business), input.day, { professional: found.professional }),
      );
    if (error.code === 11000) throw alreadyActive();
    throw error;
  }
}

// ---------- Swapping turns and ending turn offers ----------
const swapNotPossible = () =>
  new ApiError(409, 'SWAP_NOT_POSSIBLE', 'These two turns have different lengths and cannot be swapped right now.');
/** Whether `[startMs, endMs)` lies inside one of the day's sessions. */
function insideSession(business, day, startMs, endMs) {
  const timeZone = timezoneOf(business);
  return sessionsFor(business, day).some(({ start, end }) => {
    const sessionStart = zonedDate(day, start, timeZone).getTime();
    return startMs >= sessionStart && endMs <= sessionStart + (end - start) * 60000;
  });
}
/**
 * Swaps the time slots (`slot`, `slotStart`) of two tokens of one day and saves both documents, with any other changes
 * already made to them; numbers and codes stay. Each token keeps its own length (`slotEnd` = the new start + its
 * minutes): with equal lengths the day keeps the same set of held intervals; with different lengths (services) the
 * new intervals are checked against the day's other bookings and the sessions, and 409 SWAP_NOT_POSSIBLE refuses a
 * swap that would overlap or run past closing. The unique {business, slotStart} index of active tokens is checked on
 * every write, even inside a transaction, so `a` is parked first (its slotStart unset, which takes it out of the
 * partial index), then `b` takes a's slot, then `a` takes b's.
 */
export async function swapSlots(a, b, session, business) {
  ensure(
    sameLine(a, b),
    409,
    'SWAP_NOT_POSSIBLE',
    'These two customers are with different people and cannot swap turns.',
  );
  const minutesA = holdOf(a),
    minutesB = holdOf(b);
  const startA = new Date(a.slotStart).getTime(),
    startB = new Date(b.slotStart).getTime();
  if (minutesA !== minutesB) {
    const next = [
      [startB, startB + minutesA * 60000],
      [startA, startA + minutesB * 60000],
    ];
    const [others, owner] = await Promise.all([
      bookingsFor(a.business, a.serviceDay, { session, professional: a.professional }),
      business ?? Provider.findById(a.business).session(session).lean(),
    ]);
    const rest = others.filter((t) => !sameId(t._id, a._id) && !sameId(t._id, b._id));
    const clash = next.some(
      ([from, to]) =>
        !insideSession(owner, a.serviceDay, from, to) ||
        rest.some((t) => t.slotStart.getTime() < to && t.slotEnd.getTime() > from),
    );
    if (clash) throw swapNotPossible();
  }
  const [fromA, fromB] = [
    { slot: a.slot, slotStart: a.slotStart },
    { slot: b.slot, slotStart: b.slotStart },
  ];
  await Token.updateOne({ _id: a._id }, { $unset: { slotStart: '' } }, { session });
  Object.assign(b, fromA, { slotEnd: new Date(startA + minutesB * 60000) });
  await b.save({ session });
  Object.assign(a, fromB, { slotEnd: new Date(startB + minutesA * 60000) });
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

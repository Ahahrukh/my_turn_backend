// Issuing tokens: a customer's Join Queue / Book Appointment (book), a walk-in added by the business (walkIn) and the
// Join Queue estimate (queueEstimate). Each token takes a 10-minute time slot of the day (businesses/slots.js), a per-day
// number and a random token code. A queue token's slot is chosen by the server (queue.logic.queuePlacement: the queue
// wait + travel + a 2-minute buffer); appointments and walk-ins take the requested free slot or the earliest one.
import { ProviderType, Token } from '../../models/index.js';
import { transaction } from '../../config/database.js';
import { ensure } from '../../common/errors.js';
import { nextSequence, prepareTokenCounter } from '../../common/counters.js';
import { sameId } from '../../common/ids.js';
import { localNow } from '../../common/time.js';
import { requireMembership } from '../billing/billing.service.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { bookableDays, isOpenDayFor, timezoneOf } from '../businesses/hours.js';
import { availabilityFor } from '../businesses/slots.js';
import { ACTIVE_STATUSES, QUEUE_BUFFER_MINUTES, displayCode, estimateOf, queueOrder, todayOf } from './queue.logic.js';
import {
  MANAGE,
  alreadyActive,
  approvedBusiness,
  checkBookingDay,
  ensureAcceptingTokens,
  freeTokenCode,
  hasActiveToken,
  isSlotClash,
  liveTokens,
  notify,
  originOf,
  pickSlot,
  placeInQueue,
  requestedStart,
  slotError,
} from './queue.shared.js';
import { view } from './queue.views.js';

/** Next number in the business's sequence for the day and a free token code, then the token (inside the caller's
 *  transaction; the caller runs prepareTokenCounter before starting it). */
async function issueToken(business, counterKey, fields, session) {
  const tokenNumber = await nextSequence(counterKey, { session });
  const tokenCode = await freeTokenCode(business._id, fields.serviceDay, session);
  const [token] = await Token.create(
    [{ ...fields, business: business._id, tokenNumber, tokenCode, active: ACTIVE_STATUSES.includes(fields.status) }],
    { session },
  );
  return token;
}
/** The "before you come" advice of the business's type (copied onto its tokens). */
const recommendationFor = async (business) =>
  (await ProviderType.findOne({ key: business.type }).select('recommendation').lean())?.recommendation;
/** The token an earlier request with the same idempotency key created (409 IDEMPOTENCY_MISMATCH if its inputs differ). */
async function replay(createdBy, idempotencyKey, matches) {
  if (!idempotencyKey) return null;
  const existing = await Token.findOne({ createdBy, idempotencyKey }).lean();
  if (existing)
    ensure(matches(existing), 409, 'IDEMPOTENCY_MISMATCH', 'This request key was used with different inputs');
  return existing;
}
/** The business-local day of an ISO `slotStart` (used when no `day` is sent). */
const dayOfStart = (business, value) => (value instanceof Date ? localNow(timezoneOf(business), value).day : undefined);
const isCodeClash = (error) =>
  error?.code === 11000 && (error.keyPattern?.tokenCode || /tokenCode/.test(error.message ?? ''));
const SLOT_RETRIES = 5;
/**
 * Issues a token in the slot `choose(availability)` returns (`{ slot, fields? }`; `fields` are added to the token)
 * inside a transaction. Two bookings can never hold the same slot: the per-day counter increment makes concurrent
 * bookings of a business-day conflict (the transaction is retried with fresh availability), and the unique
 * {business, slotStart} index on active tokens is the final guard. On a clash a booking that lets the server choose
 * (`specific` false: "take the next slot", or a queue placement) retries; a booking for a specific slot gets
 * SLOT_TAKEN. A token code clash (unique {business, serviceDay, tokenCode}) retries with a new code.
 */
async function bookSlot(business, day, { choose, specific }, counterKey, fields, after) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction(async (session) => {
        const chosen = choose(await availabilityFor(business, day, { session }));
        const { slot } = chosen;
        const token = await issueToken(
          business,
          counterKey,
          {
            ...fields,
            ...chosen.fields,
            serviceDay: day,
            slot: slot.start,
            slotStart: slot.startAt,
            slotEnd: slot.endAt,
          },
          session,
        );
        if (after) await after(token, session);
        return token;
      });
    } catch (error) {
      if (isCodeClash(error) && attempt < SLOT_RETRIES) continue;
      if (!isSlotClash(error)) throw error;
      if (specific || attempt >= SLOT_RETRIES)
        throw slotError(
          'SLOT_TAKEN',
          'That time slot has just been booked. Please pick another free slot.',
          await availabilityFor(business, day),
        );
    }
  }
}
/** The requested free slot (`requested` in epoch ms), or the earliest free one when `requested` is null. */
const requestedSlot = (requested) => ({
  choose: (availability) => ({ slot: pickSlot(availability, requested) }),
  specific: requested != null,
});
/** A queue joiner's slot from the current availability and their travel time; the token keeps `queueEstimate`. */
const queueSlot = (travelMinutes) => ({
  choose: (availability) => {
    const placement = placeInQueue(availability, travelMinutes);
    return { slot: placement.slot, fields: { queueEstimate: estimateOf(placement) } };
  },
  specific: false,
});
/**
 * Chooses the service day and checks the business rules for a customer booking (queue.shared.checkBookingDay, also
 * used by the customer's slot change). Booking for today needs the business to be available now (switched on, inside
 * a session, not paused: hours.availabilityNow); later days only need an open day.
 */
function bookingDay(business, input) {
  ensureAcceptingTokens(business);
  if (input.type === 'queue') {
    const today = todayOf(business);
    checkBookingDay(business, 'queue', today);
    return { serviceDay: today, status: 'waiting' };
  }
  const day = input.day ?? dayOfStart(business, input.slotStart);
  ensure(day, 422, 'DAY_REQUIRED', 'Choose a day for the appointment.');
  checkBookingDay(business, 'appointment', day);
  return { serviceDay: day, status: 'pending' };
}
/** Whether a stored token answers the same booking request (for idempotent retries). */
const sameSlot = (token, value) =>
  value == null ||
  (typeof value === 'string' ? token.slot === value : new Date(token.slotStart).getTime() === value.getTime());

/**
 * POST /businesses/:id/tokens: Join Queue (`type: 'queue'`, today) or Book Appointment (`type: 'appointment'`). A queue
 * token is placed by the server (queueSlot); `slotStart` / `slot` sent by older app versions are accepted and ignored.
 */
export async function book(user, businessId, { latitude, longitude, ...input }, travel) {
  const isQueue = input.type === 'queue';
  input = { ...input, slotStart: isQueue ? undefined : (input.slotStart ?? input.slot) };
  const sameRequest = (t) =>
    sameId(t.business, businessId) &&
    t.type === input.type &&
    (!input.day || t.serviceDay === input.day) &&
    sameSlot(t, input.slotStart);
  const previous = await replay(user._id, input.idempotencyKey, sameRequest);
  if (previous) return view(previous);
  await requireMembership(user);
  const business = await approvedBusiness(businessId);
  const placement = bookingDay(business, input);
  const requested = requestedStart(business, placement.serviceDay, input.slotStart);
  const counterKey = await prepareTokenCounter(business._id, placement.serviceDay);
  try {
    if (await hasActiveToken(business._id, user._id, placement.serviceDay)) throw alreadyActive();
    // Network work happens before the booking transaction: travel time and the type's recommendation.
    const [trip, recommendation] = await Promise.all([
      travel ? travel.travelFor(originOf(user, { latitude, longitude }), business) : null,
      recommendationFor(business),
    ]);
    const token = await bookSlot(
      business,
      placement.serviceDay,
      isQueue ? queueSlot(trip?.travelMinutes) : requestedSlot(requested),
      counterKey,
      {
        status: placement.status,
        user: user._id,
        createdBy: user._id,
        customerName: user.name,
        customerPhone: user.mobile,
        type: input.type,
        note: input.note,
        idempotencyKey: input.idempotencyKey,
        recommendation,
        ...(trip ?? {}),
      },
      async (created, session) => {
        if (await hasActiveToken(business._id, user._id, placement.serviceDay, session, created._id))
          throw alreadyActive();
        const label = displayCode(created);
        await notify(
          input.type === 'queue'
            ? [
                {
                  user: user._id,
                  type: 'booking',
                  title: 'You joined the queue',
                  message: `Token ${label} issued at ${business.name} for ${created.slot}. Track your turn live in My Bookings.`,
                  resourceId: created._id,
                },
              ]
            : [
                {
                  user: user._id,
                  type: 'booking',
                  title: 'Booking requested',
                  message: `Token ${label} requested for ${created.serviceDay} at ${created.slot}. Waiting for ${business.name} to confirm.`,
                  resourceId: created._id,
                },
                {
                  user: business.owner,
                  type: 'booking',
                  title: 'New appointment request',
                  message: `${user.name || 'A customer'} requested token ${label} for ${created.serviceDay} at ${created.slot}.`,
                  resourceId: created._id,
                },
              ],
          session,
        );
      },
    );
    return view(token);
  } catch (error) {
    // A concurrent retry with the same key may have created the token first: return it.
    if (error.code !== 11000 && error.code !== 'TOKEN_ALREADY_ACTIVE') throw error;
    const raced = await replay(user._id, input.idempotencyKey, sameRequest);
    if (raced) return view(raced);
    throw alreadyActive();
  }
}
/** Offline / walk-in customer added by the business: today's earliest free slot by default, or any free `slotStart`
 *  (gaps included), or another `day`. Allowed while paused or switched off (staff keep running the day). */
export async function walkIn(actor, businessId, input) {
  const customerPhone = input.customerPhone ?? input.mobile;
  const previous = await replay(
    actor._id,
    input.idempotencyKey,
    (t) => sameId(t.business, businessId) && t.customerName === input.customerName,
  );
  if (previous) return view(previous, { forBusiness: true });
  const business = await requireProviderAccess(actor, businessId, MANAGE);
  const today = todayOf(business);
  const day = input.day ?? dayOfStart(business, input.slotStart) ?? today;
  ensure(
    bookableDays(business).includes(day),
    422,
    'INVALID_DAY',
    'Customers can be added for today and the next two days.',
  );
  ensure(
    isOpenDayFor(business, day),
    409,
    'BUSINESS_CLOSED',
    'The business is closed on that date. Please pick another day.',
  );
  const counterKey = await prepareTokenCounter(business._id, day);
  const isToday = day === today;
  const recommendation = await recommendationFor(business);
  const token = await bookSlot(
    business,
    day,
    requestedSlot(requestedStart(business, day, input.slotStart)),
    counterKey,
    {
      status: isToday ? 'waiting' : 'confirmed',
      ...(isToday ? {} : { confirmedAt: new Date() }),
      isWalkIn: true,
      createdBy: actor._id,
      customerName: input.customerName,
      customerPhone,
      type: isToday ? 'queue' : 'appointment',
      note: input.note,
      idempotencyKey: input.idempotencyKey,
      recommendation,
    },
  );
  return view(token, { forBusiness: true });
}

/**
 * GET /businesses/:id/queue/estimate: what Join Queue would give the caller now, with the same business checks as joining
 * (NOT_ACCEPTING_TOKENS, QUEUE_PAUSED, BUSINESS_CLOSED, NOT_AVAILABLE, NO_SLOTS_LEFT). Travel is from the sent
 * coordinates (`locationUsed: 'device'`), else the profile location (`'profile'`), through travel.travelFor (Google with
 * the straight-line fallback); without either (or when the business has no location) travel counts as 0 and
 * `locationUsed` is `'none'`, with the travel fields null.
 */
export async function queueEstimate(user, businessId, near, travel) {
  const business = await approvedBusiness(businessId);
  ensureAcceptingTokens(business);
  const today = todayOf(business);
  checkBookingDay(business, 'queue', today);
  const origin = originOf(user, near);
  const trip = origin && travel ? await travel.travelFor(origin, business) : null;
  const locationUsed = !trip ? 'none' : near?.latitude !== undefined ? 'device' : 'profile';
  const [availability, tokens] = await Promise.all([availabilityFor(business, today), liveTokens(business._id, today)]);
  const placement = placeInQueue(availability, trip?.travelMinutes);
  const order = queueOrder(tokens);
  const turnAt = placement.slot.startAt;
  return {
    queueWaitMinutes: placement.queueWaitMinutes,
    travelMinutes: trip?.travelMinutes ?? null,
    distanceMeters: trip?.distanceMeters ?? null,
    travelSource: trip?.travelSource ?? null,
    bufferMinutes: placement.bufferMinutes,
    waitMinutes: placement.waitMinutes,
    turnAt,
    slot: placement.slot.start,
    leaveBy: new Date(turnAt.getTime() - (placement.travelMinutes + QUEUE_BUFFER_MINUTES) * 60000),
    peopleAhead:
      order.line.filter((t) => t.slotStart && new Date(t.slotStart) < turnAt).length + (order.serving ? 1 : 0),
    locationUsed,
  };
}

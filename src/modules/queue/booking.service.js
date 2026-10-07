// Issuing tokens: a customer's Join Queue / Book Appointment (book) and a walk-in added by the business (walkIn).
// Each token takes a 10-minute time slot of the day (businesses/slots.js), a per-day number and a random token code.
import { ProviderType, Token } from '../../models/index.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { nextSequence, prepareTokenCounter } from '../../common/counters.js';
import { sameId } from '../../common/ids.js';
import { localNow } from '../../common/time.js';
import { requireMembership } from '../billing/billing.service.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { availabilityNow, bookableDays, isOpenDayFor, timezoneOf } from '../businesses/hours.js';
import { availabilityFor } from '../businesses/slots.js';
import { ACTIVE_STATUSES, displayCode, todayOf } from './queue.logic.js';
import {
  MANAGE,
  alreadyActive,
  approvedBusiness,
  freeTokenCode,
  hasActiveToken,
  isSlotClash,
  notify,
  pickSlot,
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
 * Issues a token in the day's earliest free slot (or the requested one) inside a transaction. Two bookings can never
 * hold the same slot: the per-day counter increment makes concurrent bookings of a business-day conflict (the
 * transaction is retried with fresh availability), and the unique {business, slotStart} index on active tokens is the
 * final guard. On a clash a "take the next slot" booking retries; a booking for a specific slot gets SLOT_TAKEN. A token
 * code clash (unique {business, serviceDay, tokenCode}) retries with a new code.
 */
async function bookSlot(business, day, requested, counterKey, fields, after) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction(async (session) => {
        const slot = pickSlot(await availabilityFor(business, day, { session }), requested);
        const token = await issueToken(
          business,
          counterKey,
          { ...fields, serviceDay: day, slot: slot.start, slotStart: slot.startAt, slotEnd: slot.endAt },
          session,
        );
        if (after) await after(token, session);
        return token;
      });
    } catch (error) {
      if (isCodeClash(error) && attempt < SLOT_RETRIES) continue;
      if (!isSlotClash(error)) throw error;
      if (requested != null || attempt >= SLOT_RETRIES)
        throw slotError(
          'SLOT_TAKEN',
          'That time slot has just been booked. Please pick another free slot.',
          await availabilityFor(business, day),
        );
    }
  }
}
const notAvailable = () =>
  new ApiError(
    409,
    'NOT_AVAILABLE',
    'This business is not available right now. Please try again later or book for another day.',
  );
/**
 * Chooses the service day and checks the business rules for a customer booking. Booking for today needs the business
 * to be available now (switched on, inside a session, not paused: hours.availabilityNow); later days only need an
 * open day.
 */
function bookingDay(business, input) {
  ensure(
    business.isAcceptingTokens !== false,
    409,
    'NOT_ACCEPTING_TOKENS',
    'This business is not accepting tokens right now.',
  );
  const today = todayOf(business);
  if (input.type === 'queue') {
    ensure(
      !business.isPaused,
      409,
      'QUEUE_PAUSED',
      'The queue is paused right now. Please try again in a little while.',
    );
    ensure(isOpenDayFor(business, today), 409, 'BUSINESS_CLOSED', 'This business is closed today.');
    if (!availabilityNow(business).availableNow) throw notAvailable();
    return { serviceDay: today, status: 'waiting' };
  }
  const day = input.day ?? dayOfStart(business, input.slotStart);
  ensure(day, 422, 'DAY_REQUIRED', 'Choose a day for the appointment.');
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
  return { serviceDay: day, status: 'pending' };
}
/** The customer's origin for travel time: the coordinates sent with the request, else the profile location. */
const originOf = (user, near) =>
  near?.latitude !== undefined && near?.longitude !== undefined
    ? { latitude: near.latitude, longitude: near.longitude }
    : user.location?.coordinates?.length === 2
      ? { longitude: user.location.coordinates[0], latitude: user.location.coordinates[1] }
      : null;
/** Whether a stored token answers the same booking request (for idempotent retries). */
const sameSlot = (token, value) =>
  value == null ||
  (typeof value === 'string' ? token.slot === value : new Date(token.slotStart).getTime() === value.getTime());

/** POST /businesses/:id/tokens: Join Queue (`type: 'queue'`, today) or Book Appointment (`type: 'appointment'`). */
export async function book(user, businessId, { latitude, longitude, ...input }, travel) {
  input = { ...input, slotStart: input.slotStart ?? input.slot };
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
      requested,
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
  const token = await bookSlot(business, day, requestedStart(business, day, input.slotStart), counterKey, {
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
  });
  return view(token, { forBusiness: true });
}

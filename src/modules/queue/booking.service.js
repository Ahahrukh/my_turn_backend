// Issuing tokens: a customer's Join Queue / Book Appointment (book), a walk-in added by the business (walkIn) and the
// Join Queue estimate (queueEstimate). Each token holds 10 minutes of the day's timeline (businesses/slots.js), or the
// summed duration of the services it booked (queue.shared.bookedServices), a per-day number and a random token code. A queue token gets an exact turn chosen by the server (queue.logic.queueTurn: the
// clinic wait + travel + a 2-minute buffer, then the first 10-minute gap, at any whole minute); appointments and walk-ins
// take the requested free grid slot or the earliest one.
import { ProviderType, Token } from '../../models/index.js';
import { transaction } from '../../config/database.js';
import { ensure } from '../../common/errors.js';
import { nextSequence, prepareTokenCounter } from '../../common/counters.js';
import { sameId } from '../../common/ids.js';
import { localNow } from '../../common/time.js';
import { requireMembership } from '../billing/billing.service.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { bookableDays, isOpenDayFor, timezoneOf } from '../businesses/hours.js';
import {
  activeProfessionals,
  dayTimelines,
  professionalFields,
  professionalFor,
  publicProfessional,
  hasProfessionals,
} from '../businesses/professionals.js';
import { ACTIVE_STATUSES, displayCode, estimateOf, queueOrder, todayOf } from './queue.logic.js';
import {
  MANAGE,
  alreadyActive,
  approvedBusiness,
  bookedServices,
  checkBookingDay,
  ensureAcceptingTokens,
  freeTokenCode,
  hasActiveToken,
  isSlotClash,
  liveTokens,
  lockTimeline,
  notify,
  originOf,
  pickSlotInLine,
  placeInLine,
  requestedStart,
  sameServices,
  slotError,
} from './queue.shared.js';
import { view } from './queue.views.js';
import { applyFollowUp, dueFollowUp, markUsed } from './follow-ups.service.js';
import { notifyReferral, resolveReferral } from './referrals.service.js';
import { openReferralFor, referralFromLab, markBooked } from './lab-referrals.service.js';

/** Next number in the business's sequence for the day and a free token code, then the token (inside the caller's
 *  transaction; the caller runs prepareTokenCounter before starting it). */
async function issueToken(business, counterKey, fields, session) {
  const tokenNumber = await nextSequence(counterKey, { session });
  const tokenCode = freeTokenCode(business, tokenNumber);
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
 * Issues a token in the slot `choose(timeline)` returns (`timeline` = `{ bookings, availability }` of the day, read in
 * the transaction; it returns `{ slot, fields? }`, `fields` are added to the token) inside a transaction. No two
 * slot-holding tokens can overlap: the transaction first bumps the business's queueVersion (queue.shared.lockTimeline,
 * as every queue change and slot move does) and the per-day counter, so concurrent bookings and moves of one business
 * conflict and the later one is retried on fresh bookings; the choice is made on those bookings (grid slots by overlap,
 * queue turns by slots.firstGap). The unique {business, slotStart} index on active tokens is the final guard for equal
 * starts. On a clash a booking that lets the server choose (`specific` false: "take the next slot", or a queue turn)
 * retries; a booking for a specific slot gets SLOT_TAKEN. A token code clash (unique {business, serviceDay, tokenCode})
 * retries with a new code.
 */
async function bookSlot(business, day, { choose, specific }, counterKey, fields, after) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction(async (session) => {
        await lockTimeline(business._id, session);
        const chosen = choose(await dayTimelines(business, day, { session }));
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
          (await dayTimelines(business, day)).availability,
        );
    }
  }
}
/** The requested free slot (`requested` in epoch ms) where `minutes` fit, or the earliest such slot when `requested`
 *  is null, on the named professional's line or "any" (queue.shared.pickSlotInLine). */
const requestedSlot = (business, professional, requested, minutes) => ({
  choose: (timelines) => {
    const { slot, professional: chosen } = pickSlotInLine(business, timelines, professional, requested, minutes);
    return { slot, fields: professionalFields(chosen) };
  },
  specific: requested != null,
});
/** A queue joiner's exact turn of `minutes` from today's bookings and their travel time (TOO_FAR_TODAY / NO_SLOTS_LEFT
 *  when there is none, see placeInLine), with the named professional or the soonest one; the token keeps `queueEstimate`. */
const queueSlot = (business, day, professional, travelMinutes, minutes) => ({
  choose: (timelines) => {
    const {
      turn,
      slot,
      professional: chosen,
    } = placeInLine(business, day, timelines, professional, travelMinutes, minutes);
    return { slot, fields: { queueEstimate: estimateOf(turn), ...professionalFields(chosen) } };
  },
  specific: false,
});
/** Whether a stored token is with the professional a request named (an "any" request matches whoever was chosen). */
const sameProfessional = (token, requested) =>
  !requested || requested === 'any' || sameId(token.professional, requested);
/** The token fields of a booking's services (queue.shared.bookedServices), without `minutes`. */
const serviceFields = ({ services, totalDurationMinutes, totalPricePaise }) => ({
  services,
  totalDurationMinutes,
  totalPricePaise,
});
/**
 * Chooses the service day and checks the business rules for a customer booking (queue.shared.checkBookingDay, also
 * used by the customer's slot change). Booking for today needs the business to be available now (switched on, inside
 * a session, not paused: hours.availabilityNow); later days only need an open day.
 */
function bookingDay(business, input) {
  ensureAcceptingTokens(business);
  if (input.type === 'queue') {
    // a `day` sent with Join Queue must be today: the token is never silently booked for another day than asked
    const today = todayOf(business);
    checkBookingDay(business, 'queue', input.day ?? today);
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
 * token gets an exact turn from the server (queueSlot, the same as the estimate); `slotStart` / `slot` sent by older app
 * versions are accepted and ignored.
 */
export async function book(user, businessId, { latitude, longitude, ...input }, travel) {
  const isQueue = input.type === 'queue';
  input = { ...input, slotStart: isQueue ? undefined : (input.slotStart ?? input.slot) };
  const sameRequest = (t) =>
    sameId(t.business, businessId) &&
    t.type === input.type &&
    (!input.day || t.serviceDay === input.day) &&
    sameSlot(t, input.slotStart) &&
    sameServices(t, input.services) &&
    sameProfessional(t, input.professional);
  const previous = await replay(user._id, input.idempotencyKey, sameRequest);
  if (previous) return view(previous);
  await requireMembership(user);
  const business = await approvedBusiness(businessId);
  const professional = professionalFor(business, input.professional);
  const placement = bookingDay(business, input);
  // A follow-up the doctor set, due on this day: the visit is booked as the follow-up service (its fee), not what
  // the customer picked (follow-ups.service).
  const followUp = await dueFollowUp(user, business, placement.serviceDay);
  const booked = applyFollowUp(business, bookedServices(business, input.services), followUp);
  // "Referred by": the doctor's own referral to this lab (lab-referrals.service) is booked as referred at once;
  // otherwise the doctor the customer named, a My Turn Doctor ID starting a request to that doctor
  const recommended = await openReferralFor(user, business._id);
  const referral = recommended ? referralFromLab(recommended) : await resolveReferral(input.referral);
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
      isQueue
        ? queueSlot(business, placement.serviceDay, professional, trip?.travelMinutes, booked.minutes)
        : requestedSlot(business, professional, requested, booked.minutes),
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
        ...serviceFields(booked),
        ...(followUp ? { followUp: followUp._id, isFollowUp: true } : {}),
        ...(referral ? { referral } : {}),
        ...(trip ?? {}),
      },
      async (created, session) => {
        if (await hasActiveToken(business._id, user._id, placement.serviceDay, session, created._id))
          throw alreadyActive();
        if (followUp) await markUsed(followUp, created, session);
        if (recommended) await markBooked(recommended, created, business, session);
        await notifyReferral(created, business, session);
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
  // the business may book the follow-up visit for an offline patient by hand
  const booked = bookedServices(business, input.services, { allowFollowUp: true });
  const professional = professionalFor(business, input.professional);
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
    requestedSlot(business, professional, requestedStart(business, day, input.slotStart), booked.minutes),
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
      ...serviceFields(booked),
    },
  );
  return view(token, { forBusiness: true });
}

/**
 * GET /businesses/:id/queue/estimate: the exact turn Join Queue would give the caller now (placeInQueue, as joining),
 * with the same checks as joining (NOT_ACCEPTING_TOKENS, QUEUE_PAUSED, BUSINESS_CLOSED, NOT_AVAILABLE, then
 * TOO_FAR_TODAY, then NO_SLOTS_LEFT). `queueWaitMinutes` is the clinic wait (queue.logic.clinicWaitOf). Travel is from
 * the sent coordinates (`locationUsed: 'device'`), else the profile location (`'profile'`), through travel.travelFor
 * (Google with the straight-line fallback); without either (or when the business has no location) travel counts as 0
 * and `locationUsed` is `'none'`, with the travel fields null.
 */
export async function queueEstimate(user, businessId, { services, professional: named, ...near }, travel) {
  const business = await approvedBusiness(businessId);
  ensureAcceptingTokens(business);
  const wanted = professionalFor(business, named);
  const today = todayOf(business);
  checkBookingDay(business, 'queue', today);
  const followUp = await dueFollowUp(user, business, today);
  const booked = applyFollowUp(business, bookedServices(business, services), followUp);
  const origin = originOf(user, near);
  const trip = origin && travel ? await travel.travelFor(origin, business) : null;
  const locationUsed = !trip ? 'none' : near?.latitude !== undefined ? 'device' : 'profile';
  const [timelines, tokens] = await Promise.all([dayTimelines(business, today), liveTokens(business._id, today)]);
  const { turn, slot, professional } = placeInLine(
    business,
    today,
    timelines,
    wanted,
    trip?.travelMinutes,
    booked.minutes,
  );
  const order = hasProfessionals(business) ? queueOrder(tokens, professional._id) : queueOrder(tokens);
  const turnAt = turn.turnStart;
  return {
    queueWaitMinutes: turn.clinicWaitMinutes,
    travelMinutes: trip?.travelMinutes ?? null,
    distanceMeters: trip?.distanceMeters ?? null,
    travelSource: trip?.travelSource ?? null,
    bufferMinutes: turn.bufferMinutes,
    waitMinutes: turn.waitMinutes,
    turnAt,
    slot: slot.start,
    leaveBy: new Date(turnAt.getTime() - (turn.travelMinutes + turn.bufferMinutes) * 60000),
    peopleAhead:
      order.line.filter((t) => t.slotStart && new Date(t.slotStart) < turnAt).length + (order.serving ? 1 : 0),
    locationUsed,
    services: booked.services ?? [],
    totalDurationMinutes: booked.totalDurationMinutes ?? null,
    totalPricePaise: booked.totalPricePaise ?? null,
    holdMinutes: booked.minutes,
    // the doctor / barber the turn is with (the one named, or the soonest for "any"); null on a single-line business
    professional: professional ? publicProfessional(professional) : null,
    professionals: activeProfessionals(business).length,
    // a due follow-up: the visit is booked as the follow-up service (its name and fee in `services`)
    followUp: followUp ? { _id: followUp._id, dueDay: followUp.dueDay, applied: booked.applied } : null,
  };
}

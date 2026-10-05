import mongoose from 'mongoose';
import { Provider, ProviderType, Token, User, Notification } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { nextSequence, prepareTokenCounter } from '../../common/counters.js';
import { addDays, localNow, now as clockNow, toMinutes, zonedDate } from '../../common/time.js';
import { requireMembership } from '../billing/billing.service.js';
import { requireProviderAccess, findPublicProviders } from '../providers/providers.service.js';
import { availabilityNow, bookableDays, isOpenDayFor, openNow, timezoneOf } from '../businesses/hours.js';
import { allSlots, availabilityFor } from '../businesses/slots.js';
import { ACTIVE_STATUSES, LIVE_STATUSES, WAITING_STATUSES, currentTokenOf, displayCode, leaveByOf, minutesUntil, newJoinerWait, pickTokenCode, positionOf, queueOrder, todayOf, tokenLabel } from './queue.logic.js';

const MANAGE = 'queue.manage';
const READ = { $in: ['queue.manage', 'appointments.read'] };
const oid = value => new mongoose.Types.ObjectId(String(value));
const same = (a, b) => String(a) === String(b);
const liveTokens = (businessId, day, session) => Token.find({ business: businessId, serviceDay: day, status: { $in: LIVE_STATUSES } }).select('_id tokenNumber tokenCode status user alertSentAt slotStart slotEnd').session(session || null).lean();

// ---------- Notifications ----------
/** Creates inbox notifications (pushed by the notification worker). Turn alerts skip push when the user turned them off. */
async function notify(rows, session) {
  const list = rows.filter(row => row.user);
  if (!list.length) return 0;
  const turnUsers = list.filter(row => row.type === 'turn').map(row => row.user);
  const muted = new Set(turnUsers.length ? (await User.find({ _id: { $in: turnUsers }, 'preferences.turnAlerts': false }).select('_id').session(session || null).lean()).map(u => String(u._id)) : []);
  await Notification.create(list.map(({ user, type, title, message, resourceId }) => ({ user, type, title, message, resourceId: String(resourceId), ...(type === 'turn' && muted.has(String(user)) ? { pushStatus: 'skipped' } : {}) })), { session, ordered: true });
  return list.length;
}
/** After the line moves: one "almost your turn" alert per token once TURN_ALERT_AHEAD or fewer people are ahead. */
async function alertNearTurn(business, session) {
  const day = todayOf(business);
  const order = queueOrder(await liveTokens(business._id, day, session));
  const due = order.line.filter(token => token.user && !token.alertSentAt && positionOf(token, order, business).peopleAhead <= env.TURN_ALERT_AHEAD);
  if (!due.length) return;
  await Token.updateMany({ _id: { $in: due.map(t => t._id) } }, { $set: { alertSentAt: new Date() } }, { session });
  await notify(due.map(token => ({ user: token.user, type: 'turn', title: "It's almost your turn", message: `Token ${displayCode(token)} · ${business.name}. Leave home now — your turn is approaching.`, resourceId: token._id })), session);
}

// ---------- Views ----------
/** Live queue numbers for one business (cheap enough to poll every 10–15 s). */
export async function queueStats(business, session) {
  const day = todayOf(business);
  const [tokens, issuedToday, availability] = await Promise.all([liveTokens(business._id, day, session), Token.countDocuments({ business: business._id, serviceDay: day }).session(session || null), availabilityFor(business, day, { session })]);
  const order = queueOrder(tokens);
  const nextSlot = availability.next[0] ?? null;
  return {
    businessId: String(business._id), day, currentToken: currentTokenOf(business), isPaused: Boolean(business.isPaused), isAcceptingTokens: business.isAcceptingTokens !== false,
    isOpenNow: openNow(business), ...availabilityNow(business), avgServiceMinutes: business.avgServiceMinutes || 15, slotMinutes: availability.slotMinutes, waitingCount: order.line.length,
    arrivedCount: order.line.filter(t => t.status === 'arrived').length, issuedToday,
    nowServing: order.serving ? { tokenNumber: order.serving.tokenNumber, tokenLabel: tokenLabel(order.serving.tokenNumber), tokenCode: order.serving.tokenCode ?? null, slotStart: order.serving.slotStart ?? null, slotEnd: order.serving.slotEnd ?? null } : null,
    // Someone booking now gets `nextSlot`: their wait is the time until it starts.
    lastBooked: availability.lastBooked, nextSlot, remainingToday: availability.remainingToday,
    estimatedWaitMinutes: nextSlot ? minutesUntil(nextSlot.startAt) : newJoinerWait(order, business), updatedAt: new Date(),
  };
}
const viewFields = ({ idempotencyKey, active, __v, ...token }) => token;
/**
 * Token records as the API returns them: tokenCode ("TKN910MT", null on older tokens), tokenLabel ("A12"), isExpired
 * (still active but its day has passed), the travel fields (null when unknown), leaveBy, recommendation,
 * businessDetails (public business card) and, for today's tokens in the line, `live` (position and wait).
 * `forBusiness` adds the customer's name, mobile and My Turn ID.
 */
async function views(tokens, { forBusiness = false, session } = {}) {
  if (!tokens.length) return [];
  const businesses = new Map((await findPublicProviders([...new Set(tokens.map(t => String(t.business)))])).map(b => [String(b._id), b]));
  const orders = new Map();
  for (const token of tokens) {
    const business = businesses.get(String(token.business));
    const key = String(token.business);
    if (business && LIVE_STATUSES.includes(token.status) && token.serviceDay === todayOf(business) && !orders.has(key)) orders.set(key, queueOrder(await liveTokens(token.business, token.serviceDay, session)));
  }
  const customers = forBusiness ? new Map((await User.find({ _id: { $in: tokens.map(t => t.user).filter(Boolean) } }).select('name mobile myTurnId').session(session || null).lean()).map(u => [String(u._id), u])) : null;
  return tokens.map(token => {
    const business = businesses.get(String(token.business)) ?? null;
    const today = business ? todayOf(business) : localNow().day;
    const order = orders.get(String(token.business));
    const position = order && token.serviceDay === today ? positionOf(token, order, business) : null;
    return {
      ...viewFields(token), tokenCode: token.tokenCode ?? null, tokenLabel: tokenLabel(token.tokenNumber), isExpired: ACTIVE_STATUSES.includes(token.status) && token.serviceDay < today,
      distanceMeters: token.distanceMeters ?? null, travelMinutes: token.travelMinutes ?? null, travelSource: token.travelSource ?? null, travelComputedAt: token.travelComputedAt ?? null,
      leaveBy: leaveByOf(token), recommendation: token.recommendation ?? null,
      businessDetails: business,
      live: position && { currentToken: business.currentToken, isPaused: Boolean(business.isPaused), slotStart: token.slotStart ?? null, slotEnd: token.slotEnd ?? null, ...position, isAlmostYourTurn: position.peopleAhead <= env.TURN_ALERT_AHEAD },
      ...(forBusiness ? { customer: token.user ? customers.get(String(token.user)) ?? null : null } : {}),
    };
  });
}
const view = async (token, options) => (await views([token.toObject ? token.toObject() : token], options))[0];

// ---------- Booking ----------
async function approvedBusiness(businessId, session) {
  const business = await Provider.findOne({ _id: businessId, status: 'approved' }).session(session || null).lean();
  ensure(business, 404, 'BUSINESS_UNAVAILABLE', 'This business is not taking tokens');
  return business;
}
/** A random token code still free on `day` (409 TOKEN_CODES_EXHAUSTED when all 1000 are used). `keep` is kept when free. */
async function freeTokenCode(businessId, day, session, keep) {
  const used = await Token.distinct('tokenCode', { business: businessId, serviceDay: day, tokenCode: { $type: 'string' } }).session(session || null);
  if (keep && !used.includes(keep)) return keep;
  const code = pickTokenCode(used);
  ensure(code, 409, 'TOKEN_CODES_EXHAUSTED', 'This business has no token codes left for this day. Please pick another day.');
  return code;
}
/** Next number in the business's sequence for the day and a free token code, then the token (inside the caller's
 *  transaction; the caller runs prepareTokenCounter before starting it). */
async function issueToken(business, counterKey, fields, session) {
  const tokenNumber = await nextSequence(counterKey, { session });
  const tokenCode = await freeTokenCode(business._id, fields.serviceDay, session);
  const [token] = await Token.create([{ ...fields, business: business._id, tokenNumber, tokenCode, active: ACTIVE_STATUSES.includes(fields.status) }], { session });
  return token;
}
/** The "before you come" advice of the business's type (copied onto its tokens). */
const recommendationFor = async business => (await ProviderType.findOne({ key: business.type }).select('recommendation').lean())?.recommendation;
const hasActiveToken = (businessId, userId, day, session, exceptId) => Token.exists({ business: businessId, user: userId, serviceDay: day, active: true, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).session(session || null);
const alreadyActive = () => new ApiError(409, 'TOKEN_ALREADY_ACTIVE', 'You already have a token here today.');
async function replay(createdBy, idempotencyKey, matches) {
  if (!idempotencyKey) return null;
  const existing = await Token.findOne({ createdBy, idempotencyKey }).lean();
  if (existing) ensure(matches(existing), 409, 'IDEMPOTENCY_MISMATCH', 'This request key was used with different inputs');
  return existing;
}
// ---------- Time slots ----------
/** 409 with the day's fresh availability, so the client can show the new next slots straight away. */
const slotError = (code, message, availability) => new ApiError(409, code, message, { availability });
const noSlotsLeft = availability => slotError('NO_SLOTS_LEFT', availability.hasEnded ? 'Booking has closed for this day. Please pick another day.' : 'All time slots for this day are booked. Please pick another day.', availability);
/** `slotStart` as sent ("HH:MM" on `day`, or an ISO date-time) → epoch milliseconds, or null for "take the next slot". */
function requestedStart(business, day, value) {
  if (value == null) return null;
  return typeof value === 'string' ? zonedDate(day, toMinutes(value), timezoneOf(business)).getTime() : value.getTime();
}
/** The business-local day of an ISO `slotStart` (used when no `day` is sent). */
const dayOfStart = (business, value) => (value instanceof Date ? localNow(timezoneOf(business), value).day : undefined);
/**
 * The slot a booking takes: the requested one if it is free (any free slot of the day, gaps included), otherwise
 * the earliest free slot. A requested slot that is already booked is SLOT_TAKEN; anything else (off the 10-minute grid,
 * in the past, outside the sessions, not a bookable day) is SLOT_UNAVAILABLE.
 */
function pickSlot(availability, requested) {
  if (requested == null) {
    if (!availability.next[0]) throw noSlotsLeft(availability);
    return availability.next[0];
  }
  const slot = allSlots(availability).find(s => s.startAt.getTime() === requested);
  if (slot?.status === 'free') return slot;
  if (slot?.status === 'taken') throw slotError('SLOT_TAKEN', 'That time slot has just been booked. Please pick another free slot.', availability);
  throw slotError('SLOT_UNAVAILABLE', 'That time is not available. Please pick one of the free slots.', availability);
}
const isSlotClash = error => error?.code === 11000 && (error.keyPattern?.slotStart || /slotStart/.test(error.message ?? ''));
const isCodeClash = error => error?.code === 11000 && (error.keyPattern?.tokenCode || /tokenCode/.test(error.message ?? ''));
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
      return await transaction(async session => {
        const slot = pickSlot(await availabilityFor(business, day, { session }), requested);
        const token = await issueToken(business, counterKey, { ...fields, serviceDay: day, slot: slot.start, slotStart: slot.startAt, slotEnd: slot.endAt }, session);
        if (after) await after(token, session);
        return token;
      });
    } catch (error) {
      if (isCodeClash(error) && attempt < SLOT_RETRIES) continue;
      if (!isSlotClash(error)) throw error;
      if (requested != null || attempt >= SLOT_RETRIES) throw slotError('SLOT_TAKEN', 'That time slot has just been booked. Please pick another free slot.', await availabilityFor(business, day));
    }
  }
}
const notAvailable = () => new ApiError(409, 'NOT_AVAILABLE', 'This business is not available right now. Please try again later or book for another day.');
/**
 * Chooses the service day and checks the business rules for a customer booking. Booking for today needs the business
 * to be available now (switched on, inside a session, not paused: hours.availabilityNow); later days only need an
 * open day.
 */
function bookingDay(business, input) {
  ensure(business.isAcceptingTokens !== false, 409, 'NOT_ACCEPTING_TOKENS', 'This business is not accepting tokens right now.');
  const today = todayOf(business);
  if (input.type === 'queue') {
    ensure(!business.isPaused, 409, 'QUEUE_PAUSED', 'The queue is paused right now. Please try again in a little while.');
    ensure(isOpenDayFor(business, today), 409, 'BUSINESS_CLOSED', 'This business is closed today.');
    if (!availabilityNow(business).availableNow) throw notAvailable();
    return { serviceDay: today, status: 'waiting' };
  }
  const day = input.day ?? dayOfStart(business, input.slotStart);
  ensure(day, 422, 'DAY_REQUIRED', 'Choose a day for the appointment.');
  ensure(bookableDays(business).includes(day), 422, 'INVALID_DAY', 'Appointments can be booked for today and the next two days.');
  ensure(isOpenDayFor(business, day), 409, 'BUSINESS_CLOSED', 'This business is closed on that date. Please pick another day.');
  if (day === today && !availabilityNow(business).availableNow) throw notAvailable();
  return { serviceDay: day, status: 'pending' };
}
/** The customer's origin for travel time: the coordinates sent with the request, else the profile location. */
const originOf = (user, near) => (near?.latitude !== undefined && near?.longitude !== undefined ? { latitude: near.latitude, longitude: near.longitude }
  : user.location?.coordinates?.length === 2 ? { longitude: user.location.coordinates[0], latitude: user.location.coordinates[1] } : null);
/** Whether a stored token answers the same booking request (for idempotent retries). */
const sameSlot = (token, value) => value == null || (typeof value === 'string' ? token.slot === value : new Date(token.slotStart).getTime() === value.getTime());
export async function book(user, businessId, { latitude, longitude, ...input }, travel) {
  input = { ...input, slotStart: input.slotStart ?? input.slot };
  const sameRequest = t => same(t.business, businessId) && t.type === input.type && (!input.day || t.serviceDay === input.day) && sameSlot(t, input.slotStart);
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
    const [trip, recommendation] = await Promise.all([travel ? travel.travelFor(originOf(user, { latitude, longitude }), business) : null, recommendationFor(business)]);
    const token = await bookSlot(business, placement.serviceDay, requested, counterKey, { status: placement.status, user: user._id, createdBy: user._id, customerName: user.name, customerPhone: user.mobile, type: input.type, note: input.note, idempotencyKey: input.idempotencyKey, recommendation, ...(trip ?? {}) }, async (created, session) => {
      if (await hasActiveToken(business._id, user._id, placement.serviceDay, session, created._id)) throw alreadyActive();
      const label = displayCode(created);
      await notify(input.type === 'queue'
        ? [{ user: user._id, type: 'booking', title: 'You joined the queue', message: `Token ${label} issued at ${business.name} for ${created.slot}. Track your turn live in My Bookings.`, resourceId: created._id }]
        : [{ user: user._id, type: 'booking', title: 'Booking requested', message: `Token ${label} requested for ${created.serviceDay} at ${created.slot}. Waiting for ${business.name} to confirm.`, resourceId: created._id },
          { user: business.owner, type: 'booking', title: 'New appointment request', message: `${user.name || 'A customer'} requested token ${label} for ${created.serviceDay} at ${created.slot}.`, resourceId: created._id }], session);
    });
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
  const previous = await replay(actor._id, input.idempotencyKey, t => same(t.business, businessId) && t.customerName === input.customerName);
  if (previous) return view(previous, { forBusiness: true });
  const business = await requireProviderAccess(actor, businessId, MANAGE);
  const today = todayOf(business);
  const day = input.day ?? dayOfStart(business, input.slotStart) ?? today;
  ensure(bookableDays(business).includes(day), 422, 'INVALID_DAY', 'Customers can be added for today and the next two days.');
  ensure(isOpenDayFor(business, day), 409, 'BUSINESS_CLOSED', 'The business is closed on that date. Please pick another day.');
  const counterKey = await prepareTokenCounter(business._id, day);
  const isToday = day === today;
  const recommendation = await recommendationFor(business);
  const token = await bookSlot(business, day, requestedStart(business, day, input.slotStart), counterKey, { status: isToday ? 'waiting' : 'confirmed', ...(isToday ? {} : { confirmedAt: new Date() }), isWalkIn: true, createdBy: actor._id, customerName: input.customerName, customerPhone, type: isToday ? 'queue' : 'appointment', note: input.note, idempotencyKey: input.idempotencyKey, recommendation });
  return view(token, { forBusiness: true });
}

// ---------- Customer reads and actions ----------
// ---------- Travel refresh ----------
/** Recompute travel for a token at most this often (Google answers are also cached per place, travel.service). */
export const TRAVEL_REFRESH_MS = 60000;
/**
 * With `near` ({latitude, longitude} sent by the customer's app), refreshes the stored travel fields of the customer's
 * own active tokens whose travel is older than TRAVEL_REFRESH_MS. Returns the (possibly updated) lean tokens.
 */
async function refreshTravel(user, tokens, near, travel) {
  if (!travel || near?.latitude === undefined || near?.longitude === undefined) return tokens;
  const at = clockNow().getTime();
  const due = tokens.filter(t => same(t.user, user._id) && t.active && (!t.travelComputedAt || at - new Date(t.travelComputedAt).getTime() >= TRAVEL_REFRESH_MS));
  if (!due.length) return tokens;
  const businesses = new Map((await Provider.find({ _id: { $in: [...new Set(due.map(t => String(t.business)))] } }).select('_id location').lean()).map(b => [String(b._id), b]));
  const updates = new Map();
  for (const token of due) {
    const trip = await travel.travelFor({ latitude: near.latitude, longitude: near.longitude }, businesses.get(String(token.business)));
    if (!trip) continue;
    await Token.updateOne({ _id: token._id }, { $set: trip });
    updates.set(String(token._id), trip);
  }
  return tokens.map(t => (updates.has(String(t._id)) ? { ...t, ...updates.get(String(t._id)) } : t));
}
export async function mine(user, { page, limit, latitude, longitude }, travel) {
  const today = localNow().day;
  const activeFilter = { user: user._id, active: true, serviceDay: { $gte: addDays(today, -1) } };
  const [active, historyItems, total] = await Promise.all([
    Token.find(activeFilter).sort({ serviceDay: 1, slotStart: 1, tokenNumber: 1 }).limit(50).lean().then(list => refreshTravel(user, list, { latitude, longitude }, travel)),
    Token.find({ user: user._id, $nor: [activeFilter] }).sort({ serviceDay: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Token.countDocuments({ user: user._id, $nor: [activeFilter] }),
  ]);
  const [activeViews, historyViews] = await Promise.all([views(active), views(historyItems)]);
  // A token from yesterday that was never served counts as history (isExpired: true).
  return { active: activeViews.filter(t => !t.isExpired), history: { items: [...activeViews.filter(t => t.isExpired), ...historyViews], total: total + activeViews.filter(t => t.isExpired).length, page, limit } };
}
async function findToken(tokenId, session) {
  const token = await Token.findById(tokenId).session(session || null);
  ensure(token, 404, 'NOT_FOUND', 'Token not found');
  return token;
}
export async function detail(user, tokenId, near, travel) {
  const token = await findToken(tokenId);
  if (same(token.user, user._id)) return view((await refreshTravel(user, [token.toObject()], near, travel))[0]);
  await requireProviderAccess(user, token.business, READ);
  return view(token, { forBusiness: true });
}
const setStatus = (token, status, fields = {}) => Object.assign(token, { status, active: ACTIVE_STATUSES.includes(status), ...fields });
const invalidState = message => new ApiError(409, 'INVALID_STATE', message);
/** Runs a queue mutation in a transaction serialized per business (concurrent Call Next / Skip cannot interleave). */
async function queueChange(businessId, work) {
  return transaction(async session => {
    const business = await Provider.findOneAndUpdate({ _id: businessId }, { $inc: { queueVersion: 1 } }, { returnDocument: 'after', session }).lean();
    ensure(business, 404, 'NOT_FOUND', 'Business not found');
    const result = await work(business, session);
    await alertNearTurn(await Provider.findById(businessId).session(session).lean(), session);
    return result;
  });
}
export async function cancel(user, tokenId, { reason } = {}) {
  const found = await findToken(tokenId);
  ensure(same(found.user, user._id), 403, 'FORBIDDEN', 'Only the customer who booked this token can cancel it');
  if (found.status === 'cancelled') return view(found);
  const token = await queueChange(found.business, async (business, session) => {
    const token = await findToken(tokenId, session);
    if (token.status === 'called') throw invalidState('You are already being served.');
    if (!['pending', 'waiting', 'confirmed', 'arrived'].includes(token.status)) throw invalidState('This token can no longer be cancelled.');
    setStatus(token, 'cancelled', { cancelledAt: new Date(), cancelledBy: user._id, cancellationReason: reason });
    await token.save({ session });
    await notify([{ user: business.owner, type: 'queue', title: 'Token cancelled', message: `${token.customerName || 'A customer'} cancelled token ${displayCode(token)}.`, resourceId: token._id }], session);
    return token;
  });
  return view(token);
}
/** "I have reached" (the customer) or Mark Arrived (the business). Only today's waiting or confirmed tokens. */
export async function arrive(user, tokenId) {
  const found = await findToken(tokenId);
  const isCustomer = same(found.user, user._id);
  const token = await queueChange(found.business, async (business, session) => {
    if (!isCustomer) await requireProviderAccess(user, business._id, MANAGE, session);
    const token = await findToken(tokenId, session);
    if (token.status === 'arrived') return token;
    if (!['waiting', 'confirmed'].includes(token.status)) throw invalidState(token.status === 'pending' ? 'The business has not confirmed this appointment yet.' : 'This token cannot be checked in.');
    if (token.serviceDay !== todayOf(business)) throw invalidState('You can only check in on the day of your token.');
    setStatus(token, 'arrived', { arrivedAt: new Date() });
    await token.save({ session });
    if (isCustomer) await notify([{ user: business.owner, type: 'queue', title: 'Customer has arrived', message: `${token.customerName || 'Your customer'} (token ${displayCode(token)}) has checked in at ${business.name}.`, resourceId: token._id }], session);
    return token;
  });
  return view(token, { forBusiness: !isCustomer });
}

// ---------- Business actions ----------
const label = displayCode;
const ACTIONS = {
  complete: { from: ['called'], to: 'completed', at: 'completedAt' },
  skip: { from: ['called'], to: 'skipped', at: 'skippedAt', notice: (t, b) => ({ type: 'queue', title: 'Your token was skipped', message: `Token ${label(t)} was skipped at ${b.name}. Please check in at the counter.` }) },
  'no-show': { from: ['called', 'skipped'], to: 'no_show', at: 'noShowAt', notice: (t, b) => ({ type: 'queue', title: 'Marked as no-show', message: `Token ${label(t)} was marked as a no-show at ${b.name}.` }) },
  confirm: { from: ['pending'], to: 'confirmed', at: 'confirmedAt', notice: (t, b) => ({ type: 'booking', title: 'Appointment confirmed', message: `${b.name} confirmed your token ${label(t)}.` }) },
  reject: { from: ['pending'], to: 'cancelled', at: 'cancelledAt', notice: (t, b) => ({ type: 'booking', title: 'Appointment declined', message: `${b.name} could not take token ${label(t)}. Please book another slot.` }) },
};
export async function act(user, tokenId, action) {
  const rule = ACTIONS[action];
  const found = await findToken(tokenId);
  const token = await queueChange(found.business, async (business, session) => {
    await requireProviderAccess(user, business._id, MANAGE, session);
    const token = await findToken(tokenId, session);
    if (token.status === rule.to) return token;
    if (!rule.from.includes(token.status)) throw invalidState(`Only ${rule.from.join(' or ')} tokens can be marked ${rule.to.replace('_', '-')}.`);
    setStatus(token, rule.to, { [rule.at]: new Date(), ...(action === 'reject' ? { cancelledBy: user._id, cancellationReason: 'Declined by the business' } : {}) });
    await token.save({ session });
    if (rule.notice) await notify([{ user: token.user, resourceId: token._id, ...rule.notice(token, business) }], session);
    return token;
  });
  return view(token, { forBusiness: true });
}
/** Ends the current service (auto-complete), then calls `token`: it becomes today's current token. */
async function callToken(business, token, session) {
  const now = new Date();
  const recalled = token.status === 'skipped';
  await Token.updateMany({ business: business._id, serviceDay: token.serviceDay, status: 'called', _id: { $ne: token._id } }, { $set: { status: 'completed', active: false, completedAt: now } }, { session });
  setStatus(token, 'called', { calledAt: now });
  await token.save({ session });
  await Provider.updateOne({ _id: business._id }, { $set: { currentToken: token.tokenNumber, currentTokenDay: token.serviceDay, currentTokenId: token._id } }, { session });
  await notify([{ user: token.user, type: 'turn', resourceId: token._id, ...(recalled
    ? { title: 'You are being called again', message: `Token ${label(token)} has been recalled at ${business.name}. Please head to the counter.` }
    : { title: "It's your turn now", message: `Token ${label(token)} is being called at ${business.name}. Please head to the counter.` }) }], session);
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
      await Token.updateOne({ _id: order.serving._id, status: 'called' }, { $set: { status: 'completed', active: false, completedAt: new Date() } }, { session });
      return { completedId: order.serving._id, calledId: null };
    }
    await callToken(business, await findToken(first._id, session), session);
    return { completedId: order.serving?._id ?? null, calledId: first._id };
  });
  const [completed, called] = await Promise.all([result.completedId && Token.findById(result.completedId).lean(), result.calledId && Token.findById(result.calledId).lean()]);
  return { completed: completed ? await view(completed, { forBusiness: true }) : null, called: called ? await view(called, { forBusiness: true }) : null, queue: await queueStats(await Provider.findById(businessId).lean()) };
}
/** Call (an arrived customer out of turn) or Recall (a skipped one, or the current one again). Today's tokens only. */
export async function call(user, tokenId) {
  const found = await findToken(tokenId);
  const token = await queueChange(found.business, async (business, session) => {
    await requireProviderAccess(user, business._id, MANAGE, session);
    const token = await findToken(tokenId, session);
    if (!['waiting', 'confirmed', 'arrived', 'skipped', 'called'].includes(token.status)) throw invalidState('This token cannot be called.');
    if (token.serviceDay !== todayOf(business)) throw invalidState("Only today's tokens can be called.");
    await callToken(business, token, session);
    return token;
  });
  return view(token, { forBusiness: true });
}
export async function reschedule(user, tokenId, input) {
  const found = await findToken(tokenId);
  const counterKey = await prepareTokenCounter(found.business, input.day);
  try {
    const token = await queueChange(found.business, async (business, session) => {
      await requireProviderAccess(user, business._id, MANAGE, session);
      const token = await findToken(tokenId, session);
      if (!['pending', 'confirmed'].includes(token.status) || token.type !== 'appointment') throw invalidState('Only pending or confirmed appointments can be rescheduled.');
      ensure(bookableDays(business).includes(input.day), 422, 'INVALID_DAY', 'Appointments can be moved to today or the next two days.');
      ensure(isOpenDayFor(business, input.day), 409, 'BUSINESS_CLOSED', 'This business is closed on that date. Please pick another day.');
      // The new time must be a free slot of that day (the token's own slot does not count as booked).
      const slot = pickSlot(await availabilityFor(business, input.day, { session, exceptId: token._id }), requestedStart(business, input.day, input.slotStart ?? input.slot));
      if (token.user && await hasActiveToken(business._id, token.user, input.day, session, token._id)) throw alreadyActive();
      // A different day means a number from that day's sequence, and the code is kept unless that day already uses it.
      const moved = input.day !== token.serviceDay;
      const tokenNumber = moved ? await nextSequence(counterKey, { session }) : token.tokenNumber;
      const tokenCode = moved ? await freeTokenCode(business._id, input.day, session, token.tokenCode) : token.tokenCode;
      setStatus(token, 'confirmed', { serviceDay: input.day, slot: slot.start, slotStart: slot.startAt, slotEnd: slot.endAt, tokenNumber, tokenCode, rescheduledAt: new Date(), confirmedAt: token.confirmedAt ?? new Date(), alertSentAt: undefined });
      await token.save({ session });
      await notify([{ user: token.user, type: 'booking', title: 'Appointment rescheduled', message: `Your appointment at ${business.name} has moved to ${input.day} at ${slot.start}. Your token is ${label(token)}.`, resourceId: token._id }], session);
      return token;
    });
    return view(token, { forBusiness: true });
  } catch (error) {
    if (isSlotClash(error)) throw slotError('SLOT_TAKEN', 'That time slot has just been booked. Please pick another one.', await availabilityFor(await approvedBusiness(found.business), input.day));
    if (error.code === 11000) throw alreadyActive();
    throw error;
  }
}
export async function pause(user, businessId, { paused }) {
  await requireProviderAccess(user, businessId, MANAGE);
  const business = await Provider.findByIdAndUpdate(businessId, { $set: { isPaused: paused } }, { returnDocument: 'after' }).lean();
  return queueStats(business);
}
/** The "Available / Not available" switch (owner or staff with queue.manage). Existing tokens are kept. */
export async function setAvailability(user, businessId, { available }) {
  await requireProviderAccess(user, businessId, MANAGE);
  const business = await Provider.findByIdAndUpdate(businessId, { $set: { isAvailable: available } }, { returnDocument: 'after' }).lean();
  return queueStats(business);
}
/** Sends `message` to every registered customer holding an active token today. */
export async function broadcast(user, businessId, { message }) {
  const business = await requireProviderAccess(user, businessId, MANAGE);
  const tokens = await Token.find({ business: business._id, serviceDay: todayOf(business), active: true, user: { $exists: true } }).select('_id user').sort({ tokenNumber: 1 }).lean();
  const perUser = [...new Map(tokens.map(t => [String(t.user), t])).values()];
  const sent = await notify(perUser.map(t => ({ user: t.user, type: 'broadcast', title: business.name, message, resourceId: t._id })));
  return { sent };
}

// ---------- Business reads ----------
export async function listForBusiness(user, businessId, { day, from, to, status, code, page, limit }) {
  const business = await requireProviderAccess(user, businessId, READ);
  const today = todayOf(business);
  // A token code search looks across every day unless a day or range is given.
  const dayFilter = from || to ? { $gte: from ?? '0000-01-01', $lte: to ?? '9999-12-31' } : day ?? (code ? undefined : today);
  const filter = { business: business._id, ...(dayFilter ? { serviceDay: dayFilter } : {}), ...(status?.length ? { status: { $in: status } } : {}), ...(code ? { tokenCode: code } : {}) };
  const [items, total] = await Promise.all([Token.find(filter).sort({ serviceDay: code ? -1 : 1, slotStart: 1, tokenNumber: 1 }).skip((page - 1) * limit).limit(limit).lean(), Token.countDocuments(filter)]);
  return { items: await views(items, { forBusiness: true }), total, page, limit, day: typeof dayFilter === 'string' ? dayFilter : null, queue: await queueStats(business) };
}
/** One row per customer (registered users by account, walk-ins by name), most visits first. */
export async function customers(user, businessId, { page, limit }) {
  const business = await requireProviderAccess(user, businessId, READ);
  const [result] = await Token.aggregate([
    { $match: { business: oid(business._id), status: { $ne: 'cancelled' } } },
    { $group: { _id: { $ifNull: [{ $toString: '$user' }, { $concat: ['walk-in:', { $toLower: { $ifNull: ['$customerName', ''] } }] }] }, user: { $first: '$user' }, customerName: { $last: '$customerName' }, customerPhone: { $last: '$customerPhone' }, visitCount: { $sum: 1 }, completedCount: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } }, lastServiceDay: { $max: '$serviceDay' }, lastVisitAt: { $max: '$createdAt' } } },
    { $sort: { visitCount: -1, lastVisitAt: -1 } },
    { $facet: { items: [{ $skip: (page - 1) * limit }, { $limit: limit }], count: [{ $count: 'total' }] } },
  ]);
  const people = new Map((await User.find({ _id: { $in: result.items.map(r => r.user).filter(Boolean) } }).select('name mobile myTurnId').lean()).map(u => [String(u._id), u]));
  return { items: result.items.map(({ _id, user: id, ...row }) => ({ key: _id, isWalkIn: !id, customer: id ? people.get(String(id)) ?? null : null, ...row })), total: result.count[0]?.total ?? 0, page, limit };
}
const minutesAvg = (end, start) => ({ $avg: { $cond: [{ $and: [`$${end}`, `$${start}`] }, { $divide: [{ $subtract: [`$${end}`, `$${start}`] }, 60000] }, null] } });
export async function analytics(user, businessId, query) {
  const business = await requireProviderAccess(user, businessId, READ);
  const today = todayOf(business);
  const to = query.to ?? today, from = query.from ?? addDays(to, -6);
  ensure(from <= to && Date.parse(to) - Date.parse(from) <= 92 * 86400000, 422, 'INVALID_RANGE', 'The range must be positive and at most 93 days');
  const counts = { $sum: 1 };
  const statusCounts = [{ $group: { _id: '$status', count: counts } }];
  const [result] = await Token.aggregate([
    { $match: { business: oid(business._id) } },
    { $facet: {
      allTime: [{ $count: 'issued' }],
      range: [{ $match: { serviceDay: { $gte: from, $lte: to } } }, ...statusCounts],
      today: [{ $match: { serviceDay: today } }, ...statusCounts],
      daily: [{ $match: { serviceDay: { $gte: from, $lte: to } } }, { $group: { _id: '$serviceDay', issued: counts, completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } } } }],
      hours: [{ $match: { serviceDay: { $gte: from, $lte: to } } }, { $group: { _id: { $hour: { date: '$createdAt', timezone: timezoneOf(business) } }, tokens: counts } }, { $sort: { tokens: -1, _id: 1 } }, { $limit: 5 }],
      times: [{ $match: { serviceDay: { $gte: from, $lte: to } } }, { $group: { _id: null, wait: { $avg: { $cond: [{ $and: [{ $eq: ['$type', 'queue'] }, '$calledAt'] }, { $divide: [{ $subtract: ['$calledAt', '$createdAt'] }, 60000] }, null] } }, service: minutesAvg('completedAt', 'calledAt') } }],
    } },
  ]);
  const summary = rows => {
    const by = Object.fromEntries(rows.map(r => [r._id, r.count]));
    return { issued: rows.reduce((sum, r) => sum + r.count, 0), waiting: WAITING_STATUSES.reduce((sum, s) => sum + (by[s] ?? 0), 0), pending: by.pending ?? 0, serving: by.called ?? 0, completed: by.completed ?? 0, skipped: by.skipped ?? 0, noShow: by.no_show ?? 0, cancelled: by.cancelled ?? 0 };
  };
  const daily = new Map(result.daily.map(r => [r._id, r]));
  const days = []; for (let d = from; d <= to; d = addDays(d, 1)) days.push({ day: d, issued: daily.get(d)?.issued ?? 0, completed: daily.get(d)?.completed ?? 0 });
  const round = value => (value == null ? null : Math.round(value * 10) / 10);
  return {
    from, to, today: { day: today, ...summary(result.today) }, totals: summary(result.range), allTimeIssued: result.allTime[0]?.issued ?? 0, daily: days,
    avgWaitMinutes: round(result.times[0]?.wait), avgServiceMinutes: round(result.times[0]?.service), configuredAvgServiceMinutes: business.avgServiceMinutes || 15,
    busiestHours: result.hours.map(r => ({ hour: r._id, tokens: r.tokens })),
  };
}

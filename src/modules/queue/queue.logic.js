// Pure queue rules (no database access), shared by discovery, booking, the live queue and Call Next.
import { localNow, now as clockNow } from '../../common/time.js';
import { availabilityNow, timezoneOf } from '../businesses/hours.js';
import { SLOT_MINUTES, ceilMinute, firstGap } from '../businesses/slots.js';
// Active = still in the queue or about to be. Terminal = completed, skipped (can be recalled), no_show, cancelled.
export const ACTIVE_STATUSES = ['pending', 'waiting', 'confirmed', 'arrived', 'called'];
// In the line (by time slot). `pending` (an appointment the business has not confirmed) is never in the line.
export const WAITING_STATUSES = ['arrived', 'waiting', 'confirmed'];
// Statuses the live position is computed for.
export const LIVE_STATUSES = [...WAITING_STATUSES, 'called'];
/** Appointments: leave so you arrive this many minutes before the slot. */
const APPOINTMENT_BUFFER_MINUTES = 10;
/** Queue tokens: the buffer added to travel and the queue wait when a token is placed (and for its leave-by). */
export const QUEUE_BUFFER_MINUTES = 2;
/** How long the next person has to take a running-late customer's turn. */
export const OFFER_MINUTES = 3;
/** "Running late" can be used this many times per token. */
export const LATE_MOVES_PER_TOKEN = 1;
export const tokenLabel = (number) => `A${number}`;
/** The minutes a booking with `services` (`[{ durationMinutes }]`) holds: their sum, at least SLOT_MINUTES. */
export const holdMinutesOf = (services) =>
  Math.max(
    SLOT_MINUTES,
    (services ?? []).reduce((sum, s) => sum + (s.durationMinutes || 0), 0),
  );
/** The minutes a stored token holds (its services' sum, else its slot length, else SLOT_MINUTES). */
export const holdOf = (token) =>
  token.totalDurationMinutes ||
  (token.slotStart && token.slotEnd
    ? Math.max(SLOT_MINUTES, Math.round((new Date(token.slotEnd) - new Date(token.slotStart)) / 60000))
    : SLOT_MINUTES);
// Public token codes: "TKN" + the day's serial number (4 digits, 0001 first) + "-" + the business name's first two
// letters (TKN0001-RC at Rawat Care Clinic), unique per business per service day. Older tokens keep TKN910MT codes.
export const TOKEN_CODE_PATTERN = /^(TKN\d{3}MT|TKN\d{4,}-[A-Z]{2})$/;
/** The two letters that tag a business's codes: the first two letters of its name ("MT" when it has fewer). */
export const businessInitials = (name) => {
  const letters = String(name ?? '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  return letters.length >= 2 ? letters.slice(0, 2) : (letters + 'MT').slice(0, 2);
};
/** The code of the day's n-th token at a business: TKN0001-RC. */
export const tokenCodeOf = (n, initials = 'MT') => `TKN${String(n).padStart(4, '0')}-${initials}`;
/** The code for `tokenNumber` at `business` (its name gives the letters). */
export const tokenCodeFor = (business, tokenNumber) => tokenCodeOf(tokenNumber, businessInitials(business.name));
/** What notifications and messages call a token: its code, or "A12" for older tokens without one. */
export const displayCode = (token) => token.tokenCode ?? tokenLabel(token.tokenNumber);
/** The buffer before a token's slot: QUEUE_BUFFER_MINUTES for queue tokens, APPOINTMENT_BUFFER_MINUTES otherwise. */
const bufferOf = (token) => (token.type === 'appointment' ? APPOINTMENT_BUFFER_MINUTES : QUEUE_BUFFER_MINUTES);
/** When to leave: slotStart − travelMinutes − the buffer (null without a slot or a travel time). */
export const leaveByOf = (token) =>
  token.slotStart && token.travelMinutes != null
    ? new Date(new Date(token.slotStart).getTime() - (token.travelMinutes + bufferOf(token)) * 60000)
    : null;
/** "12:52" → "12:52 PM" (the business-local time as notifications show it). */
export function clockLabel(hhmm) {
  const [hours, minutes] = hhmm.split(':').map(Number);
  return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
}
export const todayOf = (business) => localNow(timezoneOf(business)).day;
/** Today's current token for display: only meaningful on the day it was set. */
export const currentTokenOf = (business) =>
  business.currentTokenDay === todayOf(business) ? (business.currentToken ?? null) : null;
const slotTime = (token) => (token.slotStart ? new Date(token.slotStart).getTime() : Infinity);
/** Call order: by time slot, then token number (older tokens without a slot go last). */
const bySlot = (a, b) => slotTime(a) - slotTime(b) || a.tokenNumber - b.tokenNumber;
/**
 * Splits a day's live tokens into the one being served (`called`, at most one) and the line in call order
 * (arrived, waiting and confirmed, by time slot). Call Next takes `line[0]`. With `professional` (an id, or null for
 * tokens without one) only that professional's line is considered: a business with several doctors or barbers has
 * one line each (spec 2026-11-02).
 */
export function queueOrder(tokens, professional) {
  const mine =
    professional === undefined
      ? tokens
      : tokens.filter((t) => String(t.professional ?? '') === String(professional ?? ''));
  const called = mine.filter((t) => t.status === 'called').sort(bySlot);
  const line = mine.filter((t) => WAITING_STATUSES.includes(t.status)).sort(bySlot);
  return { serving: called.at(-1) ?? null, line };
}
/** The line a token is in: its professional's, or the business's single line. */
export const lineOf = (tokens, token) => queueOrder(tokens, token.professional ?? null);
/** The distinct lines of a day's tokens (professional ids, or null), for per-line sweeps such as the turn alerts. */
export const linesOf = (tokens) =>
  [...new Set(tokens.map((t) => String(t.professional ?? '')))].map((id) => id || null);
/** Minutes from now until `slotStart` (never negative). */
export const minutesUntil = (slotStart, at = clockNow()) =>
  Math.max(Math.ceil((new Date(slotStart).getTime() - at.getTime()) / 60000), 0);
/**
 * Live position of one token, from the day's live tokens.
 *   peopleAhead          = customers called before this one (line position) + 1 if someone else is being served
 *   estimatedWaitMinutes = minutes until the token's slot starts (min 0); peopleAhead × avgServiceMinutes for an old
 *                          token without a slot
 *   leaveInMinutes       = queue tokens: max(estimatedWaitMinutes − travelMinutes (0 when unknown) − 2 min buffer, 0),
 *                          so it follows leaveBy; appointments: max(estimatedWaitMinutes − 10 min, 0)
 */
export function positionOf(token, order, business) {
  const avg = business.avgServiceMinutes || 15;
  if (token.status === 'called')
    return { peopleAhead: 0, estimatedWaitMinutes: 0, leaveInMinutes: 0, isYourTurn: true };
  const index = order.line.findIndex((t) => String(t._id) === String(token._id));
  if (index < 0) return null;
  const peopleAhead = index + (order.serving ? 1 : 0);
  const estimatedWaitMinutes = token.slotStart ? minutesUntil(token.slotStart) : peopleAhead * avg;
  return {
    peopleAhead,
    estimatedWaitMinutes,
    leaveInMinutes: Math.max(
      estimatedWaitMinutes - (token.type === 'appointment' ? 0 : (token.travelMinutes ?? 0)) - bufferOf(token),
      0,
    ),
    isYourTurn: false,
  };
}
/** Fallback wait for someone joining now when no slot is left: everyone in the line plus the one being served. */
export const newJoinerWait = (order, business) =>
  (order.line.length + (order.serving ? 1 : 0)) * (business.avgServiceMinutes || 15);

// ---------- Queue placement (Join Queue without a time picker) ----------
const MINUTE = 60000;
/**
 * The clinic wait for someone joining now: minutes from `at` (rounded up to the whole minute) until the doctor's first
 * free turn on `day` (slots.firstGap over the day's slot-holding `bookings`), 0 when the doctor is free now; null when
 * no turn is left that day.
 */
export function clinicWaitOf(business, day, bookings, at = clockNow(), minutes = SLOT_MINUTES) {
  const now = ceilMinute(at.getTime());
  const free = firstGap(business, day, bookings, new Date(now), minutes);
  return free ? (free.getTime() - now) / MINUTE : null;
}
/**
 * The exact turn a customer joining the queue now gets (spec 1.1a; not a grid slot). With now = `at` rounded up to the
 * whole minute:
 *   clinicWaitMinutes = clinicWaitOf (0 when the doctor is free now)
 *   target            = now + clinicWaitMinutes + travelMinutes (0 when unknown) + QUEUE_BUFFER_MINUTES
 *   turnStart         = slots.firstGap(target): the first whole minute from the target where a turn of `minutes`
 *                       (default SLOT_MINUTES; the booked services' sum, holdMinutesOf) fits in a session without
 *                       overlapping a booking; turnEnd = turnStart + minutes
 *   waitMinutes       = minutes from now until turnStart ("Your turn in about N min")
 * Returns { clinicWaitMinutes, travelMinutes, bufferMinutes, target, turnStart, turnEnd, waitMinutes }, or null when no
 * turn is left today. Example: at 1:21 PM with nobody waiting, 2 min of travel gives 0 + 2 + 2 → a turn at 1:25 PM.
 */
export function queueTurn(business, day, bookings, travelMinutes, at = clockNow(), minutes = SLOT_MINUTES) {
  const clinicWaitMinutes = clinicWaitOf(business, day, bookings, at, minutes);
  if (clinicWaitMinutes == null) return null;
  const now = ceilMinute(at.getTime());
  const travel = travelMinutes ?? 0;
  const target = new Date(now + (clinicWaitMinutes + travel + QUEUE_BUFFER_MINUTES) * MINUTE);
  const turnStart = firstGap(business, day, bookings, target, minutes);
  if (!turnStart) return null;
  return {
    clinicWaitMinutes,
    travelMinutes: travel,
    bufferMinutes: QUEUE_BUFFER_MINUTES,
    target,
    turnStart,
    turnEnd: new Date(turnStart.getTime() + minutes * MINUTE),
    waitMinutes: (turnStart.getTime() - now) / MINUTE,
  };
}
/**
 * queueTurn, telling "too far for today" apart from "no turns left" (spec 1.1b). Returns
 *   { reachableToday: true, ...queueTurn }  a turn exists for the target;
 *   { reachableToday: false, clinicWaitMinutes, travelMinutes, bufferMinutes, turnStart: null, turnEnd: null,
 *     waitMinutes: null }                  too far: travel pushes the target past the day's last turn, but someone
 *                                          already there would get one (queueTurn with 0 travel, i.e.
 *                                          firstGap(now + clinic wait + buffer));
 *   null                                   no turn is left today even without travel.
 * Example: open until 6 PM, nobody waiting, 98 min away: at 10:00 AM a turn at 11:40 AM; at 4:30 PM too far.
 */
export function queueReach(business, day, bookings, travelMinutes, at = clockNow(), minutes = SLOT_MINUTES) {
  const turn = queueTurn(business, day, bookings, travelMinutes, at, minutes);
  if (turn) return { reachableToday: true, ...turn };
  const there = travelMinutes ? queueTurn(business, day, bookings, 0, at, minutes) : null;
  return (
    there && {
      reachableToday: false,
      clinicWaitMinutes: there.clinicWaitMinutes,
      travelMinutes,
      bufferMinutes: there.bufferMinutes,
      turnStart: null,
      turnEnd: null,
      waitMinutes: null,
    }
  );
}
/** The `queueEstimate` snapshot of a turn: `{ queueWaitMinutes (= clinicWaitMinutes), travelMinutes, bufferMinutes, waitMinutes }`. */
export const estimateOf = ({ clinicWaitMinutes, travelMinutes, bufferMinutes, waitMinutes }) => ({
  queueWaitMinutes: clinicWaitMinutes,
  travelMinutes,
  bufferMinutes,
  waitMinutes,
});
/** Whether a customer could join today's queue right now (taking tokens, not paused, inside a session, switched on). */
export const queueJoinableNow = (business, at = clockNow()) =>
  business.isAcceptingTokens !== false && !business.isPaused && availabilityNow(business, at).availableNow;

// ---------- Running late ----------
/**
 * Why the customer cannot use "Running late" on `token` now (null = allowed). `order` is today's queueOrder. Allowed for
 * today's queue tokens and confirmed appointments that are being called or first in line, not checked in, and not moved
 * LATE_MOVES_PER_TOKEN times already.
 */
export function lateRefusal(token, order, today) {
  if (token.serviceDay !== today || !ACTIVE_STATUSES.includes(token.status))
    return 'This booking can no longer be changed.';
  if (token.status === 'arrived' || token.arrivedAt) return "You're already checked in.";
  if ((token.lateMoves ?? 0) >= LATE_MOVES_PER_TOKEN) return 'You can only move once per token.';
  const nearly = "You can do this when it's nearly your turn.";
  if (token.type === 'appointment' && !['confirmed', 'called'].includes(token.status)) return nearly;
  if (token.status === 'called') return null;
  return order?.line[0] && String(order.line[0]._id) === String(token._id) ? null : nearly;
}

// Pure queue rules (no database access), shared by discovery, booking, the live queue and Call Next.
import { localNow, now as clockNow } from '../../common/time.js';
import { timezoneOf } from '../businesses/hours.js';
// Active = still in the queue or about to be. Terminal = completed, skipped (can be recalled), no_show, cancelled.
export const ACTIVE_STATUSES = ['pending', 'waiting', 'confirmed', 'arrived', 'called'];
// In the line (by time slot). `pending` (an appointment the business has not confirmed) is never in the line.
export const WAITING_STATUSES = ['arrived', 'waiting', 'confirmed'];
// Statuses the live position is computed for.
export const LIVE_STATUSES = [...WAITING_STATUSES, 'called'];
const TRAVEL_BUFFER_MINUTES = 10;
export const tokenLabel = (number) => `A${number}`;
// Public token codes: "TKN" + 3 digits + "MT" (TKN910MT), random and unique per business per service day.
export const TOKEN_CODE_PATTERN = /^TKN\d{3}MT$/;
const TOKEN_CODE_COUNT = 1000;
export const tokenCodeOf = (n) => `TKN${String(n).padStart(3, '0')}MT`;
/** A random code not in `used`, or null when all 1000 are taken. */
export function pickTokenCode(used, random = Math.random) {
  const taken = new Set(used);
  const free = [];
  for (let n = 0; n < TOKEN_CODE_COUNT; n++) if (!taken.has(tokenCodeOf(n))) free.push(tokenCodeOf(n));
  return free.length ? free[Math.floor(random() * free.length)] : null;
}
/** What notifications and messages call a token: its code, or "A12" for older tokens without one. */
export const displayCode = (token) => token.tokenCode ?? tokenLabel(token.tokenNumber);
/** When to leave: slotStart − travelMinutes − TRAVEL_BUFFER_MINUTES (null without a slot or a travel time). */
export const leaveByOf = (token) =>
  token.slotStart && token.travelMinutes != null
    ? new Date(new Date(token.slotStart).getTime() - (token.travelMinutes + TRAVEL_BUFFER_MINUTES) * 60000)
    : null;
export const todayOf = (business) => localNow(timezoneOf(business)).day;
/** Today's current token for display: only meaningful on the day it was set. */
export const currentTokenOf = (business) =>
  business.currentTokenDay === todayOf(business) ? (business.currentToken ?? null) : null;
const slotTime = (token) => (token.slotStart ? new Date(token.slotStart).getTime() : Infinity);
/** Call order: by time slot, then token number (older tokens without a slot go last). */
const bySlot = (a, b) => slotTime(a) - slotTime(b) || a.tokenNumber - b.tokenNumber;
/**
 * Splits a day's live tokens into the one being served (`called`, at most one) and the line in call order
 * (arrived, waiting and confirmed, by time slot). Call Next takes `line[0]`.
 */
export function queueOrder(tokens) {
  const called = tokens.filter((t) => t.status === 'called').sort(bySlot);
  const line = tokens.filter((t) => WAITING_STATUSES.includes(t.status)).sort(bySlot);
  return { serving: called.at(-1) ?? null, line };
}
/** Minutes from now until `slotStart` (never negative). */
export const minutesUntil = (slotStart, at = clockNow()) =>
  Math.max(Math.ceil((new Date(slotStart).getTime() - at.getTime()) / 60000), 0);
/**
 * Live position of one token, from the day's live tokens.
 *   peopleAhead          = customers called before this one (line position) + 1 if someone else is being served
 *   estimatedWaitMinutes = minutes until the token's slot starts (min 0); peopleAhead × avgServiceMinutes for an old
 *                          token without a slot
 *   leaveInMinutes       = max(estimatedWaitMinutes − 10 min travel buffer, 0)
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
    leaveInMinutes: Math.max(estimatedWaitMinutes - TRAVEL_BUFFER_MINUTES, 0),
    isYourTurn: false,
  };
}
/** Fallback wait for someone joining now when no slot is left: everyone in the line plus the one being served. */
export const newJoinerWait = (order, business) =>
  (order.line.length + (order.serving ? 1 : 0)) * (business.avgServiceMinutes || 15);

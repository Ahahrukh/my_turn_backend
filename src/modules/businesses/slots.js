// Automatic time slots with sequential fill. Nothing is stored for empty slots: a day's slots are the business's sessions
// (opening hours, see hours.js) cut into `slotMinutes` pieces, and which of them can be booked is derived from the tokens
// that hold a slot. Online (customer) and offline (walk-in) tokens share this one timeline per business per day.
//
// THE RULE (per session): the next bookable slot is the first slot that starts at or after
//   max(end of the LAST booked slot in that session, now)
// ("now" rounded up to the next slot boundary). Gaps before the last booking are never offered, so a session fills from
// the front. A cancelled or no-show token stops holding its slot: if it was the last booking the boundary moves back,
// otherwise the gap it leaves stays closed (it is before the last booking).
import { Token } from '../../models/index.js';
import { addDays, localNow, now as clockNow, toTime, zonedDate } from '../../common/time.js';
import { sessionsFor, timezoneOf, APPOINTMENT_DAYS_AHEAD } from './hours.js';

export const DEFAULT_SLOT_MINUTES = 10;
export const MIN_SLOT_MINUTES = 5, MAX_SLOT_MINUTES = 60;
/** How many upcoming slots are offered (and listed) at a time, per session and for the day. */
export const NEXT_SLOT_COUNT = 5;
/** Token statuses that no longer hold their slot. Every other status (waiting… completed, skipped) keeps it. */
export const FREED_STATUSES = ['cancelled', 'no_show'];
export const slotMinutesOf = business => business.slotMinutes || DEFAULT_SLOT_MINUTES;

const range = (startMinutes, endMinutes, startAt, endAt) => ({ start: toTime(startMinutes), end: toTime(endMinutes), startAt, endAt });
const bookedRange = (booking, timeZone) => {
  const start = localNow(timeZone, booking.slotStart), end = localNow(timeZone, booking.slotEnd);
  return { start: toTime(start.minutes), end: toTime(end.minutes), startAt: booking.slotStart, endAt: booking.slotEnd };
};

/**
 * Pure availability for one business-day.
 *   bookings: the day's slot-holding tokens, `{ slotStart: Date, slotEnd: Date }` (see FREED_STATUSES).
 * Returns
 *   { date, slotMinutes, isClosed, isBookable, hasEnded, isFull, remainingToday,
 *     sessions: [{ start, end, startAt, endAt, lastBooked, next, remaining }],      // next = the session's offered slots (≤ 5)
 *     lastBooked,                                                    // last booking of the session `next` starts in
 *     next }                                                         // the day's next 5 bookable slots
 * Every slot is `{ start: "HH:MM", end: "HH:MM", startAt: Date, endAt: Date }` (business-local times).
 * Only today and the next APPOINTMENT_DAYS_AHEAD days are bookable; other dates list their sessions with no slots.
 */
export function computeAvailability(business, date, bookings, at = clockNow()) {
  const timeZone = timezoneOf(business), step = slotMinutesOf(business), nowMs = at.getTime();
  const today = localNow(timeZone, at).day;
  const isBookable = date >= today && date <= addDays(today, APPOINTMENT_DAYS_AHEAD);
  let overallLast = null, remainingToday = 0, hasEnded = true;
  const sessions = sessionsFor(business, date).map(({ start, end }) => {
    const startMs = zonedDate(date, start, timeZone).getTime(), endMs = startMs + (end - start) * 60000;
    if (endMs > nowMs) hasEnded = false;
    const held = bookings.filter(b => b.slotStart.getTime() >= startMs && b.slotStart.getTime() < endMs);
    const last = held.reduce((latest, b) => (!latest || b.slotEnd > latest.slotEnd ? b : latest), null);
    if (last && (!overallLast || last.slotEnd > overallLast.slotEnd)) overallLast = last;
    const from = Math.max(last ? last.slotEnd.getTime() : -Infinity, nowMs);
    const free = [];
    if (isBookable) {
      for (let m = start; m + step <= end; m += step) {
        const slotMs = startMs + (m - start) * 60000;
        if (slotMs >= from) free.push(range(m, m + step, new Date(slotMs), new Date(slotMs + step * 60000)));
      }
    }
    remainingToday += free.length;
    return { start: toTime(start), end: toTime(end), startAt: new Date(startMs), endAt: new Date(endMs), lastBooked: last ? bookedRange(last, timeZone) : null, next: free.slice(0, NEXT_SLOT_COUNT), remaining: free.length };
  });
  const next = sessions.flatMap(s => s.next).slice(0, NEXT_SLOT_COUNT);
  const current = next.length ? sessions.find(s => s.next.some(slot => slot.startAt.getTime() === next[0].startAt.getTime())) : null;
  const isClosed = sessions.length === 0;
  return {
    date, slotMinutes: step, isClosed, isBookable, hasEnded: !isClosed && hasEnded, isFull: !isClosed && isBookable && !hasEnded && remainingToday === 0, remainingToday,
    sessions, lastBooked: current ? current.lastBooked : overallLast ? bookedRange(overallLast, timeZone) : null, next,
  };
}
/** The slots a booking may take right now: each session's offered next slots. */
export const offeredSlots = availability => availability.sessions.flatMap(s => s.next);
/** Compact form for business lists and cards: "Last appointment 11:00–11:10 · Next 11:10". */
export const summaryOf = a => ({ date: a.date, lastBooked: a.lastBooked, nextSlot: a.next[0] ?? null, nextSlots: a.next, remainingToday: a.remainingToday, isFull: a.isFull, isClosed: a.isClosed });

// ---------- Database reads ----------
export const holdsSlot = { status: { $nin: FREED_STATUSES }, slotStart: { $type: 'date' } };
/** The day's slot-holding tokens of one business (`exceptId` leaves one token out, for rescheduling it). */
export function bookingsFor(businessId, date, { session, exceptId } = {}) {
  return Token.find({ business: businessId, serviceDay: date, ...holdsSlot, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).select('slotStart slotEnd').session(session || null).lean();
}
export async function availabilityFor(business, date, options) {
  return computeAvailability(business, date, await bookingsFor(business._id, date, options));
}
/** Today's availability summary for many businesses with one query: Map of business id → summaryOf(...). */
export async function todaySummaries(businesses) {
  if (!businesses.length) return new Map();
  const at = clockNow();
  const days = new Map(businesses.map(b => [String(b._id), localNow(timezoneOf(b), at).day]));
  const rows = await Token.find({ business: { $in: businesses.map(b => b._id) }, serviceDay: { $in: [...new Set(days.values())] }, ...holdsSlot }).select('business serviceDay slotStart slotEnd').lean();
  return new Map(businesses.map(b => {
    const id = String(b._id), day = days.get(id);
    return [id, summaryOf(computeAvailability(b, day, rows.filter(r => String(r.business) === id && r.serviceDay === day), at))];
  }));
}

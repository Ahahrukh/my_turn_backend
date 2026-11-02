// Automatic 10-minute time slots. Nothing is stored for empty slots: a day's slots are the business's sessions (opening
// hours, see hours.js) cut into SLOT_MINUTES pieces, and each slot's status is derived from the tokens that hold one.
// Online (customer) and offline (walk-in) tokens share this one timeline per business per day.
//
// THE RULE: every slot of the day is listed with a status:
//   past   it starts before now (a slot already running counts as past)
//   taken  a slot-holding token overlaps it (see FREED_STATUSES)
//   free   anything else: any free slot can be booked, including gaps between bookings
// The default for "give me the next slot" is the earliest free slot. Cancelled and no-show tokens free their slot.
//
// Appointments and walk-ins hold grid slots. Queue tokens hold an exact 10-minute turn at any whole minute (firstGap,
// spec 1.1a), so `taken` is decided by interval overlap: a grid slot that a queue turn overlaps is never offered.
import { Token } from '../../models/index.js';
import { addDays, localNow, now as clockNow, toTime, zonedDate } from '../../common/time.js';
import { sessionsFor, timezoneOf, APPOINTMENT_DAYS_AHEAD } from './hours.js';

/** Every slot is 10 minutes, for every business (Provider.slotMinutes is ignored). */
export const SLOT_MINUTES = 10;
/** How many upcoming free slots are listed as `next` (per session and for the day) and on business cards. */
const NEXT_SLOT_COUNT = 5;
/** Token statuses that no longer hold their slot. Every other status (waiting… completed, skipped) keeps it. */
const FREED_STATUSES = ['cancelled', 'no_show'];
export const slotMinutesOf = () => SLOT_MINUTES;

const bookedRange = (booking, timeZone) => {
  const start = localNow(timeZone, booking.slotStart),
    end = localNow(timeZone, booking.slotEnd);
  return { start: toTime(start.minutes), end: toTime(end.minutes), startAt: booking.slotStart, endAt: booking.slotEnd };
};
export const plain = ({ status, ...slot }) => slot;
const MINUTE = 60000;
/** `ms` rounded up to a whole minute (epoch milliseconds). */
export const ceilMinute = (ms) => Math.ceil(ms / MINUTE) * MINUTE;

/**
 * Pure availability for one business-day.
 *   bookings: the day's slot-holding tokens, `{ slotStart: Date, slotEnd: Date }` (see FREED_STATUSES).
 * Returns
 *   { date, slotMinutes, isClosed, isBookable, hasEnded, isFull, remainingToday,
 *     sessions: [{ start, end, startAt, endAt, slots, lastBooked, next, remaining }],
 *     lastBooked,                                // last booking of the session `next[0]` is in (else the day's last)
 *     next }                                     // the day's first NEXT_SLOT_COUNT free slots
 * `slots` lists every slot of the session as `{ start, end, startAt, endAt, status }`; `next` holds free slots without
 * `status`. Times are "HH:MM" (business-local) plus the exact instants. Only today and the next APPOINTMENT_DAYS_AHEAD
 * days are bookable; other dates list their sessions with no slots.
 */
export function computeAvailability(business, date, bookings, at = clockNow()) {
  const timeZone = timezoneOf(business),
    step = SLOT_MINUTES,
    nowMs = at.getTime();
  const today = localNow(timeZone, at).day;
  const isBookable = date >= today && date <= addDays(today, APPOINTMENT_DAYS_AHEAD);
  const held = bookings.map((b) => [b.slotStart.getTime(), b.slotEnd.getTime()]);
  let overallLast = null,
    remainingToday = 0,
    hasEnded = true;
  const sessions = sessionsFor(business, date).map(({ start, end }) => {
    const startMs = zonedDate(date, start, timeZone).getTime(),
      endMs = startMs + (end - start) * 60000;
    if (endMs > nowMs) hasEnded = false;
    const inSession = bookings.filter((b) => b.slotStart.getTime() >= startMs && b.slotStart.getTime() < endMs);
    const last = inSession.reduce((latest, b) => (!latest || b.slotEnd > latest.slotEnd ? b : latest), null);
    if (last && (!overallLast || last.slotEnd > overallLast.slotEnd)) overallLast = last;
    const slots = [];
    if (isBookable) {
      for (let m = start; m + step <= end; m += step) {
        const slotMs = startMs + (m - start) * 60000,
          slotEndMs = slotMs + step * 60000;
        const status =
          slotMs < nowMs ? 'past' : held.some(([from, to]) => from < slotEndMs && to > slotMs) ? 'taken' : 'free';
        slots.push({
          start: toTime(m),
          end: toTime(m + step),
          startAt: new Date(slotMs),
          endAt: new Date(slotEndMs),
          status,
        });
      }
    }
    const free = slots.filter((slot) => slot.status === 'free');
    remainingToday += free.length;
    return {
      start: toTime(start),
      end: toTime(end),
      startAt: new Date(startMs),
      endAt: new Date(endMs),
      slots,
      lastBooked: last ? bookedRange(last, timeZone) : null,
      next: free.slice(0, NEXT_SLOT_COUNT).map(plain),
      remaining: free.length,
    };
  });
  const next = sessions.flatMap((s) => s.next).slice(0, NEXT_SLOT_COUNT);
  const current = next.length
    ? sessions.find((s) => s.next.some((slot) => slot.startAt.getTime() === next[0].startAt.getTime()))
    : null;
  const isClosed = sessions.length === 0;
  return {
    date,
    slotMinutes: step,
    isClosed,
    isBookable,
    hasEnded: !isClosed && hasEnded,
    isFull: !isClosed && isBookable && !hasEnded && remainingToday === 0,
    remainingToday,
    sessions,
    lastBooked: current ? current.lastBooked : overallLast ? bookedRange(overallLast, timeZone) : null,
    next,
  };
}
/**
 * Pure: the earliest whole minute at or after `from` where a SLOT_MINUTES turn fits on `date`, inside one of the day's
 * sessions (ending by its end) and overlapping none of `bookings` (the day's slot-holding tokens,
 * `{ slotStart, slotEnd }`). A turn that collides with a booking moves to that booking's end and is tried again; one
 * that would run past its session moves to the next session's start. Returns the turn's start (a Date), or null when
 * nothing fits that day. Gaps shorter than `minutes` (default SLOT_MINUTES; a booking with services holds their summed
 * duration) are skipped. Queue turns use it (queue.logic.queueTurn).
 */
export function firstGap(business, date, bookings, from, minutes = SLOT_MINUTES) {
  const timeZone = timezoneOf(business),
    length = minutes * MINUTE;
  const held = bookings.map((b) => [new Date(b.slotStart).getTime(), new Date(b.slotEnd).getTime()]);
  const earliest = ceilMinute(from.getTime());
  for (const { start, end } of sessionsFor(business, date)) {
    const startMs = zonedDate(date, start, timeZone).getTime(),
      endMs = startMs + (end - start) * MINUTE;
    let at = Math.max(earliest, startMs);
    while (at + length <= endMs) {
      const clashes = held.filter(([heldFrom, heldTo]) => heldFrom < at + length && heldTo > at);
      if (!clashes.length) return new Date(at);
      at = ceilMinute(Math.max(...clashes.map(([, heldTo]) => heldTo)));
    }
  }
  return null;
}
/**
 * Whether a booking of `minutes` starting at grid slot `slot` fits: every grid slot it covers (the last one partially)
 * is `free` and it ends by the session's end. 10 minutes always fit in a free slot.
 */
export function fitsFrom(availability, slot, minutes) {
  const session = availability.sessions.find((s) => s.slots.includes(slot));
  if (!session) return false;
  const startMs = slot.startAt.getTime(),
    endMs = startMs + minutes * MINUTE;
  if (endMs > session.endAt.getTime()) return false;
  return session.slots.every(
    (s) => s.status === 'free' || s.startAt.getTime() >= endMs || s.endAt.getTime() <= startMs,
  );
}
/**
 * The availability for a booking of `minutes`: free grid slots where that length does not fit become `taken`, and
 * `next`, `remaining`, `remainingToday` and `isFull` follow. With SLOT_MINUTES it is the input unchanged.
 */
export function forDuration(availability, minutes) {
  if (!minutes || minutes <= SLOT_MINUTES) return availability;
  let remainingToday = 0;
  const sessions = availability.sessions.map((session) => {
    const slots = session.slots.map((slot) =>
      slot.status === 'free' && !fitsFrom(availability, slot, minutes) ? { ...slot, status: 'taken' } : slot,
    );
    const free = slots.filter((slot) => slot.status === 'free');
    remainingToday += free.length;
    return { ...session, slots, next: free.slice(0, NEXT_SLOT_COUNT).map(plain), remaining: free.length };
  });
  const next = sessions.flatMap((s) => s.next).slice(0, NEXT_SLOT_COUNT);
  return {
    ...availability,
    sessions,
    next,
    remainingToday,
    isFull: !availability.isClosed && availability.isBookable && !availability.hasEnded && remainingToday === 0,
  };
}
/** Every slot of the day, in order, with its status. */
export const allSlots = (availability) => availability.sessions.flatMap((s) => s.slots);
/** The slots a booking may take right now: every free slot of the day. */
export const offeredSlots = (availability) =>
  allSlots(availability)
    .filter((slot) => slot.status === 'free')
    .map(plain);
/** Compact form for business lists and cards: "Next 11:10 · 26 left today". */
export const summaryOf = (a) => ({
  date: a.date,
  lastBooked: a.lastBooked,
  nextSlot: a.next[0] ?? null,
  nextSlots: a.next,
  remainingToday: a.remainingToday,
  isFull: a.isFull,
  isClosed: a.isClosed,
});

// ---------- Database reads ----------
export const holdsSlot = { status: { $nin: FREED_STATUSES }, slotStart: { $type: 'date' } };
/**
 * The day's slot-holding tokens of one business as `{ slotStart, slotEnd }` (`exceptId` leaves one token out, for
 * rescheduling it). Inside a booking transaction pass its `session`, so the choice is made on the transaction's snapshot.
 */
export function bookingsFor(businessId, date, { session, exceptId, professional } = {}) {
  return Token.find({
    business: businessId,
    serviceDay: date,
    ...holdsSlot,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    // one professional's line (businesses with professionals); without it the whole business
    ...(professional ? { professional } : {}),
  })
    .select('professional slotStart slotEnd')
    .session(session || null)
    .lean();
}
/** One read of the day's timeline: `{ bookings, availability }` (bookingsFor + computeAvailability). */
export async function timelineFor(business, date, options) {
  const bookings = await bookingsFor(business._id, date, options);
  return { bookings, availability: computeAvailability(business, date, bookings) };
}
export async function availabilityFor(business, date, options) {
  return (await timelineFor(business, date, options)).availability;
}
/**
 * Today's timeline for many businesses with one query: Map of business id → `{ day, at, bookings, availability }`
 * (`at` is the one clock reading used for all of them; `availability` is computeAvailability).
 */
export async function todayTimelines(businesses) {
  if (!businesses.length) return new Map();
  const at = clockNow();
  const days = new Map(businesses.map((b) => [String(b._id), localNow(timezoneOf(b), at).day]));
  const rows = await Token.find({
    business: { $in: businesses.map((b) => b._id) },
    serviceDay: { $in: [...new Set(days.values())] },
    ...holdsSlot,
  })
    .select('business serviceDay professional slotStart slotEnd')
    .lean();
  return new Map(
    businesses.map((b) => {
      const id = String(b._id),
        day = days.get(id);
      const bookings = rows.filter((r) => String(r.business) === id && r.serviceDay === day);
      return [id, { day, at, bookings, availability: computeAvailability(b, day, bookings, at) }];
    }),
  );
}

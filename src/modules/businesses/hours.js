// Opening hours and "is it open" rules, shared by discovery, booking and the business screens.
import {
  localNow,
  weekdayOf,
  toMinutes,
  addDays,
  zonedDate,
  now as clockNow,
  DEFAULT_TIMEZONE,
} from '../../common/time.js';
// Prototype defaults (Business Setup): Sunday closed, other days 10:00–19:00 with a 14:00–15:00 break.
// Businesses that never saved hours use these.
const DEFAULT_HOURS = Object.freeze(
  [0, 1, 2, 3, 4, 5, 6].map((day) =>
    Object.freeze(
      day === 0
        ? { day, isClosed: true }
        : { day, isClosed: false, open: '10:00', close: '19:00', breakStart: '14:00', breakEnd: '15:00' },
    ),
  ),
);
// Appointments can be booked for today and the next two days (the prototype's Today / Tomorrow / day after).
export const APPOINTMENT_DAYS_AHEAD = 2;
export const timezoneOf = (business) => business.timezone || DEFAULT_TIMEZONE;
export const hoursOf = (business) => (business.hours?.length ? business.hours : DEFAULT_HOURS);
const hoursForDay = (business, day) =>
  hoursOf(business).find((entry) => entry.day === weekdayOf(day)) ?? { day: weekdayOf(day), isClosed: true };
const isOpenDay = (entry) => Boolean(!entry.isClosed && (entry.sessions?.length || (entry.open && entry.close)));
/**
 * The day's working sessions as `{ start, end }` minutes since local midnight, in order. Explicit `sessions` win;
 * otherwise open–close, split in two by the break (10:00–13:00 + 17:00–20:00 is open 10:00, close 20:00, break 13:00–17:00).
 */
function sessionsOf(entry) {
  if (!isOpenDay(entry)) return [];
  if (entry.sessions?.length)
    return entry.sessions
      .map((s) => ({ start: toMinutes(s.start), end: toMinutes(s.end) }))
      .sort((a, b) => a.start - b.start);
  const open = toMinutes(entry.open),
    close = toMinutes(entry.close);
  if (!entry.breakStart || !entry.breakEnd) return [{ start: open, end: close }];
  return [
    { start: open, end: toMinutes(entry.breakStart) },
    { start: toMinutes(entry.breakEnd), end: close },
  ].filter((s) => s.end > s.start);
}
export const sessionsFor = (business, day) => sessionsOf(hoursForDay(business, day));
/** Open at local `minutes` on `day`: inside one of the day's sessions. */
const isOpenAt = (business, day, minutes) =>
  sessionsFor(business, day).some((s) => minutes >= s.start && minutes < s.end);
export const isOpenDayFor = (business, day) => isOpenDay(hoursForDay(business, day));
export function openNow(business, date = clockNow()) {
  const now = localNow(timezoneOf(business), date);
  return isOpenAt(business, now.day, now.minutes);
}
export const bookableDays = (business) => {
  const today = localNow(timezoneOf(business)).day;
  return Array.from({ length: APPOINTMENT_DAYS_AHEAD + 1 }, (_, i) => addDays(today, i));
};
/** How far ahead `nextAvailableAt` looks for the next session start. */
const NEXT_SESSION_DAYS = 7;
/**
 * Effective availability right now (the one implementation; business cards, slots, queue stats and booking use it):
 *   isAvailable      the owner's manual switch (Provider.isAvailable, default true)
 *   availableNow     isAvailable AND a session of today is running AND the queue is not paused
 *   availableUntil   end of the running session when availableNow, else null
 *   nextAvailableAt  start of the next session (today or the next 7 days) when the business is switched on, not
 *                    paused and between or after sessions; null when availableNow or when it is switched off by hand
 */
export function availabilityNow(business, at = clockNow()) {
  const timeZone = timezoneOf(business),
    { day, minutes } = localNow(timeZone, at);
  const isAvailable = business.isAvailable !== false,
    paused = Boolean(business.isPaused);
  const running = sessionsFor(business, day).find((s) => minutes >= s.start && minutes < s.end);
  const availableNow = isAvailable && !paused && Boolean(running);
  let nextAvailableAt = null;
  if (isAvailable && !paused && !running) {
    for (let i = 0; i <= NEXT_SESSION_DAYS && !nextAvailableAt; i++) {
      const d = addDays(day, i);
      const next = sessionsFor(business, d).find((s) => i > 0 || s.start > minutes);
      if (next) nextAvailableAt = zonedDate(d, next.start, timeZone);
    }
  }
  return {
    isAvailable,
    availableNow,
    availableUntil: availableNow ? zonedDate(day, running.end, timeZone) : null,
    nextAvailableAt,
  };
}

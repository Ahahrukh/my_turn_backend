// Opening hours and "is it open" rules, shared by discovery, booking and the business screens.
import { localNow, weekdayOf, toMinutes, addDays, now as clockNow, DEFAULT_TIMEZONE } from '../../common/time.js';
// Prototype defaults (Business Setup): Sunday closed, other days 10:00–19:00 with a 14:00–15:00 break.
// Businesses that never saved hours use these.
export const DEFAULT_HOURS = Object.freeze([0, 1, 2, 3, 4, 5, 6].map(day => Object.freeze(day === 0
  ? { day, isClosed: true }
  : { day, isClosed: false, open: '10:00', close: '19:00', breakStart: '14:00', breakEnd: '15:00' })));
// Appointments can be booked for today and the next two days (the prototype's Today / Tomorrow / day after).
export const APPOINTMENT_DAYS_AHEAD = 2;
export const timezoneOf = business => business.timezone || DEFAULT_TIMEZONE;
export const hoursOf = business => (business.hours?.length ? business.hours : DEFAULT_HOURS);
export const hoursForDay = (business, day) => hoursOf(business).find(entry => entry.day === weekdayOf(day)) ?? { day: weekdayOf(day), isClosed: true };
const isOpenDay = entry => Boolean(!entry.isClosed && (entry.sessions?.length || (entry.open && entry.close)));
/**
 * The day's working sessions as `{ start, end }` minutes since local midnight, in order. Explicit `sessions` win;
 * otherwise open–close, split in two by the break (10:00–13:00 + 17:00–20:00 is open 10:00, close 20:00, break 13:00–17:00).
 */
export function sessionsOf(entry) {
  if (!isOpenDay(entry)) return [];
  if (entry.sessions?.length) return entry.sessions.map(s => ({ start: toMinutes(s.start), end: toMinutes(s.end) })).sort((a, b) => a.start - b.start);
  const open = toMinutes(entry.open), close = toMinutes(entry.close);
  if (!entry.breakStart || !entry.breakEnd) return [{ start: open, end: close }];
  return [{ start: open, end: toMinutes(entry.breakStart) }, { start: toMinutes(entry.breakEnd), end: close }].filter(s => s.end > s.start);
}
export const sessionsFor = (business, day) => sessionsOf(hoursForDay(business, day));
/** Open at local `minutes` on `day`: inside one of the day's sessions. */
export const isOpenAt = (business, day, minutes) => sessionsFor(business, day).some(s => minutes >= s.start && minutes < s.end);
export const isOpenDayFor = (business, day) => isOpenDay(hoursForDay(business, day));
export function openNow(business, date = clockNow()) {
  const now = localNow(timezoneOf(business), date);
  return isOpenAt(business, now.day, now.minutes);
}
export const bookableDays = business => {
  const today = localNow(timezoneOf(business)).day;
  return Array.from({ length: APPOINTMENT_DAYS_AHEAD + 1 }, (_, i) => addDays(today, i));
};

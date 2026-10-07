// Calendar helpers for business-local days. Days are "YYYY-MM-DD" strings, times are minutes since local midnight.
const formatters = new Map();
function formatter(timeZone) {
  if (!formatters.has(timeZone))
    formatters.set(
      timeZone,
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
    );
  return formatters.get(timeZone);
}
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
// The API's clock. Everything time-dependent in the queue (today, open now, which slots are in the past) reads it, so
// tests can pin it with setClock(); production never changes it.
let clock = () => new Date();
export const now = () => clock();
export const setClock = (fn) => {
  clock = fn ?? (() => new Date());
};
/** Local day, weekday (0 = Sunday) and minutes since midnight of `date` in `timeZone`. */
export function localNow(timeZone = DEFAULT_TIMEZONE, date = now()) {
  const parts = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  return { day, weekday: weekdayOf(day), minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}
export const weekdayOf = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
export function addDays(day, count) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}
export const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
export const toTime = (minutes) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
/** The instant at local `minutes` past midnight on `day` in `timeZone` (whole-minute offsets, as in India). */
export function zonedDate(day, minutes, timeZone = DEFAULT_TIMEZONE) {
  const wanted = Date.parse(`${day}T00:00:00Z`) + minutes * 60000;
  let at = wanted;
  for (let i = 0; i < 3; i++) {
    const local = localNow(timeZone, new Date(at));
    const diff = wanted - (Date.parse(`${local.day}T00:00:00Z`) + local.minutes * 60000);
    if (!diff) break;
    at += diff;
  }
  return new Date(at);
}

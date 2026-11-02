// Several doctors, barbers or staff under one business (spec 2026-11-02): who they are, and the day's timeline per
// professional. A business with no active professional keeps its single line; with any, every slot-holding token
// belongs to one professional and availability is computed per professional (and merged for "any available").
import { Token } from '../../models/index.js';
import { ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { computeAvailability, forDuration, holdsSlot, plain, timelineFor } from './slots.js';

/** How many upcoming free slots `next` lists (slots.js NEXT_SLOT_COUNT). */
const NEXT_SLOT_COUNT = 5;

/** The business's professionals that are not retired, in display order. */
export const activeProfessionals = (business) =>
  (business.professionals ?? [])
    .filter((p) => p.isActive !== false)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a._id).localeCompare(String(b._id)));
/** Whether the business runs one line per professional (any active professional). */
export const hasProfessionals = (business) => activeProfessionals(business).length > 0;
/** The active professionals taking bookings today (their own Available switch on). */
export const bookableProfessionals = (business) => activeProfessionals(business).filter((p) => p.isAvailable !== false);
/** The professional a booking names (`id`), or null for "any" / none. 422 INVALID_PROFESSIONAL for an unknown or retired one. */
export function professionalFor(business, id) {
  if (!id || id === 'any') return null;
  const found = activeProfessionals(business).find((p) => sameId(p._id, id));
  ensure(found, 422, 'INVALID_PROFESSIONAL', 'Choose a doctor or staff member this business lists.');
  return found;
}
/** The public shape of a professional (no current-token bookkeeping). */
export const publicProfessional = ({ _id, name, role, photoUrl, isAvailable, sortOrder }) => ({
  _id,
  name,
  role: role ?? null,
  photoUrl: photoUrl ?? null,
  isAvailable: isAvailable !== false,
  sortOrder: sortOrder ?? 0,
});
/** The token fields of a booking with `professional` (null → none). */
export const professionalFields = (professional) =>
  professional ? { professional: professional._id, professionalName: professional.name } : {};
/** Whether two tokens are in the same line (same professional, or both without one). */
export const sameLine = (a, b) => String(a?.professional ?? '') === String(b?.professional ?? '');

/**
 * The union of several professionals' availability for one day: a grid slot is `free` when any of them has it free,
 * `past` when it is past for all, else `taken`; `next`, `remaining*`, `isFull` and `lastBooked` follow. One
 * availability is returned as it is; none gives `fallback` with every free slot `taken` (nobody takes bookings).
 */
export function mergeAvailability(list, fallback) {
  if (list.length === 1) return list[0];
  if (!list.length) {
    const sessions = fallback.sessions.map((s) => ({
      ...s,
      slots: s.slots.map((slot) => (slot.status === 'free' ? { ...slot, status: 'taken' } : slot)),
      next: [],
      remaining: 0,
    }));
    return {
      ...fallback,
      sessions,
      next: [],
      remainingToday: 0,
      isFull: !fallback.isClosed && fallback.isBookable && !fallback.hasEnded,
    };
  }
  const latest = (slots) => [...slots].filter(Boolean).sort((x, y) => new Date(y.endAt) - new Date(x.endAt))[0] ?? null;
  const [first] = list;
  let remainingToday = 0;
  const sessions = first.sessions.map((session, si) => {
    const slots = session.slots.map((slot, i) => {
      const statuses = list.map((a) => a.sessions[si]?.slots[i]?.status ?? 'taken');
      const status = statuses.includes('free') ? 'free' : statuses.every((s) => s === 'past') ? 'past' : 'taken';
      return { ...slot, status };
    });
    const free = slots.filter((s) => s.status === 'free');
    remainingToday += free.length;
    return {
      ...session,
      slots,
      next: free.slice(0, NEXT_SLOT_COUNT).map(plain),
      remaining: free.length,
      lastBooked: latest(list.map((a) => a.sessions[si]?.lastBooked)),
    };
  });
  return {
    ...first,
    sessions,
    next: sessions.flatMap((s) => s.next).slice(0, NEXT_SLOT_COUNT),
    remainingToday,
    isFull: !first.isClosed && first.isBookable && !first.hasEnded && remainingToday === 0,
    lastBooked: latest(list.map((a) => a.lastBooked)),
  };
}

/**
 * The day's timelines of a business: `{ bookings, availability, byProfessional }`. Without professionals it is
 * slots.timelineFor (`byProfessional` empty). With them, one query reads every slot-holding token of the day and
 * `byProfessional` maps each active professional's id to `{ professional, bookings, availability }`; `availability`
 * is the union over the professionals taking bookings (mergeAvailability). `minutes` (a booking's length) is applied
 * per professional (slots.forDuration) before merging. Inside a booking transaction pass its `session`.
 */
export async function dayTimelines(business, date, { session, exceptId, minutes } = {}) {
  if (!hasProfessionals(business)) {
    const timeline = await timelineFor(business, date, { session, exceptId });
    return { ...timeline, availability: forDuration(timeline.availability, minutes), byProfessional: new Map() };
  }
  const rows = await Token.find({
    business: business._id,
    serviceDay: date,
    ...holdsSlot,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  })
    .select('professional slotStart slotEnd')
    .session(session || null)
    .lean();
  return splitTimeline(business, date, rows, { minutes });
}
/**
 * Pure: the day's slot-holding `bookings` (with `professional`) of a business split per active professional, as
 * dayTimelines returns them (`at` is the clock reading; `minutes` applies slots.forDuration per professional).
 */
export function splitTimeline(business, date, bookings, { at, minutes } = {}) {
  const professionals = activeProfessionals(business);
  if (!professionals.length)
    return {
      bookings,
      availability: forDuration(computeAvailability(business, date, bookings, at), minutes),
      byProfessional: new Map(),
    };
  const byProfessional = new Map(
    professionals.map((professional) => {
      const own = bookings.filter((r) => sameId(r.professional, professional._id));
      return [
        String(professional._id),
        {
          professional,
          bookings: own,
          availability: forDuration(computeAvailability(business, date, own, at), minutes),
        },
      ];
    }),
  );
  const bookable = bookableProfessionals(business).map((p) => byProfessional.get(String(p._id)).availability);
  return {
    bookings,
    availability: mergeAvailability(bookable, computeAvailability(business, date, [], at)),
    byProfessional,
  };
}
/** One professional's timeline from dayTimelines (`{ professional, bookings, availability }`). */
export const timelineOf = (timelines, professional) => timelines.byProfessional.get(String(professional._id));

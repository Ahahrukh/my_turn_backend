import { Provider, ProviderType, Specialty, Staff, User, Slot, Notification, Token } from '../../models/index.js';
import { availabilityNow, hoursOf, openNow } from '../businesses/hours.js';
import { SLOT_MINUTES, summaryOf, todayTimelines } from '../businesses/slots.js';
import {
  WAITING_STATUSES,
  currentTokenOf,
  estimateOf,
  queueJoinableNow,
  queueReach,
  todayOf,
} from '../queue/queue.logic.js';
import { estimateTravel } from '../travel/travel.service.js';
import {
  activeProfessionals,
  bookableProfessionals,
  publicProfessional,
  splitTimeline,
} from '../businesses/professionals.js';
import { notifyReviewers } from '../notifications/notifications.service.js';
import { withRequirement } from '../businesses/onboarding.service.js';
import { menuFor } from './menus.js';
import { ensure } from '../../common/errors.js';
import { toObjectId } from '../../common/ids.js';
import { escapeRegex } from '../../common/regex.js';
import { transaction } from '../../config/database.js';
// The only provider shape patients see. Never add select:false fields (certificates, registration, review notes) here.
const publicFields =
  '_id owner type name address location clinicPhotoUrls specialties services professionals bio experienceYears consultationFeePaise timezone businessCode phone hours avgServiceMinutes slotMinutes isAcceptingTokens isAvailable isPaused rating currentToken currentTokenDay';
const publicProjection = Object.fromEntries(publicFields.split(' ').map((key) => [key, 1]));
const geoNear = ({ longitude, latitude }, query, maxDistance) => ({
  $geoNear: {
    near: { type: 'Point', coordinates: [longitude, latitude] },
    distanceField: 'distanceMeters',
    spherical: true,
    query,
    ...(maxDistance ? { maxDistance } : {}),
  },
});
const hasPoint = (near) => near?.longitude !== undefined && near?.latitude !== undefined;
// Final stages of every public provider pipeline: public fields only, plus derived
//   nextSlotAt: earliest future `available` slot (one indexed lookup per provider, limit 1) or null;
//   typeLabel:  the ProviderType label (falls back to the type key if the type document is missing).
// `distanceMeters` is kept when an earlier $geoNear produced it.
const publicStages = () => [
  {
    $lookup: {
      from: Slot.collection.name,
      localField: '_id',
      foreignField: 'provider',
      as: 'nextSlot',
      pipeline: [
        { $match: { status: 'available', startAt: { $gt: new Date() } } },
        { $sort: { startAt: 1 } },
        { $limit: 1 },
        { $project: { _id: 0, startAt: 1 } },
      ],
    },
  },
  {
    $lookup: {
      from: ProviderType.collection.name,
      localField: 'type',
      foreignField: 'key',
      as: 'providerType',
      pipeline: [{ $limit: 1 }, { $project: { _id: 0, label: 1 } }],
    },
  },
  {
    $project: {
      ...publicProjection,
      distanceMeters: 1,
      nextSlotAt: { $ifNull: [{ $first: '$nextSlot.startAt' }, null] },
      typeLabel: { $ifNull: [{ $first: '$providerType.label' }, '$type'] },
    },
  },
];
const doctorCodeOf = (business) =>
  business.type === 'doctor' && business.businessCode ? business.businessCode.replace(/^BUS/, 'MTD') : null;
/**
 * A list card's queue estimate for someone at `origin` joining now: the exact Join Queue turn (queue.logic.queueReach,
 * on the bookings the list already loaded) with the straight-line travel estimate (never Google, so lists stay cheap,
 * even for long trips), as `{ reachableToday: true, queueWaitMinutes, travelMinutes, bufferMinutes, waitMinutes,
 * turnAt }` (`turnAt` = the turn's start). Too far for today (spec 1.1b: travel pushes the turn past closing, though
 * the queue has turns left): `{ reachableToday: false, queueWaitMinutes, travelMinutes, bufferMinutes,
 * waitMinutes: null, turnAt: null }`. Null without an origin or a business location, or when the queue can't be joined
 * now (not taking tokens, paused, closed or not available, no turns left even without travel).
 */
function listQueueEstimate(business, timeline, origin) {
  const destination = business.location?.coordinates?.length === 2 && {
    longitude: business.location.coordinates[0],
    latitude: business.location.coordinates[1],
  };
  if (!origin || !destination || !timeline || !queueJoinableNow(business, timeline.at)) return null;
  const travel = estimateTravel(origin, destination).travelMinutes;
  const reach = (bookings) => queueReach(business, timeline.day, bookings, travel, timeline.at);
  // several professionals: the soonest line (a reachable turn beats "too far", which beats nothing)
  const lines = bookableProfessionals(business).map((p) => timeline.byProfessional.get(String(p._id))?.bookings ?? []);
  const turn = lines.length
    ? (lines
        .map(reach)
        .filter(Boolean)
        .sort((a, b) => (b.reachableToday ? 1 : 0) - (a.reachableToday ? 1 : 0) || a.turnStart - b.turnStart)[0] ??
      null)
    : reach(timeline.bookings);
  return turn && { reachableToday: turn.reachableToday, ...estimateOf(turn), turnAt: turn.turnStart };
}
/**
 * Adds the live, time-dependent fields to public business records (computed here so every client gets the same answer):
 *   hours (the 7 saved days, or the defaults), isOpenNow, currentToken (today's, else null), waitingCount (today's line),
 *   doctorCode (clinics only), slotMinutes (always 10), `availability` (today's time slots: lastBooked, nextSlot,
 *   nextSlots, remainingToday, isFull, isClosed; see businesses/slots.js) and the effective availability
 *   isAvailable, availableNow, availableUntil, nextAvailableAt (businesses/hours.availabilityNow).
 * With `queueEstimateFrom` (lists: the caller's origin `{latitude, longitude}`, or null) each item also gets
 * `queueEstimate` (listQueueEstimate).
 */
export async function withLiveState(items, { queueEstimateFrom } = {}) {
  if (!items.length) return items;
  const days = new Map(items.map((item) => [String(item._id), todayOf(item)]));
  const counts = await Token.aggregate([
    {
      $match: {
        business: { $in: items.map((item) => toObjectId(item._id)) },
        serviceDay: { $in: [...new Set(days.values())] },
        status: { $in: WAITING_STATUSES },
      },
    },
    {
      $group: { _id: { business: '$business', day: '$serviceDay', professional: '$professional' }, count: { $sum: 1 } },
    },
  ]);
  const waiting = new Map();
  for (const row of counts) {
    const key = `${row._id.business}|${row._id.day}`;
    waiting.set(key, (waiting.get(key) ?? 0) + row.count);
    if (row._id.professional) waiting.set(`${key}|${row._id.professional}`, row.count);
  }
  const loaded = await todayTimelines(items);
  // per-professional lines (spec 2026-11-02): availability is the union, the estimate the soonest line's
  const timelines = new Map(
    items.map((item) => {
      const t = loaded.get(String(item._id));
      return [String(item._id), { ...t, ...splitTimeline(item, t.day, t.bookings, { at: t.at }) }];
    }),
  );
  return items.map(({ currentTokenDay, professionals, ...item }) => {
    const day = days.get(String(item._id));
    return {
      ...item,
      hours: hoursOf(item),
      slotMinutes: SLOT_MINUTES,
      isOpenNow: openNow(item),
      ...availabilityNow(item),
      currentToken: currentTokenOf({ ...item, currentTokenDay }),
      waitingCount: waiting.get(`${item._id}|${day}`) ?? 0,
      doctorCode: doctorCodeOf(item),
      professionals: activeProfessionals({ professionals }).map((p) => ({
        ...publicProfessional(p),
        currentToken: p.currentTokenDay === day ? (p.currentToken ?? null) : null,
        waitingCount: waiting.get(`${item._id}|${day}|${p._id}`) ?? 0,
      })),
      availability: summaryOf(timelines.get(String(item._id)).availability),
      ...(queueEstimateFrom !== undefined
        ? { queueEstimate: listQueueEstimate(item, timelines.get(String(item._id)), queueEstimateFrom) }
        : {}),
    };
  });
}
export const activeTypeKeys = async () =>
  (await ProviderType.find({ active: true }).select('key').lean()).map((type) => type.key);
// Public providers matching an exact filter; with `near` ({longitude, latitude}) each one also gets `distanceMeters`.
// Aggregation does not cast, so `_id` values are converted to ObjectIds here.
async function findPublic(filter, near) {
  const ids = [].concat(filter._id?.$in ?? filter._id).map((value) => toObjectId(value));
  const query = { ...filter, _id: { $in: ids } };
  return withLiveState(
    await Provider.aggregate([hasPoint(near) ? geoNear(near, query) : { $match: query }, ...publicStages()]),
  );
}
// Public records (with live state) for a list of business ids, whatever their status (a customer keeps seeing where
// their token was even if the business is later suspended).
export const findPublicProviders = (ids) => (ids.length ? findPublic({ _id: { $in: ids } }) : []);
// Adds `providerDetails` (public provider fields, or null if the provider no longer exists) to appointment-like records.
// Provider status is not filtered: a patient keeps seeing where their booked clinic is even if it is later suspended.
export async function withPublicProviders(items, near) {
  const providers = items.length
    ? await findPublic({ _id: { $in: [...new Set(items.map((item) => String(item.provider)))] } }, near)
    : [];
  const byId = new Map(providers.map((provider) => [String(provider._id), provider]));
  return items.map((item) => ({ ...item, providerDetails: byId.get(String(item.provider)) ?? null }));
}
export async function requireProviderAccess(user, providerId, permission, session) {
  const provider = await Provider.findOne({ _id: providerId, status: 'approved' }).session(session || null);
  ensure(provider, 404, 'PROVIDER_UNAVAILABLE', 'Approved provider not found');
  if (String(provider.owner) !== String(user._id)) {
    const staff = await Staff.findOne({ provider: providerId, user: user._id, permissions: permission }).session(
      session || null,
    );
    ensure(staff, 403, 'FORBIDDEN', 'You do not have access to this provider');
  }
  return provider;
}
/** GET /providers/catalog: active types (ordered for the Home category row, with the onboarding document list and the
 *  token recommendation) and active specialties; template questions stay server-side. */
export const catalog = async () => ({
  types: (
    await ProviderType.find({ active: true })
      .select('key label sortOrder recommendation requiredDocuments defaultServices')
      .sort({ sortOrder: 1, label: 1 })
      .lean()
  ).map((type) => ({
    ...type,
    requiredDocuments: withRequirement(type.requiredDocuments ?? []),
    defaultServices: menuFor(type),
  })),
  specialties: await Specialty.find({ active: true })
    .select('key label providerType')
    .sort({ providerType: 1, label: 1 })
    .lean(),
});
/** GET /providers/mine (legacy): the caller's own provider records (with private fields) and staff memberships. */
export const mine = async (user) => ({
  owned: await Provider.find({ owner: user._id }).select('+certificateUrls +registrationNumber +reviewReason').lean(),
  staffMemberships: await Staff.find({ user: user._id }).lean(),
});
export async function apply(user, input) {
  ensure(await ProviderType.exists({ key: input.type, active: true }), 422, 'INVALID_TYPE', 'Unknown provider type');
  const count = await Specialty.countDocuments({
    key: { $in: input.specialties },
    providerType: input.type,
    active: true,
  });
  ensure(
    count === input.specialties.length,
    422,
    'INVALID_SPECIALTY',
    'Choose valid, unique specialties for this provider type',
  );
  return transaction(async (session) => {
    const [provider] = await Provider.create([{ ...input, owner: user._id }], { session });
    await notifyReviewers(provider, session);
    return provider;
  });
}
// Upper bound on matches examined when the "open now" filter (computed in code from opening hours) is applied.
const OPEN_NOW_SCAN_LIMIT = 1000;
/**
 * Shared discovery query for /providers and /businesses. `filter` is a Provider match; with `near` results are nearest
 * first (within `radiusKm` when given), otherwise highest rated first. `openNow` keeps only businesses open right now.
 * Every item gets `queueEstimate` from `origin` (default `near`; null without one), see withLiveState.
 */
export async function searchPublic({ filter, near, origin, radiusKm, page, limit, openNow: onlyOpen = false }) {
  const live = { queueEstimateFrom: origin ?? (hasPoint(near) ? near : null) };
  const first = hasPoint(near)
    ? [geoNear(near, filter, radiusKm ? radiusKm * 1000 : undefined), { $sort: { distanceMeters: 1, _id: 1 } }]
    : [{ $match: filter }, { $sort: { rating: -1, name: 1, _id: 1 } }];
  if (onlyOpen) {
    const open = (
      await withLiveState(
        await Provider.aggregate([...first, { $limit: OPEN_NOW_SCAN_LIMIT }, ...publicStages()]),
        live,
      )
    ).filter((item) => item.isOpenNow);
    return { items: open.slice((page - 1) * limit, page * limit), total: open.length, page, limit };
  }
  const result = await Provider.aggregate([
    ...first,
    {
      $facet: {
        items: [{ $skip: (page - 1) * limit }, { $limit: limit }, ...publicStages()],
        count: [{ $count: 'total' }],
      },
    },
  ]);
  return { items: await withLiveState(result[0].items, live), total: result[0].count[0]?.total || 0, page, limit };
}
export async function search(query) {
  const { longitude, latitude, radiusKm, page, limit, specialty, type, name } = query;
  // No `type` means every active provider type (the mixed "Nearby You" list).
  const filter = {
    status: 'approved',
    type: type ?? { $in: await activeTypeKeys() },
    ...(specialty ? { specialties: specialty } : {}),
    ...(name ? { name: { $regex: escapeRegex(name), $options: 'i' } } : {}),
  };
  return searchPublic({ filter, near: { longitude, latitude }, radiusKm, page, limit });
}
export async function detail(providerId, near) {
  const [provider] = await findPublic({ _id: providerId, status: 'approved' }, near);
  ensure(provider, 404, 'NOT_FOUND', 'Provider not found');
  return provider;
}
export async function listSlots(providerId, { from, to }) {
  await detail(providerId);
  return Slot.find({
    provider: providerId,
    status: 'available',
    startAt: { $gte: new Date(Math.max(from.getTime(), Date.now())), $lt: to },
  })
    .sort({ startAt: 1 })
    .limit(1000)
    .lean();
}
export async function createSlots(user, providerId, { slots }) {
  return transaction(async (session) => {
    await requireProviderAccess(user, providerId, 'slots.manage', session);
    // Serialize schedule edits to prevent overlaps, including requests with different start times.
    await Provider.updateOne({ _id: providerId, status: 'approved' }, { $inc: { scheduleVersion: 1 } }, { session });
    const ordered = [...slots].sort((a, b) => a.startAt - b.startAt);
    for (let i = 0; i < ordered.length; i++) {
      const slot = ordered[i];
      ensure(
        slot.startAt > new Date() && slot.endAt > slot.startAt && slot.endAt - slot.startAt <= 8 * 3600000,
        422,
        'INVALID_SLOT',
        'Slots must be in the future and at most eight hours long',
      );
      ensure(i === 0 || ordered[i - 1].endAt <= slot.startAt, 409, 'OVERLAPPING_SLOT', 'Submitted slots overlap');
      ensure(
        !(await Slot.exists({
          provider: providerId,
          status: { $ne: 'cancelled' },
          startAt: { $lt: slot.endAt },
          endAt: { $gt: slot.startAt },
        }).session(session)),
        409,
        'OVERLAPPING_SLOT',
        'Slot overlaps an existing slot',
      );
    }
    return Slot.create(
      ordered.map((slot) => ({ ...slot, provider: providerId })),
      { session },
    );
  });
}
export async function setStaff(user, providerId, { userId, permissions }) {
  return transaction(async (session) => {
    const provider = await requireProviderAccess(user, providerId, 'staff.manage', session);
    ensure(
      String(provider.owner) === String(user._id),
      403,
      'OWNER_REQUIRED',
      'Only the provider owner can assign receptionists',
    );
    ensure(await User.exists({ _id: userId, active: true }).session(session), 404, 'NOT_FOUND', 'User not found');
    const staff = await Staff.findOneAndUpdate(
      { provider: providerId, user: userId },
      { $set: { permissions } },
      { returnDocument: 'after', upsert: true, session },
    );
    await Notification.create(
      [
        {
          user: userId,
          type: 'staff_assigned',
          title: 'Clinic access updated',
          message: `Your access to ${provider.name} has been updated.`,
          resourceId: providerId,
        },
      ],
      { session },
    );
    return staff;
  });
}

export async function editSlot(user, providerId, slotId, input) {
  return transaction(async (session) => {
    await requireProviderAccess(user, providerId, 'slots.manage', session);
    await Provider.updateOne({ _id: providerId }, { $inc: { scheduleVersion: 1 } }, { session });
    const slot = await Slot.findOne({ _id: slotId, provider: providerId }).session(session);
    ensure(slot, 404, 'NOT_FOUND', 'Slot not found');
    ensure(
      slot.status === 'available' && slot.startAt > new Date(),
      409,
      'INVALID_STATE',
      'Only future unbooked slots can be edited',
    );
    ensure(
      input.startAt > new Date() && input.endAt > input.startAt && input.endAt - input.startAt <= 8 * 3600000,
      422,
      'INVALID_SLOT',
      'Slots must be in the future and at most eight hours long',
    );
    ensure(
      !(await Slot.exists({
        _id: { $ne: slot._id },
        provider: providerId,
        status: { $ne: 'cancelled' },
        startAt: { $lt: input.endAt },
        endAt: { $gt: input.startAt },
      }).session(session)),
      409,
      'OVERLAPPING_SLOT',
      'Slot overlaps an existing slot',
    );
    slot.startAt = input.startAt;
    slot.endAt = input.endAt;
    await slot.save({ session });
    return slot;
  });
}

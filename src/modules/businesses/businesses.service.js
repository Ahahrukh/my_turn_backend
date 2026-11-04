import {
  MAX_PROFESSIONALS,
  MAX_SERVICES,
  Provider,
  ProviderType,
  Specialty,
  Staff,
  Token,
  User,
} from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { nextPublicId } from '../../common/counters.js';
import { notifyReviewers } from '../notifications/notifications.service.js';
import { escapeRegex } from '../../common/regex.js';
import { searchPublic, detail as publicDetail, withLiveState } from '../providers/providers.service.js';
import { queueStats, withRecommendations } from '../queue/queue.service.js';
import { availabilityNow, bookableDays, isOpenDayFor } from './hours.js';
import { offeredSlots } from './slots.js';
import { dayTimelines, professionalFor, publicProfessional, timelineOf } from './professionals.js';
import { holdMinutesOf, todayOf } from '../queue/queue.logic.js';
import { bookedServices, originOf } from '../queue/queue.shared.js';
import { menuFor } from '../providers/menus.js';
import { now as clockNow } from '../../common/time.js';
import {
  EDITABLE_STATUSES,
  onboardingState,
  requiredDocumentsByType,
  requiredDocumentsFor,
  underReview,
} from './onboarding.service.js';
// Owner view: every stored field except private credentials, plus the same live fields as the public view and
// `onboarding` (businesses/onboarding.service.onboardingState: progress, missing details and documents).
const ownerSelect = '+reviewReason +documents -queueVersion -scheduleVersion -__v';
async function ownerViews(list) {
  const docs = await requiredDocumentsByType(list.map((b) => b.type));
  return withLiveState(
    list.map(({ documents, ...business }) => ({
      ...business,
      onboarding: onboardingState({ ...business, documents }, docs.get(business.type) ?? []),
    })),
  );
}
const ownerView = async (business) => (await ownerViews([business.toObject ? business.toObject() : business]))[0];
/** Gives a business its public code ("BUS100001") if it has none yet. Codes never change. */
export async function ensureBusinessCode(business) {
  if (business.businessCode) return business.businessCode;
  const code = await nextPublicId('business', 'BUS');
  const updated = await Provider.findOneAndUpdate(
    { _id: business._id, businessCode: { $exists: false } },
    { $set: { businessCode: code } },
    { returnDocument: 'after' },
  );
  return updated?.businessCode ?? (await Provider.findById(business._id)).businessCode;
}
async function validateCatalog(type, specialties) {
  ensure(await ProviderType.exists({ key: type, active: true }), 422, 'INVALID_TYPE', 'Unknown business type');
  if (specialties?.length)
    ensure(
      (await Specialty.countDocuments({ key: { $in: specialties }, providerType: type, active: true })) ===
        specialties.length,
      422,
      'INVALID_SPECIALTY',
      'Choose valid, unique specialties for this business type',
    );
}
async function newBusiness(user, input, status) {
  await validateCatalog(input.type, input.specialties);
  const existing = await Provider.findOne({ owner: user._id }).select('_id status').lean();
  if (existing)
    throw new ApiError(409, 'BUSINESS_EXISTS', 'You already have a business profile', {
      businessId: String(existing._id),
      status: existing.status,
    });
  const live = status === 'approved';
  const businessCode = await nextPublicId('business', 'BUS');
  return transaction(async (session) => {
    const [business] = await Provider.create(
      [
        {
          ...input,
          ownerName: input.ownerName ?? user.name,
          phone: input.phone ?? user.mobile,
          owner: user._id,
          businessCode,
          status,
          ...(live ? { reviewedAt: new Date() } : {}),
        },
      ],
      { session },
    );
    if (live)
      await User.updateOne(
        { _id: user._id },
        { $addToSet: { roles: input.type === 'doctor' ? 'doctor' : 'provider' } },
        { session },
      );
    return ownerView(await Provider.findById(business._id).select(ownerSelect).session(session).lean());
  });
}
/**
 * POST /businesses (Business Setup with every detail). With BUSINESS_AUTO_APPROVE (default) it is live at once;
 * otherwise it starts as a `draft` that needs its documents and a submit, like the onboarding wizard.
 */
export const create = (user, input) => newBusiness(user, input, env.BUSINESS_AUTO_APPROVE ? 'approved' : 'draft');
/** POST /businesses/onboarding: the wizard's first step (type; any other detail optional). Always a `draft`. */
export const createDraft = (user, input) => newBusiness(user, input, 'draft');
/**
 * POST /businesses/:id/submit: draft or rejected → pending, once the details and every required document are there
 * (422 DETAILS_MISSING / DOCUMENTS_MISSING with the list). Reviewers are notified.
 */
export async function submit(user, businessId) {
  const business = await Provider.findById(businessId).select(ownerSelect).lean();
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  ensure(String(business.owner) === String(user._id), 403, 'OWNER_REQUIRED', 'Only the business owner can submit it');
  if (business.status === 'approved') return ownerView(business);
  if (!EDITABLE_STATUSES.includes(business.status)) throw underReview(business);
  const state = onboardingState(business, await requiredDocumentsFor(business.type));
  if (state.missingDetails.length)
    throw new ApiError(422, 'DETAILS_MISSING', 'Please fill in your business name, phone, address and location.', {
      missing: state.missingDetails,
    });
  if (state.missingDocuments.length)
    throw new ApiError(
      422,
      'DOCUMENTS_MISSING',
      `Please upload: ${state.missingDocuments.map((d) => d.label).join(', ')}.`,
      { missing: state.missingDocuments },
    );
  return transaction(async (session) => {
    const updated = await Provider.findOneAndUpdate(
      { _id: business._id, status: { $in: EDITABLE_STATUSES } },
      { $set: { status: 'pending', submittedAt: clockNow() }, $unset: { reviewReason: '' } },
      { returnDocument: 'after', session },
    )
      .select(ownerSelect)
      .lean();
    if (!updated) throw underReview(await Provider.findById(business._id).select('status').session(session).lean());
    await notifyReviewers(updated, session);
    return ownerView(updated);
  });
}
export async function mine(user) {
  const owned = await Provider.find({ owner: user._id }).select(ownerSelect).lean();
  for (const business of owned) business.businessCode = await ensureBusinessCode(business);
  const memberships = await Staff.find({ user: user._id }).lean();
  const staffBusinesses = memberships.length
    ? await Provider.find({ _id: { $in: memberships.map((m) => m.provider) }, status: 'approved' })
        .select('_id name type businessCode')
        .lean()
    : [];
  const byId = new Map(staffBusinesses.map((b) => [String(b._id), b]));
  return {
    owned: await ownerViews(owned),
    staffMemberships: memberships
      .filter((m) => byId.has(String(m.provider)))
      .map((m) => ({ business: byId.get(String(m.provider)), permissions: m.permissions })),
  };
}
/** PATCH /businesses/:id (owner): any status except `pending` (under review). A new type drops documents it doesn't use. */
export async function update(user, businessId, input) {
  const business = await Provider.findById(businessId).select('owner type status');
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  ensure(String(business.owner) === String(user._id), 403, 'OWNER_REQUIRED', 'Only the business owner can edit it');
  if (business.status === 'pending') throw underReview(business);
  if (input.type || input.specialties) await validateCatalog(input.type ?? business.type, input.specialties);
  const updated = await Provider.findOneAndUpdate(
    { _id: businessId, status: { $ne: 'pending' } },
    { $set: input },
    { returnDocument: 'after', runValidators: true },
  )
    .select(ownerSelect)
    .lean();
  if (!updated) throw underReview({ status: 'pending' });
  if (input.type && input.type !== business.type) {
    const keep = (await requiredDocumentsFor(input.type)).map((doc) => doc.key);
    return ownerView(
      await Provider.findByIdAndUpdate(
        businessId,
        { $pull: { documents: { documentType: { $nin: keep } } } },
        { returnDocument: 'after' },
      )
        .select(ownerSelect)
        .lean(),
    );
  }
  return ownerView(updated);
}
// ---------- Services (name, duration, price) ----------
/** The owner's business for a services or professionals change: owner only, not while under review (409 UNDER_REVIEW). */
async function ownedForServices(user, businessId) {
  const business = await Provider.findById(businessId).select('owner status type services professionals timezone');
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  ensure(String(business.owner) === String(user._id), 403, 'OWNER_REQUIRED', 'Only the business owner can edit it');
  if (business.status === 'pending') throw underReview(business);
  return business;
}
const savedView = async (businessId) => ownerView(await Provider.findById(businessId).select(ownerSelect).lean());
/** POST /businesses/:id/services: adds a service (at most MAX_SERVICES per business, 422 TOO_MANY_SERVICES). */
export async function addService(user, businessId, input) {
  const business = await ownedForServices(user, businessId);
  ensure(
    (business.services?.length ?? 0) < MAX_SERVICES,
    422,
    'TOO_MANY_SERVICES',
    `A business can list up to ${MAX_SERVICES} services.`,
  );
  const sortOrder = (business.services ?? []).reduce((max, s) => Math.max(max, s.sortOrder ?? 0), 0) + 1;
  await Provider.updateOne({ _id: business._id }, { $push: { services: { ...input, sortOrder } } });
  return savedView(business._id);
}
/**
 * POST /businesses/:id/services/defaults: adds the type's starter menu (ProviderType.defaultServices) — every entry
 * whose name the business does not list yet (case-insensitive), up to MAX_SERVICES. Returns the owner view with
 * `addedServices` (how many were added). The wizard calls it once for a new business; the editor offers it later.
 */
export async function addDefaultServices(user, businessId) {
  const business = await ownedForServices(user, businessId);
  const type = await ProviderType.findOne({ key: business.type }).select('key defaultServices').lean();
  const have = new Set((business.services ?? []).map((s) => s.name.trim().toLowerCase()));
  let sortOrder = (business.services ?? []).reduce((max, s) => Math.max(max, s.sortOrder ?? 0), 0);
  const room = MAX_SERVICES - (business.services?.length ?? 0);
  const missing = menuFor(type)
    .filter((s) => !have.has(s.name.trim().toLowerCase()))
    .slice(0, Math.max(room, 0))
    .map((s) => ({ ...s, sortOrder: ++sortOrder }));
  if (missing.length) await Provider.updateOne({ _id: business._id }, { $push: { services: { $each: missing } } });
  return { ...(await savedView(business._id)), addedServices: missing.length };
}
/** PATCH /businesses/:id/services/:serviceId: edits name, duration or price (404 NOT_FOUND for an unknown service). */
export async function updateService(user, businessId, serviceId, input) {
  const business = await ownedForServices(user, businessId);
  ensure(
    business.services?.some((s) => String(s._id) === serviceId),
    404,
    'NOT_FOUND',
    'Service not found',
  );
  const set = Object.fromEntries(Object.entries(input).map(([key, value]) => [`services.$.${key}`, value]));
  await Provider.updateOne({ _id: business._id, 'services._id': serviceId }, { $set: set });
  return savedView(business._id);
}
/** DELETE /businesses/:id/services/:serviceId. Booked tokens keep their snapshot of the service. */
export async function removeService(user, businessId, serviceId) {
  const business = await ownedForServices(user, businessId);
  ensure(
    business.services?.some((s) => String(s._id) === serviceId),
    404,
    'NOT_FOUND',
    'Service not found',
  );
  await Provider.updateOne({ _id: business._id }, { $pull: { services: { _id: serviceId } } });
  return savedView(business._id);
}

// ---------- Professionals (several doctors, barbers or staff, one line each; spec 2026-11-02) ----------
/** POST /businesses/:id/professionals: adds one (at most MAX_PROFESSIONALS, 422 TOO_MANY_PROFESSIONALS). */
export async function addProfessional(user, businessId, input) {
  const business = await ownedForServices(user, businessId);
  ensure(
    (business.professionals?.length ?? 0) < MAX_PROFESSIONALS,
    422,
    'TOO_MANY_PROFESSIONALS',
    `A business can list up to ${MAX_PROFESSIONALS} people.`,
  );
  const sortOrder = (business.professionals ?? []).reduce((max, p) => Math.max(max, p.sortOrder ?? 0), 0) + 1;
  await Provider.updateOne({ _id: business._id }, { $push: { professionals: { ...input, sortOrder } } });
  return savedView(business._id);
}
/** PATCH /businesses/:id/professionals/:professionalId: name, role, photo, retire (`isActive`) or their Available switch. */
export async function updateProfessional(user, businessId, professionalId, input) {
  const business = await ownedForServices(user, businessId);
  ensure(
    business.professionals?.some((p) => String(p._id) === professionalId),
    404,
    'NOT_FOUND',
    'Person not found',
  );
  const set = Object.fromEntries(Object.entries(input).map(([key, value]) => [`professionals.$.${key}`, value]));
  await Provider.updateOne({ _id: business._id, 'professionals._id': professionalId }, { $set: set });
  return savedView(business._id);
}
/**
 * DELETE /businesses/:id/professionals/:professionalId. Refused (409 PROFESSIONAL_BUSY) while they have active tokens
 * from today on: retire them with `isActive: false` instead, so today's line keeps its person. Past tokens keep the
 * name they snapshotted.
 */
export async function removeProfessional(user, businessId, professionalId) {
  const business = await ownedForServices(user, businessId);
  ensure(
    business.professionals?.some((p) => String(p._id) === professionalId),
    404,
    'NOT_FOUND',
    'Person not found',
  );
  const busy = await Token.exists({
    business: business._id,
    professional: professionalId,
    active: true,
    serviceDay: { $gte: todayOf(business) },
  });
  ensure(
    !busy,
    409,
    'PROFESSIONAL_BUSY',
    'This person still has customers booked. Mark them as not active instead, or wait until their bookings are done.',
  );
  await Provider.updateOne({ _id: business._id }, { $pull: { professionals: { _id: professionalId } } });
  return savedView(business._id);
}

/**
 * GET /businesses: discovery. Each item's `queueEstimate` (the Join Queue wait with straight-line travel) is from the
 * sent coordinates, else the caller's profile location (queue.shared.originOf).
 */
export async function search({ type, q, longitude, latitude, radiusKm, openNow, page, limit }, user) {
  const types = await ProviderType.find({ active: true }).select('key label').lean();
  const activeKeys = types.map((t) => t.key);
  const filter = {
    status: 'approved',
    type: type ? (activeKeys.includes(type) ? type : '__none__') : { $in: activeKeys },
  };
  if (q) {
    // Case-insensitive substring of name, description, street, city or specialty; or the category label ("lab", "clinic").
    const pattern = { $regex: escapeRegex(q), $options: 'i' };
    const labelled = types
      .filter((t) => t.label.toLowerCase().includes(q.toLowerCase()) || t.key.includes(q.toLowerCase()))
      .map((t) => t.key);
    filter.$or = [
      { name: pattern },
      { bio: pattern },
      { 'address.line1': pattern },
      { 'address.city': pattern },
      { specialties: pattern },
      ...(labelled.length ? [{ type: { $in: labelled } }] : []),
    ];
  }
  const near = { longitude, latitude };
  const result = await searchPublic({ filter, near, origin: originOf(user, near), radiusKm, page, limit, openNow });
  // A lab the customer's doctor referred them to comes first, marked `referredBy` (lab-referrals.service); on the
  // first page of an unfiltered or lab list it is added even when it is not nearby.
  const inject = page === 1 && !q && (!type || type === 'lab');
  return { ...result, items: await withRecommendations(user, result.items, { inject }) };
}
export async function detail(businessId, near, user) {
  const [business] = await withRecommendations(user, [await publicDetail(businessId, near)]);
  // Stats read the stored queue state (the public record already has today's currentToken resolved).
  return { ...business, queue: await queueStats(await Provider.findById(businessId).lean()) };
}
export async function byCode(code, near) {
  const upper = code.toUpperCase();
  const businessCode = upper.replace(/^MTD/, 'BUS');
  const found = await Provider.findOne({
    businessCode,
    status: 'approved',
    ...(upper.startsWith('MTD') ? { type: 'doctor' } : {}),
  })
    .select('_id')
    .lean();
  ensure(found, 404, 'NOT_FOUND', 'No business has this ID');
  return detail(found._id, near);
}
/**
 * Automatic 10-minute time slots for `date` (default: today): every slot of each session with its status
 * (free | taken | past, see slots.js; with `minutes` or `services` a free slot the booking's length does not fit from
 * is `taken`, and `holdMinutes` says the length used), the next 5 free ones, and the business's effective availability
 * (isAvailable, availableNow, availableUntil, nextAvailableAt). `canBook`: a customer can book on `date` right now
 * (today needs availableNow; later days an open, bookable day), with a free slot left. `days` keeps the older shape:
 * every bookable day (or just `date` when given) with its free start times ("HH:MM").
 */
export async function slots(businessId, { date, day, minutes, services, professional: named } = {}) {
  const business = await Provider.findOne({ _id: businessId, status: 'approved' }).lean();
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  // The booking's length: the sent services' sum, else `minutes`, else one slot. Longer bookings hide the slots they
  // would not fit in (slots.forDuration).
  const hold = services?.length
    ? bookedServices(business, services).minutes
    : holdMinutesOf(minutes ? [{ durationMinutes: minutes }] : []);
  // One professional's line, or the union across the professionals taking bookings (professionals.dayTimelines).
  const professional = professionalFor(business, named);
  const pick = (timelines) =>
    professional ? timelineOf(timelines, professional).availability : timelines.availability;
  const today = todayOf(business);
  const chosen = date ?? day ?? today;
  const list = date || day ? [chosen] : bookableDays(business);
  const all = (await Promise.all(list.map((d) => dayTimelines(business, d, { minutes: hold })))).map(pick);
  const availability = all[list.indexOf(chosen)] ?? pick(await dayTimelines(business, chosen, { minutes: hold }));
  const now = availabilityNow(business);
  const canBook =
    business.isAcceptingTokens !== false &&
    availability.isBookable &&
    !availability.isClosed &&
    availability.remainingToday > 0 &&
    (chosen !== today || now.availableNow);
  return {
    ...availability,
    ...now,
    holdMinutes: hold,
    professional: professional ? publicProfessional(professional) : null,
    canBook,
    days: list.map((d, i) => ({
      day: d,
      isOpen: isOpenDayFor(business, d),
      slots: offeredSlots(all[i]).map((slot) => slot.start),
    })),
  };
}

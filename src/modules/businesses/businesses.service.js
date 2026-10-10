import { Provider, ProviderType, Specialty, Staff, User } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { nextPublicId } from '../../common/counters.js';
import { notifyReviewers } from '../notifications/notifications.service.js';
import { escapeRegex } from '../../common/regex.js';
import { searchPublic, detail as publicDetail, withLiveState } from '../providers/providers.service.js';
import { queueStats } from '../queue/queue.service.js';
import { availabilityNow, bookableDays, isOpenDayFor } from './hours.js';
import { availabilityFor, offeredSlots } from './slots.js';
import { todayOf } from '../queue/queue.logic.js';
import { originOf } from '../queue/queue.shared.js';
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
  return searchPublic({ filter, near, origin: originOf(user, near), radiusKm, page, limit, openNow });
}
export async function detail(businessId, near) {
  const business = await publicDetail(businessId, near);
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
 * (free | taken | past, see slots.js), the next 5 free ones, and the business's effective availability
 * (isAvailable, availableNow, availableUntil, nextAvailableAt). `canBook`: a customer can book on `date` right now
 * (today needs availableNow; later days an open, bookable day), with a free slot left. `days` keeps the older shape:
 * every bookable day (or just `date` when given) with its free start times ("HH:MM").
 */
export async function slots(businessId, { date, day } = {}) {
  const business = await Provider.findOne({ _id: businessId, status: 'approved' }).lean();
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  const today = todayOf(business);
  const chosen = date ?? day ?? today;
  const list = date || day ? [chosen] : bookableDays(business);
  const all = await Promise.all(list.map((d) => availabilityFor(business, d)));
  const availability = all[list.indexOf(chosen)] ?? (await availabilityFor(business, chosen));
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
    canBook,
    days: list.map((d, i) => ({
      day: d,
      isOpen: isOpenDayFor(business, d),
      slots: offeredSlots(all[i]).map((slot) => slot.start),
    })),
  };
}

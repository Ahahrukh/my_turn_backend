import { Provider, ProviderType, Specialty, Staff, User } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { nextPublicId } from '../../common/counters.js';
import { notifyReviewers } from '../notifications/notifications.service.js';
import { escapeRegex, searchPublic, detail as publicDetail, withLiveState } from '../providers/providers.service.js';
import { queueStats } from '../queue/queue.service.js';
import { bookableDays, isOpenDayFor } from './hours.js';
import { availabilityFor, offeredSlots } from './slots.js';
import { todayOf } from '../queue/queue.logic.js';
// Owner view: every stored field except private credentials, plus the same live fields as the public view.
const ownerSelect = '+reviewReason -queueVersion -scheduleVersion -__v';
const ownerView = async business => (await withLiveState([business.toObject ? business.toObject() : business]))[0];
/** Gives a business its public code ("BUS100001") if it has none yet. Codes never change. */
export async function ensureBusinessCode(business) {
  if (business.businessCode) return business.businessCode;
  const code = await nextPublicId('business', 'BUS');
  const updated = await Provider.findOneAndUpdate({ _id: business._id, businessCode: { $exists: false } }, { $set: { businessCode: code } }, { returnDocument: 'after' });
  return updated?.businessCode ?? (await Provider.findById(business._id)).businessCode;
}
async function validateCatalog(type, specialties) {
  ensure(await ProviderType.exists({ key: type, active: true }), 422, 'INVALID_TYPE', 'Unknown business type');
  if (specialties?.length) ensure(await Specialty.countDocuments({ key: { $in: specialties }, providerType: type, active: true }) === specialties.length, 422, 'INVALID_SPECIALTY', 'Choose valid, unique specialties for this business type');
}
export async function create(user, input) {
  await validateCatalog(input.type, input.specialties);
  const existing = await Provider.findOne({ owner: user._id }).select('_id').lean();
  if (existing) throw new ApiError(409, 'BUSINESS_EXISTS', 'You already have a business profile', { businessId: String(existing._id) });
  const live = env.BUSINESS_AUTO_APPROVE;
  const businessCode = await nextPublicId('business', 'BUS');
  return transaction(async session => {
    const [business] = await Provider.create([{ ...input, ownerName: input.ownerName ?? user.name, owner: user._id, businessCode, status: live ? 'approved' : 'pending', ...(live ? { reviewedAt: new Date() } : {}) }], { session });
    if (live) await User.updateOne({ _id: user._id }, { $addToSet: { roles: input.type === 'doctor' ? 'doctor' : 'provider' } }, { session });
    else await notifyReviewers(business, session);
    return ownerView(await Provider.findById(business._id).select(ownerSelect).session(session).lean());
  });
}
export async function mine(user) {
  const owned = await Provider.find({ owner: user._id }).select(ownerSelect).lean();
  for (const business of owned) business.businessCode = await ensureBusinessCode(business);
  const memberships = await Staff.find({ user: user._id }).lean();
  const staffBusinesses = memberships.length ? await Provider.find({ _id: { $in: memberships.map(m => m.provider) }, status: 'approved' }).select('_id name type businessCode').lean() : [];
  const byId = new Map(staffBusinesses.map(b => [String(b._id), b]));
  return { owned: await withLiveState(owned), staffMemberships: memberships.filter(m => byId.has(String(m.provider))).map(m => ({ business: byId.get(String(m.provider)), permissions: m.permissions })) };
}
export async function update(user, businessId, input) {
  const business = await Provider.findById(businessId).select('owner type');
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  ensure(String(business.owner) === String(user._id), 403, 'OWNER_REQUIRED', 'Only the business owner can edit it');
  if (input.type || input.specialties) await validateCatalog(input.type ?? business.type, input.specialties);
  return ownerView(await Provider.findByIdAndUpdate(businessId, { $set: input }, { returnDocument: 'after', runValidators: true }).select(ownerSelect).lean());
}
export async function search({ type, q, longitude, latitude, radiusKm, openNow, page, limit }) {
  const types = await ProviderType.find({ active: true }).select('key label').lean();
  const activeKeys = types.map(t => t.key);
  const filter = { status: 'approved', type: type ? (activeKeys.includes(type) ? type : '__none__') : { $in: activeKeys } };
  if (q) {
    // Case-insensitive substring of name, description, street, city or specialty; or the category label ("lab", "clinic").
    const pattern = { $regex: escapeRegex(q), $options: 'i' };
    const labelled = types.filter(t => t.label.toLowerCase().includes(q.toLowerCase()) || t.key.includes(q.toLowerCase())).map(t => t.key);
    filter.$or = [{ name: pattern }, { bio: pattern }, { 'address.line1': pattern }, { 'address.city': pattern }, { specialties: pattern }, ...(labelled.length ? [{ type: { $in: labelled } }] : [])];
  }
  return searchPublic({ filter, near: { longitude, latitude }, radiusKm, page, limit, openNow });
}
export async function detail(businessId, near) {
  const business = await publicDetail(businessId, near);
  // Stats read the stored queue state (the public record already has today's currentToken resolved).
  return { ...business, queue: await queueStats(await Provider.findById(businessId).lean()) };
}
export async function byCode(code, near) {
  const upper = code.toUpperCase();
  const businessCode = upper.replace(/^MTD/, 'BUS');
  const found = await Provider.findOne({ businessCode, status: 'approved', ...(upper.startsWith('MTD') ? { type: 'doctor' } : {}) }).select('_id').lean();
  ensure(found, 404, 'NOT_FOUND', 'No business has this ID');
  return detail(found._id, near);
}
/**
 * Automatic time slots for `date` (default: today): the sessions, the last booking and the next 5 bookable slots (see
 * slots.js for the sequential-fill rule). `days` keeps the older shape for existing clients: every bookable day (or
 * just `date` when given) with the start times ("HH:MM") a booking may take right now.
 */
export async function slots(businessId, { date, day } = {}) {
  const business = await Provider.findOne({ _id: businessId, status: 'approved' }).lean();
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  const chosen = date ?? day ?? todayOf(business);
  const list = date || day ? [chosen] : bookableDays(business);
  const all = await Promise.all(list.map(d => availabilityFor(business, d)));
  const availability = all[list.indexOf(chosen)] ?? await availabilityFor(business, chosen);
  return { ...availability, days: list.map((d, i) => ({ day: d, isOpen: isOpenDayFor(business, d), slots: offeredSlots(all[i]).map(slot => slot.start) })) };
}

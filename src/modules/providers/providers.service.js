import { Provider, ProviderType, Specialty, Staff, User, Slot, Notification } from '../../models/index.js';
import { notifyReviewers } from '../notifications/notifications.service.js';
import { ensure } from '../../common/errors.js';
import { transaction } from '../../config/database.js';
import mongoose from 'mongoose';
// The only provider shape patients see. Never add select:false fields (certificates, registration, review notes) here.
export const publicFields = '_id owner type name address location clinicPhotoUrls specialties bio experienceYears consultationFeePaise timezone';
const publicProjection = Object.fromEntries(publicFields.split(' ').map(key => [key, 1]));
const geoNear = ({ longitude, latitude }, query, maxDistance) => ({ $geoNear: { near: { type: 'Point', coordinates: [longitude, latitude] }, distanceField: 'distanceMeters', spherical: true, query, ...(maxDistance ? { maxDistance } : {}) } });
const hasPoint = near => near?.longitude !== undefined && near?.latitude !== undefined;
// Final stages of every public provider pipeline: public fields only, plus derived
//   nextSlotAt: earliest future `available` slot (one indexed lookup per provider, limit 1) or null;
//   typeLabel:  the ProviderType label (falls back to the type key if the type document is missing).
// `distanceMeters` is kept when an earlier $geoNear produced it.
const publicStages = () => [
  { $lookup: { from: Slot.collection.name, localField: '_id', foreignField: 'provider', as: 'nextSlot', pipeline: [{ $match: { status: 'available', startAt: { $gt: new Date() } } }, { $sort: { startAt: 1 } }, { $limit: 1 }, { $project: { _id: 0, startAt: 1 } }] } },
  { $lookup: { from: ProviderType.collection.name, localField: 'type', foreignField: 'key', as: 'providerType', pipeline: [{ $limit: 1 }, { $project: { _id: 0, label: 1 } }] } },
  { $project: { ...publicProjection, distanceMeters: 1, nextSlotAt: { $ifNull: [{ $first: '$nextSlot.startAt' }, null] }, typeLabel: { $ifNull: [{ $first: '$providerType.label' }, '$type'] } } },
];
export const activeTypeKeys = async () => (await ProviderType.find({ active: true }).select('key').lean()).map(type => type.key);
// Public providers matching an exact filter; with `near` ({longitude, latitude}) each one also gets `distanceMeters`.
// Aggregation does not cast, so `_id` values are converted to ObjectIds here.
async function findPublic(filter, near) {
  const ids = [].concat(filter._id?.$in ?? filter._id).map(value => new mongoose.Types.ObjectId(String(value)));
  const query = { ...filter, _id: { $in: ids } };
  return Provider.aggregate([hasPoint(near) ? geoNear(near, query) : { $match: query }, ...publicStages()]);
}
// Adds `providerDetails` (public provider fields, or null if the provider no longer exists) to appointment-like records.
// Provider status is not filtered: a patient keeps seeing where their booked clinic is even if it is later suspended.
export async function withPublicProviders(items, near) {
  const providers = items.length ? await findPublic({ _id: { $in: [...new Set(items.map(item => String(item.provider)))] } }, near) : [];
  const byId = new Map(providers.map(provider => [String(provider._id), provider]));
  return items.map(item => ({ ...item, providerDetails: byId.get(String(item.provider)) ?? null }));
}
export async function requireProviderAccess(user, providerId, permission, session) {
  const provider = await Provider.findOne({ _id: providerId, status: 'approved' }).session(session || null);
  ensure(provider, 404, 'PROVIDER_UNAVAILABLE', 'Approved provider not found');
  if (String(provider.owner) !== String(user._id)) {
    const staff = await Staff.findOne({ provider: providerId, user: user._id, permissions: permission }).session(session || null);
    ensure(staff, 403, 'FORBIDDEN', 'You do not have access to this provider');
  }
  return provider;
}
export async function apply(user, input) {
  ensure(await ProviderType.exists({ key: input.type, active: true }), 422, 'INVALID_TYPE', 'Unknown provider type');
  const count = await Specialty.countDocuments({ key: { $in: input.specialties }, providerType: input.type, active: true });
  ensure(count === input.specialties.length, 422, 'INVALID_SPECIALTY', 'Choose valid, unique specialties for this provider type');
  return transaction(async session => {
    const [provider] = await Provider.create([{ ...input, owner: user._id }], { session });
    await notifyReviewers(provider, session);
    return provider;
  });
}
export async function search(query) {
  const { longitude, latitude, radiusKm, page, limit, specialty, type, name } = query;
  // No `type` means every active provider type (the mixed "Nearby You" list).
  const filter = { status: 'approved', type: type ?? { $in: await activeTypeKeys() }, ...(specialty ? { specialties: specialty } : {}), ...(name ? { name: { $regex: name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } } : {}) };
  const result = await Provider.aggregate([
    geoNear({ longitude, latitude }, filter, radiusKm * 1000),
    { $sort: { distanceMeters: 1, _id: 1 } },
    { $facet: { items: [{ $skip: (page - 1) * limit }, { $limit: limit }, ...publicStages()], count: [{ $count: 'total' }] } },
  ]);
  return { items: result[0].items, total: result[0].count[0]?.total || 0, page, limit };
}
export async function detail(providerId, near) {
  const [provider] = await findPublic({ _id: providerId, status: 'approved' }, near);
  ensure(provider, 404, 'NOT_FOUND', 'Provider not found'); return provider;
}
export async function listSlots(providerId, { from, to }) {
  await detail(providerId);
  return Slot.find({ provider: providerId, status: 'available', startAt: { $gte: new Date(Math.max(from.getTime(), Date.now())), $lt: to } }).sort({ startAt: 1 }).limit(1000).lean();
}
export async function createSlots(user, providerId, { slots }) {
  return transaction(async session => {
    await requireProviderAccess(user, providerId, 'slots.manage', session);
    // Serialize schedule edits to prevent overlaps, including requests with different start times.
    await Provider.updateOne({ _id: providerId, status: 'approved' }, { $inc: { scheduleVersion: 1 } }, { session });
    const ordered = [...slots].sort((a, b) => a.startAt - b.startAt);
    for (let i = 0; i < ordered.length; i++) {
      const slot = ordered[i];
      ensure(slot.startAt > new Date() && slot.endAt > slot.startAt && slot.endAt - slot.startAt <= 8 * 3600000, 422, 'INVALID_SLOT', 'Slots must be in the future and at most eight hours long');
      ensure(i === 0 || ordered[i - 1].endAt <= slot.startAt, 409, 'OVERLAPPING_SLOT', 'Submitted slots overlap');
      ensure(!await Slot.exists({ provider: providerId, status: { $ne: 'cancelled' }, startAt: { $lt: slot.endAt }, endAt: { $gt: slot.startAt } }).session(session), 409, 'OVERLAPPING_SLOT', 'Slot overlaps an existing slot');
    }
    return Slot.create(ordered.map(slot => ({ ...slot, provider: providerId })), { session });
  });
}
export async function setStaff(user, providerId, { userId, permissions }) {
  return transaction(async session => {
    const provider = await requireProviderAccess(user, providerId, 'staff.manage', session);
    ensure(String(provider.owner) === String(user._id), 403, 'OWNER_REQUIRED', 'Only the provider owner can assign receptionists');
    ensure(await User.exists({ _id: userId, active: true }).session(session), 404, 'NOT_FOUND', 'User not found');
    const staff = await Staff.findOneAndUpdate({ provider: providerId, user: userId }, { $set: { permissions } }, { returnDocument: 'after', upsert: true, session });
    await Notification.create([{ user: userId, type: 'staff_assigned', title: 'Clinic access updated', message: `Your access to ${provider.name} has been updated.`, resourceId: providerId }], { session });
    return staff;
  });
}

export async function editSlot(user, providerId, slotId, input) {
  return transaction(async session => {
    await requireProviderAccess(user, providerId, 'slots.manage', session);
    await Provider.updateOne({ _id: providerId }, { $inc: { scheduleVersion: 1 } }, { session });
    const slot = await Slot.findOne({ _id: slotId, provider: providerId }).session(session);
    ensure(slot, 404, 'NOT_FOUND', 'Slot not found');
    ensure(slot.status === 'available' && slot.startAt > new Date(), 409, 'INVALID_STATE', 'Only future unbooked slots can be edited');
    ensure(input.startAt > new Date() && input.endAt > input.startAt && input.endAt - input.startAt <= 8 * 3600000, 422, 'INVALID_SLOT', 'Slots must be in the future and at most eight hours long');
    ensure(!await Slot.exists({ _id: { $ne: slot._id }, provider: providerId, status: { $ne: 'cancelled' }, startAt: { $lt: input.endAt }, endAt: { $gt: input.startAt } }).session(session), 409, 'OVERLAPPING_SLOT', 'Slot overlaps an existing slot');
    slot.startAt = input.startAt; slot.endAt = input.endAt;
    await slot.save({ session }); return slot;
  });
}

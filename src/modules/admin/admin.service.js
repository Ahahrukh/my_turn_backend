import {
  User,
  Provider,
  Permission,
  Role,
  AuditLog,
  Notification,
  Appointment,
  PaymentOrder,
  Subscription,
  ProviderType,
  Plan,
} from '../../models/index.js';
import { isStaffRole } from '../../common/roles.js';
import { ApiError, ensure } from '../../common/errors.js';
import { transaction } from '../../config/database.js';
import { pageOf } from '../../common/http.js';
import { documentViews, onboardingState, requiredDocumentsByType } from '../businesses/onboarding.service.js';
export async function audit(actor, action, resourceId, session, metadata) {
  await AuditLog.create([{ actor: actor._id, action, resourceId: String(resourceId), metadata }], { session });
}
// What the owner is told after a review (type `provider_review`, resourceId = the business id).
const REVIEW_NOTICES = {
  approved: (b, reason) => ({
    title: 'Your business is approved',
    message: `${b.name || 'Your business'} is now live. Customers can find you and book tokens.${reason ? ` ${reason}` : ''}`,
  }),
  rejected: (b, reason) => ({
    title: 'Your business needs changes',
    message: `We could not approve ${b.name || 'your business'}: ${reason} Please fix it and submit again.`,
  }),
  suspended: (b, reason) => ({
    title: 'Your business is suspended',
    message: `${b.name || 'Your business'} is hidden from customers: ${reason}`,
  }),
};
export async function reviewProvider(actor, providerId, input) {
  return transaction(async (session) => {
    const provider = await Provider.findById(providerId).session(session);
    ensure(provider, 404, 'NOT_FOUND', 'Provider not found');
    // A draft has not been submitted yet, so there is nothing to review.
    const allowed = {
      draft: [],
      pending: ['approved', 'rejected'],
      rejected: ['approved'],
      approved: ['suspended'],
      suspended: ['approved', 'rejected'],
    };
    ensure(allowed[provider.status].includes(input.status), 409, 'INVALID_STATE', 'Invalid approval transition');
    provider.status = input.status;
    provider.reviewReason = input.reason;
    provider.reviewedBy = actor._id;
    provider.reviewedAt = new Date();
    provider.scheduleVersion += 1;
    await provider.save({ session });
    if (input.status === 'approved')
      await User.updateOne(
        { _id: provider.owner },
        { $addToSet: { roles: provider.type === 'doctor' ? 'doctor' : 'provider' } },
        { session },
      );
    await Notification.create(
      [
        {
          user: provider.owner,
          type: 'provider_review',
          resourceId: String(provider._id),
          ...REVIEW_NOTICES[input.status](provider, input.reason),
        },
      ],
      { session },
    );
    await audit(actor, `provider.${input.status}`, provider._id, session, { reason: input.reason });
    return provider;
  });
}
export async function setRoles(actor, userId, { roles, addAdmin = false }) {
  ensure(String(actor._id) !== userId, 409, 'SELF_CHANGE_FORBIDDEN', 'Use another administrator to change your roles');
  if (!addAdmin)
    ensure(
      (await Role.countDocuments({ key: { $in: roles } })) === roles.length,
      422,
      'INVALID_ROLE',
      'Roles must exist and be unique',
    );
  return transaction(async (session) => {
    // Serialize role changes, then re-read the actor to prevent concurrent mutual demotion.
    await Role.updateOne({ key: 'admin' }, { $inc: { adminVersion: 1 } }, { session });
    const currentActor = await User.findOne({ _id: actor._id, active: true }).session(session);
    const actorRoles = currentActor ? await Role.find({ key: { $in: currentActor.roles } }).session(session) : [];
    ensure(
      actorRoles.some((role) => role.permissions.includes('roles.manage')),
      403,
      'FORBIDDEN',
      'Current role management permission required',
    );
    const target = await User.findById(userId).session(session);
    ensure(target, 404, 'NOT_FOUND', 'User not found');
    const nextRoles = addAdmin ? [...new Set([...target.roles, 'admin'])] : roles;
    if (nextRoles.includes('admin') || target.roles.includes('admin')) {
      ensure(
        currentActor.roles.includes('admin'),
        403,
        'ADMIN_REQUIRED',
        'Only an administrator can manage administrator accounts',
      );
      ensure(target.active, 409, 'INACTIVE_USER', 'Administrator accounts must be active');
      if (!nextRoles.includes('admin'))
        ensure(
          (await User.countDocuments({ roles: 'admin', active: true }).session(session)) > 1,
          409,
          'LAST_ADMIN',
          'At least one active administrator must remain',
        );
    }
    const user = await User.findByIdAndUpdate(
      userId,
      { $set: { roles: nextRoles }, $inc: { sessionVersion: 1 } },
      { returnDocument: 'after', session },
    ).select('-sessionVersion -billingVersion');
    await Notification.create(
      [
        {
          user: userId,
          type: 'roles_updated',
          title: 'Account access updated',
          message: 'An administrator updated your account roles. Sign in again to use your new access.',
        },
      ],
      { session },
    );
    await audit(actor, 'user.roles_updated', userId, session, { roles: nextRoles });
    return user;
  });
}
export const admins = (query) => pageOf(User, { roles: 'admin' }, query, 'name email roles active createdAt');
export async function addAdmin(actor, { userId }) {
  return setRoles(actor, userId, { addAdmin: true });
}
export async function setRolePermissions(actor, key, { permissions }) {
  ensure(key !== 'admin', 403, 'SYSTEM_ROLE', 'The bootstrap admin role is protected');
  ensure(
    isStaffRole(key) || !permissions.length,
    422,
    'ROLE_NOT_ASSIGNABLE',
    'Customer and business roles (user, doctor, provider) cannot have admin permissions. Create a staff role instead.',
  );
  ensure(
    (await Permission.countDocuments({ key: { $in: permissions } })) === permissions.length,
    422,
    'INVALID_PERMISSION',
    'Permissions must exist and be unique',
  );
  return transaction(async (session) => {
    const role = await Role.findOneAndUpdate(
      { key },
      { $set: { permissions }, $setOnInsert: { system: false } },
      { upsert: true, returnDocument: 'after', session },
    );
    await audit(actor, 'role.permissions_updated', role._id, session, { key, permissions });
    return role;
  });
}
export async function saveResource(actor, model, action, input, resourceId) {
  return transaction(async (session) => {
    if (model.modelName === 'Specialty')
      ensure(
        await ProviderType.exists({ key: input.providerType }).session(session),
        422,
        'INVALID_TYPE',
        'Provider type must exist',
      );
    if (model.modelName === 'Coupon') {
      ensure(
        (await User.countDocuments({ _id: { $in: input.assignedUsers } }).session(session)) ===
          input.assignedUsers.length,
        422,
        'INVALID_USERS',
        'Assigned users must exist and be unique',
      );
      ensure(
        (await Plan.countDocuments({ key: { $in: input.planKeys } }).session(session)) === input.planKeys.length,
        422,
        'INVALID_PLANS',
        'Plans must exist and be unique',
      );
    }
    let record;
    if (resourceId)
      record = await model.findByIdAndUpdate(
        resourceId,
        { $set: input },
        { returnDocument: 'after', runValidators: true, session },
      );
    else [record] = await model.create([input], { session });
    ensure(record, 404, 'NOT_FOUND', 'Resource not found');
    if (model.modelName === 'Coupon' && record.active && record.assignedUsers.length) {
      await Notification.create(
        record.assignedUsers.map((user) => ({
          user,
          // `offer` is the queue's turn offer (resourceId = a token id), so coupons use their own type.
          type: 'coupon',
          title: 'An offer for you',
          message: `Use coupon ${record.code} on an eligible membership before ${record.endsAt.toISOString()}.`,
          resourceId: String(record._id),
        })),
        { session },
      );
    }
    await audit(actor, action, record._id, session);
    return record;
  });
}
export const users = (query) => pageOf(User, {}, query, '-sessionVersion -billingVersion');
/** A page of one generic admin resource (admin.routes `resources`, audit logs), newest first. */
export const listResource = (model, query) => pageOf(model, {}, query);
/** GET /admin/roles: like listResource, plus `assignable` (false for customer/business roles, which never get admin permissions). */
export async function listRoles(query) {
  const page = await pageOf(Role, {}, query);
  return {
    ...page,
    items: page.items.map((role) => ({ ...role, assignable: isStaffRole(role.key) && role.key !== 'admin' })),
  };
}
/** Stable keys (`key`, or `code` for coupons) are immutable, so references and historical orders keep their meaning. */
export async function ensureStableKey(model, stableKey, resourceId, input) {
  const existing = await model.findById(resourceId).lean();
  if (existing && existing[stableKey] !== input[stableKey])
    throw new ApiError(422, 'IMMUTABLE_KEY', 'Resource key cannot be changed');
}
// Review list and detail: private fields, the owner's account, onboarding progress and the documents with 5-minute
// view URLs (onboarding.service.documentViews).
const reviewSelect = '+certificateUrls +registrationNumber +reviewReason +documents';
async function forReview(items, ctx) {
  const [docs, owners] = await Promise.all([
    requiredDocumentsByType(items.map((b) => b.type)),
    User.find({ _id: { $in: items.map((b) => b.owner) } })
      .select('name mobile email myTurnId accountIntent')
      .lean(),
  ]);
  const byId = new Map(owners.map((u) => [String(u._id), u]));
  return Promise.all(
    items.map(async ({ documents, ...business }) => ({
      ...business,
      ownerAccount: byId.get(String(business.owner)) ?? null,
      onboarding: onboardingState({ ...business, documents }, docs.get(business.type) ?? []),
      documents: await documentViews({ ...business, documents }, ctx, docs.get(business.type) ?? []),
    })),
  );
}
export async function providers(query, ctx) {
  const page = await pageOf(
    Provider,
    { ...(query.status ? { status: query.status } : {}), ...(query.type ? { type: query.type } : {}) },
    query,
    reviewSelect,
  );
  return { ...page, items: await forReview(page.items, ctx) };
}
export async function provider(providerId, ctx) {
  const found = await Provider.findById(providerId).select(reviewSelect).lean();
  ensure(found, 404, 'NOT_FOUND', 'Provider not found');
  return (await forReview([found], ctx))[0];
}
export async function reports({ from, to }) {
  const range = { $gte: from, $lt: to };
  const [usersCreated, providersByStatus, appointmentsByStatus, payments, subscriptionsCreated] = await Promise.all([
    User.countDocuments({ createdAt: range }),
    Provider.aggregate([{ $match: { createdAt: range } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Appointment.aggregate([{ $match: { startAt: range } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    PaymentOrder.aggregate([
      { $match: { status: 'paid', updatedAt: range } },
      { $group: { _id: '$currency', count: { $sum: 1 }, grossAmountPaise: { $sum: '$amountPaise' } } },
    ]),
    Subscription.countDocuments({ createdAt: range }),
  ]);
  return {
    from,
    to,
    usersCreated,
    providersByStatus,
    appointmentsByStatus,
    capturedPayments: payments,
    subscriptionsCreated,
  };
}

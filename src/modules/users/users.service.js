import { Provider, User } from '../../models/index.js';
import { env } from '../../config/env.js';
import { safeUser } from '../auth/auth.service.js';
import { activePlans, activeSubscription } from '../billing/billing.service.js';
import { ApiError, ensure } from '../../common/errors.js';
import { professionalFor } from '../businesses/professionals.js';
/** Ready to book: a name, a contact (mobile or email), age and sex. Address and location are optional. */
const isProfileComplete = (user) => Boolean(user.name && (user.mobile || user.email) && user.age && user.sex);
const EMAIL_TAKEN = (error) => {
  if (error.code === 11000 && /email/.test(error.message ?? ''))
    throw new ApiError(409, 'EMAIL_TAKEN', 'This email is already used by another account.');
  throw error;
};
/** GET /users/me: the account without secrets, plus the admin permissions its roles grant. */
export const me = (user, permissions) => ({ ...safeUser(user), permissions: [...permissions] });
export async function updateProfile(user, input) {
  return safeUser(
    await User.findByIdAndUpdate(
      user._id,
      { $set: { ...input, profileCompleted: true } },
      { returnDocument: 'after', runValidators: true },
    ),
  );
}
// Partial edit for the Profile screen. Once name, contact, age and sex are all set the profile counts as complete
// (it is never marked incomplete again here).
export async function updateMe(user, { preferences, ...input }) {
  const set = {
    ...input,
    ...(preferences
      ? Object.fromEntries(Object.entries(preferences).map(([key, value]) => [`preferences.${key}`, value]))
      : {}),
  };
  const updated = await User.findByIdAndUpdate(
    user._id,
    { $set: set },
    { returnDocument: 'after', runValidators: true },
  ).catch(EMAIL_TAKEN);
  if (!updated.profileCompleted && isProfileComplete(updated)) {
    updated.profileCompleted = true;
    await User.updateOne({ _id: updated._id }, { $set: { profileCompleted: true } });
  }
  return safeUser(updated);
}
/** PUT /users/me/favourites/professionals: stars a doctor / barber of an approved business (422 INVALID_PROFESSIONAL). */
export async function addFavourite(user, { businessId, professionalId }) {
  const business = await Provider.findOne({ _id: businessId, status: 'approved' }).select('professionals').lean();
  ensure(business, 404, 'BUSINESS_UNAVAILABLE', 'This business is not taking tokens');
  professionalFor(business, professionalId);
  return safeUser(
    await User.findByIdAndUpdate(
      user._id,
      { $addToSet: { favouriteProfessionals: { business: businessId, professional: professionalId } } },
      { returnDocument: 'after' },
    ),
  );
}
/** DELETE /users/me/favourites/professionals/:businessId/:professionalId (no error when it was not a favourite). */
export async function removeFavourite(user, businessId, professionalId) {
  return safeUser(
    await User.findByIdAndUpdate(
      user._id,
      { $pull: { favouriteProfessionals: { business: businessId, professional: professionalId } } },
      { returnDocument: 'after' },
    ),
  );
}
// `requireSubscription` mirrors REQUIRE_SUBSCRIPTION. Queue tokens need only sign-in (plus a membership when it is on);
// slot appointments also need a completed profile.
export async function bookingEligibility(user) {
  const subscription = await activeSubscription(user);
  const member = !env.REQUIRE_SUBSCRIPTION || Boolean(subscription);
  return {
    requireSubscription: env.REQUIRE_SUBSCRIPTION,
    profileCompleted: user.profileCompleted,
    canBook: user.profileCompleted && member,
    canBookTokens: member,
    subscription,
    prompt: !user.profileCompleted
      ? 'Complete your profile to continue.'
      : !member
        ? 'Choose a membership to book appointments.'
        : null,
    plans: member ? [] : await activePlans(),
  };
}

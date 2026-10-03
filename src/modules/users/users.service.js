import { User, Subscription, Plan } from '../../models/index.js';
import { safeUser } from '../auth/auth.service.js';
export async function updateProfile(user, input) {
  return safeUser(await User.findByIdAndUpdate(user._id, { $set: { ...input, profileCompleted: true } }, { returnDocument: 'after', runValidators: true }));
}
export async function bookingEligibility(user) {
  const now = new Date();
  const subscription = await Subscription.findOne({ user: user._id, status: 'active', startAt: { $lte: now }, endAt: { $gt: now } }).lean();
  return { profileCompleted: user.profileCompleted, canBook: user.profileCompleted && Boolean(subscription), subscription,
    prompt: !user.profileCompleted ? 'Complete your profile to continue.' : !subscription ? 'Choose a membership to book appointments.' : null,
    plans: subscription ? [] : await Plan.find({ active: true }).sort({ amountPaise: 1 }).lean() };
}

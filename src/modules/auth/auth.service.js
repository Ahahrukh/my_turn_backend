import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomBytes, createHash } from 'node:crypto';
import { User, RefreshSession, Notification, Device } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ensure } from '../../common/errors.js';
import { nextPublicId } from '../../common/counters.js';
const hash = token => createHash('sha256').update(token).digest('hex');
export const safeUser = user => {
  const { passwordHash, sessionVersion, billingVersion, __v, ...safe } = user.toObject ? user.toObject() : user;
  return safe;
};
// Fields every new account gets, whichever way it signs up: a referral code and the public My Turn ID ("MT100001").
// Call before the sign-up transaction (see common/counters.js).
export const newUserFields = async () => ({ referralCode: randomBytes(6).toString('hex').toUpperCase(), myTurnId: await nextPublicId('user', 'MT') });
// Session shape shared by email login, refresh and mobile OTP verify.
export async function createSession(user, session) {
  const refreshToken = randomBytes(48).toString('hex');
  await RefreshSession.create([{ user: user._id, tokenHash: hash(refreshToken), expiresAt: new Date(Date.now() + 30 * 86400000) }], { session });
  return { user: safeUser(user), accessToken: jwt.sign({ version: user.sessionVersion }, env.JWT_SECRET, { subject: String(user._id), algorithm: 'HS256', expiresIn: `${env.JWT_ACCESS_MINUTES}m`, issuer: 'my-turn', audience: 'my-turn-api' }), refreshToken, expiresIn: env.JWT_ACCESS_MINUTES * 60 };
}
export async function register(input) {
  const passwordHash = await bcrypt.hash(input.password, 12);
  const fields = await newUserFields();
  return transaction(async session => {
    const referredBy = input.referralCode ? await User.findOne({ referralCode: input.referralCode, active: true }).session(session) : null;
    ensure(!input.referralCode || referredBy, 422, 'INVALID_REFERRAL', 'Referral code was not found');
    ensure(!await User.exists({ email: input.email }).session(session), 409, 'CONFLICT', 'Resource already exists or has been claimed');
    const [user] = await User.create([{ ...fields, email: input.email, passwordHash, name: input.name, referredBy: referredBy?._id }], { session });
    await Notification.create([{ user: user._id, type: 'welcome', title: 'Complete your profile', message: env.REQUIRE_SUBSCRIPTION ? 'Complete your profile, then choose a membership to book appointments.' : 'Complete your profile, then find a business and book your token.' }], { session });
    return createSession(user, session);
  });
}
// A fixed valid hash keeps unknown-email checks comparable to normal password checks.
const dummyHash = bcrypt.hashSync('not-a-user-password', 12);
export async function login({ email, password }) {
  const user = await User.findOne({ email }).select('+passwordHash');
  const valid = await bcrypt.compare(password, user?.passwordHash || dummyHash);
  ensure(user?.active && valid, 401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
  return createSession(user);
}
export async function refresh({ refreshToken }) {
  return transaction(async session => {
    const previous = await RefreshSession.findOneAndDelete({ tokenHash: hash(refreshToken), expiresAt: { $gt: new Date() } }, { session });
    ensure(previous, 401, 'INVALID_REFRESH_TOKEN', 'Refresh token is expired or already used');
    const user = await User.findOne({ _id: previous.user, active: true }).session(session);
    ensure(user, 401, 'INVALID_REFRESH_TOKEN', 'Account is inactive');
    return createSession(user, session);
  });
}
export async function logout(user) {
  await transaction(async session => {
    await User.updateOne({ _id: user._id }, { $inc: { sessionVersion: 1 } }, { session });
    await RefreshSession.deleteMany({ user: user._id }, { session });
    await Device.deleteMany({ user: user._id }, { session });
  });
  return { loggedOut: true };
}

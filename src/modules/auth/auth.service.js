import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomBytes, createHash } from 'node:crypto';
import { User, RefreshSession, Notification, Device } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { nextPublicId } from '../../common/counters.js';
const hash = (token) => createHash('sha256').update(token).digest('hex');
export const safeUser = (user) => {
  const { passwordHash, sessionVersion, billingVersion, __v, ...safe } = user.toObject ? user.toObject() : user;
  return safe;
};
// Fields every new account gets, whichever way it signs up: a referral code and the public My Turn ID ("MT100001").
// Call before the sign-up transaction (see common/counters.js).
/** bcrypt hash used for every password the API stores (email register, mobile sign-up, password reset). */
export const hashPassword = (password) => bcrypt.hash(password, 12);
export const newUserFields = async () => ({
  referralCode: randomBytes(6).toString('hex').toUpperCase(),
  myTurnId: await nextPublicId('user', 'MT'),
});
// Session shape shared by email/mobile login, refresh, mobile OTP verify and password reset.
export async function createSession(user, session) {
  const refreshToken = randomBytes(48).toString('hex');
  await RefreshSession.create(
    [{ user: user._id, tokenHash: hash(refreshToken), expiresAt: new Date(Date.now() + 30 * 86400000) }],
    { session },
  );
  return {
    user: safeUser(user),
    accessToken: jwt.sign({ version: user.sessionVersion }, env.JWT_SECRET, {
      subject: String(user._id),
      algorithm: 'HS256',
      expiresIn: `${env.JWT_ACCESS_MINUTES}m`,
      issuer: 'my-turn',
      audience: 'my-turn-api',
    }),
    refreshToken,
    expiresIn: env.JWT_ACCESS_MINUTES * 60,
  };
}
/** Admin accounts are signed in on one device at a time: a new sign-in ends every other session first. */
export const isAdmin = (user) => Array.isArray(user?.roles) && user.roles.includes('admin');
/** Sign-in for login, OTP verify and reset: admins lose their other sessions (SESSION_REPLACED there) first. */
export async function signIn(user, session) {
  return createSession(isAdmin(user) ? await endSessions(user._id, session) : user, session);
}
export async function register(input) {
  const passwordHash = await hashPassword(input.password);
  const fields = await newUserFields();
  return transaction(async (session) => {
    const referredBy = input.referralCode
      ? await User.findOne({ referralCode: input.referralCode, active: true }).session(session)
      : null;
    ensure(!input.referralCode || referredBy, 422, 'INVALID_REFERRAL', 'Referral code was not found');
    ensure(
      !(await User.exists({ email: input.email }).session(session)),
      409,
      'CONFLICT',
      'Resource already exists or has been claimed',
    );
    const [user] = await User.create(
      [{ ...fields, email: input.email, passwordHash, name: input.name, referredBy: referredBy?._id }],
      { session },
    );
    await Notification.create(
      [
        {
          user: user._id,
          type: 'welcome',
          title: 'Complete your profile',
          message: env.REQUIRE_SUBSCRIPTION
            ? 'Complete your profile, then choose a membership to book appointments.'
            : 'Complete your profile, then find a business and book your token.',
        },
      ],
      { session },
    );
    return createSession(user, session);
  });
}
// A fixed valid hash keeps unknown-email checks comparable to normal password checks.
const dummyHash = bcrypt.hashSync('not-a-user-password', 12);
// `{email, password}` (admins, older email accounts) or `{mobile, password}` (customers).
export async function login({ email, mobile, password }) {
  const user = await User.findOne(mobile ? { mobile } : { email }).select('+passwordHash');
  // A mobile account made with a code only: the client starts the reset flow to set a password.
  if (mobile && user?.active && !user.passwordHash)
    throw new ApiError(409, 'PASSWORD_NOT_SET', "Set a password to continue. We'll send a code to your mobile.");
  const valid = await bcrypt.compare(password, user?.passwordHash || dummyHash);
  ensure(
    user?.active && valid,
    401,
    'INVALID_CREDENTIALS',
    mobile ? 'Mobile number or password is incorrect.' : 'Email or password is incorrect',
  );
  return signIn(user);
}
export async function refresh({ refreshToken }) {
  return transaction(async (session) => {
    const previous = await RefreshSession.findOneAndDelete(
      { tokenHash: hash(refreshToken), expiresAt: { $gt: new Date() } },
      { session },
    );
    ensure(previous, 401, 'INVALID_REFRESH_TOKEN', 'Refresh token is expired or already used');
    const user = await User.findOne({ _id: previous.user, active: true }).session(session);
    ensure(user, 401, 'INVALID_REFRESH_TOKEN', 'Account is inactive');
    return createSession(user, session);
  });
}
/** Ends every session of the account (access tokens via sessionVersion, refresh tokens, push devices), optionally
 * applying `$set` in the same update. Runs inside the caller's transaction and returns the updated user. */
export async function endSessions(userId, session, $set) {
  const user = await User.findOneAndUpdate(
    { _id: userId },
    { $inc: { sessionVersion: 1 }, ...($set ? { $set } : {}) },
    { session, returnDocument: 'after' },
  );
  await RefreshSession.deleteMany({ user: userId }, { session });
  await Device.deleteMany({ user: userId }, { session });
  return user;
}
export async function logout(user) {
  await transaction((session) => endSessions(user._id, session));
  return { loggedOut: true };
}

import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { User, OtpChallenge, Notification } from '../../models/index.js';
import { env } from '../../config/env.js';
import { transaction } from '../../config/database.js';
import { ApiError, ensure } from '../../common/errors.js';
import { createSession, newUserFields, hashPassword, endSessions, signIn } from './auth.service.js';
const OTP_MAX_ATTEMPTS = 5;
// Per number: at most this many codes per rolling window (on top of the resend cooldown).
const OTP_SENDS_PER_WINDOW = 5;
const WINDOW_MS = 60 * 60000;
// Codes are short, so only a keyed hash is stored: a database leak alone cannot brute-force them.
const hashCode = (mobile, code) => createHmac('sha256', env.JWT_SECRET).update(`otp:${mobile}:${code}`).digest('hex');
const tooMany = () => new ApiError(429, 'OTP_TOO_MANY_ATTEMPTS', 'Too many attempts. Try again in a few minutes.');
const notFound = () =>
  new ApiError(404, 'ACCOUNT_NOT_FOUND', "We couldn't find an account with this number. Create one instead.");
// `purpose` "signup" needs a free number and "reset" an existing account (checked before anything is sent); without
// it any number gets a code (the original login-or-sign-up flow). A new request replaces the number's previous code.
export async function requestOtp({ mobile, purpose }, sms) {
  const now = new Date();
  const hasAccount = Boolean(await User.exists({ mobile }));
  if (purpose === 'signup' && hasAccount)
    throw new ApiError(409, 'MOBILE_TAKEN', 'This number already has an account. Please log in.');
  if (purpose === 'reset' && !hasAccount) throw notFound();
  const previous = await OtpChallenge.findOne({ mobile }).lean();
  const resendAt = previous?.lastSentAt ? previous.lastSentAt.getTime() + env.OTP_RESEND_SECONDS * 1000 : 0;
  if (resendAt > now.getTime())
    throw new ApiError(429, 'OTP_COOLDOWN', 'Please wait before requesting another code.', {
      retryAfterSeconds: Math.ceil((resendAt - now.getTime()) / 1000),
    });
  const windowOpen = previous?.windowStartedAt && now - previous.windowStartedAt < WINDOW_MS;
  if (windowOpen && previous.sendsInWindow >= OTP_SENDS_PER_WINDOW)
    throw new ApiError(429, 'OTP_RATE_LIMITED', 'Too many codes requested for this number. Try again later.', {
      retryAfterSeconds: Math.ceil((previous.windowStartedAt.getTime() + WINDOW_MS - now.getTime()) / 1000),
    });
  const code =
    env.NODE_ENV === 'test' && sms.generateCode ? sms.generateCode() : String(randomInt(0, 1000000)).padStart(6, '0');
  const expiresAt = new Date(now.getTime() + env.OTP_TTL_SECONDS * 1000);
  const update = {
    $set: {
      codeHash: hashCode(mobile, code),
      expiresAt,
      attempts: 0,
      lastSentAt: now,
      windowStartedAt: windowOpen ? previous.windowStartedAt : now,
      sendsInWindow: windowOpen ? previous.sendsInWindow + 1 : 1,
      purgeAt: new Date(now.getTime() + WINDOW_MS + env.OTP_TTL_SECONDS * 1000),
      ...(purpose ? { purpose } : {}),
    },
    $unset: { consumedAt: '', ...(purpose ? {} : { purpose: '' }) },
  };
  // Optimistic claim on the previous send time: of two concurrent requests only one sends a code.
  let claimed;
  try {
    claimed = await OtpChallenge.findOneAndUpdate(
      { mobile, lastSentAt: previous?.lastSentAt ?? { $exists: false } },
      update,
      { upsert: !previous, returnDocument: 'after' },
    );
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  if (!claimed)
    throw new ApiError(429, 'OTP_COOLDOWN', 'Please wait before requesting another code.', {
      retryAfterSeconds: env.OTP_RESEND_SECONDS,
    });
  try {
    await sms.sendOtp(mobile, code);
  } catch (error) {
    // Not sent: void the code and give the cooldown back.
    await OtpChallenge.updateOne(
      { _id: claimed._id, lastSentAt: now },
      {
        $set: { expiresAt: now, ...(previous?.lastSentAt ? { lastSentAt: previous.lastSentAt } : {}) },
        ...(previous?.lastSentAt ? {} : { $unset: { lastSentAt: '' } }),
      },
    );
    throw error;
  }
  // `isNewUser` tells the app whether to show the sign-up form (name, age, sex, optional email). Nothing else is revealed.
  return {
    otp: code,
    mobile,
    expiresIn: env.OTP_TTL_SECONDS,
    resendIn: env.OTP_RESEND_SECONDS,
    isNewUser: !hasAccount,
    ...(sms.exposesCode ? { testCode: code } : {}),
  };
}
/** Sign-up fields a new number must send with its code; a "signup" code (the password flow) also needs `password`. */
const SIGNUP_REQUIRED = ['name', 'age', 'sex'];
const emailTaken = () => new ApiError(409, 'EMAIL_TAKEN', 'This email is already used by another account.');
/**
 * Checks `code` against the number's live challenge whose purpose matches `purpose` (a mongo filter value), counting the
 * attempt. Returns the challenge without using it up: the caller consumes it inside its transaction with `consume`.
 */
async function checkCode({ mobile, code }, purpose) {
  const now = new Date();
  const challenge = await OtpChallenge.findOne({ mobile, consumedAt: { $exists: false }, purpose })
    .select('+codeHash')
    .lean();
  ensure(challenge?.codeHash, 401, 'OTP_INVALID', 'That code is wrong or expired. Try again.');
  ensure(challenge.expiresAt > now, 401, 'OTP_EXPIRED', 'That code is wrong or expired. Try again.');
  // Count the attempt atomically before comparing, so parallel guesses cannot exceed the limit.
  const counted = await OtpChallenge.findOneAndUpdate(
    {
      _id: challenge._id,
      codeHash: challenge.codeHash,
      consumedAt: { $exists: false },
      attempts: { $lt: OTP_MAX_ATTEMPTS },
    },
    { $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  );
  if (!counted) {
    const latest = await OtpChallenge.findById(challenge._id).select('+codeHash').lean();
    if (latest?.codeHash === challenge.codeHash && !latest.consumedAt) throw tooMany();
    throw new ApiError(401, 'OTP_INVALID', 'That code is wrong or expired. Try again.');
  }
  const expected = Buffer.from(challenge.codeHash, 'hex'),
    actual = Buffer.from(hashCode(mobile, code), 'hex');
  if (!timingSafeEqual(expected, actual)) {
    const attemptsLeft = OTP_MAX_ATTEMPTS - counted.attempts;
    if (attemptsLeft <= 0) throw tooMany();
    throw new ApiError(401, 'OTP_INVALID', 'That code is wrong or expired. Try again.', { attemptsLeft });
  }
  return challenge;
}
async function consume(challenge, session, now) {
  const consumed = await OtpChallenge.updateOne(
    { _id: challenge._id, codeHash: challenge.codeHash, consumedAt: { $exists: false } },
    { $set: { consumedAt: now } },
    { session },
  );
  ensure(consumed.modifiedCount === 1, 401, 'OTP_INVALID', 'That code is wrong or expired. Try again.');
}
// Sign-up and sign-in with a "signup" or legacy (no purpose) code; "reset" codes are refused here.
export async function verifyOtp({ mobile, code, name, email, age, sex, password, referralCode, accountType }) {
  const now = new Date();
  const challenge = await checkCode({ mobile, code }, { $ne: 'reset' });
  const existing = await User.findOne({ mobile });
  if (existing) ensure(existing.active, 403, 'ACCOUNT_INACTIVE', 'This account has been disabled');
  else {
    // A new number: the code stays valid (not consumed) so the app can show the sign-up form and verify again with it.
    const withPassword = challenge.purpose === 'signup';
    const missing = [...SIGNUP_REQUIRED, ...(withPassword ? ['password'] : [])].filter(
      (field) => ({ name, age, sex, password })[field] === undefined,
    );
    if (missing.length)
      throw new ApiError(
        422,
        'SIGNUP_DETAILS_REQUIRED',
        withPassword
          ? 'Please enter your name, age, gender and a password to create your account.'
          : 'Please enter your name, age and gender to create your account.',
        { missing, isNewUser: true },
      );
    if (email && (await User.exists({ email }))) throw emailTaken();
    if (referralCode)
      ensure(await User.exists({ referralCode, active: true }), 422, 'INVALID_REFERRAL', 'Referral code was not found');
  }
  const fields = existing
    ? null
    : { ...(await newUserFields()), ...(password ? { passwordHash: await hashPassword(password) } : {}) };
  try {
    return await transaction(async (session) => {
      await consume(challenge, session, now);
      if (existing) {
        // An existing account keeps its intent; one made before "Joining as" existed takes the one sent now.
        const set = {
          ...(existing.mobileVerifiedAt ? {} : { mobileVerifiedAt: now }),
          ...(accountType && !existing.accountIntent ? { accountIntent: accountType } : {}),
        };
        const user = Object.keys(set).length
          ? await User.findOneAndUpdate({ _id: existing._id }, { $set: set }, { session, returnDocument: 'after' })
          : existing;
        return { ...(await signIn(user, session)), isNewUser: false };
      }
      const referredBy = referralCode ? await User.findOne({ referralCode, active: true }).session(session) : null;
      // Name, mobile, age and sex are all a booking needs: the account is ready to book (profileCompleted).
      const [user] = await User.create(
        [
          {
            ...fields,
            mobile,
            mobileVerifiedAt: now,
            name,
            ...(email ? { email } : {}),
            age,
            sex,
            profileCompleted: true,
            referredBy: referredBy?._id,
            accountIntent: accountType ?? 'customer',
          },
        ],
        { session },
      );
      await Notification.create(
        [
          {
            user: user._id,
            type: 'welcome',
            title: 'Welcome to My Turn',
            message: 'Find a business near you and book your token. We will tell you when to leave home.',
          },
        ],
        { session },
      );
      return { ...(await createSession(user, session)), isNewUser: true };
    });
  } catch (error) {
    // Lost a race for the email (the transaction rolled back, so the code was not used up).
    if (error.code === 11000 && (error.keyPattern?.email || /email/.test(error.message ?? ''))) throw emailTaken();
    throw error;
  }
}
// "Forgot password" (also how a code-only account sets its first password): a "reset" code sets the new password, ends
// every other session and signs in.
export async function resetPassword({ mobile, code, password }) {
  const now = new Date();
  const challenge = await checkCode({ mobile, code }, 'reset');
  const user = await User.findOne({ mobile });
  if (!user) throw notFound();
  ensure(user.active, 403, 'ACCOUNT_INACTIVE', 'This account has been disabled');
  const passwordHash = await hashPassword(password);
  return transaction(async (session) => {
    await consume(challenge, session, now);
    return createSession(
      await endSessions(user._id, session, {
        passwordHash,
        ...(user.mobileVerifiedAt ? {} : { mobileVerifiedAt: now }),
      }),
      session,
    );
  });
}

import { Schema, address, make, point, ref, uniqueWhenSet } from './common.js';

export const SEXES = ['male', 'female', 'other', 'prefer_not_to_say'];
export const ACCOUNT_TYPES = ['customer', 'business'];

export const User = make(
  'User',
  {
    // Admins sign in with email + password; customers with mobile + password (set at sign-up, after an SMS code verifies
    // the number). Older mobile accounts made with a code only have no passwordHash until they reset it.
    email: { type: String, lowercase: true, trim: true },
    mobile: { type: String, trim: true },
    mobileVerifiedAt: Date,
    passwordHash: { type: String, select: false },
    myTurnId: String,
    city: String,
    preferences: {
      type: new Schema({ turnAlerts: { type: Boolean, default: true } }, { _id: false }),
      default: () => ({}),
    },
    roles: { type: [String], default: ['user'] },
    active: { type: Boolean, default: true },
    // "Joining as" at sign-up: `business` accounts go to the business onboarding wizard after sign-up.
    accountIntent: { type: String, enum: ACCOUNT_TYPES },
    name: String,
    photoUrl: String,
    address,
    age: Number,
    sex: { type: String, enum: SEXES },
    heightCm: Number,
    weightKg: Number,
    // Ready to book: name, a contact (mobile or email), age and sex (see users.service isProfileComplete).
    location: { type: point, default: undefined },
    // Favourite doctors / barbers: `{ business, professional }` pairs, shown first and starred when booking.
    favouriteProfessionals: {
      type: [
        new Schema(
          {
            business: ref('Provider', { required: true }),
            professional: { type: Schema.Types.ObjectId, required: true },
          },
          { _id: false },
        ),
      ],
      default: undefined,
    },
    profileCompleted: { type: Boolean, default: false },
    referralCode: { type: String, unique: true },
    referredBy: ref('User'),
    sessionVersion: { type: Number, default: 0 },
    billingVersion: { type: Number, default: 0 },
  },
  [uniqueWhenSet('email'), uniqueWhenSet('mobile'), uniqueWhenSet('myTurnId')],
);

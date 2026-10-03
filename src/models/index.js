import mongoose from 'mongoose';
const { Schema } = mongoose;
const ref = (model, extra = {}) => ({ type: Schema.Types.ObjectId, ref: model, ...extra });
const make = (name, fields, indexes = []) => {
  const schema = new Schema(fields, { timestamps: true, strict: 'throw' });
  for (const [key, options] of indexes) schema.index(key, options);
  return mongoose.model(name, schema);
};
const point = new Schema({ type: { type: String, enum: ['Point'], default: 'Point' }, coordinates: { type: [Number], required: true } }, { _id: false });
const address = new Schema({ line1: String, city: String, state: String, postalCode: String, country: String }, { _id: false });
export const User = make('User', {
  email: { type: String, required: true, lowercase: true, trim: true, unique: true },
  passwordHash: { type: String, required: true, select: false },
  roles: { type: [String], default: ['user'] }, active: { type: Boolean, default: true },
  name: String, photoUrl: String, address, age: Number, sex: String, heightCm: Number, weightKg: Number,
  location: { type: point, default: undefined }, profileCompleted: { type: Boolean, default: false },
  referralCode: { type: String, unique: true }, referredBy: ref('User'),
  sessionVersion: { type: Number, default: 0 }, billingVersion: { type: Number, default: 0 },
});
export const Permission = make('Permission', { key: { type: String, unique: true, required: true }, description: String });
export const Role = make('Role', { key: { type: String, unique: true, required: true }, permissions: [String], system: { type: Boolean, default: false }, adminVersion: { type: Number, default: 0 } });
export const RefreshSession = make('RefreshSession', { user: ref('User', { required: true }), tokenHash: { type: String, unique: true }, expiresAt: Date }, [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);
export const ProviderType = make('ProviderType', { key: { type: String, unique: true }, label: String, active: { type: Boolean, default: true }, sortOrder: { type: Number, default: 100 } });
export const Specialty = make('Specialty', { key: { type: String, unique: true }, label: String, providerType: String, questions: [String], active: { type: Boolean, default: true } });
export const Provider = make('Provider', {
  owner: ref('User', { required: true, unique: true }), type: { type: String, required: true }, name: String,
  address, location: { type: point, required: true }, clinicPhotoUrls: [String],
  certificateUrls: { type: [String], select: false }, registrationNumber: { type: String, select: false },
  specialties: [String], bio: String, experienceYears: Number, consultationFeePaise: Number,
  timezone: { type: String, default: 'Asia/Kolkata' },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'suspended'], default: 'pending' },
  reviewReason: { type: String, select: false }, reviewedBy: ref('User'), reviewedAt: Date,
  scheduleVersion: { type: Number, default: 0 },
}, [[{ location: '2dsphere' }, {}], [{ status: 1, type: 1, specialties: 1 }, {}]]);
export const Staff = make('Staff', { provider: ref('Provider'), user: ref('User'), permissions: [String] }, [[{ provider: 1, user: 1 }, { unique: true }]]);
export const Slot = make('Slot', {
  provider: ref('Provider', { required: true }), startAt: { type: Date, required: true }, endAt: { type: Date, required: true },
  status: { type: String, enum: ['available', 'booked', 'cancelled'], default: 'available' },
}, [[{ provider: 1, startAt: 1 }, { unique: true }], [{ provider: 1, status: 1, startAt: 1 }, {}]]);
export const Questionnaire = make('Questionnaire', {
  user: ref('User'), provider: ref('Provider'), specialty: String, questions: [String], source: String, expiresAt: Date,
}, [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);
export const Appointment = make('Appointment', {
  user: ref('User', { required: true }), provider: ref('Provider', { required: true }), slot: ref('Slot', { required: true }),
  startAt: Date, endAt: Date, mode: { type: String, enum: ['offline', 'online'], default: 'offline' },
  status: { type: String, enum: ['booked', 'cancelled', 'completed', 'no_show'], default: 'booked' },
  problem: String, specialty: String, answers: [{ _id: false, question: String, answer: String }],
  cancellationReason: String, cancelledBy: ref('User'), idempotencyKey: String,
}, [[{ slot: 1 }, { unique: true, partialFilterExpression: { status: 'booked' } }], [{ user: 1, idempotencyKey: 1 }, { unique: true }], [{ provider: 1, startAt: 1 }, {}], [{ user: 1, createdAt: -1 }, {}]]);
export const Plan = make('Plan', { key: { type: String, unique: true }, name: String, amountPaise: Number, currency: { type: String, default: 'INR' }, durationMonths: Number, active: { type: Boolean, default: true } });
export const Coupon = make('Coupon', { code: { type: String, unique: true }, discountType: { type: String, enum: ['percent', 'fixed'] }, value: Number, startsAt: Date, endsAt: Date, active: { type: Boolean, default: true }, assignedUsers: [ref('User')], planKeys: [String] });
export const PaymentOrder = make('PaymentOrder', {
  user: ref('User'), gatewayOrderId: { type: String, unique: true, sparse: true },
  status: { type: String, enum: ['creating', 'created', 'paid', 'failed'], default: 'creating' },
  plan: ref('Plan'), planKey: String, durationMonths: Number, amountPaise: Number, originalAmountPaise: Number,
  currency: String, couponCode: String, paymentId: { type: String, unique: true, sparse: true }, method: String,
  idempotencyKey: String,
}, [[{ user: 1, idempotencyKey: 1 }, { unique: true }]]);
export const Subscription = make('Subscription', {
  user: ref('User'), order: ref('PaymentOrder', { unique: true }), plan: ref('Plan'), planKey: String,
  startAt: Date, endAt: Date, durationMonths: Number, couponCode: String, amountPaise: Number,
  paymentId: String, paymentMethod: String, status: { type: String, enum: ['active', 'revoked'], default: 'active' },
}, [[{ user: 1, status: 1, endAt: -1 }, {}]]);
export const Notification = make('Notification', { user: ref('User'), type: String, title: String, message: String, resourceId: String, readAt: Date,
  pushStatus: { type: String, enum: ['pending', 'processing', 'sent', 'skipped', 'failed'], default: 'pending' },
  pushAttempts: { type: Number, default: 0 }, pushAvailableAt: { type: Date, default: Date.now },
  pushLease: String, pushDeliveredTokens: { type: [String], select: false },
}, [[{ user: 1, createdAt: -1 }, {}], [{ pushStatus: 1, pushAvailableAt: 1 }, {}]]);
export const Device = make('Device', { user: ref('User', { required: true }), token: { type: String, required: true, unique: true, select: false }, platform: String }, [[{ user: 1 }, {}]]);
export const Chat = make('Chat', {
  user: ref('User', { required: true }), title: String, consentAt: Date,
  lease: { type: String, select: false }, leaseUntil: { type: Date, select: false },
  turns: [{ _id: false, requestId: String, message: String, reply: String, createdAt: Date }],
}, [[{ user: 1, createdAt: -1 }, {}]]);
export const AuditLog = make('AuditLog', { actor: ref('User'), action: String, resourceId: String, metadata: Schema.Types.Mixed });
export const models = mongoose.models;

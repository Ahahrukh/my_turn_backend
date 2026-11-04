// Every MongoDB model (one file each, shared schema helpers in common.js) and the enums the routes validate against.
// Import models from this file, not from the single files: the re-exports below register them in a fixed order.
// The full field reference is in ../PROJECT_FLOW.md section 6.
import mongoose from 'mongoose';

export { User, SEXES, ACCOUNT_TYPES } from './user.js';
export { Permission } from './permission.js';
export { Role } from './role.js';
export { RefreshSession } from './refresh-session.js';
export { ProviderType } from './provider-type.js';
export { Specialty } from './specialty.js';
export { Provider, BUSINESS_STATUSES, MAX_SERVICES, MAX_PROFESSIONALS } from './provider.js';
export { Staff } from './staff.js';
export { Slot } from './slot.js';
export { Questionnaire } from './questionnaire.js';
export { Appointment } from './appointment.js';
export { Token, TOKEN_STATUSES } from './token.js';
export { TurnOffer, TURN_OFFER_STATUSES, TURN_OFFER_END_REASONS } from './turn-offer.js';
export { FollowUp, FOLLOW_UP_STATUSES } from './follow-up.js';
export { LabReferral, LAB_REFERRAL_STATUSES } from './lab-referral.js';
export { Counter } from './counter.js';
export { OtpChallenge, OTP_PURPOSES } from './otp-challenge.js';
export { Plan } from './plan.js';
export { Coupon } from './coupon.js';
export { PaymentOrder } from './payment-order.js';
export { Subscription } from './subscription.js';
export { WebhookEvent } from './webhook-event.js';
export { Notification } from './notification.js';
export { Device } from './device.js';
export { Chat } from './chat.js';
export { AuditLog } from './audit-log.js';

/** Every registered model by name (scripts/seed.js builds the indexes of each). */
export const models = mongoose.models;

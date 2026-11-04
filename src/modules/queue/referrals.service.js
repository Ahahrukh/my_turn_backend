// Referring doctor (requirements §2, spec 2026-11-02): a customer booking a lab test can name the doctor who sent
// them, by name or by My Turn Doctor ID (MTD…). A doctor on My Turn gets a referral request they accept or reject;
// the lab sees the referral and its status on the booking.
import { Provider, Token } from '../../models/index.js';
import { ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { now as clockNow } from '../../common/time.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { displayCode } from './queue.logic.js';
import { MANAGE, READ, findToken, notify } from './queue.shared.js';

export const REFERRAL_STATUSES = ['named', 'pending', 'accepted', 'rejected'];

/**
 * The `referral` a booking stores from the customer's `{ doctorName?, doctorCode? }`: a code resolves to an approved
 * clinic on My Turn (`422 INVALID_DOCTOR_CODE` otherwise) and starts `pending`; a name alone is just recorded
 * (`named`). Null when nothing was sent.
 */
export async function resolveReferral(input) {
  if (!input || (!input.doctorName && !input.doctorCode)) return null;
  let doctor = null;
  if (input.doctorCode) {
    const businessCode = input.doctorCode.toUpperCase().replace(/^MTD/, 'BUS');
    doctor = await Provider.findOne({ businessCode, type: 'doctor', status: 'approved' })
      .select('_id name ownerName owner')
      .lean();
    ensure(
      doctor,
      422,
      'INVALID_DOCTOR_CODE',
      'No doctor on My Turn has this ID. Check it, or enter the name instead.',
    );
  }
  return {
    doctorName: input.doctorName ?? doctor?.ownerName ?? doctor?.name,
    doctorCode: input.doctorCode?.toUpperCase(),
    doctorBusiness: doctor?._id,
    clinicName: doctor?.name,
    status: doctor ? 'pending' : 'named',
  };
}
/** After a booking with a referral to a doctor on My Turn: the clinic's owner gets a request to accept it. */
export async function notifyReferral(token, lab, session) {
  if (!token.referral?.doctorBusiness || token.referral.status !== 'pending') return;
  const doctor = await Provider.findById(token.referral.doctorBusiness)
    .select('owner')
    .session(session || null)
    .lean();
  if (!doctor) return;
  await notify(
    [
      {
        user: doctor.owner,
        type: 'referral',
        title: 'Referral request',
        message: `${token.customerName || 'A patient'} booked ${servicesLine(token)} at ${lab.name} and named you as the referring doctor. Accept or reject it in Referrals.`,
        resourceId: token._id,
      },
    ],
    session,
  );
}
const servicesLine = (token) => (token.services?.length ? token.services.map((s) => s.name).join(', ') : 'a test');

/** POST /tokens/:id/referral/accept | reject (the named doctor's clinic: owner or staff with queue.manage). */
export async function respond(user, tokenId, action) {
  const token = await findToken(tokenId);
  ensure(token.referral?.doctorBusiness, 404, 'NOT_FOUND', 'This booking has no referral to a doctor on My Turn.');
  await requireProviderAccess(user, token.referral.doctorBusiness, MANAGE);
  const status = action === 'accept' ? 'accepted' : 'rejected';
  if (token.referral.status !== status) {
    token.referral.status = status;
    token.referral.respondedAt = clockNow();
    token.referral.respondedBy = user._id;
    await token.save();
    const lab = await Provider.findById(token.business).select('owner name').lean();
    await notify([
      {
        user: lab?.owner,
        type: 'referral',
        title: status === 'accepted' ? 'Referral accepted' : 'Referral rejected',
        message: `${token.referral.doctorName} ${status} the referral for ${token.customerName || 'the patient'} (token ${displayCode(token)}).`,
        resourceId: token._id,
      },
      {
        user: token.user,
        type: 'referral',
        title: status === 'accepted' ? 'Referral confirmed' : 'Referral not confirmed',
        message:
          status === 'accepted'
            ? `${token.referral.doctorName} confirmed referring you for ${servicesLine(token)}.`
            : `${token.referral.doctorName} did not confirm the referral for ${servicesLine(token)}. Check the doctor you entered.`,
        resourceId: token._id,
      },
    ]);
  }
  return token;
}
/** GET /businesses/:id/referrals[?status=]: the bookings elsewhere that name this clinic's doctor, newest first. */
export async function listForDoctor(user, businessId, { status, page, limit }) {
  const clinic = await requireProviderAccess(user, businessId, READ);
  const filter = {
    'referral.doctorBusiness': clinic._id,
    ...(status?.length ? { 'referral.status': { $in: status } } : {}),
  };
  const [items, total] = await Promise.all([
    Token.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Token.countDocuments(filter),
  ]);
  return { items, total, page, limit };
}
/** Whether `user` may see a token's referral details: the customer, the lab or the named clinic. */
export const concernsUser = (user, token, business) =>
  sameId(token.user, user._id) || sameId(business?.owner, user._id);

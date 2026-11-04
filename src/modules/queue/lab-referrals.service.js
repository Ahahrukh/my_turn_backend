// Lab referrals (spec 2026-11-03): the doctor refers a patient to a lab on My Turn from the visit ("get a blood test
// at City Diagnostics"). The patient is told; that lab is marked "Recommended by Dr Mehta" and listed first when they
// browse or book; booking there carries the referral as accepted, marks the referral booked and tells the doctor and
// the lab. The patient or the doctor can cancel an open referral; unbooked ones expire after LAB_REFERRAL_DAYS.
import { LabReferral, Provider } from '../../models/index.js';
import { ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { now as clockNow } from '../../common/time.js';
import { requireProviderAccess, findPublicProviders } from '../providers/providers.service.js';
import { displayCode } from './queue.logic.js';
import { MANAGE, READ, findToken, notify } from './queue.shared.js';

/** How long an unbooked referral stays open. */
export const LAB_REFERRAL_DAYS = 30;
/** The visit statuses a referral can be sent from (the patient is here, or was seen). */
const VISIT_STATUSES = ['arrived', 'called', 'completed'];

const testsLine = (referral) => (referral.tests?.length ? referral.tests.join(', ') : 'tests');
const doctorLine = (referral) => `${referral.doctorName}${referral.clinicName ? ` (${referral.clinicName})` : ''}`;

/** What the API returns for a lab referral (plus `labDetails`, the public lab record, when given). */
export function labReferralView(referral, lab) {
  const { __v, ...rest } = referral;
  return { ...rest, ...(lab !== undefined ? { labDetails: lab ?? null } : {}) };
}
/** `referredBy` on a business record the patient was referred to. */
const referredByOf = (referral) => ({
  referralId: referral._id,
  doctorName: referral.doctorName,
  clinicName: referral.clinicName ?? null,
  doctorBusiness: referral.clinic,
  tests: referral.tests ?? [],
  note: referral.note ?? null,
  createdAt: referral.createdAt,
});

/**
 * POST /tokens/:id/refer-lab { labId, tests?, note? } (the clinic: owner or staff with queue.manage; a business that
 * is not a clinic is 422 NOT_A_CLINIC) on a visit (`arrived` / `called` / `completed`, 409 INVALID_STATE otherwise) of
 * a customer with an account (422 NO_ACCOUNT).
 * The lab must be an approved lab on My Turn (422 INVALID_LAB). An earlier open referral from the same visit is
 * replaced. The patient gets a `lab_referral` notification that opens the lab.
 */
export async function referToLab(user, tokenId, { labId, tests = [], note }) {
  const token = await findToken(tokenId);
  const clinic = await requireProviderAccess(user, token.business, MANAGE);
  ensure(clinic.type === 'doctor', 422, 'NOT_A_CLINIC', 'Only clinics can refer customers to a lab.');
  ensure(
    VISIT_STATUSES.includes(token.status),
    409,
    'INVALID_STATE',
    'Refer the customer once they have arrived or been seen.',
  );
  ensure(token.user, 422, 'NO_ACCOUNT', 'This customer has no My Turn account to send the referral to.');
  const lab = await Provider.findOne({ _id: labId, type: 'lab', status: 'approved' }).select('_id name owner').lean();
  ensure(lab, 422, 'INVALID_LAB', 'Choose a lab on My Turn.');
  const doctorName = token.professionalName ?? clinic.ownerName ?? clinic.name;
  const [created] = await Promise.all([
    LabReferral.create({
      clinic: clinic._id,
      clinicName: clinic.name,
      doctorName,
      doctorCode: clinic.businessCode ? clinic.businessCode.replace(/^BUS/, 'MTD') : undefined,
      professional: token.professional,
      professionalName: token.professionalName,
      user: token.user,
      customerName: token.customerName,
      fromToken: token._id,
      createdBy: user._id,
      lab: lab._id,
      labName: lab.name,
      tests,
      note,
      status: 'sent',
      expiresAt: new Date(clockNow().getTime() + LAB_REFERRAL_DAYS * 86400000),
    }),
    LabReferral.updateMany({ fromToken: token._id, status: 'sent' }, { $set: { status: 'cancelled' } }),
  ]);
  await notify([
    {
      user: token.user,
      type: 'lab_referral',
      title: 'Lab referral',
      message: `${doctorLine(created)} referred you to ${lab.name} for ${testsLine(created)}. Book there in My Turn and your booking is marked as referred.`,
      resourceId: lab._id,
    },
  ]);
  return labReferralView(created.toObject(), (await findPublicProviders([lab._id]))[0] ?? null);
}
/** DELETE /lab-referrals/:id: the patient it is for, or the clinic (queue.manage), cancels an open referral. */
export async function cancelLabReferral(user, referralId) {
  const referral = await LabReferral.findById(referralId);
  ensure(referral, 404, 'NOT_FOUND', 'Referral not found');
  if (!sameId(referral.user, user._id)) await requireProviderAccess(user, referral.clinic, MANAGE);
  if (referral.status === 'sent') {
    referral.status = 'cancelled';
    await referral.save();
  }
  return labReferralView(referral.toObject());
}
/** GET /users/me/lab-referrals: the patient's open referrals, newest first, each with the lab's public record. */
export async function mine(user) {
  const list = await LabReferral.find({ user: user._id, status: 'sent' }).sort({ createdAt: -1 }).lean();
  const labs = new Map(
    (await findPublicProviders([...new Set(list.map((r) => String(r.lab)))])).map((b) => [String(b._id), b]),
  );
  return list.map((r) => labReferralView(r, labs.get(String(r.lab)) ?? null));
}
/** GET /businesses/:id/lab-referrals[?status&page&limit]: the referrals this clinic sent, newest first. */
export async function listForClinic(user, businessId, { status, page, limit }) {
  const clinic = await requireProviderAccess(user, businessId, READ);
  const filter = { clinic: clinic._id, ...(status?.length ? { status: { $in: status } } : {}) };
  const [items, total] = await Promise.all([
    LabReferral.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    LabReferral.countDocuments(filter),
  ]);
  return { items: items.map((r) => labReferralView(r)), total, page, limit };
}

// ---------- Booking at the recommended lab ----------

/** The patient's open referral to this lab, if any (booking there books "as referred"). */
export const openReferralFor = (user, labId) =>
  LabReferral.findOne({ user: user._id, lab: labId, status: 'sent' }).sort({ createdAt: -1 }).lean();
/** The token's `referral` for a booking at the recommended lab: the doctor's referral, confirmed at once. */
export const referralFromLab = (referral) => ({
  doctorName: referral.doctorName,
  doctorCode: referral.doctorCode,
  doctorBusiness: referral.clinic,
  clinicName: referral.clinicName,
  status: 'accepted',
  respondedAt: clockNow(),
  labReferral: referral._id,
});
/** Inside the booking transaction: marks the referral booked and tells the doctor and the lab. */
export async function markBooked(referral, token, lab, session) {
  await LabReferral.updateOne(
    { _id: referral._id, status: 'sent' },
    { $set: { status: 'booked', bookedToken: token._id, bookedAt: clockNow() } },
    { session },
  );
  const clinic = await Provider.findById(referral.clinic)
    .select('owner')
    .session(session || null)
    .lean();
  const what = token.services?.length ? token.services.map((s) => s.name).join(', ') : testsLine(referral);
  await notify(
    [
      {
        user: clinic?.owner,
        type: 'lab_referral',
        title: 'Referral booked',
        message: `${token.customerName || 'Your patient'} booked ${what} at ${lab.name} on your referral (token ${displayCode(token)}).`,
        resourceId: token._id,
      },
      {
        user: lab.owner,
        type: 'lab_referral',
        title: 'Referred booking',
        message: `${token.customerName || 'A customer'}, referred by ${doctorLine(referral)}, booked ${what} (token ${displayCode(token)}).`,
        resourceId: token._id,
      },
    ],
    session,
  );
}
/** A referred booking that was cancelled or rejected opens the referral again (until it expires). */
export const release = (token, session) =>
  token.referral?.labReferral
    ? LabReferral.updateOne(
        { _id: token.referral.labReferral, bookedToken: token._id, status: 'booked' },
        { $set: { status: 'sent' }, $unset: { bookedToken: '', bookedAt: '' } },
        { session },
      )
    : Promise.resolve();
/** The referrals sent from these visits (the clinic's token views), by source token id (the latest one). */
export async function referralsFrom(tokenIds, session) {
  if (!tokenIds.length) return new Map();
  const list = await LabReferral.find({ fromToken: { $in: tokenIds }, status: { $ne: 'cancelled' } })
    .sort({ createdAt: -1 })
    .session(session || null)
    .lean();
  const byToken = new Map();
  for (const r of list) if (!byToken.has(String(r.fromToken))) byToken.set(String(r.fromToken), r);
  return byToken;
}
/** A visit's referral as token views show it. */
export const labReferralField = (referral) =>
  referral
    ? {
        _id: referral._id,
        lab: referral.lab,
        labName: referral.labName,
        tests: referral.tests ?? [],
        note: referral.note ?? null,
        status: referral.status,
        bookedAt: referral.bookedAt ?? null,
      }
    : null;

// ---------- "Recommended by Dr Mehta" on business lists and detail ----------

/**
 * Marks the businesses the signed-in customer was referred to (`referredBy`) and lists them first, newest referral
 * first. With `inject` (the first page of an unfiltered or lab list) a recommended lab missing from the page is added
 * at the top so it is seen before anything else.
 */
export async function withRecommendations(user, items, { inject = false } = {}) {
  if (!user) return items;
  const open = await LabReferral.find({ user: user._id, status: 'sent' }).sort({ createdAt: -1 }).lean();
  if (!open.length) return items;
  const byLab = new Map();
  for (const r of open) if (!byLab.has(String(r.lab))) byLab.set(String(r.lab), r);
  const mark = (item) => {
    const r = byLab.get(String(item._id));
    return r ? { ...item, referredBy: referredByOf(r) } : item;
  };
  let marked = items.map(mark);
  if (inject) {
    const missing = [...byLab.keys()].filter((labId) => !items.some((item) => sameId(item._id, labId)));
    if (missing.length) {
      const approved = await Provider.find({ _id: { $in: missing }, status: 'approved' })
        .select('_id')
        .lean();
      const extra = await findPublicProviders(approved.map((b) => b._id));
      marked = [...extra.map(mark), ...marked];
    }
  }
  const order = [...byLab.keys()];
  const rank = (item) => (item.referredBy ? order.indexOf(String(item._id)) : Infinity);
  return marked.sort((a, b) => rank(a) - rank(b));
}

/** Unbooked referrals past LAB_REFERRAL_DAYS are expired (run by the follow-up sweeper's tick). */
export async function expireLabReferrals(at = clockNow()) {
  const expired = await LabReferral.updateMany(
    { status: 'sent', expiresAt: { $lte: at } },
    { $set: { status: 'expired' } },
  );
  return expired.modifiedCount;
}

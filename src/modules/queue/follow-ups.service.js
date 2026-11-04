// Follow-ups (spec 2026-11-02): the doctor sets "come back in N days" on a visit; the patient is reminded the day
// before; a booking at the business inside the window around the due day is booked as a follow-up visit (the
// business's follow-up service, usually cheaper) without the patient choosing it, so nobody can pick the cheaper
// "Follow-up visit" on a first visit.
import { FollowUp, Provider } from '../../models/index.js';
import { ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { logger } from '../../common/logger.js';
import { addDays, localNow, now as clockNow, zonedDate } from '../../common/time.js';
import { requireProviderAccess, findPublicProviders } from '../providers/providers.service.js';
import { timezoneOf } from '../businesses/hours.js';
import { todayOf } from './queue.logic.js';
import { MANAGE, READ, findToken, notify } from './queue.shared.js';
import { expireLabReferrals } from './lab-referrals.service.js';

/** The window around the due day in which a visit counts as the follow-up: a day early, up to three days late. */
export const FOLLOW_UP_BEFORE_DAYS = 1;
export const FOLLOW_UP_AFTER_DAYS = 3;
/** The reminder goes out the day before at this local hour. */
const REMIND_HOUR = 9;
/** Follow-ups that still wait for the visit. */
export const OPEN_STATUSES = ['pending', 'reminded'];
/** Token statuses a follow-up can be set on: the doctor has seen (or is seeing) the patient. */
const VISIT_STATUSES = ['called', 'completed'];

export const windowOf = (dueDay) => ({
  from: addDays(dueDay, -FOLLOW_UP_BEFORE_DAYS),
  to: addDays(dueDay, FOLLOW_UP_AFTER_DAYS),
});
const inWindow = (followUp, day) => {
  const { from, to } = windowOf(followUp.dueDay);
  return day >= from && day <= to;
};
/** The business's follow-up service (the one the owner marked "follow-up only"), or null. */
export const followUpServiceOf = (business) => (business.services ?? []).find((s) => s.isFollowUp) ?? null;

/** "12 Nov 2026" for messages. */
const dayLabel = (day) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

/**
 * The customer's open follow-up at `business` whose window contains `day` (the service day being booked), or null.
 * Inside a booking transaction pass its `session`.
 */
export async function dueFollowUp(user, business, day, session) {
  if (!user) return null;
  const { from, to } = { from: addDays(day, -FOLLOW_UP_AFTER_DAYS), to: addDays(day, FOLLOW_UP_BEFORE_DAYS) };
  const open = await FollowUp.find({
    user: user._id,
    business: business._id,
    status: { $in: OPEN_STATUSES },
    dueDay: { $gte: from, $lte: to },
  })
    .sort({ dueDay: 1 })
    .session(session || null)
    .lean();
  return open.find((f) => inWindow(f, day)) ?? null;
}
/**
 * The booking's services once a follow-up is due: the business's follow-up service replaces what the customer picked
 * (its fee and duration), when the business has one. Returns `{ ...booked, applied }` where `applied` says whether a
 * follow-up service was put in; the token fields `followUp` / `isFollowUp` are added by the caller.
 */
export function applyFollowUp(business, booked, followUp) {
  if (!followUp) return { ...booked, applied: false };
  const service = followUpServiceOf(business);
  if (!service) return { ...booked, applied: false };
  const snapshot = {
    service: service._id,
    name: service.name,
    durationMinutes: service.durationMinutes,
    pricePaise: service.pricePaise,
  };
  return {
    services: [snapshot],
    totalDurationMinutes: service.durationMinutes,
    totalPricePaise: service.pricePaise,
    minutes: Math.max(10, service.durationMinutes),
    applied: true,
  };
}
/** Marks the follow-up used by `token` (inside the booking transaction). */
export const markUsed = (followUp, token, session) =>
  FollowUp.updateOne(
    { _id: followUp._id, status: { $in: OPEN_STATUSES } },
    { $set: { status: 'used', usedToken: token._id, usedAt: clockNow() } },
    { session },
  );
/** A follow-up visit that was cancelled or rejected frees its follow-up again (the window decides later). */
export const release = (token, session) =>
  token.followUp
    ? FollowUp.updateOne(
        { _id: token.followUp, usedToken: token._id, status: 'used' },
        { $set: { status: 'pending' }, $unset: { usedToken: '', usedAt: '' } },
        { session },
      )
    : Promise.resolve();

/** What the API returns for a follow-up. */
export function followUpView(followUp, business) {
  const { __v, ...rest } = followUp;
  const window = windowOf(followUp.dueDay);
  const today = business ? todayOf(business) : localNow().day;
  return {
    ...rest,
    window,
    dueNow: OPEN_STATUSES.includes(followUp.status) && today >= window.from && today <= window.to,
    serviceName: business ? (followUpServiceOf(business)?.name ?? null) : null,
    servicePricePaise: business ? (followUpServiceOf(business)?.pricePaise ?? null) : null,
    ...(business ? { businessDetails: business } : {}),
  };
}

/**
 * POST /tokens/:id/follow-up { afterDays | dueDay, note? } (owner or staff with queue.manage): "come back in N days"
 * on a visit (`called` / `completed`, 409 INVALID_STATE otherwise). Any open follow-up of the same customer at the
 * business is replaced. The customer (when they have an account) is told now and reminded the day before.
 */
export async function setFollowUp(user, tokenId, { afterDays, dueDay: wanted, note }) {
  const token = await findToken(tokenId);
  const business = await requireProviderAccess(user, token.business, MANAGE);
  ensure(
    VISIT_STATUSES.includes(token.status),
    409,
    'INVALID_STATE',
    'Set the follow-up once the customer has been seen.',
  );
  const timeZone = timezoneOf(business);
  const today = todayOf(business);
  const dueDay = wanted ?? addDays(token.serviceDay, afterDays);
  ensure(dueDay > today, 422, 'INVALID_DAY', 'The follow-up must be on a later day.');
  const remindDay = addDays(dueDay, -1);
  const remindAt = zonedDate(remindDay, REMIND_HOUR * 60, timeZone);
  const now = clockNow();
  const [created] = await Promise.all([
    FollowUp.create({
      business: business._id,
      professional: token.professional,
      professionalName: token.professionalName,
      user: token.user,
      customerName: token.customerName,
      customerPhone: token.customerPhone,
      fromToken: token._id,
      createdBy: user._id,
      dueDay,
      afterDays: afterDays ?? Math.round((Date.parse(dueDay) - Date.parse(token.serviceDay)) / 86400000),
      note,
      status: 'pending',
      remindAt: remindAt > now ? remindAt : now,
      expiresAt: zonedDate(addDays(dueDay, FOLLOW_UP_AFTER_DAYS), 24 * 60, timeZone),
    }),
    // one open follow-up per customer per business, and one per visit
    FollowUp.updateMany(
      {
        business: business._id,
        status: { $in: OPEN_STATUSES },
        $or: [{ fromToken: token._id }, ...(token.user ? [{ user: token.user }] : [])],
      },
      { $set: { status: 'cancelled' } },
    ),
  ]);
  const withWhom = token.professionalName ? ` with ${token.professionalName}` : '';
  await notify([
    {
      user: token.user,
      type: 'follow_up',
      title: 'Follow-up set',
      message: `${business.name} set your follow-up${withWhom} for ${dayLabel(dueDay)}. Book your token that day and it is counted as a follow-up visit.`,
      resourceId: created._id,
    },
  ]);
  return followUpView(created.toObject(), (await findPublicProviders([business._id]))[0]);
}
/** DELETE /follow-ups/:id: the business (queue.manage) or the customer it is for cancels an open follow-up. */
export async function cancelFollowUp(user, followUpId) {
  const followUp = await FollowUp.findById(followUpId);
  ensure(followUp, 404, 'NOT_FOUND', 'Follow-up not found');
  if (!sameId(followUp.user, user._id)) await requireProviderAccess(user, followUp.business, MANAGE);
  if (OPEN_STATUSES.includes(followUp.status)) {
    followUp.status = 'cancelled';
    await followUp.save();
  }
  return followUpView(followUp.toObject(), (await findPublicProviders([followUp.business]))[0]);
}
/** GET /users/me/follow-ups[?business=]: the customer's open follow-ups, soonest first, with the business. */
export async function mine(user, { business } = {}) {
  const list = await FollowUp.find({
    user: user._id,
    status: { $in: OPEN_STATUSES },
    ...(business ? { business } : {}),
  })
    .sort({ dueDay: 1 })
    .lean();
  const businesses = new Map(
    (await findPublicProviders([...new Set(list.map((f) => String(f.business)))])).map((b) => [String(b._id), b]),
  );
  return list.map((f) => followUpView(f, businesses.get(String(f.business)) ?? null));
}
/** GET /businesses/:id/follow-ups[?from&to&status]: the business's follow-ups by due day (default: open ones from today). */
export async function listForBusiness(user, businessId, { from, to, status }) {
  const business = await requireProviderAccess(user, businessId, READ);
  const list = await FollowUp.find({
    business: business._id,
    ...(status?.length ? { status: { $in: status } } : { status: { $in: OPEN_STATUSES } }),
    dueDay: { $gte: from ?? (status?.length ? '0000-01-01' : todayOf(business)), $lte: to ?? '9999-12-31' },
  })
    .sort({ dueDay: 1, createdAt: 1 })
    .lean();
  return list.map((f) => followUpView(f, null));
}

// ---------- The sweeper: the day-before reminder, and missed follow-ups ----------
const SWEEP_BATCH = 200;
/** Sends due reminders ("Your follow-up is tomorrow") and marks follow-ups past their window missed. */
export async function sweepFollowUps(at = clockNow()) {
  let reminded = 0;
  const due = await FollowUp.find({ status: 'pending', remindAt: { $lte: at } })
    .sort({ remindAt: 1 })
    .limit(SWEEP_BATCH)
    .lean();
  const businesses = new Map(
    (
      await Provider.find({ _id: { $in: [...new Set(due.map((f) => String(f.business)))] } })
        .select('name')
        .lean()
    ).map((b) => [String(b._id), b]),
  );
  for (const followUp of due) {
    const claimed = await FollowUp.updateOne(
      { _id: followUp._id, status: 'pending' },
      { $set: { status: 'reminded', remindedAt: at } },
    );
    if (!claimed.modifiedCount) continue;
    reminded++;
    const business = businesses.get(String(followUp.business));
    const withWhom = followUp.professionalName ? ` with ${followUp.professionalName}` : '';
    await notify([
      {
        user: followUp.user,
        type: 'follow_up',
        title: 'Follow-up tomorrow',
        message: `Your follow-up${withWhom} at ${business?.name ?? 'the clinic'} is tomorrow, ${dayLabel(followUp.dueDay)}. Book your token in My Turn; it is counted as a follow-up visit.`,
        resourceId: followUp._id,
      },
    ]);
  }
  const expired = await FollowUp.updateMany(
    { status: { $in: OPEN_STATUSES }, expiresAt: { $lte: at } },
    { $set: { status: 'missed' } },
  );
  // the same tick closes lab referrals nobody booked (lab-referrals.service)
  const labReferralsExpired = await expireLabReferrals(at);
  return { reminded, missed: expired.modifiedCount, labReferralsExpired };
}
/** How often the sweeper runs. */
export const FOLLOW_UP_SWEEP_MS = 15 * 60000;
/** The in-process timer for follow-up reminders (started by src/server.js; tests call sweepFollowUps directly). */
export function createFollowUpSweeper({ intervalMs = FOLLOW_UP_SWEEP_MS, now = clockNow } = {}) {
  let timer = null,
    running = null;
  const sweep = () => {
    running ??= sweepFollowUps(now())
      .catch((error) => {
        logger.error({ errorName: error?.name, code: error?.code }, 'Follow-up sweep failed');
        return { reminded: 0, missed: 0 };
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  return {
    sweep,
    start() {
      if (!timer) {
        timer = setInterval(sweep, intervalMs);
        timer.unref?.();
        sweep();
      }
      return this;
    },
    async stop() {
      clearInterval(timer);
      timer = null;
      await running;
    },
  };
}

/** The follow-ups set from these tokens (business and customer views), by source token id. */
export async function followUpsFrom(tokenIds, session) {
  if (!tokenIds.length) return new Map();
  const list = await FollowUp.find({ fromToken: { $in: tokenIds }, status: { $ne: 'cancelled' } })
    .sort({ createdAt: -1 })
    .session(session || null)
    .lean();
  const byToken = new Map();
  for (const f of list) if (!byToken.has(String(f.fromToken))) byToken.set(String(f.fromToken), f);
  return byToken;
}

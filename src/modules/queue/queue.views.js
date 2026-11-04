// What the queue endpoints return: the live queue numbers of a business (queueStats) and token records (views).
import { Provider, Token, TurnOffer, User } from '../../models/index.js';
import { env } from '../../config/env.js';
import { ensure } from '../../common/errors.js';
import { localNow, now as clockNow } from '../../common/time.js';
import { findPublicProviders } from '../providers/providers.service.js';
import { availabilityNow, openNow } from '../businesses/hours.js';
import { activeProfessionals, dayTimelines, publicProfessional, timelineOf } from '../businesses/professionals.js';
import { sameId } from '../../common/ids.js';
import {
  ACTIVE_STATUSES,
  LIVE_STATUSES,
  clinicWaitOf,
  currentTokenOf,
  lateRefusal,
  leaveByOf,
  lineOf,
  newJoinerWait,
  positionOf,
  queueOrder,
  todayOf,
  tokenLabel,
} from './queue.logic.js';
import { liveTokens } from './queue.shared.js';
import { followUpsFrom, windowOf } from './follow-ups.service.js';
import { referralsFrom as labReferralsFrom, labReferralField } from './lab-referrals.service.js';

/**
 * Live queue numbers for one business (cheap enough to poll every 10–15 s). `nextSlot` is the next free grid slot (for
 * appointments and walk-ins); `estimatedWaitMinutes` is the clinic wait of someone joining the queue now
 * (queue.logic.clinicWaitOf, the estimate's `queueWaitMinutes`), else newJoinerWait when no turn is left today.
 */
export async function queueStats(business, session) {
  const day = todayOf(business);
  const [tokens, issuedToday, timelines] = await Promise.all([
    liveTokens(business._id, day, session),
    Token.countDocuments({ business: business._id, serviceDay: day }).session(session || null),
    dayTimelines(business, day, { session }),
  ]);
  const { availability } = timelines;
  const order = queueOrder(tokens);
  const nextSlot = availability.next[0] ?? null;
  const nowServingOf = (serving) =>
    serving
      ? {
          tokenNumber: serving.tokenNumber,
          tokenLabel: tokenLabel(serving.tokenNumber),
          tokenCode: serving.tokenCode ?? null,
          slotStart: serving.slotStart ?? null,
          slotEnd: serving.slotEnd ?? null,
        }
      : null;
  // one line per professional (spec 2026-11-02): each one's waiting, serving, wait and slots
  const professionals = activeProfessionals(business).map((professional) => {
    const own = queueOrder(tokens, professional._id);
    const timeline = timelineOf(timelines, professional);
    return {
      ...publicProfessional(professional),
      currentToken: professional.currentTokenDay === day ? (professional.currentToken ?? null) : null,
      waitingCount: own.line.length,
      arrivedCount: own.line.filter((t) => t.status === 'arrived').length,
      nowServing: nowServingOf(own.serving),
      estimatedWaitMinutes: clinicWaitOf(business, day, timeline.bookings) ?? newJoinerWait(own, business),
      nextSlot: timeline.availability.next[0] ?? null,
      remainingToday: timeline.availability.remainingToday,
    };
  });
  // the business-wide clinic wait is the soonest line's
  const clinicWait = professionals.length
    ? Math.min(...professionals.filter((p) => p.isAvailable).map((p) => p.estimatedWaitMinutes), Infinity)
    : clinicWaitOf(business, day, timelines.bookings);
  return {
    businessId: String(business._id),
    day,
    currentToken: currentTokenOf(business),
    isPaused: Boolean(business.isPaused),
    isAcceptingTokens: business.isAcceptingTokens !== false,
    isOpenNow: openNow(business),
    ...availabilityNow(business),
    avgServiceMinutes: business.avgServiceMinutes || 15,
    slotMinutes: availability.slotMinutes,
    waitingCount: order.line.length,
    arrivedCount: order.line.filter((t) => t.status === 'arrived').length,
    issuedToday,
    nowServing: nowServingOf(order.serving),
    professionals,
    // An appointment or walk-in booked now gets `nextSlot`; someone joining the queue now waits `estimatedWaitMinutes`
    // for the doctor to be free (plus their travel and the buffer: GET …/queue/estimate).
    lastBooked: availability.lastBooked,
    nextSlot,
    remainingToday: availability.remainingToday,
    estimatedWaitMinutes:
      Number.isFinite(clinicWait) && clinicWait != null ? clinicWait : newJoinerWait(order, business),
    updatedAt: new Date(),
  };
}
/** GET /businesses/:id/queue: queueStats of an approved business. */
export async function liveQueue(businessId) {
  const business = await Provider.findOne({ _id: businessId, status: 'approved' }).lean();
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  return queueStats(business);
}

const viewFields = ({ idempotencyKey, active, __v, report, ...token }) => ({
  ...token,
  // the report without its storage key (open it with GET /tokens/:id/report); `ready` is what clients check
  report: report ? { ...withoutKey(report), ready: Boolean(report.readyAt) } : null,
});
const withoutKey = ({ key, ...rest }) => rest;
/**
 * The turn offers the tokens take part in: `late` = the latest offer of each late token (by token id), `incoming` =
 * open, unexpired offers made to the tokens (by candidate token id) and `names` = the candidates' names of open offers
 * of late tokens (business views).
 */
async function offersFor(tokens, { forBusiness, session }) {
  const late = new Map(),
    incoming = new Map(),
    names = new Map();
  const lateIds = tokens.filter((t) => t.lateAt).map((t) => t._id);
  if (lateIds.length)
    for (const offer of await TurnOffer.find({ lateToken: { $in: lateIds } })
      .sort({ createdAt: -1, _id: -1 })
      .session(session || null)
      .lean())
      if (!late.has(String(offer.lateToken))) late.set(String(offer.lateToken), offer);
  if (!forBusiness)
    for (const offer of await TurnOffer.find({
      offeredTo: { $in: tokens.map((t) => t._id) },
      status: 'open',
      expiresAt: { $gt: clockNow() },
    })
      .sort({ offeredAt: -1 })
      .session(session || null)
      .lean())
      incoming.set(String(offer.offeredTo), offer); // the oldest one wins, as in acceptOffer
  const candidates = [...late.values()].filter((o) => o.status === 'open').map((o) => o.offeredTo);
  if (forBusiness && candidates.length)
    for (const t of await Token.find({ _id: { $in: candidates } })
      .select('customerName')
      .session(session || null)
      .lean())
      names.set(String(t._id), t.customerName ?? null);
  return { late, incoming, names };
}
/** A late token's latest offer as the customer sees it; a late token without an offer had nobody to offer it to. */
const lateOfferView = (token, offer) =>
  offer
    ? {
        status: offer.status,
        ...(offer.status === 'open' ? { expiresAt: offer.expiresAt } : { endedReason: offer.endedReason }),
      }
    : token.lateAt
      ? { status: 'ended', endedReason: 'nobody' }
      : null;
/**
 * Token records as the API returns them: tokenCode ("TKN910MT", null on older tokens), tokenLabel ("A12"), isExpired
 * (still active but its day has passed), the travel fields (null when unknown), leaveBy, queueEstimate (queue tokens:
 * the placement at join), recommendation, businessDetails (public business card), lateAt / lateMoves ("Running late")
 * and, for today's tokens in the line, `live` (position and wait).
 * Customer views add canMoveLate (POST /tokens/:id/late is allowed now), lateOffer (on a late token: its latest turn
 * offer `{status, expiresAt? | endedReason?}`) and offer (on the person currently offered a turn:
 * `{expiresAt, turnAt, businessName}`). `forBusiness` adds the customer's name, mobile and My Turn ID, and `offer` on a
 * late token with an open offer: `{offeredToName, expiresAt}`.
 */
export async function views(tokens, { forBusiness = false, session } = {}) {
  if (!tokens.length) return [];
  const businesses = new Map(
    (await findPublicProviders([...new Set(tokens.map((t) => String(t.business)))])).map((b) => [String(b._id), b]),
  );
  // one order per line (business, professional): a token's position is among the people with the same professional
  const orders = new Map();
  const dayTokens = new Map();
  for (const token of tokens) {
    const business = businesses.get(String(token.business));
    const key = `${token.business}|${token.professional ?? ''}`;
    if (
      business &&
      LIVE_STATUSES.includes(token.status) &&
      token.serviceDay === todayOf(business) &&
      !orders.has(key)
    ) {
      if (!dayTokens.has(String(token.business)))
        dayTokens.set(String(token.business), await liveTokens(token.business, token.serviceDay, session));
      orders.set(key, lineOf(dayTokens.get(String(token.business)), token));
    }
  }
  const customers = forBusiness
    ? new Map(
        (
          await User.find({ _id: { $in: tokens.map((t) => t.user).filter(Boolean) } })
            .select('name mobile myTurnId')
            .session(session || null)
            .lean()
        ).map((u) => [String(u._id), u]),
      )
    : null;
  const offers = await offersFor(tokens, { forBusiness, session });
  const followUps = await followUpsFrom(
    tokens.map((t) => t._id),
    session,
  );
  const labReferrals = await labReferralsFrom(
    tokens.map((t) => t._id),
    session,
  );
  return tokens.map((token) => {
    const business = businesses.get(String(token.business)) ?? null;
    const today = business ? todayOf(business) : localNow().day;
    const order = orders.get(`${token.business}|${token.professional ?? ''}`);
    const position = order && token.serviceDay === today ? positionOf(token, order, business) : null;
    const lateOffer = offers.late.get(String(token._id));
    const incoming = offers.incoming.get(String(token._id));
    return {
      ...viewFields(token),
      tokenCode: token.tokenCode ?? null,
      tokenLabel: tokenLabel(token.tokenNumber),
      isExpired: ACTIVE_STATUSES.includes(token.status) && token.serviceDay < today,
      distanceMeters: token.distanceMeters ?? null,
      travelMinutes: token.travelMinutes ?? null,
      travelSource: token.travelSource ?? null,
      travelComputedAt: token.travelComputedAt ?? null,
      leaveBy: leaveByOf(token),
      queueEstimate: token.queueEstimate ?? null,
      recommendation: token.recommendation ?? null,
      // the follow-up the doctor set from this visit ("come back on 12 Nov"), if any
      followUpSet: followUps.has(String(token._id))
        ? (({ _id, dueDay, status, note, afterDays }) => ({
            _id,
            dueDay,
            status,
            note: note ?? null,
            afterDays: afterDays ?? null,
            window: windowOf(dueDay),
          }))(followUps.get(String(token._id)))
        : null,
      isFollowUp: Boolean(token.isFollowUp),
      // the lab referral the doctor sent from this visit ("Referred to City Diagnostics · Booked"), if any
      labReferral: labReferralField(labReferrals.get(String(token._id))),
      lateAt: token.lateAt ?? null,
      lateMoves: token.lateMoves ?? 0,
      businessDetails: business,
      live: position && {
        currentToken: token.professional
          ? (business.professionals?.find((p) => sameId(p._id, token.professional))?.currentToken ?? null)
          : business.currentToken,
        isPaused: Boolean(business.isPaused),
        slotStart: token.slotStart ?? null,
        slotEnd: token.slotEnd ?? null,
        ...position,
        isAlmostYourTurn: position.peopleAhead <= env.TURN_ALERT_AHEAD,
      },
      ...(forBusiness
        ? {
            customer: token.user ? (customers.get(String(token.user)) ?? null) : null,
            offer:
              lateOffer?.status === 'open'
                ? {
                    offeredToName: offers.names.get(String(lateOffer.offeredTo)) ?? null,
                    expiresAt: lateOffer.expiresAt,
                  }
                : null,
          }
        : {
            canMoveLate: !lateRefusal(token, order, today),
            lateOffer: lateOfferView(token, lateOffer),
            offer: incoming
              ? {
                  expiresAt: incoming.expiresAt,
                  turnAt: incoming.slotStart ?? null,
                  businessName: business?.name ?? null,
                }
              : null,
          }),
    };
  });
}
/** One token (document or lean record) as `views` returns it. */
export const view = async (token, options) => (await views([token.toObject ? token.toObject() : token], options))[0];

// What the queue endpoints return: the live queue numbers of a business (queueStats) and token records (views).
import { Provider, Token, User } from '../../models/index.js';
import { env } from '../../config/env.js';
import { ensure } from '../../common/errors.js';
import { localNow } from '../../common/time.js';
import { findPublicProviders } from '../providers/providers.service.js';
import { availabilityNow, openNow } from '../businesses/hours.js';
import { availabilityFor } from '../businesses/slots.js';
import {
  ACTIVE_STATUSES,
  LIVE_STATUSES,
  currentTokenOf,
  leaveByOf,
  minutesUntil,
  newJoinerWait,
  positionOf,
  queueOrder,
  todayOf,
  tokenLabel,
} from './queue.logic.js';
import { liveTokens } from './queue.shared.js';

/** Live queue numbers for one business (cheap enough to poll every 10–15 s). */
export async function queueStats(business, session) {
  const day = todayOf(business);
  const [tokens, issuedToday, availability] = await Promise.all([
    liveTokens(business._id, day, session),
    Token.countDocuments({ business: business._id, serviceDay: day }).session(session || null),
    availabilityFor(business, day, { session }),
  ]);
  const order = queueOrder(tokens);
  const nextSlot = availability.next[0] ?? null;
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
    nowServing: order.serving
      ? {
          tokenNumber: order.serving.tokenNumber,
          tokenLabel: tokenLabel(order.serving.tokenNumber),
          tokenCode: order.serving.tokenCode ?? null,
          slotStart: order.serving.slotStart ?? null,
          slotEnd: order.serving.slotEnd ?? null,
        }
      : null,
    // Someone booking now gets `nextSlot`: their wait is the time until it starts.
    lastBooked: availability.lastBooked,
    nextSlot,
    remainingToday: availability.remainingToday,
    estimatedWaitMinutes: nextSlot ? minutesUntil(nextSlot.startAt) : newJoinerWait(order, business),
    updatedAt: new Date(),
  };
}
/** GET /businesses/:id/queue: queueStats of an approved business. */
export async function liveQueue(businessId) {
  const business = await Provider.findOne({ _id: businessId, status: 'approved' }).lean();
  ensure(business, 404, 'NOT_FOUND', 'Business not found');
  return queueStats(business);
}

const viewFields = ({ idempotencyKey, active, __v, ...token }) => token;
/**
 * Token records as the API returns them: tokenCode ("TKN910MT", null on older tokens), tokenLabel ("A12"), isExpired
 * (still active but its day has passed), the travel fields (null when unknown), leaveBy, recommendation,
 * businessDetails (public business card) and, for today's tokens in the line, `live` (position and wait).
 * `forBusiness` adds the customer's name, mobile and My Turn ID.
 */
export async function views(tokens, { forBusiness = false, session } = {}) {
  if (!tokens.length) return [];
  const businesses = new Map(
    (await findPublicProviders([...new Set(tokens.map((t) => String(t.business)))])).map((b) => [String(b._id), b]),
  );
  const orders = new Map();
  for (const token of tokens) {
    const business = businesses.get(String(token.business));
    const key = String(token.business);
    if (business && LIVE_STATUSES.includes(token.status) && token.serviceDay === todayOf(business) && !orders.has(key))
      orders.set(key, queueOrder(await liveTokens(token.business, token.serviceDay, session)));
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
  return tokens.map((token) => {
    const business = businesses.get(String(token.business)) ?? null;
    const today = business ? todayOf(business) : localNow().day;
    const order = orders.get(String(token.business));
    const position = order && token.serviceDay === today ? positionOf(token, order, business) : null;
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
      recommendation: token.recommendation ?? null,
      businessDetails: business,
      live: position && {
        currentToken: business.currentToken,
        isPaused: Boolean(business.isPaused),
        slotStart: token.slotStart ?? null,
        slotEnd: token.slotEnd ?? null,
        ...position,
        isAlmostYourTurn: position.peopleAhead <= env.TURN_ALERT_AHEAD,
      },
      ...(forBusiness ? { customer: token.user ? (customers.get(String(token.user)) ?? null) : null } : {}),
    };
  });
}
/** One token (document or lean record) as `views` returns it. */
export const view = async (token, options) => (await views([token.toObject ? token.toObject() : token], options))[0];

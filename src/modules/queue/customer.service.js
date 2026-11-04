// The customer's side of a token: My Bookings (mine), token detail with a travel refresh, cancel, change slot
// (appointments only), and "I have reached" (arrive, which the business can also use as Mark Arrived). "Running late"
// and turn offers are in turn-offers.service.js.
import { Provider, Token } from '../../models/index.js';
import { ApiError, ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { addDays, localNow, now as clockNow } from '../../common/time.js';
import { requireProviderAccess } from '../providers/providers.service.js';
import { displayCode, todayOf } from './queue.logic.js';
import {
  MANAGE,
  READ,
  checkBookingDay,
  endOpenOffer,
  ensureAcceptingTokens,
  findToken,
  invalidState,
  moveToken,
  notify,
  queueChange,
  setStatus,
} from './queue.shared.js';
import { view, views } from './queue.views.js';
import { candidateLeft } from './turn-offers.service.js';
import { release as releaseFollowUp } from './follow-ups.service.js';
import { release as releaseLabReferral } from './lab-referrals.service.js';

// ---------- Travel refresh ----------
/** Recompute travel for a token at most this often (Google answers are also cached per place, travel.service). */
const TRAVEL_REFRESH_MS = 60000;
/**
 * With `near` ({latitude, longitude} sent by the customer's app), refreshes the stored travel fields of the customer's
 * own active tokens whose travel is older than TRAVEL_REFRESH_MS. Returns the (possibly updated) lean tokens.
 */
async function refreshTravel(user, tokens, near, travel) {
  if (!travel || near?.latitude === undefined || near?.longitude === undefined) return tokens;
  const at = clockNow().getTime();
  const due = tokens.filter(
    (t) =>
      sameId(t.user, user._id) &&
      t.active &&
      (!t.travelComputedAt || at - new Date(t.travelComputedAt).getTime() >= TRAVEL_REFRESH_MS),
  );
  if (!due.length) return tokens;
  const businesses = new Map(
    (
      await Provider.find({ _id: { $in: [...new Set(due.map((t) => String(t.business)))] } })
        .select('_id location')
        .lean()
    ).map((b) => [String(b._id), b]),
  );
  const updates = new Map();
  for (const token of due) {
    const trip = await travel.travelFor(
      { latitude: near.latitude, longitude: near.longitude },
      businesses.get(String(token.business)),
    );
    if (!trip) continue;
    await Token.updateOne({ _id: token._id }, { $set: trip });
    updates.set(String(token._id), trip);
  }
  return tokens.map((t) => (updates.has(String(t._id)) ? { ...t, ...updates.get(String(t._id)) } : t));
}

// ---------- Reads ----------
export async function mine(user, { page, limit, latitude, longitude }, travel) {
  const today = localNow().day;
  const activeFilter = { user: user._id, active: true, serviceDay: { $gte: addDays(today, -1) } };
  const [active, historyItems, total] = await Promise.all([
    Token.find(activeFilter)
      .sort({ serviceDay: 1, slotStart: 1, tokenNumber: 1 })
      .limit(50)
      .lean()
      .then((list) => refreshTravel(user, list, { latitude, longitude }, travel)),
    Token.find({ user: user._id, $nor: [activeFilter] })
      .sort({ serviceDay: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Token.countDocuments({ user: user._id, $nor: [activeFilter] }),
  ]);
  const [activeViews, historyViews] = await Promise.all([views(active), views(historyItems)]);
  // A token from yesterday that was never served counts as history (isExpired: true).
  return {
    active: activeViews.filter((t) => !t.isExpired),
    history: {
      items: [...activeViews.filter((t) => t.isExpired), ...historyViews],
      total: total + activeViews.filter((t) => t.isExpired).length,
      page,
      limit,
    },
  };
}
/** GET /tokens/:id: the customer's own token (refreshing travel), or any token of a business the caller works for. */
export async function detail(user, tokenId, near, travel) {
  const token = await findToken(tokenId);
  if (sameId(token.user, user._id)) return view((await refreshTravel(user, [token.toObject()], near, travel))[0]);
  await requireProviderAccess(user, token.business, READ);
  return view(token, { forBusiness: true });
}

// ---------- Actions ----------
/** Whether `user` is the customer who holds the token (404 NOT_FOUND when there is no such token). */
export const isOwnToken = async (user, tokenId) => sameId((await findToken(tokenId)).user, user._id);
/** Statuses the customer can still cancel or move (not once called). */
const OPEN_STATUSES = ['pending', 'waiting', 'confirmed', 'arrived'];
/**
 * Change slot (POST /tokens/:id/reschedule by the token's customer), for appointments only, with the booking rules of
 * Book Appointment for the new day. A queue token gets the next turn automatically, so it is 409 QUEUE_TOKEN_NO_SLOT
 * (its customer uses "Running late" instead). An appointment goes back to `pending`, since the business confirmed the
 * old time, not this one; an arrived customer moved within the same day stays arrived. The owner is notified.
 */
export async function changeSlot(user, tokenId, input) {
  const token = await moveToken(tokenId, input, {
    refuseSameSlot: true,
    check: (business, token) => {
      ensure(
        sameId(token.user, user._id),
        403,
        'FORBIDDEN',
        'Only the customer who booked this token can change its slot',
      );
      if (token.type === 'queue')
        throw new ApiError(
          409,
          'QUEUE_TOKEN_NO_SLOT',
          "Queue tokens get the next turn automatically. If you can't make it, use Running late.",
        );
      if (token.status === 'called') throw invalidState('You are already being served.');
      // A token from an earlier day that was never served (isExpired) is history, like a finished one.
      if (!OPEN_STATUSES.includes(token.status) || token.serviceDay < todayOf(business))
        throw invalidState('This booking can no longer be changed.');
      ensure(business.status === 'approved', 404, 'BUSINESS_UNAVAILABLE', 'This business is not taking tokens');
      ensureAcceptingTokens(business);
      checkBookingDay(business, token.type, input.day);
    },
    update: (token, { business, slot, moved }) => {
      const name = token.customerName || 'A customer';
      if (token.status !== 'arrived' || moved)
        setStatus(token, 'pending', { confirmedAt: undefined, arrivedAt: undefined });
      return [
        {
          user: business.owner,
          type: 'booking',
          title: 'Appointment moved',
          message: `${name} moved token ${displayCode(token)} to ${token.serviceDay} at ${slot.start}. Please confirm the new time.`,
          resourceId: token._id,
        },
      ];
    },
  });
  return view(token);
}
export async function cancel(user, tokenId, { reason } = {}) {
  const found = await findToken(tokenId);
  ensure(sameId(found.user, user._id), 403, 'FORBIDDEN', 'Only the customer who booked this token can cancel it');
  if (found.status === 'cancelled') return view(found);
  const token = await queueChange(found.business, async (business, session) => {
    const token = await findToken(tokenId, session);
    // a called customer may still cancel ("Cancel my queue" on the turn alert): the counter is free for the next one
    const wasCalled = token.status === 'called';
    if (!wasCalled && !OPEN_STATUSES.includes(token.status))
      throw invalidState('This token can no longer be cancelled.');
    setStatus(token, 'cancelled', { cancelledAt: new Date(), cancelledBy: user._id, cancellationReason: reason });
    await token.save({ session });
    // A running-late customer who cancels ends their turn offer; a customer being offered a turn who cancels declines it.
    await endOpenOffer(token._id, 'cancelled', session);
    await candidateLeft(business, token, session);
    await releaseFollowUp(token, session); // a cancelled follow-up visit frees the follow-up again
    await releaseLabReferral(token, session); // a cancelled referred booking opens the lab referral again
    // a token from an earlier day that was never served (isExpired) is only being tidied: nothing to act on
    if (token.serviceDay >= todayOf(business))
      await notify(
        [
          {
            user: business.owner,
            type: 'queue',
            title: 'Token cancelled',
            message: wasCalled
              ? `${token.customerName || 'A customer'} cancelled token ${displayCode(token)} while being called. Call the next customer.`
              : `${token.customerName || 'A customer'} cancelled token ${displayCode(token)}.`,
            resourceId: token._id,
          },
        ],
        session,
      );
    return token;
  });
  return view(token);
}
/**
 * "I have reached" (the customer) or Mark Arrived (the business). Only today's waiting or confirmed tokens. A
 * running-late customer who arrives ends their open turn offer (`arrived`).
 */
export async function arrive(user, tokenId) {
  const found = await findToken(tokenId);
  const isCustomer = sameId(found.user, user._id);
  const token = await queueChange(found.business, async (business, session) => {
    if (!isCustomer) await requireProviderAccess(user, business._id, MANAGE, session);
    const token = await findToken(tokenId, session);
    if (token.status === 'arrived') return token;
    if (token.status === 'called') {
      // "I've reached" on the turn alert: the token stays called; the business sees the check-in
      if (!token.arrivedAt) {
        token.arrivedAt = new Date();
        await token.save({ session });
      }
      return token;
    }
    if (!['waiting', 'confirmed'].includes(token.status))
      throw invalidState(
        token.status === 'pending'
          ? 'The business has not confirmed this appointment yet.'
          : 'This token cannot be checked in.',
      );
    if (token.serviceDay !== todayOf(business)) throw invalidState('You can only check in on the day of your token.');
    setStatus(token, 'arrived', { arrivedAt: new Date() });
    await token.save({ session });
    await endOpenOffer(token._id, 'arrived', session);
    if (isCustomer)
      await notify(
        [
          {
            user: business.owner,
            type: 'queue',
            title: 'Customer has arrived',
            message: `${token.customerName || 'Your customer'} (token ${displayCode(token)}) has checked in at ${business.name}.`,
            resourceId: token._id,
          },
        ],
        session,
      );
    return token;
  });
  return view(token, { forBusiness: !isCustomer });
}

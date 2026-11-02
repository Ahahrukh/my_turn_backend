// Running late and turn offers. The customer whose turn it nearly is taps "Running late" (late): their turn is offered
// to the next people in the line one at a time (TurnOffer), each with OFFER_MINUTES to answer (acceptOffer swaps the two
// tokens' slots, declineOffer moves the offer on). An in-process sweeper (createOfferSweeper, started by src/server.js)
// moves offers on when nobody answers. Every change runs in queueChange, like the rest of the queue.
import { Provider, Token, TurnOffer } from '../../models/index.js';
import { ApiError, ensure } from '../../common/errors.js';
import { sameId } from '../../common/ids.js';
import { logger } from '../../common/logger.js';
import { now as clockNow } from '../../common/time.js';
import {
  OFFER_MINUTES,
  WAITING_STATUSES,
  clockLabel,
  displayCode,
  lateRefusal,
  lineOf,
  todayOf,
} from './queue.logic.js';
import { findToken, liveTokens, notify, queueChange, setStatus, swapSlots } from './queue.shared.js';
import { view } from './queue.views.js';

const offerGone = () => new ApiError(409, 'OFFER_GONE', 'This turn has already been taken or the offer has ended.');
const inLine = (token) => WAITING_STATUSES.includes(token.status);
const expiryFrom = (at) => new Date(at.getTime() + OFFER_MINUTES * 60000);
const nameOf = (token, fallback = 'A customer') => token.customerName || fallback;
/** The caller must be the customer who holds the token (403 FORBIDDEN otherwise). */
async function ownToken(user, tokenId) {
  const token = await findToken(tokenId);
  ensure(sameId(token.user, user._id), 403, 'FORBIDDEN', 'Only the customer who booked this token can do this');
  return token;
}
/**
 * The next person to offer the late token's turn to: today's line in call order, without the late token and the tokens
 * in `declined`, only app users (walk-ins without an account can't answer; the business can give them the turn).
 */
async function nextCandidate(business, late, declined, session) {
  const skip = new Set([String(late._id), ...declined.map(String)]);
  // the same professional's line only: a turn with Dr Sharma is no use to someone waiting for Dr Mehta
  const order = lineOf(await liveTokens(business._id, late.serviceDay, session), late);
  return order.line.find((t) => t.user && t.slotStart && !skip.has(String(t._id))) ?? null;
}
const offerNotice = (candidate, business) => ({
  user: candidate.user,
  type: 'offer',
  title: 'A turn is free now',
  message: `A turn at ${business.name} is free now. Do you want it? You have ${OFFER_MINUTES} minutes.`,
  resourceId: candidate._id,
});
const placeKept = (late, message) => ({
  user: late.user,
  type: 'booking',
  title: 'Your place is kept',
  message,
  resourceId: late._id,
});

/**
 * POST /tokens/:id/late ("Running late? Move me to the next turn"), the token's customer only. Allowed by
 * queue.logic.lateRefusal (409 LATE_NOT_ALLOWED with its message). A called token goes back to the line (`waiting`, or
 * `confirmed` for an appointment) and stops being "Now serving"; the turn is offered to the first candidate for
 * OFFER_MINUTES. With nobody to offer it to, the place is kept (the move is still used).
 */
export async function late(user, tokenId) {
  const found = await ownToken(user, tokenId);
  const token = await queueChange(found.business, async (business, session) => {
    const token = await findToken(tokenId, session);
    const today = todayOf(business);
    const refusal = lateRefusal(token, lineOf(await liveTokens(business._id, today, session), token), today);
    if (refusal) throw new ApiError(409, 'LATE_NOT_ALLOWED', refusal);
    const at = clockNow();
    const wasCalled = token.status === 'called';
    Object.assign(token, { lateMoves: (token.lateMoves ?? 0) + 1, lateAt: at });
    if (wasCalled) setStatus(token, token.type === 'appointment' ? 'confirmed' : 'waiting', { calledAt: undefined });
    await token.save({ session });
    if (wasCalled) {
      await Provider.updateOne(
        { _id: business._id, currentTokenId: token._id },
        { $unset: { currentToken: '', currentTokenId: '' } },
        { session },
      );
      if (token.professional)
        await Provider.updateOne(
          { _id: business._id, professionals: { $elemMatch: { _id: token.professional, currentTokenId: token._id } } },
          { $unset: { 'professionals.$.currentToken': '', 'professionals.$.currentTokenId': '' } },
          { session },
        );
    }
    const candidate = await nextCandidate(business, token, [], session);
    if (!candidate) {
      await notify(
        [placeKept(token, 'Nobody else is waiting, so your place is kept. Please come as soon as you can.')],
        session,
      );
      return token;
    }
    await TurnOffer.create(
      [
        {
          business: business._id,
          serviceDay: token.serviceDay,
          lateToken: token._id,
          slotStart: token.slotStart,
          status: 'open',
          offeredTo: candidate._id,
          offeredAt: at,
          expiresAt: expiryFrom(at),
        },
      ],
      { session },
    );
    await notify(
      [
        offerNotice(candidate, business),
        {
          user: token.user,
          type: 'booking',
          title: 'Running late noted',
          message: "We're offering your turn to the next person. If they take it, you get their time.",
          resourceId: token._id,
        },
        {
          user: business.owner,
          type: 'queue',
          title: 'Running late',
          message: `${nameOf(token)} (${displayCode(token)}) is running late. Offering the turn to the next person.`,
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
 * POST /tokens/:id/offer/accept by the offered token's customer (`tokenId` = their token). Needs an open offer to that
 * token that has not expired (else 409 OFFER_GONE), with both tokens still in the line. The two tokens swap slots
 * (numbers and codes stay): the taker gets the late token's time and the late token gets the taker's. Claiming the
 * offer is one conditional update, so of two racing accepts one wins and the other gets OFFER_GONE.
 */
export async function acceptOffer(user, tokenId) {
  const found = await ownToken(user, tokenId);
  const token = await queueChange(found.business, async (business, session) => {
    const at = clockNow();
    const offer = await TurnOffer.findOneAndUpdate(
      { offeredTo: found._id, status: 'open', expiresAt: { $gt: at } },
      { $set: { status: 'taken', takenBy: found._id, endedReason: 'taken' } },
      { session, returnDocument: 'after', sort: { offeredAt: 1 } },
    );
    if (!offer) throw offerGone();
    const lateToken = await findToken(offer.lateToken, session);
    const taker = await findToken(tokenId, session);
    if (!inLine(taker) || !inLine(lateToken) || !taker.slotStart || !lateToken.slotStart) throw offerGone();
    Object.assign(lateToken, { rescheduledAt: at, alertSentAt: undefined });
    // "You're next" below is the taker's turn alert, so the "almost your turn" alert is not sent again on top of it.
    taker.alertSentAt = at;
    await swapSlots(lateToken, taker, session, business);
    await notify(
      [
        {
          user: lateToken.user,
          type: 'booking',
          title: 'Your new time',
          message: `${nameOf(taker, 'Someone')} took your turn. Your new time is ${clockLabel(lateToken.slot)}. Token ${displayCode(lateToken)}.`,
          resourceId: lateToken._id,
        },
        {
          user: taker.user,
          type: 'turn',
          title: "You're next",
          message: `You're next at ${business.name}. Please head there now.`,
          resourceId: taker._id,
        },
        {
          user: business.owner,
          type: 'queue',
          title: 'Turn swapped',
          message: `${nameOf(taker)} took ${nameOf(lateToken)}'s turn.`,
          resourceId: taker._id,
        },
      ],
      session,
    );
    return taker;
  });
  return view(token);
}

/**
 * Moves an open offer on from its current candidate (who declined, did not answer in time or left the line): the next
 * candidate gets it for OFFER_MINUTES (and an `offer` notification), or with nobody left it ends (`nobody`) and the late
 * customer is told their place is kept. A late token no longer in the line (or whose day has passed) ends the offer
 * quietly. The change is one conditional update on `{ _id, status: 'open', offeredTo: <current>, ...expiry }`, so it
 * happens at most once even with several API instances sweeping; returns whether it happened.
 */
export async function advanceOffer(business, offer, at, session, expiry = {}) {
  const filter = { _id: offer._id, status: 'open', offeredTo: offer.offeredTo, ...expiry };
  const lateToken = await Token.findById(offer.lateToken).session(session);
  if (!lateToken || !inLine(lateToken) || lateToken.serviceDay !== todayOf(business)) {
    const reason = ['arrived', 'called'].includes(lateToken?.status)
      ? 'arrived'
      : lateToken && inLine(lateToken)
        ? 'nobody' // its day has passed
        : 'cancelled';
    const ended = await TurnOffer.updateOne(filter, { $set: { status: 'ended', endedReason: reason } }, { session });
    return ended.modifiedCount > 0;
  }
  const candidate = await nextCandidate(business, lateToken, [...offer.declined, offer.offeredTo], session);
  const result = await TurnOffer.updateOne(
    filter,
    candidate
      ? {
          $set: { offeredTo: candidate._id, offeredAt: at, expiresAt: expiryFrom(at) },
          $addToSet: { declined: offer.offeredTo },
        }
      : { $set: { status: 'ended', endedReason: 'nobody' }, $addToSet: { declined: offer.offeredTo } },
    { session },
  );
  if (!result.modifiedCount) return false;
  await notify(
    [
      candidate
        ? offerNotice(candidate, business)
        : placeKept(lateToken, 'Nobody could take your turn. Please come as soon as you can.'),
    ],
    session,
  );
  return true;
}

/**
 * POST /tokens/:id/offer/decline by the offered token's customer: "Keep my time". They keep their slot and the offer
 * moves on (advanceOffer). An expired or ended offer is 409 OFFER_GONE.
 */
export async function declineOffer(user, tokenId) {
  const found = await ownToken(user, tokenId);
  await queueChange(found.business, async (business, session) => {
    const at = clockNow();
    const offer = await TurnOffer.findOne({ offeredTo: found._id, status: 'open', expiresAt: { $gt: at } })
      .sort({ offeredAt: 1 })
      .session(session)
      .lean();
    if (!offer || !(await advanceOffer(business, offer, at, session, { expiresAt: { $gt: at } }))) throw offerGone();
  });
  return view(await findToken(tokenId));
}

/** A candidate who leaves the line (cancels) while being offered a turn counts as declining it (inside a queue change). */
export async function candidateLeft(business, token, session) {
  const offer = await TurnOffer.findOne({ offeredTo: token._id, status: 'open' }).session(session).lean();
  if (offer) await advanceOffer(business, offer, clockNow(), session);
}

/** Open offers handled per sweep (the rest wait for the next one). */
const SWEEP_BATCH = 100;
/**
 * Moves on every open offer whose `expiresAt` is before `at`, as if its candidate had declined. Each one runs in its
 * own queue change with the conditional update of advanceOffer. Returns how many moved.
 */
export async function sweepExpiredOffers(at = clockNow()) {
  const due = await TurnOffer.find({ status: 'open', expiresAt: { $lt: at } })
    .select('_id business offeredTo')
    .sort({ expiresAt: 1 })
    .limit(SWEEP_BATCH)
    .lean();
  let moved = 0;
  for (const { _id, business: businessId, offeredTo } of due) {
    try {
      const advanced = await queueChange(businessId, async (business, session) => {
        const expiry = { expiresAt: { $lt: at } };
        const offer = await TurnOffer.findOne({ _id, status: 'open', offeredTo, ...expiry })
          .session(session)
          .lean();
        return offer ? advanceOffer(business, offer, at, session, expiry) : false;
      });
      if (advanced) moved++;
    } catch (error) {
      logger.error({ errorName: error?.name, code: error?.code }, 'Moving an expired turn offer failed');
    }
  }
  return moved;
}

/** How often the sweeper runs. */
export const OFFER_SWEEP_MS = 30000;
/**
 * The in-process timer for expired offers: `start()` sweeps every `intervalMs` (one sweep at a time, the timer does not
 * keep the process alive), `stop()` stops it and waits for a running sweep, `sweep()` runs one now. `now` is the clock
 * (default the API clock, common/time.now). Started by src/server.js only; tests create their own when they need one.
 */
export function createOfferSweeper({ intervalMs = OFFER_SWEEP_MS, now = clockNow } = {}) {
  let timer = null,
    running = null;
  const sweep = () => {
    running ??= sweepExpiredOffers(now())
      .catch((error) => {
        logger.error({ errorName: error?.name, code: error?.code }, 'Turn offer sweep failed');
        return 0;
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
      }
      return this;
    },
    async stop() {
      clearInterval(timer);
      timer = null;
      await running;
    },
    get running() {
      return Boolean(timer);
    },
  };
}

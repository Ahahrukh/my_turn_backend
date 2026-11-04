// Public facade of the queue module: queue.controller.js (and businesses.service for queueStats) import only this file.
// The work is split by who uses it:
//   queue.views.js               queue numbers and token records as the API returns them
//   booking.service.js           Join Queue / Book Appointment, walk-ins and the Join Queue estimate
//   customer.service.js          My Bookings, token detail, cancel, change slot, arrive
//   turn-offers.service.js       Running late, turn offers (accept / decline) and the sweeper for expired offers
//   queue-actions.service.js     running the queue: Call Next, transitions, give turn, reschedule, pause, availability,
//                                broadcast
//   business-reads.service.js    token lists, customers and analytics for the business
//   queue.shared.js              database helpers shared by the files above (incl. moving a token to another slot)
//   queue.logic.js               pure rules: statuses, call order, position and wait, queue placement, running late,
//                                token codes
export { queueStats, liveQueue, view, views } from './queue.views.js';
export { attachReport, reportLink, whatsappLink, download as reportDownload } from './reports.service.js';
export { respond as respondReferral, listForDoctor as referralsForDoctor } from './referrals.service.js';
export {
  referToLab,
  cancelLabReferral,
  mine as myLabReferrals,
  listForClinic as clinicLabReferrals,
  withRecommendations,
  expireLabReferrals,
} from './lab-referrals.service.js';
export { book, walkIn, queueEstimate } from './booking.service.js';
export { mine, detail, cancel, changeSlot, isOwnToken, arrive } from './customer.service.js';
export { late, acceptOffer, declineOffer, createOfferSweeper, sweepExpiredOffers } from './turn-offers.service.js';
export { act, next, call, giveTurn, reschedule, pause, setAvailability, broadcast } from './queue-actions.service.js';
export { listForBusiness, customers, analytics } from './business-reads.service.js';
export {
  setFollowUp,
  cancelFollowUp,
  mine as myFollowUps,
  listForBusiness as businessFollowUps,
  createFollowUpSweeper,
  sweepFollowUps,
} from './follow-ups.service.js';

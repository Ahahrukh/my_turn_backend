import { handle } from '../../common/http.js';
import * as service from './queue.service.js';
import { uploadContext } from '../../common/upload-context.js';
export const book = handle(
  (req) => service.book(req.user, req.params.businessId, req.input.body, req.app.locals.travel),
  201,
);
export const walkIn = handle((req) => service.walkIn(req.user, req.params.businessId, req.input.body), 201);
export const queue = handle((req) => service.liveQueue(req.params.businessId));
export const estimate = handle((req) =>
  service.queueEstimate(req.user, req.params.businessId, req.input.query, req.app.locals.travel),
);
export const next = handle((req) => service.next(req.user, req.params.businessId, req.input.body ?? {}));
export const pause = handle((req) => service.pause(req.user, req.params.businessId, req.input.body));
export const availability = handle((req) => service.setAvailability(req.user, req.params.businessId, req.input.body));
export const broadcast = handle((req) => service.broadcast(req.user, req.params.businessId, req.input.body));
export const listForBusiness = handle((req) =>
  service.listForBusiness(req.user, req.params.businessId, req.input.query),
);
export const customers = handle((req) => service.customers(req.user, req.params.businessId, req.input.query));
export const analytics = handle((req) => service.analytics(req.user, req.params.businessId, req.input.query));
export const mine = handle((req) => service.mine(req.user, req.input.query, req.app.locals.travel));
export const detail = handle((req) =>
  service.detail(req.user, req.params.tokenId, req.input.query, req.app.locals.travel),
);
export const cancel = handle((req) => service.cancel(req.user, req.params.tokenId, req.input.body));
export const arrive = handle((req) => service.arrive(req.user, req.params.tokenId));
export const call = handle((req) => service.call(req.user, req.params.tokenId));
export const late = handle((req) => service.late(req.user, req.params.tokenId));
export const acceptOffer = handle((req) => service.acceptOffer(req.user, req.params.tokenId));
export const declineOffer = handle((req) => service.declineOffer(req.user, req.params.tokenId));
export const giveTurn = handle((req) => service.giveTurn(req.user, req.params.tokenId, req.input.body));
// The token's own customer changes its slot (customer view); anyone else is the business's reschedule (owner or staff).
export const reschedule = handle(async (req) =>
  ((await service.isOwnToken(req.user, req.params.tokenId)) ? service.changeSlot : service.reschedule)(
    req.user,
    req.params.tokenId,
    req.input.body,
  ),
);
export const act = (action) => handle((req) => service.act(req.user, req.params.tokenId, action));
// Follow-ups (follow-ups.service.js): set on a visit by the business, listed for the customer and the business.
export const setFollowUp = handle((req) => service.setFollowUp(req.user, req.params.tokenId, req.input.body), 201);
export const cancelFollowUp = handle((req) => service.cancelFollowUp(req.user, req.params.followUpId));
export const myFollowUps = handle((req) => service.myFollowUps(req.user, req.input.query));
export const businessFollowUps = handle((req) =>
  service.businessFollowUps(req.user, req.params.businessId, req.input.query),
);
// Lab referrals the doctor sends (lab-referrals.service.js).
export const referToLab = handle((req) => service.referToLab(req.user, req.params.tokenId, req.input.body), 201);
export const cancelLabReferral = handle((req) => service.cancelLabReferral(req.user, req.params.labReferralId));
export const myLabReferrals = handle((req) => service.myLabReferrals(req.user));
export const clinicLabReferrals = handle((req) =>
  service.clinicLabReferrals(req.user, req.params.businessId, req.input.query),
);
// Lab reports (reports.service.js) and referrals (referrals.service.js).
export const attachReport = handle(
  async (req) =>
    service.view(await service.attachReport(req.user, req.params.tokenId, req.input.body, uploadContext(req)), {
      forBusiness: true,
    }),
  201,
);
export const reportLink = handle((req) =>
  service.reportLink(req.user, req.permissions, req.params.tokenId, uploadContext(req)),
);
export const reportWhatsapp = handle((req) => service.whatsappLink(req.user, req.params.tokenId, uploadContext(req)));
export async function reportDownload(req, res) {
  const file = await service.reportDownload(req.params.tokenId, req.input.query, uploadContext(req));
  if (file.redirect) return res.redirect(302, file.redirect);
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.sendFile(file.path, {
    headers: {
      'Content-Type': file.contentType,
      'Content-Disposition': `inline; filename="${String(file.fileName ?? 'report').replace(/[^\w.\- ]+/g, '_')}"`,
      'Cache-Control': 'private, no-store',
    },
  });
}
export const referral = (action) =>
  handle(async (req) =>
    service.view(await service.respondReferral(req.user, req.params.tokenId, action), { forBusiness: true }),
  );
export const referrals = handle(async (req) => {
  const page = await service.referralsForDoctor(req.user, req.params.businessId, req.input.query);
  return { ...page, items: await service.views(page.items, { forBusiness: true }) };
});

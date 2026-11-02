import { handle } from '../../common/http.js';
import * as service from './queue.service.js';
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

import { handle } from '../../common/http.js';
import { Provider, Staff, Specialty, ProviderType } from '../../models/index.js';
import * as service from './providers.service.js';
import { withRequirement } from '../businesses/onboarding.service.js';
export const apply = handle(req => service.apply(req.user, req.input.body), 201);
export const mine = handle(async req => ({ owned: await Provider.find({ owner: req.user._id }).select('+certificateUrls +registrationNumber +reviewReason').lean(), staffMemberships: await Staff.find({ user: req.user._id }).lean() }));
// Active types (ordered for the Home category row, with the onboarding document list and the token recommendation) and
// active specialties; template questions stay server-side.
export const catalog = handle(async () => ({ types: (await ProviderType.find({ active: true }).select('key label sortOrder recommendation requiredDocuments').sort({ sortOrder: 1, label: 1 }).lean()).map(type => ({ ...type, requiredDocuments: withRequirement(type.requiredDocuments ?? []) })), specialties: await Specialty.find({ active: true }).select('key label providerType').sort({ providerType: 1, label: 1 }).lean() }));
export const search = handle(req => service.search(req.input.query));
export const detail = handle(req => service.detail(req.params.providerId, req.input.query));
export const slots = handle(req => service.listSlots(req.params.providerId, req.input.query));
export const createSlots = handle(req => service.createSlots(req.user, req.params.providerId, req.input.body), 201);
export const staff = handle(req => service.setStaff(req.user, req.params.providerId, req.input.body));

export const editSlot = handle(req => service.editSlot(req.user, req.params.providerId, req.params.slotId, req.input.body));

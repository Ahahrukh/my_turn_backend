import { handle } from '../../common/http.js';
import * as service from './businesses.service.js';
import * as onboarding from './onboarding.service.js';
import { uploadContext } from '../../common/upload-context.js';
export const create = handle((req) => service.create(req.user, req.input.body), 201);
export const mine = handle((req) => service.mine(req.user));
export const search = handle((req) => service.search(req.input.query, req.user));
export const detail = handle((req) => service.detail(req.params.businessId, req.input.query, req.user));
export const byCode = handle((req) => service.byCode(req.input.params.code, req.input.query));
export const update = handle((req) => service.update(req.user, req.params.businessId, req.input.body));
export const slots = handle((req) => service.slots(req.params.businessId, req.input.query));
export const createDraft = handle((req) => service.createDraft(req.user, req.input.body), 201);
export const submit = handle((req) => service.submit(req.user, req.params.businessId));
export const requiredDocuments = handle((req) =>
  onboarding.requiredDocuments(req.user, req.permissions, req.params.businessId),
);
export const documents = handle((req) =>
  onboarding.listDocuments(req.user, req.permissions, req.params.businessId, uploadContext(req)),
);
export const attachDocument = handle(
  (req) => onboarding.attachDocument(req.user, req.params.businessId, req.input.body, uploadContext(req)),
  201,
);
export const removeDocument = handle((req) =>
  onboarding.removeDocument(req.user, req.params.businessId, req.params.documentId, uploadContext(req)),
);
export const addService = handle((req) => service.addService(req.user, req.params.businessId, req.input.body), 201);
export const addDefaultServices = handle((req) => service.addDefaultServices(req.user, req.params.businessId));
export const updateService = handle((req) =>
  service.updateService(req.user, req.params.businessId, req.params.serviceId, req.input.body),
);
export const removeService = handle((req) =>
  service.removeService(req.user, req.params.businessId, req.params.serviceId),
);
export const addProfessional = handle(
  (req) => service.addProfessional(req.user, req.params.businessId, req.input.body),
  201,
);
export const updateProfessional = handle((req) =>
  service.updateProfessional(req.user, req.params.businessId, req.params.professionalId, req.input.body),
);
export const removeProfessional = handle((req) =>
  service.removeProfessional(req.user, req.params.businessId, req.params.professionalId),
);

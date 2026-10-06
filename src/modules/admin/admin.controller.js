import { handle, pageOf } from '../../common/http.js';
import { isStaffRole } from '../../common/roles.js';
import * as service from './admin.service.js';
import { uploadContext } from '../uploads/uploads.controller.js';
export const users = handle(req => service.users(req.input.query));
export const providers = handle(req => service.providers(req.input.query, uploadContext(req)));
export const provider = handle(req => service.provider(req.params.providerId, uploadContext(req)));
export const review = handle(req => service.reviewProvider(req.user, req.params.providerId, req.input.body));
export const roles = handle(req => service.setRoles(req.user, req.params.userId, req.input.body));
export const rolePermissions = handle(req => service.setRolePermissions(req.user, req.input.params.key, req.input.body));
export const reports = handle(req => service.reports(req.input.query));
export const listResource = model => handle(req => pageOf(model, {}, req.input.query));
/** GET /admin/roles: like listResource, plus `assignable` (false for customer/business roles, which never get admin permissions). */
export const roleList = model => handle(async req => { const page = await pageOf(model, {}, req.input.query); return { ...page, items: page.items.map(role => ({ ...role, assignable: isStaffRole(role.key) && role.key !== 'admin' })) }; });
export const saveResource = (model, action, status) => handle(req => service.saveResource(req.user, model, action, req.input.body, req.params.resourceId), status);

export const admins = handle(req => service.admins(req.input.query));
export const addAdmin = handle(req => service.addAdmin(req.user, req.input.body));

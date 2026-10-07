import { Router } from 'express';
import { z } from 'zod';
import { authenticate, permit } from '../../middleware/auth.js';
import { validate, params, pagination, id, text, dateTime } from '../../common/http.js';
import { Permission, Plan, Coupon, Specialty, ProviderType, AuditLog, BUSINESS_STATUSES } from '../../models/index.js';
import * as controller from './admin.controller.js';
const key = z.string().regex(/^[a-z][a-z0-9_.-]{1,79}$/);
const plan = z
  .object({
    key,
    name: text(100),
    amountPaise: z.number().int().min(100).max(100000000),
    durationMonths: z.number().int().min(1).max(36),
    currency: z.literal('INR').default('INR'),
    active: z.boolean().default(true),
  })
  .strict();
const coupon = z
  .object({
    code: z.string().regex(/^[A-Z0-9_-]{3,50}$/),
    discountType: z.enum(['percent', 'fixed']),
    value: z.number().int().positive(),
    startsAt: dateTime,
    endsAt: dateTime,
    assignedUsers: z.array(id).max(1000).default([]),
    planKeys: z.array(key).max(100).default([]),
    active: z.boolean().default(true),
  })
  .strict()
  .refine(
    (v) => v.endsAt > v.startsAt && (v.discountType !== 'percent' || v.value <= 100),
    'Invalid dates or discount',
  );
export const adminRoutes = Router();
adminRoutes.use(authenticate);
adminRoutes.get('/admins', permit('roles.manage'), validate(pagination, 'query'), controller.admins);
adminRoutes.post('/admins', permit('roles.manage'), validate(z.object({ userId: id }).strict()), controller.addAdmin);
adminRoutes.get('/users', permit('users.read'), validate(pagination, 'query'), controller.users);
adminRoutes.put(
  '/users/:userId/roles',
  permit('roles.manage'),
  params('userId'),
  validate(z.object({ roles: z.array(key).min(1).max(20) }).strict()),
  controller.roles,
);
adminRoutes.get(
  '/providers',
  permit('providers.review'),
  validate(pagination.extend({ status: z.enum(BUSINESS_STATUSES).optional(), type: key.optional() }), 'query'),
  controller.providers,
);
adminRoutes.get('/providers/:providerId', permit('providers.review'), params('providerId'), controller.provider);
// A reason is required to reject or suspend (the owner sees it); optional when approving.
adminRoutes.patch(
  '/providers/:providerId/review',
  permit('providers.review'),
  params('providerId'),
  validate(
    z
      .object({ status: z.enum(['approved', 'rejected', 'suspended']), reason: text(500).optional() })
      .strict()
      .refine((v) => v.status === 'approved' || v.reason, { message: 'Please give a reason.', path: ['reason'] }),
  ),
  controller.review,
);
adminRoutes.get('/roles', permit('roles.manage'), validate(pagination, 'query'), controller.roleList);
adminRoutes.put(
  '/roles/:key/permissions',
  permit('roles.manage'),
  validate(z.object({ key }), 'params'),
  validate(z.object({ permissions: z.array(key).max(100) }).strict()),
  controller.rolePermissions,
);
adminRoutes.get(
  '/reports',
  permit('reports.read'),
  validate(
    z
      .object({ from: dateTime, to: dateTime })
      .refine(
        (v) => v.to > v.from && v.to - v.from <= 366 * 86400000,
        'Report range must be positive and at most 366 days',
      ),
    'query',
  ),
  controller.reports,
);
adminRoutes.get(
  '/audit-logs',
  permit('reports.read'),
  validate(pagination, 'query'),
  controller.listResource(AuditLog),
);
const resources = [
  ['permissions', Permission, 'roles.manage', z.object({ key, description: text(300) }).strict(), false],
  ['plans', Plan, 'offers.manage', plan, true],
  ['coupons', Coupon, 'offers.manage', coupon, true],
  [
    'provider-types',
    ProviderType,
    'catalog.manage',
    z
      .object({
        key,
        label: text(100),
        active: z.boolean().default(true),
        sortOrder: z.number().int().min(0).max(1000).optional(),
        recommendation: text(500).optional(),
        requiredDocuments: z
          .array(
            z
              .object({
                key: z.string().regex(/^[a-z][a-z0-9_]{1,79}$/),
                label: text(150),
                required: z.boolean().default(true),
                help: text(300).optional(),
              })
              .strict(),
          )
          .max(20)
          .refine((list) => new Set(list.map((d) => d.key)).size === list.length, 'Each document key once')
          .optional(),
      })
      .strict(),
    true,
  ],
  [
    'specialties',
    Specialty,
    'catalog.manage',
    z
      .object({
        key,
        label: text(100),
        providerType: key,
        questions: z.array(text(500)).length(5),
        active: z.boolean().default(true),
      })
      .strict(),
    true,
  ],
];
for (const [path, model, permission, schema, editable] of resources) {
  adminRoutes.get(`/${path}`, permit(permission), validate(pagination, 'query'), controller.listResource(model));
  adminRoutes.post(
    `/${path}`,
    permit(permission),
    validate(schema),
    controller.saveResource(model, `${path}.created`, 201),
  );
  // Stable keys are immutable; references and historical orders retain their meaning.
  if (editable)
    adminRoutes.put(
      `/${path}/:resourceId`,
      permit(permission),
      params('resourceId'),
      validate(schema),
      controller.keepStableKey(model, path === 'coupons' ? 'code' : 'key'),
      controller.saveResource(model, `${path}.updated`, 200),
    );
}

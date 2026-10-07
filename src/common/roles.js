// Customer and business roles. They never carry admin permissions: anything stored on them is ignored when a request
// is authorised, and the Roles & access endpoint refuses to grant any. (On 2026-10-05 the doctor role was given
// users.read from the admin panel and every doctor could read all accounts.) Admin access comes only from staff roles.
const ACCOUNT_ROLES = new Set(['user', 'doctor', 'provider']);
export const isStaffRole = (key) => !ACCOUNT_ROLES.has(key);
/** Permissions that a set of Role documents really grants (account roles contribute none). */
export const grantedPermissions = (roles) =>
  new Set(roles.filter((role) => isStaffRole(role.key)).flatMap((role) => role.permissions ?? []));

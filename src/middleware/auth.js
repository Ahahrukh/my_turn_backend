import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { User, Role } from '../models/index.js';
import { ApiError, ensure } from '../common/errors.js';
import { grantedPermissions } from '../common/roles.js';
export async function authenticate(req, _res, next) {
  const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
  ensure(token, 401, 'UNAUTHENTICATED', 'Bearer access token required');
  let payload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'], issuer: 'my-turn', audience: 'my-turn-api' });
  } catch {
    throw new ApiError(401, 'INVALID_TOKEN', 'Access token is invalid or expired');
  }
  ensure(
    typeof payload.sub === 'string' && /^[a-f\d]{24}$/i.test(payload.sub),
    401,
    'INVALID_TOKEN',
    'Invalid subject',
  );
  const user = await User.findById(payload.sub);
  ensure(user?.active, 401, 'INVALID_TOKEN', 'Session is no longer active');
  if (payload.version !== user.sessionVersion) {
    // Admin accounts keep one device: their old sessions end when they sign in elsewhere (auth.service signIn), and
    // the client shows why. Other accounts lose sessions only on sign-out, password reset or a role change.
    const replaced = Array.isArray(user.roles) && user.roles.includes('admin');
    throw new ApiError(
      401,
      replaced ? 'SESSION_REPLACED' : 'INVALID_TOKEN',
      replaced
        ? 'This session has ended because the account was signed in on another device. Please sign in again.'
        : 'Session is no longer active',
    );
  }
  req.user = user;
  const roles = await Role.find({ key: { $in: user.roles } }).lean();
  req.permissions = grantedPermissions(roles); // customer/business roles never grant admin permissions
  next();
}
export const permit = (permission) => (req, _res, next) => {
  ensure(req.permissions.has(permission), 403, 'FORBIDDEN', 'Permission required');
  next();
};
export const profileRequired = (req, _res, next) => {
  ensure(req.user.profileCompleted, 403, 'PROFILE_INCOMPLETE', 'Complete your profile first');
  next();
};

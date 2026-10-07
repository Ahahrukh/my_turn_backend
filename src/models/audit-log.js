import { Schema, make, ref } from './common.js';

// One record per admin mutation (admin.service audit()).
export const AuditLog = make('AuditLog', {
  actor: ref('User'),
  action: String,
  resourceId: String,
  metadata: Schema.Types.Mixed,
});

import { handle } from '../../common/http.js';
import { uploadContext } from '../../common/upload-context.js';
import * as onboarding from '../businesses/onboarding.service.js';
import * as service from './uploads.service.js';
import * as reports from '../queue/reports.service.js';
const keyOf = (req) => [].concat(req.params.key).join('/');
export const presign = handle((req) =>
  req.input.body.purpose === 'report'
    ? reports.presignReport(req.user, req.input.body, uploadContext(req))
    : onboarding.presignDocument(req.user, req.input.body, uploadContext(req)),
);
/** PUT /uploads/local/<key>?expires&signature (local driver): the signed URL is the authorization, like S3's. */
export const localPut = handle((req) =>
  service.saveLocalUpload(req.app.locals.storage, keyOf(req), req.get('content-type') ?? '', req.query, req.body),
);
/** GET /uploads/local/<key> (local driver): the owner of the file's business or a reviewer (providers.review). */
export async function localGet(req, res) {
  const file = await onboarding.localFile(req.user, req.permissions, keyOf(req), uploadContext(req));
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.sendFile(file.path, {
    headers: {
      'Content-Type': file.contentType,
      'Content-Disposition': 'inline',
      'Cache-Control': 'private, no-store',
    },
  });
}

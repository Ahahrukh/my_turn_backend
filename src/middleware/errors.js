import { ZodError } from 'zod';
import { ApiError } from '../common/errors.js';
import { logger } from '../common/logger.js';
export function errorHandler(error, req, res, _next) {
  let status = 500,
    code = 'INTERNAL_ERROR',
    message = 'An unexpected error occurred',
    details;
  if (error instanceof ApiError) ({ status, code, message, details } = error);
  else if (error instanceof ZodError) {
    status = 422;
    code = 'VALIDATION_ERROR';
    message = 'Invalid request';
    details = error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
  } else if (error.code === 11000) {
    status = 409;
    code = 'CONFLICT';
    message = 'Resource already exists or has been claimed';
  } else if (error.name === 'CastError' || error.name === 'ValidationError' || error.type === 'entity.parse.failed') {
    status = 400;
    code = 'BAD_REQUEST';
    message = 'Invalid request data';
  } else if (error.type === 'entity.too.large') {
    status = 413;
    code = 'PAYLOAD_TOO_LARGE';
    message = 'Request body too large';
  }
  if (status >= 500)
    logger.error({ requestId: req.id, errorName: error.name, errorCode: error.code }, 'Request failed');
  res
    .status(status)
    .json({ success: false, error: { code, message, ...(details ? { details } : {}), requestId: req.id } });
}

import { env } from '../../config/env.js';
import { logger } from '../../common/logger.js';
import { ApiError, ensure } from '../../common/errors.js';
// SMS delivery for one-time passwords, chosen by SMS_PROVIDER (same pattern as billing/payment.gateway.js).
// Tests inject their own `{ sendOtp(mobile, code) }`; it may also supply `generateCode()` (honoured only in NODE_ENV=test).
const drivers = {
  // Development only: the code goes to the server log, never into an API response.
  console: () => ({
    async sendOtp(mobile, code) {
      ensure(env.NODE_ENV !== 'production', 503, 'SMS_UNAVAILABLE', 'SMS has not been configured');
      logger.info({ mobile, otp: code }, 'OTP (console SMS driver, development only)');
    },
  }),
  // TEST MODE (no SMS service yet): nothing is sent; requestOtp returns the code in the API response as `testCode`
  // and the web/app show it in a popup. Anyone can then sign in as any number, so switch to msg91 before real launch.
  response: () => ({
    exposesCode: true,
    async sendOtp(mobile) {
      logger.warn({ mobile }, 'OTP returned in the API response (SMS_PROVIDER=response, test mode)');
    },
  }),
  // MSG91 Flow API. The DLT-approved template linked in MSG91 must contain ##otp##.
  msg91: () => ({
    async sendOtp(mobile, code) {
      ensure(env.MSG91_AUTH_KEY && env.MSG91_TEMPLATE_ID, 503, 'SMS_UNAVAILABLE', 'SMS has not been configured');
      let response;
      try {
        response = await fetch('https://control.msg91.com/api/v5/flow', {
          method: 'POST',
          signal: AbortSignal.timeout(8000),
          headers: { authkey: env.MSG91_AUTH_KEY, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            template_id: env.MSG91_TEMPLATE_ID,
            short_url: '0',
            ...(env.MSG91_SENDER_ID ? { sender: env.MSG91_SENDER_ID } : {}),
            recipients: [{ mobiles: mobile.replace(/^\+/, ''), otp: code }],
          }),
        });
      } catch {
        throw new ApiError(502, 'SMS_FAILED', 'Could not send the code. Please try again.');
      }
      if (!response.ok) {
        logger.warn({ status: response.status }, 'MSG91 rejected an OTP SMS');
        throw new ApiError(502, 'SMS_FAILED', 'Could not send the code. Please try again.');
      }
    },
  }),
};
export const createSmsGateway = (provider = env.SMS_PROVIDER) => drivers[provider]();

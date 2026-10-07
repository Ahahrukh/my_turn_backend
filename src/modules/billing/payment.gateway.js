import Razorpay from 'razorpay';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { ensure, ApiError } from '../../common/errors.js';
export function verifySignature(message, signature, secret) {
  if (!secret || typeof signature !== 'string' || !/^[a-f\d]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(message).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
export function createGateway() {
  let client;
  function sdk() {
    ensure(
      env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET,
      503,
      'PAYMENTS_UNAVAILABLE',
      'Payment gateway has not been configured',
    );
    client ??= new Razorpay({ key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET });
    return client;
  }
  return {
    async createOrder(input) {
      const gateway = sdk();
      try {
        return await gateway.orders.create(input);
      } catch {
        throw new ApiError(502, 'GATEWAY_ERROR', 'Unable to create payment order');
      }
    },
    async fetchPayment(paymentId) {
      const gateway = sdk();
      try {
        return await gateway.payments.fetch(paymentId);
      } catch {
        throw new ApiError(502, 'GATEWAY_ERROR', 'Unable to verify payment');
      }
    },
  };
}

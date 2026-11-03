import { createHmac, timingSafeEqual } from 'node:crypto';

// Both Razorpay signatures are HMAC-SHA256 as hex (docs: payment verification, webhook validation).
const hexHmac = (secret: string, data: string | Buffer) => createHmac('sha256', secret).update(data).digest('hex');

// Constant time, so how long a compare takes says nothing about how much of a forged signature was right.
function sameSignature(expected: string, given: string | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Checkout's signature is over "order_id|payment_id" with the key secret. The
// order id must be ours, from the booking, not the one Checkout sent back.
export function checkoutSignatureOk(orderId: string, paymentId: string, signature: string, keySecret: string): boolean {
  return sameSignature(hexHmac(keySecret, `${orderId}|${paymentId}`), signature);
}

// The webhook's signature is over the exact raw body with the webhook secret,
// so the body must not be parsed and re-serialised first.
export function webhookSignatureOk(rawBody: Buffer, signature: string | undefined, webhookSecret: string): boolean {
  return sameSignature(hexHmac(webhookSecret, rawBody), signature);
}

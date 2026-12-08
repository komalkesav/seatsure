import { api, ApiError } from './api';
import type { Booking, PayOrder } from './types';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// crypto.randomUUID only exists on HTTPS pages (and localhost);
// getRandomValues works on plain HTTP too.
function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Worth sending again: no answer came back (it may still have reached the
// server), the server said "too many at once" (429, e.g. claim_busy), or the
// first copy is still being worked on (409 in_progress).
function retryable(err: unknown): err is ApiError {
  return err instanceof ApiError && (err.status === 0 || err.status === 429 || err.code === 'in_progress');
}

export interface BookOptions {
  maxTries?: number;
}

// One press of Book. The idempotency key is made once and sent again on every
// retry: the API answers a repeat with the booking it already made, so a retry
// can never make a second booking. Waits Retry-After (1 s if none) plus up to
// half a second at random, so retries from many pages do not land together.
export async function bookSeat(journeyId: string, cls: string, { maxTries = 20 }: BookOptions = {}): Promise<Booking> {
  const key = newKey();
  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await api<{ booking: Booking }>('POST', '/bookings', {
        body: { journeyId, class: cls },
        headers: { 'idempotency-key': key },
      });
      return data.booking;
    } catch (err) {
      if (!retryable(err) || attempt >= maxTries) throw err;
      await sleep((err.retryAfterSeconds ?? 1) * 1000 + Math.random() * 500);
    }
  }
}

// Asks the API for a Razorpay order. 409 in_progress means an earlier press is
// still asking Razorpay; the next ask returns that same order (MICRO_DESIGN 4).
export async function startPayment(bookingId: string, maxTries = 5): Promise<PayOrder> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await api<PayOrder>('POST', `/bookings/${bookingId}/pay`);
      return data;
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'in_progress') || attempt >= maxTries) throw err;
      await sleep(1000);
    }
  }
}

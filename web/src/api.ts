// Every call to the API goes through here. It adds the token, turns an error
// answer into an ApiError the screens can switch on, and logs out on a 401.

export class ApiError extends Error {
  constructor(
    readonly status: number, // 0 when the request never got an answer
    readonly code: string, // the API's "error" field, e.g. sold_out
    readonly body: Record<string, unknown>,
    readonly retryAfterSeconds: number | null,
  ) {
    super(code);
  }
}

let token: string | null = null;
let onUnauthorized: () => void = () => {};

export function setAuth(newToken: string | null, whenUnauthorized: () => void): void {
  token = newToken;
  onUnauthorized = whenUnauthorized;
}

// The server's clock minus this browser's, so a hold that ends at the server's
// 10:05 shows the right time left on a phone whose clock is off. The Date
// header has whole seconds only, so differences under 2 s are treated as none.
let clockOffsetMs = 0;

function noteServerTime(dateHeader: string | null): void {
  const server = dateHeader ? Date.parse(dateHeader) : NaN;
  if (Number.isNaN(server)) return;
  const offset = server - Date.now();
  clockOffsetMs = Math.abs(offset) < 2000 ? 0 : offset;
}

// A time from the server, as a time on this browser's clock (milliseconds).
export function localTime(serverIso: string): number {
  return Date.parse(serverIso) - clockOffsetMs;
}

export interface CallOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

export async function api<T>(method: string, path: string, opts: CallOptions = {}): Promise<{ status: number; data: T }> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(opts.body !== undefined && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiError(0, 'network_error', {}, null);
  }
  noteServerTime(res.headers.get('date'));
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 401 && token) onUnauthorized();
    const retry = Number(res.headers.get('retry-after'));
    const code = typeof data.error === 'string' ? data.error : `http_${res.status}`;
    throw new ApiError(res.status, code, data, Number.isFinite(retry) && retry > 0 ? retry : null);
  }
  return { status: res.status, data: data as T };
}

// Words for the codes a user can hit. Anything else shows its code.
const MESSAGES: Record<string, string> = {
  network_error: 'Could not reach the server. Check your connection and try again.',
  rate_limited: 'Too many tries. Wait a moment and try again.',
  email_taken: 'An account with this email already exists. Log in instead.',
  wrong_email_or_password: 'Wrong email or password.',
  sold_out: 'Sold out: no seat is left in this class.',
  already_booked: 'You already have a booking on this train. Open My bookings to see it.',
  queue_unavailable: 'The waiting queue is down for a moment. Trying again.',
  payments_not_configured: 'Payments are not set up on this server.',
  hold_gone: 'Your hold has run out, so this seat is no longer yours.',
  already_paid: 'This booking is already paid.',
  in_progress: 'Still working on your last request. Try again in a moment.',
  not_cancellable: 'This booking can no longer be cancelled.',
  bad_signature: 'The payment could not be checked. If money left your account, it will be refunded.',
  claim_busy: 'Many people are booking this second. Please try again.',
  not_admitted: 'Your turn in the queue ran out.',
  email_not_verified: 'Verify your email before joining a queue or a waitlist.',
  no_queue: 'This train has no waiting queue.',
  no_such_journey: 'No such train.',
  no_such_booking: 'No such booking.',
  seats_available: 'A seat is free in this class right now: book it instead of joining the waitlist.',
  not_waiting: 'You are not on the waitlist for this class.',
  refund_pending: 'Cancelled, but the refund did not go through yet. Press "Retry refund" in a moment.',
  internal: 'Something went wrong on the server.',
};

export function messageFor(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'invalid_request' && Array.isArray(err.body.issues)) {
      return (err.body.issues as { path: string; message: string }[]).map((i) => `${i.path}: ${i.message}`).join('; ');
    }
    if (err.status === 429 && err.code !== 'claim_busy') return MESSAGES.rate_limited!;
    return MESSAGES[err.code] ?? `The server said: ${err.code}`;
  }
  return 'Something went wrong in the page.';
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bookSeat, startPayment } from '../src/book';

function answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

const booking = {
  id: 'b1',
  journeyId: 'j1',
  class: 'SL',
  status: 'pending_payment',
  amount: 75_500,
  createdAt: '2026-12-08T10:00:00.000Z',
  seat: { id: 's1', coach: 'S1', number: 1, status: 'held', holdExpiresAt: '2026-12-08T10:10:00.000Z' },
};

const keyOf = (call: unknown[]) => (call[1] as { headers: Record<string, string> }).headers['idempotency-key'];

describe('bookSeat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('waits for Retry-After on claim_busy, then retries with the same idempotency key', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer(429, { error: 'claim_busy' }, { 'retry-after': '1' }))
      .mockResolvedValueOnce(answer(201, { booking }));
    vi.stubGlobal('fetch', fetchMock);

    const result = bookSeat('j1', 'SL');
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1); // not before Retry-After
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toEqual(booking);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = fetchMock.mock.calls.map(keyOf);
    expect(first?.length).toBeGreaterThanOrEqual(8); // the API wants 8 to 100 characters
    expect(second).toBe(first);
  });

  it('retries with the same key when a request got no answer', async () => {
    // A timeout may still have reached the server; the same key makes the retry safe.
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(answer(201, { booking }));
    vi.stubGlobal('fetch', fetchMock);

    const result = bookSeat('j1', 'SL');
    await vi.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toEqual(booking);
    expect(keyOf(fetchMock.mock.calls[1]!)).toBe(keyOf(fetchMock.mock.calls[0]!));
  });

  it('sends the journey and class, and returns a repeat (200) like a new booking', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(answer(200, { booking }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(bookSeat('j1', 'SL')).resolves.toEqual(booking);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/bookings');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ journeyId: 'j1', class: 'SL' });
  });

  it('gives up at once on sold_out, without retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(409, { error: 'sold_out' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(bookSeat('j1', 'SL')).rejects.toMatchObject({ status: 409, code: 'sold_out' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops after the last try and reports the last answer', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => answer(429, { error: 'claim_busy' }, { 'retry-after': '1' }));
    vi.stubGlobal('fetch', fetchMock);

    const result = bookSeat('j1', 'SL', { maxTries: 3 });
    const settled = expect(result).rejects.toMatchObject({ status: 429, code: 'claim_busy' });
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('uses a new key for each press of Book', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => answer(201, { booking }));
    vi.stubGlobal('fetch', fetchMock);

    await bookSeat('j1', 'SL');
    await bookSeat('j1', 'SL');
    expect(keyOf(fetchMock.mock.calls[1]!)).not.toBe(keyOf(fetchMock.mock.calls[0]!));
  });
});

describe('startPayment', () => {
  const order = { orderId: 'order_1', amount: 75_500, currency: 'INR', keyId: 'rzp_test_x', holdExpiresAt: '2026-12-08T10:15:00.000Z' };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('asks again while the first press is still making the order (409 in_progress)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(answer(409, { error: 'in_progress' }))
      .mockResolvedValueOnce(answer(200, order));
    vi.stubGlobal('fetch', fetchMock);

    const result = startPayment('b1');
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toEqual(order);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/bookings/b1/pay', '/api/bookings/b1/pay']);
  });

  it('does not ask again when the hold is gone (410)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(410, { error: 'hold_gone' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(startPayment('b1')).rejects.toMatchObject({ status: 410, code: 'hold_gone' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

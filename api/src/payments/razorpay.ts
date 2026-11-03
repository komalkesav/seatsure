import { GatewayError, type GatewayOrder, type GatewayPayment, type GatewayRefund, type PaymentGateway } from './gateway';

const API = 'https://api.razorpay.com/v1';

// Three REST calls with Basic auth (key id and key secret) on Node's own fetch,
// instead of Razorpay's SDK: no extra dependency for so little.
export function razorpayGateway(keyId: string, keySecret: string, fetchImpl: typeof fetch = fetch): PaymentGateway {
  const authorization = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  async function call<T>(method: 'GET' | 'POST', path: string, body?: object): Promise<T> {
    const res = await fetchImpl(`${API}${path}`, {
      method,
      headers: { Authorization: authorization, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const error = (data as { error?: { code?: string; description?: string } } | null)?.error;
      throw new GatewayError(res.status, error?.code, error?.description ?? `Razorpay answered ${res.status}`);
    }
    return data as T;
  }

  // Encoded, so an id from a webhook or a browser cannot point the call elsewhere.
  const paymentPath = (id: string) => `/payments/${encodeURIComponent(id)}`;

  return {
    keyId,
    createOrder: (o) => call<GatewayOrder>('POST', '/orders', { amount: o.amount, currency: 'INR', receipt: o.receipt, notes: o.notes }),
    fetchPayment: (id) => call<GatewayPayment>('GET', paymentPath(id)),
    refund: (id, r) => call<GatewayRefund>('POST', `${paymentPath(id)}/refund`, { amount: r.amount, receipt: r.receipt, notes: r.notes }),
  };
}

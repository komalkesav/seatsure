import { GatewayError } from '../src/payments/gateway';
import { razorpayGateway } from '../src/payments/razorpay';

// The real client, with fetch replaced: checks what goes over the wire.
function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

const auth = `Basic ${Buffer.from('rzp_test_id:shh-secret').toString('base64')}`;

describe('Razorpay client', () => {
  test('creates an order in paise, INR, with Basic auth', async () => {
    const { calls, fetchImpl } = fakeFetch(200, { id: 'order_1', amount: 75_500, currency: 'INR', receipt: 'b1' });
    const gateway = razorpayGateway('rzp_test_id', 'shh-secret', fetchImpl);

    const order = await gateway.createOrder({ amount: 75_500, receipt: 'b1', notes: { bookingId: 'b1' } });

    expect(order.id).toBe('order_1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.razorpay.com/v1/orders');
    expect(calls[0]!.init.method).toBe('POST');
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe(auth);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ amount: 75_500, currency: 'INR', receipt: 'b1', notes: { bookingId: 'b1' } });
  });

  test('refunds with the amount and a receipt, and fetches payments', async () => {
    const refund = fakeFetch(200, { id: 'rfnd_1', payment_id: 'pay_1', amount: 75_500 });
    await razorpayGateway('rzp_test_id', 'shh-secret', refund.fetchImpl).refund('pay_1', { amount: 75_500, receipt: 'refund-b1', notes: {} });
    expect(refund.calls[0]!.url).toBe('https://api.razorpay.com/v1/payments/pay_1/refund');
    expect(JSON.parse(String(refund.calls[0]!.init.body))).toEqual({ amount: 75_500, receipt: 'refund-b1', notes: {} });

    const fetched = fakeFetch(200, { id: 'pay_1', order_id: 'order_1', amount: 75_500, currency: 'INR', status: 'captured', amount_refunded: 0 });
    const payment = await razorpayGateway('rzp_test_id', 'shh-secret', fetched.fetchImpl).fetchPayment('pay_1');
    expect(fetched.calls[0]!.url).toBe('https://api.razorpay.com/v1/payments/pay_1');
    expect(fetched.calls[0]!.init.method).toBe('GET');
    expect(payment.status).toBe('captured');
  });

  test('an error answer becomes a GatewayError that never contains the secret', async () => {
    const { fetchImpl } = fakeFetch(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'The payment has been fully refunded already.' } });
    const gateway = razorpayGateway('rzp_test_id', 'shh-secret', fetchImpl);

    const err = await gateway.refund('pay_1', { amount: 1, receipt: 'r', notes: {} }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GatewayError);
    expect(err).toMatchObject({ status: 400, code: 'BAD_REQUEST_ERROR' });
    expect(JSON.stringify(err) + String(err)).not.toContain('shh-secret');
  });

  test('a payment id cannot change the path it is sent to', async () => {
    const { calls, fetchImpl } = fakeFetch(200, {});
    await razorpayGateway('rzp_test_id', 'shh-secret', fetchImpl).fetchPayment('../orders');
    expect(calls[0]!.url).toBe('https://api.razorpay.com/v1/payments/..%2Forders');
  });
});

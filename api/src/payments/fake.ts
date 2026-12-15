import { GatewayError, type GatewayOrder, type GatewayPayment, type GatewayRefund, type PaymentGateway } from './gateway';

// Stands in for Razorpay in tests and in load tests (PAYMENTS=fake), with the
// behaviour its docs describe: refunds only of captured payments, never more
// than was paid, and a refund receipt that may be used only once per payment.
// Everything is in this process's memory, so it works with one API process only.
export class FakeGateway implements PaymentGateway {
  readonly keyId = 'rzp_test_fake';
  readonly orders: GatewayOrder[] = [];
  readonly payments = new Map<string, GatewayPayment>();
  readonly refunds: (GatewayRefund & { receipt: string })[] = [];
  failRefunds = false; // true: refunds fail as if Razorpay were down
  private n = 0;
  private readonly orderById = new Map<string, GatewayOrder>(); // a load test makes thousands

  async createOrder(order: { amount: number; receipt: string; notes: Record<string, string> }): Promise<GatewayOrder> {
    const created = { id: `order_fake${++this.n}`, amount: order.amount, currency: 'INR', receipt: order.receipt };
    this.orders.push(created);
    this.orderById.set(created.id, created);
    return created;
  }

  // What a user paying in Checkout causes on Razorpay's side.
  pay(orderId: string, opts: { amount?: number; status?: 'captured' | 'authorized' } = {}): GatewayPayment {
    const order = this.orderById.get(orderId);
    if (!order) throw new GatewayError(400, 'BAD_REQUEST_ERROR', `no fake order ${orderId}`);
    const payment = {
      id: `pay_fake${++this.n}`,
      order_id: orderId,
      amount: opts.amount ?? order.amount,
      currency: 'INR',
      status: opts.status ?? 'captured',
      amount_refunded: 0,
    };
    this.payments.set(payment.id, payment);
    return payment;
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new GatewayError(400, 'BAD_REQUEST_ERROR', 'The id provided does not exist');
    return { ...payment };
  }

  async refund(paymentId: string, refund: { amount: number; receipt: string; notes: Record<string, string> }): Promise<GatewayRefund> {
    if (this.failRefunds) throw new GatewayError(503, undefined, 'Razorpay is unavailable');
    const payment = this.payments.get(paymentId);
    if (!payment) throw new GatewayError(400, 'BAD_REQUEST_ERROR', 'The id provided does not exist');
    if (payment.status !== 'captured') {
      throw new GatewayError(400, 'BAD_REQUEST_ERROR', 'The payment status should be captured for action to be taken.');
    }
    if (this.refunds.some((r) => r.payment_id === paymentId && r.receipt === refund.receipt)) {
      throw new GatewayError(400, 'BAD_REQUEST_ERROR', 'A refund with this receipt already exists');
    }
    if (payment.amount_refunded + refund.amount > payment.amount) {
      throw new GatewayError(400, 'BAD_REQUEST_ERROR', 'The payment has been fully refunded already.');
    }
    const created = { id: `rfnd_fake${++this.n}`, payment_id: paymentId, amount: refund.amount, receipt: refund.receipt };
    this.refunds.push(created);
    payment.amount_refunded += refund.amount;
    return created;
  }
}

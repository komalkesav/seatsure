// What the API needs from Razorpay, so tests can use a fake. Field names are
// Razorpay's own (docs: Orders API, Payments API, Refunds API).

export interface GatewayOrder {
  id: string;
  amount: number; // paise
  currency: string;
  receipt: string;
}

export interface GatewayPayment {
  id: string;
  order_id: string;
  amount: number; // paise
  currency: string;
  status: string; // created, authorized, captured, refunded, failed
  amount_refunded: number;
}

export interface GatewayRefund {
  id: string;
  payment_id: string;
  amount: number;
}

export interface PaymentGateway {
  readonly keyId: string; // public: Checkout needs it in the browser
  createOrder(order: { amount: number; receipt: string; notes: Record<string, string> }): Promise<GatewayOrder>;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  refund(paymentId: string, refund: { amount: number; receipt: string; notes: Record<string, string> }): Promise<GatewayRefund>;
}

export class GatewayError extends Error {
  override readonly name = 'GatewayError';
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

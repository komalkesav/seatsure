// Razorpay Checkout, loaded only when the user goes to pay (PERFORMANCE rule 8):
// its script is large, and in a rush most visitors never get a seat.

const SCRIPT = 'https://checkout.razorpay.com/v1/checkout.js';

// What Checkout hands the page after a payment; the page passes it to /verify.
export interface CheckoutSuccess {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

interface CheckoutOptions {
  key: string;
  order_id: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  prefill: { email: string };
  handler: (result: CheckoutSuccess) => void;
  modal: { ondismiss: () => void };
}

interface CheckoutInstance {
  open(): void;
  on(event: 'payment.failed', listener: (event: { error?: { description?: string } }) => void): void;
}

declare global {
  interface Window {
    Razorpay?: new (options: CheckoutOptions) => CheckoutInstance;
  }
}

let loading: Promise<void> | null = null;

function loadCheckout(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      loading = null; // let the next press try again
      reject(new Error('Could not load Razorpay Checkout.'));
    };
    document.head.append(script);
  });
  return loading;
}

export type CheckoutOutcome = { kind: 'paid'; result: CheckoutSuccess } | { kind: 'closed'; lastError: string | null };

export interface Order {
  keyId: string;
  orderId: string;
  amount: number;
  currency: string;
}

// Opens Checkout for an order the API made. The amount comes from the API's
// order, never from the page; Razorpay charges what the order says.
export async function payWithCheckout(order: Order, description: string, email: string): Promise<CheckoutOutcome> {
  await loadCheckout();
  const Razorpay = window.Razorpay;
  if (!Razorpay) throw new Error('Razorpay Checkout did not start.');
  return new Promise((resolve) => {
    let lastError: string | null = null;
    const checkout = new Razorpay({
      key: order.keyId,
      order_id: order.orderId,
      amount: order.amount,
      currency: order.currency,
      name: 'SeatSure (test mode)',
      description,
      prefill: { email },
      handler: (result) => resolve({ kind: 'paid', result }),
      modal: { ondismiss: () => resolve({ kind: 'closed', lastError }) },
    });
    // A failed try keeps Checkout open so the user can try again; only note why.
    checkout.on('payment.failed', (event) => {
      lastError = event.error?.description ?? 'Payment failed.';
    });
    checkout.open();
  });
}

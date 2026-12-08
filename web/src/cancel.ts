import { api, ApiError, messageFor } from './api';
import { formatRupees } from './format';
import type { Booking } from './types';

// Cancelling (stage 7): a held seat, or a paid booking with a full refund.
// Either way the seat goes to the next person on the waitlist, or back on sale.

export const canCancel = (b: Booking) => b.status === 'pending_payment' || b.status === 'confirmed' || b.refundDue;

export function cancelLabel(b: Booking): string {
  if (b.refundDue) return 'Retry refund';
  return b.status === 'confirmed' ? 'Cancel and refund' : 'Cancel booking';
}

export function cancelQuestion(b: Booking): string {
  if (b.refundDue) return `Ask Razorpay again to refund ${formatRupees(b.amount)}?`;
  const seat = 'The seat goes to the next person on the waitlist, or back on sale.';
  if (b.status === 'confirmed') return `Cancel this paid booking? ${seat} The full fare, ${formatRupees(b.amount)}, is refunded (test mode: no real money moves).`;
  return `Cancel this booking? ${seat}`;
}

// The booking afterwards, and a message when the refund has not gone through:
// the booking is cancelled anyway, and asking again retries the refund.
export async function cancelBooking(id: string): Promise<{ booking: Booking; problem: string | null }> {
  try {
    const { data } = await api<{ booking: Booking }>('POST', `/bookings/${id}/cancel`);
    return { booking: data.booking, problem: null };
  } catch (err) {
    if (err instanceof ApiError && err.code === 'refund_pending') return { booking: err.body.booking as Booking, problem: messageFor(err) };
    throw err;
  }
}

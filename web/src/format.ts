const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const when = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

export const formatRupees = (paise: number) => rupees.format(paise / 100);
export const formatWhen = (iso: string) => when.format(new Date(iso));

// The API's status names, in words a passenger would use.
export const BOOKING_STATUS: Record<string, string> = {
  pending_payment: 'Seat held, waiting for payment',
  confirmed: 'Confirmed',
  expired: 'Hold ran out',
  cancelled: 'Cancelled',
  refunded: 'Refunded',
};

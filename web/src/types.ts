// The shapes the API answers with (api/src/routes/*). Ids and dates arrive as strings.

export type SeatStatus = 'free' | 'held' | 'confirmed';
export type BookingStatus = 'pending_payment' | 'confirmed' | 'expired' | 'cancelled' | 'refunded';

export interface FareClass {
  code: string;
  name: string;
  pricePaise: number;
}

export interface Journey {
  id: string;
  trainNumber: string;
  trainName: string;
  from: string;
  to: string;
  departure: string;
  classes: FareClass[];
  rush: boolean;
  opensAt: string | null;
}

export interface Seat {
  id: string;
  class: string;
  coach: string;
  number: number;
  status: SeatStatus;
}

export interface Booking {
  id: string;
  journeyId: string;
  class: string;
  status: BookingStatus;
  amount: number; // paise
  createdAt: string;
  seat: { id: string; coach: string; number: number; status: SeatStatus; holdExpiresAt: string | null } | null;
}

// MICRO_DESIGN section 6: what the queue routes answer.
export type QueueStatus =
  | { state: 'admitted'; admitExpiresInSeconds: number }
  | { state: 'waiting'; position: number }
  | { state: 'pre_queue'; opensInSeconds: number }
  | { state: 'opening' }
  | { state: 'not_in_queue' };

// POST /api/bookings/:id/pay
export interface PayOrder {
  orderId: string;
  amount: number;
  currency: string;
  keyId: string;
  holdExpiresAt: string;
}

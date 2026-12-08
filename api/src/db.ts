import type { Db, ObjectId } from 'mongodb';

export type SeatStatus = 'free' | 'held' | 'confirmed';
export type BookingStatus = 'pending_payment' | 'confirmed' | 'expired' | 'cancelled' | 'refunded';

export interface UserDoc {
  _id: ObjectId;
  email: string;
  passwordHash: string;
  createdAt: Date;
  emailVerifiedAt?: Date;
  otp?: { hash: string; expiresAt: Date; tries: number };
}

export interface FareClass {
  code: string;
  name: string;
  pricePaise: number;
  seats: number; // seats in this class, fixed at seeding; the waitlist cap is a share of it (stage 7)
  waiting: number; // users on this class's waitlist (waiting or being promoted), kept by conditional updates (stage 7)
}

export interface JourneyDoc {
  _id: ObjectId;
  trainNumber: string;
  trainName: string;
  from: string;
  to: string;
  departure: Date;
  classes: FareClass[];
  rush: boolean; // waiting queue on or off (stage 5)
  seq: number; // orders live seat updates (stage 7)
  opensAt?: Date; // rush journeys: joins before this go to the shuffled pre-queue (stage 5b)
}

export interface SeatDoc {
  _id: ObjectId;
  journeyId: ObjectId;
  class: string;
  coach: string;
  number: number;
  status: SeatStatus;
  heldBy: ObjectId | null;
  bookingId: ObjectId | null;
  holdExpiresAt: Date | null;
  payStarted: boolean;
}

export interface BookingDoc {
  _id: ObjectId;
  userId: ObjectId;
  journeyId: ObjectId;
  class: string;
  seatId: ObjectId | null;
  status: BookingStatus;
  active: boolean; // true while pending_payment or confirmed
  amount: number; // paise, read from the journey, never from the client
  idempotencyKey: string;
  createdAt: Date;
  razorpayOrderId?: string;
  // Set when confirmed. On a booking still 'cancelled' it means the user
  // cancelled after paying and the refund has not gone through yet.
  razorpayPaymentId?: string;
  fromWaitlist?: boolean; // made by a promotion (stage 7)
}

export interface WaitlistDoc {
  _id: ObjectId;
  journeyId: ObjectId;
  class: string;
  userId: ObjectId;
  joinedAt: Date;
  status: 'waiting' | 'promoting' | 'done' | 'left';
  promotingAt?: Date; // set while a promotion is under way; a stale one means the process died mid-way
  bookingId?: ObjectId; // done: the booking the promotion made. With promotedAt, this is the stored notice
  promotedAt?: Date;
}

export interface WebhookEventDoc {
  _id: ObjectId;
  eventId: string;
  type: string;
  receivedAt: Date;
}

export function collections(db: Db) {
  return {
    users: db.collection<UserDoc>('users'),
    journeys: db.collection<JourneyDoc>('journeys'),
    seats: db.collection<SeatDoc>('seats'),
    bookings: db.collection<BookingDoc>('bookings'),
    waitlist: db.collection<WaitlistDoc>('waitlist'),
    webhookEvents: db.collection<WebhookEventDoc>('webhookEvents'),
  };
}

// Indexes from docs/ARCHITECTURE.md. Creating an index that already exists is a no-op.
export async function ensureIndexes(db: Db): Promise<void> {
  const c = collections(db);
  await Promise.all([
    c.users.createIndex({ email: 1 }, { unique: true }),

    c.seats.createIndex({ journeyId: 1, coach: 1, number: 1 }, { unique: true }),
    // The claim's first step matches the first three fields and sorts on the
    // last two, so the first free seat in order is the index's first entry.
    c.seats.createIndex({ journeyId: 1, class: 1, status: 1, coach: 1, number: 1 }),
    // Run-out holds: the claim's second step and the sweeper.
    c.seats.createIndex({ status: 1, holdExpiresAt: 1 }),
    // Finds the seat of a booking (cancel, sweeper, my bookings).
    c.seats.createIndex({ bookingId: 1 }),

    // Stops one user holding several seats on a journey, even when requests race.
    c.bookings.createIndex(
      { userId: 1, journeyId: 1 },
      { unique: true, partialFilterExpression: { active: true }, name: 'one_live_booking_per_journey' },
    ),
    c.bookings.createIndex({ userId: 1, idempotencyKey: 1 }, { unique: true }),
    c.bookings.createIndex({ razorpayPaymentId: 1 }, { unique: true, sparse: true }),
    // The webhook finds a booking by its Razorpay order.
    c.bookings.createIndex({ razorpayOrderId: 1 }, { unique: true, sparse: true }),
    // The sweeper's look for old pending bookings.
    c.bookings.createIndex({ createdAt: 1 }, { partialFilterExpression: { status: 'pending_payment' } }),

    c.waitlist.createIndex({ journeyId: 1, class: 1, userId: 1 }, { unique: true }),
    // The longest-waiting user first (promotion), and a user's place in line.
    c.waitlist.createIndex({ journeyId: 1, class: 1, status: 1, joinedAt: 1, _id: 1 }),
    // A user's own entries (GET /api/waitlist) and stale promotions (sweeper).
    c.waitlist.createIndex({ userId: 1 }),
    c.waitlist.createIndex({ status: 1, promotingAt: 1 }, { partialFilterExpression: { status: 'promoting' } }),
    c.webhookEvents.createIndex({ eventId: 1 }, { unique: true }),
  ]);
}

import type { ObjectId } from 'mongodb';

// The seat states and the updates between them, shared by the claim
// (booking.ts), the waitlist (waitlist.ts) and the sweeper.

export const FREE_SEAT = { status: 'free', heldBy: null, bookingId: null, holdExpiresAt: null, payStarted: false } as const;

// "This hold has run out", judged by the database's clock, so API servers
// whose clocks drift apart still agree.
export const HOLD_RAN_OUT = { $expr: { $lte: ['$holdExpiresAt', '$$NOW'] } };

// The index whose first entry is the first free seat of a class in order.
export const FIRST_FREE_HINT = { journeyId: 1, class: 1, status: 1, coach: 1, number: 1 };

// An update pipeline: held for this user and booking until the database's
// clock plus `seconds`.
export function holdFor(userId: ObjectId, bookingId: ObjectId, seconds: number) {
  return [
    {
      $set: {
        status: 'held',
        heldBy: userId,
        bookingId,
        payStarted: false,
        holdExpiresAt: { $dateAdd: { startDate: '$$NOW', unit: 'second', amount: seconds } },
      },
    },
  ];
}

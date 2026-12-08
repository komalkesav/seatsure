import { ObjectId, type Db, type Document, type Filter } from 'mongodb';
import { collections, type SeatDoc, type WaitlistDoc } from './db';
import { isDuplicateKey } from './http';
import { FIRST_FREE_HINT, FREE_SEAT, holdFor } from './seats';

// The waitlist (MICRO_DESIGN section 8). Invariant I7: a seat never shows as
// free while someone waits for its class. So a seat given up goes straight to
// the user who has waited longest, and only to "free" when nobody waits.

type SeatRef = Pick<SeatDoc, '_id' | 'journeyId' | 'class'>;

export const waitlistCap = (seats: number, percent: number) => Math.floor((seats * percent) / 100);

// The count on the journey's class entry is what the cap checks. It counts
// entries waiting or being promoted, goes up on a join and down when an entry
// is done or leaves.
async function countIn(db: Db, journeyId: ObjectId, cls: string, cap: number): Promise<boolean> {
  const result = await collections(db).journeys.updateOne(
    { _id: journeyId, classes: { $elemMatch: { code: cls, waiting: { $lt: cap } } } },
    { $inc: { 'classes.$.waiting': 1 } },
  );
  return result.modifiedCount === 1;
}

async function countOut(db: Db, journeyId: ObjectId, cls: string): Promise<void> {
  await collections(db).journeys.updateOne({ _id: journeyId, 'classes.code': cls }, { $inc: { 'classes.$.waiting': -1 } });
}

async function hasFreeSeat(db: Db, journeyId: ObjectId, cls: string): Promise<boolean> {
  return (await collections(db).seats.countDocuments({ journeyId, class: cls, status: 'free' }, { limit: 1, hint: FIRST_FREE_HINT })) > 0;
}

export type JoinOutcome =
  | { kind: 'joined' | 'already_waiting'; entry: WaitlistDoc }
  | { kind: 'no_such_class' | 'seats_available' | 'already_booked' }
  | { kind: 'waitlist_full'; cap: number };

export async function joinWaitlist(
  db: Db,
  input: { userId: ObjectId; journeyId: ObjectId; cls: string; capPercent: number; holdSeconds: number },
): Promise<JoinOutcome> {
  const { journeys, bookings, waitlist } = collections(db);
  const { userId, journeyId, cls } = input;
  const journey = await journeys.findOne({ _id: journeyId }, { projection: { classes: 1 } });
  const fare = journey?.classes.find((c) => c.code === cls);
  if (!fare) return { kind: 'no_such_class' };

  const mine = { journeyId, class: cls, userId };
  const current = await waitlist.findOne({ ...mine, status: { $in: ['waiting', 'promoting'] } });
  if (current) return { kind: 'already_waiting', entry: current };
  // With a seat free, booking it is the way in: the waitlist is for a sold-out class.
  if (await hasFreeSeat(db, journeyId, cls)) return { kind: 'seats_available' };
  // One live booking per user per journey (I4): a promotion would make a second.
  if (await bookings.countDocuments({ userId, journeyId, active: true }, { limit: 1 })) return { kind: 'already_booked' };

  // The cap: one conditional update adds one only while the count is under it,
  // so 200 joins at once cannot all read "9 waiting" and all go in, as they
  // could with a count followed by an insert.
  // A join that loses a race below gives its place back only after its insert
  // fails, so in a burst the cap can refuse a moment early; it never goes over.
  const cap = waitlistCap(fare.seats, input.capPercent);
  if (!(await countIn(db, journeyId, cls, cap))) {
    // The place that filled it may be this same user's other request.
    const raced = await waitlist.findOne({ ...mine, status: { $in: ['waiting', 'promoting'] } });
    return raced ? { kind: 'already_waiting', entry: raced } : { kind: 'waitlist_full', cap };
  }

  // The entry. Someone who left, or whose promotion ran out unpaid, goes to the back.
  try {
    await waitlist.updateOne(
      { ...mine, status: { $in: ['done', 'left'] } },
      { $set: { status: 'waiting', joinedAt: new Date() }, $unset: { bookingId: '', promotedAt: '', promotingAt: '' } },
      { upsert: true },
    );
  } catch (err) {
    await countOut(db, journeyId, cls);
    if (!isDuplicateKey(err)) throw err;
    // The same user joining twice at once: the other request got in.
    const entry = await waitlist.findOne(mine);
    if (!entry) throw err;
    return { kind: 'already_waiting', entry };
  }

  // A seat freed after the check above would now sit free behind this user.
  // giveUpSeat looks for waiting users after it frees a seat; this looks for
  // free seats after writing the entry. Of two such write-then-look steps, at
  // least one sees the other's write, so the seat cannot be missed by both.
  await fillFreeSeats(db, journeyId, cls, input.holdSeconds);
  const entry = await waitlist.findOne(mine);
  if (!entry) throw new Error('waitlist entry vanished after its insert');
  return { kind: 'joined', entry };
}

export async function leaveWaitlist(db: Db, userId: ObjectId, journeyId: ObjectId, cls: string): Promise<boolean> {
  // Only a waiting entry: one being promoted is already on its way to a seat.
  const left = await collections(db).waitlist.updateOne({ journeyId, class: cls, userId, status: 'waiting' }, { $set: { status: 'left' } });
  if (left.modifiedCount === 0) return false;
  await countOut(db, journeyId, cls);
  return true;
}

export type GiveUpOutcome = { kind: 'promoted'; userId: ObjectId; bookingId: ObjectId } | { kind: 'freed' } | { kind: 'unchanged' };

// Every path that gives up a seat comes here: cancel, cancelling a paid
// booking, the sweeper. `current` is the state the caller saw (its booking,
// its status); if the seat has moved on since, nothing changes.
export async function giveUpSeat(db: Db, seat: SeatRef, current: Filter<SeatDoc>, holdSeconds: number): Promise<GiveUpOutcome> {
  const filter: Filter<SeatDoc> = { ...current, _id: seat._id };

  // 1. To the user who has waited longest: one update takes the seat from its
  //    current state to held for them. It never passes through free, so no
  //    fresh claim can get in between (I7).
  const promoted = await promoteInto(db, seat.journeyId, seat.class, filter, holdSeconds);
  if (promoted.kind === 'promoted') return promoted;
  if (promoted.kind === 'seat_moved') return { kind: 'unchanged' };

  // 2. Nobody waits: back on sale.
  const freed = await collections(db).seats.updateOne(filter, { $set: FREE_SEAT });
  if (freed.modifiedCount === 0) return { kind: 'unchanged' };

  // 3. A join may have written its entry between step 1's look and step 2's
  //    write, and looked for free seats before step 2. Look again (see joinWaitlist).
  await fillFreeSeats(db, seat.journeyId, seat.class, holdSeconds);
  return { kind: 'freed' };
}

// Free seats in a class where someone waits go to the waiting users. Normally
// there are none; this catches a join and a release that crossed, and the
// sweeper runs it as a backstop.
export async function fillFreeSeats(db: Db, journeyId: ObjectId, cls: string, holdSeconds: number): Promise<number> {
  let promoted = 0;
  while (await hasFreeSeat(db, journeyId, cls)) {
    const out = await promoteInto(db, journeyId, cls, { journeyId, class: cls, status: 'free' }, holdSeconds, {
      sort: { coach: 1, number: 1 },
      hint: FIRST_FREE_HINT,
    });
    if (out.kind !== 'promoted') break;
    promoted++;
  }
  return promoted;
}

type PromoteOutcome = { kind: 'promoted'; userId: ObjectId; bookingId: ObjectId } | { kind: 'nobody_waiting' } | { kind: 'seat_moved' };

// Takes the user who has waited longest and moves the seat that `seatFilter`
// matches to them, with a new booking held for `holdSeconds`.
async function promoteInto(
  db: Db,
  journeyId: ObjectId,
  cls: string,
  seatFilter: Filter<SeatDoc>,
  holdSeconds: number,
  find: { sort?: Document; hint?: Document } = {},
): Promise<PromoteOutcome> {
  const { journeys, bookings, seats, waitlist } = collections(db);
  let amount: number | undefined;

  for (;;) {
    // Taken atomically, so two promotions at once never pick the same user.
    const entry = await waitlist.findOneAndUpdate(
      { journeyId, class: cls, status: 'waiting' },
      { $set: { status: 'promoting', promotingAt: new Date() } },
      { sort: { joinedAt: 1, _id: 1 }, returnDocument: 'after' },
    );
    if (!entry) return { kind: 'nobody_waiting' };

    // Booking first, then the seat, as in a normal claim (MICRO_DESIGN section 2).
    if (amount === undefined) {
      const journey = await journeys.findOne({ _id: journeyId }, { projection: { classes: 1 } });
      amount = journey?.classes.find((c) => c.code === cls)?.pricePaise;
      if (amount === undefined) {
        await backInLine(db, entry);
        throw new Error(`no fare for class ${cls} on journey ${journeyId.toHexString()}`);
      }
    }
    const bookingId = new ObjectId();
    try {
      await bookings.insertOne({
        _id: bookingId,
        userId: entry.userId,
        journeyId,
        class: cls,
        seatId: null,
        status: 'pending_payment',
        active: true,
        amount,
        idempotencyKey: `waitlist-${bookingId.toHexString()}`,
        createdAt: new Date(),
        fromWaitlist: true,
      });
    } catch (err) {
      if (!isDuplicateKey(err)) {
        await backInLine(db, entry);
        throw err;
      }
      // They got a live booking on this train some other way since joining
      // (one per user, I4): they leave the list, and the next user is asked.
      await waitlist.updateOne({ _id: entry._id }, { $set: { status: 'left' }, $unset: { promotingAt: '' } });
      await countOut(db, journeyId, cls);
      continue;
    }

    const before = await seats.findOneAndUpdate(seatFilter, holdFor(entry.userId, bookingId, holdSeconds), { ...find, returnDocument: 'before' });
    if (!before) {
      // The seat moved on meanwhile (a late payment confirmed a run-out hold, or
      // a claim took the free seat). Undo; the user keeps their place.
      await bookings.updateOne({ _id: bookingId }, { $set: { status: 'cancelled', active: false } });
      await backInLine(db, entry);
      return { kind: 'seat_moved' };
    }
    await bookings.updateOne({ _id: bookingId }, { $set: { seatId: before._id } });
    // Marking it done is also the stored notice: the live module tells the
    // user through Socket.io, and GET /api/waitlist shows it after a reload.
    await waitlist.updateOne({ _id: entry._id }, { $set: { status: 'done', bookingId, promotedAt: new Date() }, $unset: { promotingAt: '' } });
    await countOut(db, journeyId, cls);
    return { kind: 'promoted', userId: entry.userId, bookingId };
  }
}

// Back to waiting at the old place: joinedAt is unchanged.
async function backInLine(db: Db, entry: WaitlistDoc): Promise<void> {
  await collections(db).waitlist.updateOne({ _id: entry._id, status: 'promoting' }, { $set: { status: 'waiting' }, $unset: { promotingAt: '' } });
}

// A promotion that never finished: the process died between taking the entry
// and marking it done. If the user now holds a seat on the journey, it went
// through; otherwise they go back in line at their old place. The sweeper
// calls this only after twice the orphan time, so a booking the dead
// promotion left without a seat has been closed by then (a live one would make
// the next promotion skip this user).
export async function settleStalePromotion(db: Db, entry: WaitlistDoc): Promise<void> {
  const { bookings, seats, waitlist } = collections(db);
  const live = await bookings.findOne({ userId: entry.userId, journeyId: entry.journeyId, active: true }, { projection: { _id: 1 } });
  if (live && (await seats.countDocuments({ bookingId: live._id }, { limit: 1 }))) {
    const done = await waitlist.updateOne(
      { _id: entry._id, status: 'promoting' },
      { $set: { status: 'done', bookingId: live._id, promotedAt: new Date() }, $unset: { promotingAt: '' } },
    );
    if (done.modifiedCount === 1) await countOut(db, entry.journeyId, entry.class);
    return;
  }
  await backInLine(db, entry);
}

// What a user sees of their own entries: place in line while waiting, and the
// booking a promotion made (the stored notice).
export async function entryViews(db: Db, entries: WaitlistDoc[]) {
  const { bookings, seats, waitlist } = collections(db);
  const ids = entries.flatMap((e) => (e.bookingId ? [e.bookingId] : []));
  const [made, theirSeats] = await Promise.all([
    bookings.find({ _id: { $in: ids } }, { projection: { status: 1 } }).toArray(),
    seats.find({ bookingId: { $in: ids } }, { projection: { bookingId: 1, coach: 1, number: 1, holdExpiresAt: 1 } }).toArray(),
  ]);
  return Promise.all(
    entries.map(async (e) => {
      const waiting = e.status === 'waiting' || e.status === 'promoting';
      const booking = e.bookingId ? made.find((b) => b._id.equals(e.bookingId!)) : undefined;
      const seat = e.bookingId ? theirSeats.find((s) => s.bookingId?.equals(e.bookingId!)) : undefined;
      return {
        journeyId: e.journeyId,
        class: e.class,
        status: waiting ? 'waiting' : e.status,
        joinedAt: e.joinedAt,
        position: waiting
          ? 1 +
            (await waitlist.countDocuments({
              journeyId: e.journeyId,
              class: e.class,
              status: 'waiting',
              $or: [{ joinedAt: { $lt: e.joinedAt } }, { joinedAt: e.joinedAt, _id: { $lt: e._id } }],
            }))
          : null,
        booking: booking
          ? { id: booking._id, status: booking.status, seat: seat ? { coach: seat.coach, number: seat.number, holdExpiresAt: seat.holdExpiresAt } : null }
          : null,
      };
    }),
  );
}

export async function myWaitlist(db: Db, userId: ObjectId) {
  const entries = await collections(db)
    .waitlist.find({ userId, status: { $in: ['waiting', 'promoting', 'done'] } }, { sort: { joinedAt: -1 }, limit: 20 })
    .toArray();
  return entryViews(db, entries);
}

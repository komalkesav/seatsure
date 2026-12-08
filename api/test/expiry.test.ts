import { ObjectId } from 'mongodb';
import { seedJourney } from '../src/seed';
import { sweepOnce } from '../src/sweeper';
import { asUser, book, newUsers, startTestApp, type TestContext } from './helpers';

const past = () => new Date(Date.now() - 60_000);

describe('holds run out, get swept, and can be cancelled', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('expiry');
  });
  afterAll(() => t.close());

  // MICRO_DESIGN section 11: expiry, released lazily by the next claim.
  test('a new claim takes a seat whose hold ran out, and the old booking is marked expired', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [alice, bob] = newUsers(2);

    const first = await book(t, alice!, journeyId);
    expect(first.status).toBe(201);
    await t.c.seats.updateOne({ journeyId }, { $set: { holdExpiresAt: past() } });

    const second = await book(t, bob!, journeyId);

    expect(second.status).toBe(201);
    expect(second.body.booking.seat.id).toBe(first.body.booking.seat.id);
    const seat = await t.c.seats.findOne({ journeyId });
    expect(seat?.heldBy?.equals(bob)).toBe(true);
    const old = await t.c.bookings.findOne({ _id: new ObjectId(first.body.booking.id as string) });
    expect(old).toMatchObject({ status: 'expired', active: false });

    // Alice no longer has a live booking, so she may try again (and finds it sold out).
    const again = await book(t, alice!, journeyId);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('sold_out');
  });

  test('free seats go first; a run-out hold is taken only when none are left', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 });
    const [alice, bob, carol] = newUsers(3);
    const first = await book(t, alice!, journeyId);
    await t.c.seats.updateOne({ _id: new ObjectId(first.body.booking.seat.id as string) }, { $set: { holdExpiresAt: past() } });

    const second = await book(t, bob!, journeyId);
    const third = await book(t, carol!, journeyId);

    expect(second.body.booking.seat.number).toBe(2);
    expect(third.status).toBe(201);
    expect(third.body.booking.seat.id).toBe(first.body.booking.seat.id);
  });

  test('a hold that has not run out is never taken', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [alice, bob] = newUsers(2);

    expect((await book(t, alice!, journeyId)).status).toBe(201);
    const res = await book(t, bob!, journeyId);

    expect(res.status).toBe(409);
    expect((await t.c.seats.findOne({ journeyId }))?.heldBy?.equals(alice)).toBe(true);
  });

  test('the sweeper frees expired holds and closes their bookings', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 3 });
    const [alice, bob] = newUsers(2);
    const a = await book(t, alice!, journeyId);
    const b = await book(t, bob!, journeyId);
    await t.c.seats.updateOne({ _id: new ObjectId(a.body.booking.seat.id as string) }, { $set: { holdExpiresAt: past() } });

    const result = await sweepOnce(t.db, { orphanAfterSeconds: t.config.ORPHAN_AFTER_SECONDS, payWindowSeconds: t.config.PAY_WINDOW_SECONDS });

    expect(result.released).toBeGreaterThanOrEqual(1);
    expect(await t.c.seats.findOne({ _id: new ObjectId(a.body.booking.seat.id as string) })).toMatchObject({
      status: 'free',
      heldBy: null,
      bookingId: null,
      holdExpiresAt: null,
    });
    expect(await t.c.bookings.findOne({ _id: new ObjectId(a.body.booking.id as string) })).toMatchObject({ status: 'expired', active: false });
    // Bob's hold has not run out and is untouched.
    expect(await t.c.seats.findOne({ _id: new ObjectId(b.body.booking.seat.id as string) })).toMatchObject({ status: 'held' });
  });

  test('the sweeper closes a pending booking that no seat points to', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 });
    const [alice, bob] = newUsers(2);
    // Alice's request "died" between writing the booking and claiming a seat.
    const orphan = new ObjectId();
    await t.c.bookings.insertOne({
      _id: orphan,
      userId: alice!,
      journeyId,
      class: 'SL',
      seatId: null,
      status: 'pending_payment',
      active: true,
      amount: 75_500,
      idempotencyKey: 'orphan-key-1',
      createdAt: new Date(Date.now() - 120_000),
    });
    // Bob's booking is just as old but really holds a seat; it must be left alone.
    const live = await book(t, bob!, journeyId);
    await t.c.bookings.updateOne({ _id: new ObjectId(live.body.booking.id as string) }, { $set: { createdAt: new Date(Date.now() - 120_000) } });

    await sweepOnce(t.db, { orphanAfterSeconds: t.config.ORPHAN_AFTER_SECONDS, payWindowSeconds: t.config.PAY_WINDOW_SECONDS });

    expect(await t.c.bookings.findOne({ _id: orphan })).toMatchObject({ status: 'cancelled', active: false });
    expect(await t.c.bookings.findOne({ _id: new ObjectId(live.body.booking.id as string) })).toMatchObject({ status: 'pending_payment', active: true });
  });

  test('cancelling a held booking puts the seat back on sale', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [alice, bob] = newUsers(2);
    const held = await book(t, alice!, journeyId);

    const cancel = await asUser(t, alice!).post(`/api/bookings/${held.body.booking.id}/cancel`);

    expect(cancel.status).toBe(200);
    expect(cancel.body.booking.status).toBe('cancelled');
    expect(await t.c.seats.findOne({ journeyId })).toMatchObject({ status: 'free', bookingId: null });
    expect((await book(t, bob!, journeyId)).status).toBe(201);
  });

  test('a user cannot cancel someone else’s booking', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [alice, mallory] = newUsers(2);
    const held = await book(t, alice!, journeyId);

    const res = await asUser(t, mallory!).post(`/api/bookings/${held.body.booking.id}/cancel`);

    expect(res.status).toBe(404);
    expect(await t.c.seats.findOne({ journeyId })).toMatchObject({ status: 'held' });
  });
});

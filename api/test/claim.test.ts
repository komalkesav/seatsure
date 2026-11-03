import { seedJourney } from '../src/seed';
import { book, newUsers, startTestApp, type TestContext } from './helpers';

// MICRO_DESIGN section 11: 200 simultaneous claims at 50 free seats.
describe('seat claim under concurrency', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('claim');
  });
  afterAll(() => t.close());

  test('200 users at once for 50 seats: exactly 50 holds, all on different seats', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 50 });
    const users = newUsers(200);

    const responses = await Promise.all(users.map((u) => book(t, u, journeyId)));

    const won = responses.filter((r) => r.status === 201);
    const lost = responses.filter((r) => r.status === 409);
    expect(won).toHaveLength(50);
    expect(lost).toHaveLength(150);
    expect(lost.every((r) => r.body.error === 'sold_out')).toBe(true);
    expect(new Set(won.map((r) => r.body.booking.seat.id)).size).toBe(50);

    // The database agrees with the responses.
    expect(await t.c.seats.countDocuments({ journeyId, status: 'held' })).toBe(50);
    expect(await t.c.seats.countDocuments({ journeyId, status: 'free' })).toBe(0);
    expect(await t.c.bookings.countDocuments({ journeyId, active: true })).toBe(50);
    expect(await t.c.bookings.countDocuments({ journeyId, status: 'cancelled', active: false })).toBe(150);

    // Every held seat points at a live booking of the user who holds it, and back.
    const held = await t.c.seats.find({ journeyId, status: 'held' }).toArray();
    for (const seat of held) {
      const booking = await t.c.bookings.findOne({ _id: seat.bookingId ?? undefined });
      expect(booking).toMatchObject({ active: true, status: 'pending_payment', seatId: seat._id });
      expect(booking?.userId.equals(seat.heldBy ?? undefined)).toBe(true);
    }
  });

  test('a hold comes back with its seat and expiry time', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 });
    const [user] = newUsers(1);
    const before = Date.now();

    const res = await book(t, user!, journeyId);

    expect(res.status).toBe(201);
    expect(res.body.booking).toMatchObject({ status: 'pending_payment', class: 'SL', seat: { coach: 'S1', number: 1 } });
    const expires = Date.parse(res.body.booking.seat.holdExpiresAt);
    // HOLD_SECONDS is 10 in tests; allow a little clock and request time.
    expect(expires - before).toBeGreaterThan(8_000);
    expect(expires - before).toBeLessThan(12_000);
  });

  test('an unknown class or journey is refused before anything is written', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [user] = newUsers(1);
    const other = (await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1, classCode: '3A' }));

    const res = await book(t, user!, other);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('no_such_class');
    expect(await t.c.bookings.countDocuments({ userId: user })).toBe(0);
    expect(await t.c.seats.countDocuments({ journeyId, status: 'held' })).toBe(0);
  });
});

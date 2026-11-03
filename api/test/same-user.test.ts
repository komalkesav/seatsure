import { seedJourney } from '../src/seed';
import { book, newUsers, startTestApp, type TestContext } from './helpers';

// Invariant I4: a user has at most one active booking per journey.
describe('one booking per user per journey', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('same_user');
  });
  afterAll(() => t.close());

  test('the same user sends 20 bookings at once: exactly one succeeds', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 50 });
    const [user] = newUsers(1);

    const responses = await Promise.all(Array.from({ length: 20 }, () => book(t, user!, journeyId)));

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    const refused = responses.filter((r) => r.status === 409);
    expect(refused).toHaveLength(19);
    expect(refused.every((r) => r.body.error === 'already_booked')).toBe(true);

    expect(await t.c.bookings.countDocuments({ userId: user, journeyId, active: true })).toBe(1);
    expect(await t.c.seats.countDocuments({ journeyId, status: 'held' })).toBe(1);
  });

  test('20 repeats of one request (same idempotency key) make one booking', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 50 });
    const [user] = newUsers(1);

    const responses = await Promise.all(Array.from({ length: 20 }, () => book(t, user!, journeyId, 'retry-key-0001')));

    // One request makes the booking. A repeat that arrives while it is still
    // claiming gets 409 in_progress; later repeats get the same booking back.
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    const ids = new Set(responses.filter((r) => r.status < 300).map((r) => r.body.booking.id));
    expect(ids.size).toBe(1);
    for (const r of responses.filter((r) => r.status >= 300)) {
      expect(r.status).toBe(409);
      expect(r.body.error).toBe('in_progress');
    }

    expect(await t.c.bookings.countDocuments({ userId: user, journeyId })).toBe(1);
    expect(await t.c.seats.countDocuments({ journeyId, status: 'held' })).toBe(1);
  });

  test('reusing a key for a different journey is refused', async () => {
    const first = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 5 });
    const second = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 5 });
    const [user] = newUsers(1);

    expect((await book(t, user!, first, 'same-key-0001')).status).toBe(201);
    const res = await book(t, user!, second, 'same-key-0001');

    expect(res.status).toBe(422);
    expect(res.body.error).toBe('idempotency_key_reused');
    expect(await t.c.bookings.countDocuments({ userId: user })).toBe(1);
  });

  test('a booking request without an idempotency key is refused', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 5 });
    const [user] = newUsers(1);

    const res = await book(t, user!, journeyId, '');

    expect(res.status).toBe(400);
    expect(await t.c.bookings.countDocuments({ userId: user })).toBe(0);
  });
});

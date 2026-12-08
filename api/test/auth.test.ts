import request from 'supertest';
import { seedJourney } from '../src/seed';
import { startTestApp, type TestContext } from './helpers';

describe('register, login and reads', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('auth');
  });
  afterAll(() => t.close());

  const creds = { email: 'Asha@Example.com', password: 'correct horse battery' };

  test('register, then log in with the same email in any case', async () => {
    const reg = await request(t.server).post('/api/auth/register').send(creds);
    expect(reg.status).toBe(201);
    expect(reg.body.user.email).toBe('asha@example.com');
    expect(typeof reg.body.token).toBe('string');

    const login = await request(t.server).post('/api/auth/login').send({ ...creds, email: 'ASHA@example.com' });
    expect(login.status).toBe(200);

    const mine = await request(t.server).get('/api/bookings').set('Authorization', `Bearer ${login.body.token}`);
    expect(mine.status).toBe(200);
    expect(mine.body.bookings).toEqual([]);

    const stored = await t.c.users.findOne({ email: 'asha@example.com' });
    expect(stored?.passwordHash).toMatch(/^\$2[aby]\$10\$/);
  });

  test('a second account with the same email is refused', async () => {
    const res = await request(t.server).post('/api/auth/register').send(creds);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('email_taken');
  });

  test('a wrong password and an unknown email get the same answer', async () => {
    const wrong = await request(t.server).post('/api/auth/login').send({ ...creds, password: 'not the password' });
    const unknown = await request(t.server).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'whatever123' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  test('bad input is a 400, a missing or forged token a 401', async () => {
    expect((await request(t.server).post('/api/auth/register').send({ email: 'x', password: 'short' })).status).toBe(400);
    expect((await request(t.server).post('/api/bookings').send({})).status).toBe(401);
    const forged = await request(t.server).get('/api/bookings').set('Authorization', 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.');
    expect(forged.status).toBe(401);
  });

  test('anyone can read a journey and its seat map, without who holds what', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 2, seatsPerCoach: 3 });

    const journey = await request(t.server).get(`/api/journeys/${journeyId.toHexString()}`);
    expect(journey.status).toBe(200);
    expect(journey.body.journey.classes).toEqual([{ code: 'SL', name: 'Sleeper', pricePaise: 75_500, seats: 6, waiting: 0, waitlistCap: 1 }]);

    const seats = await request(t.server).get(`/api/journeys/${journeyId.toHexString()}/seats`);
    expect(seats.status).toBe(200);
    expect(seats.body.seats).toHaveLength(6);
    expect(Object.keys(seats.body.seats[0]).sort()).toEqual(['class', 'coach', 'id', 'number', 'status']);

    expect((await request(t.server).get('/api/journeys/0123456789abcdef01234567')).status).toBe(404);
    expect((await request(t.server).get('/api/journeys/not-an-id/seats')).status).toBe(404);
  });
});

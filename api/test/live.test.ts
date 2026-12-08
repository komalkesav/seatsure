import type { AddressInfo } from 'node:net';
import { Collection, ObjectId, type Document } from 'mongodb';
import request from 'supertest';
import { io as connect, type Socket } from 'socket.io-client';
import { signToken } from '../src/auth';
import { confirmPayment } from '../src/payment';
import { seedJourney } from '../src/seed';
import { sweepOnce } from '../src/sweeper';
import { asUser, book, newUsers, startTestApp, type TestContext } from './helpers';

interface SeatBatch {
  journeyId: string;
  seq: number;
  seats: { id: string; status: string }[];
}

const past = () => new Date(Date.now() - 60_000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('live updates (MICRO_DESIGN section 9)', () => {
  let t: TestContext;
  const sockets: Socket[] = [];
  beforeAll(async () => {
    t = await startTestApp('live', { live: true, waitlistCapPercent: 1000 });
  });
  afterEach(() => {
    for (const s of sockets.splice(0)) s.disconnect();
  });
  afterAll(() => t.close());

  // A logged-in socket (or one with the given token), connected or refused.
  async function socketFor(user: ObjectId | null, token = user ? signToken(user, t.config.JWT_SECRET) : 'not-a-token') {
    const port = (t.server.address() as AddressInfo).port;
    const socket = connect(`http://127.0.0.1:${port}`, { auth: { token }, transports: ['websocket'], reconnection: false });
    sockets.push(socket);
    const outcome = await new Promise<string>((resolve) => {
      socket.once('connect', () => resolve('connected'));
      socket.once('connect_error', (err) => resolve(`refused: ${err.message}`));
      setTimeout(() => resolve('no answer'), 3000);
    });
    return { socket, outcome };
  }

  // Joins the journey's room; batches are collected from then on.
  async function watching(journeyId: ObjectId, user = newUsers(1)[0]!) {
    const { socket, outcome } = await socketFor(user);
    expect(outcome).toBe('connected');
    const batches: SeatBatch[] = [];
    socket.on('seats', (b: SeatBatch) => batches.push(b));
    const answer: unknown = await socket.timeout(2000).emitWithAck('watch', journeyId.toHexString()).catch(() => 'no answer');
    expect(answer).toEqual({ seq: expect.any(Number) });
    return { socket, batches, seq: (answer as { seq: number }).seq };
  }

  async function until(check: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting');
      await sleep(20);
    }
  }

  const changed = (batches: SeatBatch[]) => batches.flatMap((b) => b.seats);
  const seatList = (journeyId: ObjectId) => request(t.server).get(`/api/journeys/${journeyId.toHexString()}/seats`);

  test('a socket without a valid token is refused', async () => {
    expect((await socketFor(null)).outcome).toBe('refused: unauthorized');
    const expired = signToken(new ObjectId(), 'some-other-secret-some-other-secret-1');
    expect((await socketFor(null, expired)).outcome).toBe('refused: unauthorized');
  });

  test('the seat list carries seq, and each change comes as the next batch: held, confirmed, free', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 10 });
    const { batches } = await watching(journeyId);
    const snapshot = await seatList(journeyId);
    expect(snapshot.body.seq).toBe(0);

    const [alice] = newUsers(1);
    const held = await book(t, alice!, journeyId);
    const seatId = held.body.booking.seat.id as string;
    await until(() => batches.length === 1);
    expect(batches[0]).toEqual({ journeyId: journeyId.toHexString(), seq: 1, seats: [{ id: seatId, status: 'held' }] });
    expect((await seatList(journeyId)).body.seq).toBe(1);

    const pay = await asUser(t, alice!).post(`/api/bookings/${held.body.booking.id}/pay`);
    const payment = t.gateway.pay(pay.body.orderId as string);
    await confirmPayment(t.db, t.gateway, { orderId: payment.order_id, paymentId: payment.id, amount: payment.amount, currency: 'INR' });
    await until(() => batches.length === 2);
    expect(batches[1]).toMatchObject({ seq: 2, seats: [{ id: seatId, status: 'confirmed' }] });

    await asUser(t, alice!).post(`/api/bookings/${held.body.booking.id}/cancel`);
    await until(() => batches.length === 3);
    expect(batches[2]).toMatchObject({ seq: 3, seats: [{ id: seatId, status: 'free' }] });
  });

  test('the answer to watch says which batch the journey is at, so a page can tell it missed one', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 3 });
    const first = await watching(journeyId);
    expect(first.seq).toBe(0);

    await book(t, newUsers(1)[0]!, journeyId);
    await until(() => first.batches.length === 1);
    // A page that loaded the seat list before that batch, and joins now, learns it is one behind.
    expect((await watching(journeyId)).seq).toBe(1);

    const { socket } = await socketFor(newUsers(1)[0]!);
    expect(await socket.timeout(2000).emitWithAck('watch', 'not-an-id')).toEqual({ error: 'no_such_journey' });
    expect(await socket.timeout(2000).emitWithAck('watch', new ObjectId().toHexString())).toEqual({ error: 'no_such_journey' });
  });

  test('a hold freed by the sweeper shows as free', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 });
    // Watch first and wait for the booking's own batch: had the booking come
    // first, its "held" could still arrive after watching began.
    const { batches } = await watching(journeyId);
    const held = await book(t, newUsers(1)[0]!, journeyId);
    const seatId = held.body.booking.seat.id as string;
    await until(() => changed(batches).length === 1);
    await t.c.seats.updateOne({ journeyId, status: 'held' }, { $set: { holdExpiresAt: past() } });

    await sweepOnce(t.db, { orphanAfterSeconds: t.config.ORPHAN_AFTER_SECONDS, payWindowSeconds: t.config.PAY_WINDOW_SECONDS });

    await until(() => changed(batches).length === 2);
    expect(changed(batches)).toEqual([
      { id: seatId, status: 'held' },
      { id: seatId, status: 'free' },
    ]);
  });

  test('changes inside one flush interval come together, with seq numbers that never skip', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 20 });
    const { batches } = await watching(journeyId);

    const answers = await Promise.all(newUsers(10).map((u) => book(t, u, journeyId)));
    await until(() => changed(batches).length === 10);
    await sleep(t.config.LIVE_FLUSH_MS * 2); // nothing more should come

    // Ten claims in well under 250 ms land in one batch, or two if they straddle a flush.
    expect(batches.length).toBeLessThanOrEqual(2);
    expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i + 1));
    expect(changed(batches).map((s) => s.id).sort()).toEqual(answers.map((r) => r.body.booking.seat.id as string).sort());
    expect(changed(batches).every((s) => s.status === 'held')).toBe(true);
  });

  test('a batch that could not be numbered is sent with the next flush, and the other journeys still go', async () => {
    const [one, other] = [await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 }), await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 })];
    const a = await watching(one);
    const b = await watching(other);

    // The first seq update of the next flush fails, as if MongoDB were briefly
    // unreachable. Nothing else in a booking updates a journey this way.
    const original = Collection.prototype.findOneAndUpdate;
    let failures = 0;
    const spy = jest.spyOn(Collection.prototype, 'findOneAndUpdate') as unknown as jest.SpyInstance;
    spy.mockImplementation(function (this: Collection, ...args: unknown[]) {
      const update = args[1] as Document;
      if (this.collectionName === 'journeys' && update.$inc?.seq && failures === 0) {
        failures += 1;
        return Promise.reject(new Error('simulated failure'));
      }
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    });
    try {
      // Both journeys change inside one flush interval, so they are in the same flush.
      const [heldOne, heldOther] = await Promise.all([book(t, newUsers(1)[0]!, one), book(t, newUsers(1)[0]!, other)]);
      await until(() => a.batches.length === 1 && b.batches.length === 1);
      expect(failures).toBe(1);

      // Nothing lost and no number skipped: each journey's first batch is seq 1.
      expect(a.batches).toEqual([{ journeyId: one.toHexString(), seq: 1, seats: [{ id: heldOne.body.booking.seat.id, status: 'held' }] }]);
      expect(b.batches).toEqual([{ journeyId: other.toHexString(), seq: 1, seats: [{ id: heldOther.body.booking.seat.id, status: 'held' }] }]);
    } finally {
      spy.mockRestore();
    }
  });

  test("a socket watching one journey gets nothing from another", async () => {
    const [one, other] = [await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 }), await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 })];
    const a = await watching(one);
    const b = await watching(other);

    await book(t, newUsers(1)[0]!, one);
    await until(() => a.batches.length === 1);
    await sleep(t.config.LIVE_FLUSH_MS * 2);
    expect(b.batches).toEqual([]);

    // A page that leaves the seat map stops getting its batches.
    expect(await a.socket.timeout(2000).emitWithAck('unwatch')).toBe(true);
    await book(t, newUsers(1)[0]!, one);
    await sleep(t.config.LIVE_FLUSH_MS * 3);
    expect(a.batches).toHaveLength(1);
  });

  test('a promotion is sent to the promoted user only', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [alice, bob, carol] = newUsers(3);
    const held = await book(t, alice!, journeyId);
    expect((await asUser(t, bob!).post(`/api/journeys/${journeyId.toHexString()}/waitlist`).send({ class: 'SL' })).status).toBe(201);
    const notices: Record<string, unknown[]> = { bob: [], carol: [] };
    const bobSocket = (await socketFor(bob!)).socket;
    const carolSocket = (await socketFor(carol!)).socket;
    bobSocket.on('promoted', (n: unknown) => notices.bob!.push(n));
    carolSocket.on('promoted', (n: unknown) => notices.carol!.push(n));

    await asUser(t, alice!).post(`/api/bookings/${held.body.booking.id}/cancel`);

    await until(() => notices.bob!.length === 1);
    const seat = await t.c.seats.findOne({ journeyId });
    expect(notices.bob).toEqual([{ journeyId: journeyId.toHexString(), class: 'SL', bookingId: seat!.bookingId!.toHexString() }]);
    await sleep(t.config.LIVE_FLUSH_MS * 2);
    expect(notices.carol).toEqual([]);
  });
});

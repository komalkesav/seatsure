import { ObjectId } from 'mongodb';
import request from 'supertest';
import { confirmPayment } from '../src/payment';
import { seedJourney } from '../src/seed';
import { sweepOnce } from '../src/sweeper';
import { asUser, book, newUsers, startTestApp, type TestContext } from './helpers';

const past = () => new Date(Date.now() - 60_000);

function waitlistHelpers(get: () => TestContext) {
  const join = (user: ObjectId, journeyId: ObjectId, { cls = 'SL', verified = true } = {}) =>
    asUser(get(), user, { verified }).post(`/api/journeys/${journeyId.toHexString()}/waitlist`).send({ class: cls });
  const leave = (user: ObjectId, journeyId: ObjectId) =>
    asUser(get(), user).post(`/api/journeys/${journeyId.toHexString()}/waitlist/leave`).send({ class: 'SL' });
  const mine = async (user: ObjectId) => (await asUser(get(), user).get('/api/waitlist')).body.entries as Record<string, unknown>[];
  const cancel = (user: ObjectId, bookingId: string) => asUser(get(), user).post(`/api/bookings/${bookingId}/cancel`);
  const waitingCount = async (journeyId: ObjectId) => (await get().c.journeys.findOne({ _id: journeyId }))?.classes[0]?.waiting;
  const sweep = () =>
    sweepOnce(get().db, { orphanAfterSeconds: get().config.ORPHAN_AFTER_SECONDS, payWindowSeconds: get().config.PAY_WINDOW_SECONDS });
  return { join, leave, mine, cancel, waitingCount, sweep };
}

describe('waitlist (MICRO_DESIGN section 8)', () => {
  let t: TestContext;
  beforeAll(async () => {
    // Most tests here use journeys of one or two seats, where 25% would be no
    // waitlist at all. A cap of ten times the seats keeps it out of the way;
    // the cap has its own tests below.
    t = await startTestApp('waitlist', { waitlistCapPercent: 1000 });
  });
  afterAll(() => t.close());
  const { join, leave, mine, cancel, waitingCount, sweep } = waitlistHelpers(() => t);

  // A journey whose seats are all held, one booking each.
  async function soldOut(seats: number) {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: seats });
    const holders = newUsers(seats);
    const held = await Promise.all(holders.map((u) => book(t, u, journeyId)));
    expect(held.map((r) => r.status)).toEqual(holders.map(() => 201));
    return { journeyId, holders, bookings: held.map((r) => r.body.booking as { id: string; seat: { id: string } }) };
  }

  // Every seat status MongoDB commits while `work` runs, in commit order, read
  // from a change stream: it shows states that no later read could see.
  async function seatStatusesDuring(work: () => Promise<void>): Promise<{ seatId: string; status: unknown }[]> {
    const stream = t.c.seats.watch([], { fullDocument: 'default' });
    await stream.tryNext(); // opens the stream before the work starts
    try {
      await work();
      // A marker insert: once it comes out of the stream, everything before it has too.
      const marker = new ObjectId();
      await t.c.seats.insertOne({
        _id: marker,
        journeyId: new ObjectId(),
        class: 'X',
        coach: 'M',
        number: 1,
        status: 'free',
        heldBy: null,
        bookingId: null,
        holdExpiresAt: null,
        payStarted: false,
      });
      const seen: { seatId: string; status: unknown }[] = [];
      for (;;) {
        const event = await stream.next();
        if (event.operationType === 'insert' && event.documentKey._id.equals(marker)) return seen;
        if (event.operationType === 'update' && event.updateDescription.updatedFields && 'status' in event.updateDescription.updatedFields) {
          seen.push({ seatId: event.documentKey._id.toHexString(), status: event.updateDescription.updatedFields.status });
        }
      }
    } finally {
      await stream.close();
    }
  }

  // Pays for a held booking through the fake gateway, as a webhook would confirm it.
  async function payFor(user: ObjectId, bookingId: string) {
    const pay = await asUser(t, user).post(`/api/bookings/${bookingId}/pay`);
    expect(pay.status).toBe(200);
    const payment = t.gateway.pay(pay.body.orderId as string);
    const out = await confirmPayment(t.db, t.gateway, { orderId: payment.order_id, paymentId: payment.id, amount: payment.amount, currency: 'INR' });
    expect(out.kind).toBe('confirmed');
    return payment;
  }

  test('I7: a seat cancelled while fresh claims run goes to the first waiting user, never through free', async () => {
    const { journeyId, holders, bookings } = await soldOut(20);
    const waiters = newUsers(3);
    for (const w of waiters) expect((await join(w, journeyId)).status).toBe(201);
    const fresh = newUsers(100);

    let cancelled: request.Response | undefined;
    let claims: request.Response[] = [];
    const statuses = await seatStatusesDuring(async () => {
      [cancelled, ...claims] = await Promise.all([cancel(holders[0]!, bookings[0]!.id), ...fresh.map((u) => book(t, u, journeyId))]);
    });

    expect(cancelled?.status).toBe(200);
    expect(claims.map((r) => r.status)).toEqual(fresh.map(() => 409));
    expect(statuses.filter((s) => s.status === 'free')).toEqual([]);
    expect(await t.c.seats.countDocuments({ journeyId, status: 'free' })).toBe(0);

    const seat = await t.c.seats.findOne({ _id: new ObjectId(bookings[0]!.seat.id) });
    expect(seat?.status).toBe('held');
    expect(seat?.heldBy?.equals(waiters[0])).toBe(true);
    const promoted = await t.c.bookings.findOne({ _id: seat!.bookingId! });
    expect(promoted).toMatchObject({ status: 'pending_payment', active: true, amount: 75_500, fromWaitlist: true });
    expect(promoted?.userId.equals(waiters[0])).toBe(true);
    expect(promoted?.seatId?.equals(seat!._id)).toBe(true);
    // A promoted user has the pay window to pay.
    const left = seat!.holdExpiresAt!.getTime() - Date.now();
    expect(left).toBeGreaterThan((t.config.PAY_WINDOW_SECONDS - 15) * 1000);
    expect(left).toBeLessThanOrEqual(t.config.PAY_WINDOW_SECONDS * 1000);

    const entry = await t.c.waitlist.findOne({ journeyId, userId: waiters[0] });
    expect(entry?.status).toBe('done');
    expect(entry?.bookingId?.equals(promoted!._id)).toBe(true);
    expect(await waitingCount(journeyId)).toBe(2);

    // The offer is stored, so a user who was not looking finds it later.
    expect(await mine(waiters[0]!)).toEqual([
      expect.objectContaining({ journeyId: journeyId.toHexString(), class: 'SL', status: 'done', booking: expect.objectContaining({ id: promoted!._id.toHexString(), status: 'pending_payment' }) }),
    ]);
    // The other two keep their order.
    expect((await mine(waiters[1]!))[0]).toMatchObject({ status: 'waiting', position: 1 });
    expect((await mine(waiters[2]!))[0]).toMatchObject({ status: 'waiting', position: 2 });
  });

  test('a run-out hold goes to the next waiting user, not to a fresh claim', async () => {
    const { journeyId, bookings } = await soldOut(1);
    const [waiter] = newUsers(1);
    expect((await join(waiter!, journeyId)).status).toBe(201);
    await t.c.seats.updateOne({ journeyId }, { $set: { holdExpiresAt: past() } });

    const claims = await Promise.all(newUsers(20).map((u) => book(t, u, journeyId)));
    expect(claims.map((r) => r.body.error)).toEqual(claims.map(() => 'sold_out'));

    const result = await sweep();
    expect(result.promoted).toBe(1);
    const seat = await t.c.seats.findOne({ journeyId });
    expect(seat?.status).toBe('held');
    expect(seat?.heldBy?.equals(waiter)).toBe(true);
    expect(await t.c.bookings.findOne({ _id: new ObjectId(bookings[0]!.id) })).toMatchObject({ status: 'expired', active: false });
  });

  test('the sweeper promotes the next waiting user each time a hold runs out, then frees the seat', async () => {
    const { journeyId, bookings } = await soldOut(1);
    const [bob, carol] = newUsers(2);
    await join(bob!, journeyId);
    await join(carol!, journeyId);

    await t.c.seats.updateOne({ journeyId }, { $set: { holdExpiresAt: past() } });
    await sweep();
    const toBob = await t.c.seats.findOne({ journeyId });
    expect(toBob?.heldBy?.equals(bob)).toBe(true);
    expect(await t.c.bookings.findOne({ _id: new ObjectId(bookings[0]!.id) })).toMatchObject({ status: 'expired' });

    // Bob does not pay in time: Carol is next.
    await t.c.seats.updateOne({ journeyId }, { $set: { holdExpiresAt: past() } });
    await sweep();
    const toCarol = await t.c.seats.findOne({ journeyId });
    expect(toCarol?.heldBy?.equals(carol)).toBe(true);
    expect(await t.c.bookings.findOne({ _id: toBob!.bookingId! })).toMatchObject({ status: 'expired', active: false });
    expect(await waitingCount(journeyId)).toBe(0);

    // Nobody left waiting: the seat goes back on sale.
    await t.c.seats.updateOne({ journeyId }, { $set: { holdExpiresAt: past() } });
    await sweep();
    expect(await t.c.seats.findOne({ journeyId })).toMatchObject({ status: 'free', heldBy: null, bookingId: null });
  });

  describe('cancelling a paid booking', () => {
    test('refunds it in full and gives the seat to the first waiting user', async () => {
      const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
      const [alice, bob, carol] = newUsers(3);
      const held = await book(t, alice!, journeyId);
      const bookingId = held.body.booking.id as string;
      const payment = await payFor(alice!, bookingId);
      expect((await join(bob!, journeyId)).status).toBe(201);
      expect((await join(carol!, journeyId)).status).toBe(201);

      const res = await cancel(alice!, bookingId);

      expect(res.status).toBe(200);
      expect(res.body.booking.status).toBe('refunded');
      expect(t.gateway.refunds.filter((r) => r.payment_id === payment.id)).toEqual([
        expect.objectContaining({ amount: 75_500, receipt: `refund-${payment.id}` }),
      ]);
      expect(await t.c.bookings.findOne({ _id: new ObjectId(bookingId) })).toMatchObject({ status: 'refunded', active: false });
      const seat = await t.c.seats.findOne({ journeyId });
      expect(seat?.status).toBe('held');
      expect(seat?.heldBy?.equals(bob)).toBe(true);
      expect((await mine(bob!))[0]).toMatchObject({ status: 'done', booking: expect.objectContaining({ status: 'pending_payment' }) });
      expect((await mine(carol!))[0]).toMatchObject({ status: 'waiting', position: 1 });
      expect(await waitingCount(journeyId)).toBe(1);

      // Pressing again, or Razorpay sending the payment event again, refunds nothing more.
      expect((await cancel(alice!, bookingId)).status).toBe(409);
      const replay = await confirmPayment(t.db, t.gateway, { orderId: payment.order_id, paymentId: payment.id, amount: payment.amount, currency: 'INR' });
      expect(replay.kind).toBe('refunded');
      expect(t.gateway.refunds.filter((r) => r.payment_id === payment.id)).toHaveLength(1);
      expect((await t.c.seats.findOne({ journeyId }))?.heldBy?.equals(bob)).toBe(true);
    });

    test('when the refund fails, the seat still moves on, and cancelling again retries the refund', async () => {
      const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
      const [alice] = newUsers(1);
      const bookingId = (await book(t, alice!, journeyId)).body.booking.id as string;
      const payment = await payFor(alice!, bookingId);

      t.gateway.failRefunds = true;
      let first: request.Response;
      try {
        first = await cancel(alice!, bookingId);
      } finally {
        t.gateway.failRefunds = false;
      }
      expect(first.status).toBe(502);
      expect(first.body.error).toBe('refund_pending');
      expect(first.body.booking).toMatchObject({ status: 'cancelled', refundDue: true });
      expect(await t.c.bookings.findOne({ _id: new ObjectId(bookingId) })).toMatchObject({ status: 'cancelled', active: false });
      expect(await t.c.seats.findOne({ journeyId })).toMatchObject({ status: 'free', bookingId: null });

      const second = await cancel(alice!, bookingId);
      expect(second.status).toBe(200);
      expect(second.body.booking).toMatchObject({ status: 'refunded', refundDue: false });
      expect(t.gateway.refunds.filter((r) => r.payment_id === payment.id)).toHaveLength(1);
    });
  });

  test('joining is only for a sold-out class, and not for someone with a live booking on the train', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 2 });
    const [alice, bob, carol] = newUsers(3);
    await book(t, alice!, journeyId);

    expect((await join(bob!, journeyId)).body.error).toBe('seats_available');
    await book(t, carol!, journeyId);
    const own = await join(alice!, journeyId);
    expect(own.status).toBe(409);
    expect(own.body.error).toBe('already_booked');
    expect((await join(bob!, journeyId, { cls: 'XX' })).status).toBe(404);
    expect((await join(bob!, journeyId)).status).toBe(201);
    expect(await waitingCount(journeyId)).toBe(1);
  });

  test('joining twice keeps one place; ten joins at once by one user make one entry', async () => {
    // Two seats: a cap of 20, far above what these joins take even for a moment.
    const { journeyId } = await soldOut(2);
    const [bob, carol] = newUsers(2);

    const first = await join(bob!, journeyId);
    const again = await join(bob!, journeyId);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body.entry).toMatchObject({ status: 'waiting', position: 1 });

    const burst = await Promise.all(Array.from({ length: 10 }, () => join(carol!, journeyId)));
    expect(burst.filter((r) => r.status === 201)).toHaveLength(1);
    expect(burst.filter((r) => r.status === 200)).toHaveLength(9);
    expect(await t.c.waitlist.countDocuments({ journeyId, userId: carol })).toBe(1);
    expect(await waitingCount(journeyId)).toBe(2);
  });

  test('leaving gives the place up; joining again goes to the back', async () => {
    const { journeyId } = await soldOut(1);
    const [bob, carol] = newUsers(2);
    await join(bob!, journeyId);
    await join(carol!, journeyId);

    expect((await leave(bob!, journeyId)).status).toBe(200);
    expect(await waitingCount(journeyId)).toBe(1);
    expect((await mine(carol!))[0]).toMatchObject({ position: 1 });
    expect((await leave(bob!, journeyId)).status).toBe(409);

    expect((await join(bob!, journeyId)).status).toBe(201);
    expect((await mine(bob!))[0]).toMatchObject({ status: 'waiting', position: 2 });
    expect(await waitingCount(journeyId)).toBe(2);
  });

  test('a waiting user who got a seat another way is skipped, and leaves the list', async () => {
    const { journeyId, holders, bookings } = await soldOut(1);
    const [bob, carol] = newUsers(2);
    await join(bob!, journeyId);
    await join(carol!, journeyId);
    // Bob ends up with a live booking on this train some other way.
    await t.c.bookings.insertOne({
      _id: new ObjectId(),
      userId: bob!,
      journeyId,
      class: 'SL',
      seatId: null,
      status: 'pending_payment',
      active: true,
      amount: 75_500,
      idempotencyKey: 'elsewhere-1',
      createdAt: new Date(),
    });

    await cancel(holders[0]!, bookings[0]!.id);

    expect((await t.c.seats.findOne({ journeyId }))?.heldBy?.equals(carol)).toBe(true);
    expect(await t.c.waitlist.findOne({ journeyId, userId: bob })).toMatchObject({ status: 'left' });
    expect(await waitingCount(journeyId)).toBe(0);
  });

  test('a join racing a cancel never leaves a free seat behind a waiting user', async () => {
    for (let round = 0; round < 15; round++) {
      const { journeyId, holders, bookings } = await soldOut(1);
      const [bob] = newUsers(1);
      const [cancelled, joined] = await Promise.all([cancel(holders[0]!, bookings[0]!.id), join(bob!, journeyId)]);
      expect(cancelled.status).toBe(200);
      expect([201, 409]).toContain(joined.status);

      const seat = await t.c.seats.findOne({ journeyId });
      const entry = await t.c.waitlist.findOne({ journeyId, userId: bob });
      expect(seat?.status === 'free' && entry?.status === 'waiting').toBe(false);
      if (joined.status === 201) expect(seat?.heldBy?.equals(bob)).toBe(true);
      else expect(joined.body.error).toBe('seats_available');
    }
  });

  test('on a rush train, joining needs a verified email', async () => {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1, rush: true });
    await t.c.seats.updateMany({ journeyId }, { $set: { status: 'confirmed' } });
    const [bob] = newUsers(1);

    const refused = await join(bob!, journeyId, { verified: false });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('email_not_verified');
    expect((await join(bob!, journeyId)).status).toBe(201);
  });

  test('a promotion cut short by a crash is put right by the sweeper', async () => {
    const { journeyId } = await soldOut(1);
    const [bob] = newUsers(1);
    await join(bob!, journeyId);
    // As if the process died after taking Bob's entry and before moving any seat.
    await t.c.waitlist.updateOne({ journeyId, userId: bob }, { $set: { status: 'promoting', promotingAt: new Date(Date.now() - 600_000) } });

    await sweep();

    expect(await t.c.waitlist.findOne({ journeyId, userId: bob })).toMatchObject({ status: 'waiting' });
    expect(await waitingCount(journeyId)).toBe(1);
  });
});

describe('waitlist cap (STAGES.md stage 7)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('waitlist_cap', { redis: true });
  });
  afterAll(() => t.close());
  const { join, cancel, waitingCount } = waitlistHelpers(() => t);

  test('200 joins at once against a cap of 10 give exactly 10 entries', async () => {
    // 25% of 40 seats is 10.
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 40 });
    await t.c.seats.updateMany({ journeyId }, { $set: { status: 'confirmed' } });
    const users = newUsers(200);

    const res = await Promise.all(users.map((u) => join(u, journeyId)));

    expect(res.filter((r) => r.status === 201)).toHaveLength(10);
    const full = res.filter((r) => r.status === 409);
    expect(full).toHaveLength(190);
    expect(full.every((r) => r.body.error === 'waitlist_full' && r.body.cap === 10)).toBe(true);
    expect(await t.c.waitlist.countDocuments({ journeyId })).toBe(10);
    expect(await waitingCount(journeyId)).toBe(10);
  });

  test('a full waitlist does not stop bookings, promotions or the queue', async () => {
    // 4 seats: a cap of 1.
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 4 });
    const holders = newUsers(4);
    const held = await Promise.all(holders.map((u) => book(t, u, journeyId)));
    const [erin, frank, gina] = newUsers(3);
    expect((await join(erin!, journeyId)).status).toBe(201);
    expect((await join(frank!, journeyId)).body.error).toBe('waitlist_full');

    // A booking is answered as before: sold out, not "waitlist full".
    expect((await book(t, gina!, journeyId)).body.error).toBe('sold_out');
    // Promotion goes ahead, and makes room for the next join.
    expect((await cancel(holders[0]!, held[0]!.body.booking.id as string)).status).toBe(200);
    expect((await t.c.seats.findOne({ _id: new ObjectId(held[0]!.body.booking.seat.id as string) }))?.heldBy?.equals(erin)).toBe(true);
    expect(await waitingCount(journeyId)).toBe(0);
    expect((await join(frank!, journeyId)).status).toBe(201);

    // The queue of a rush train with a full waitlist still takes people.
    const rushId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 4, rush: true });
    await t.c.seats.updateMany({ journeyId: rushId }, { $set: { status: 'confirmed' } });
    expect((await join(erin!, rushId)).status).toBe(201);
    expect((await join(frank!, rushId)).body.error).toBe('waitlist_full');
    const queued = await asUser(t, gina!).post(`/api/journeys/${rushId.toHexString()}/queue`);
    expect(queued.status).toBe(200);
    expect(['waiting', 'admitted']).toContain(queued.body.state);
  });
});

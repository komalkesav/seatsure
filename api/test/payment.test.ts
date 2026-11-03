import { createHmac } from 'node:crypto';
import { ObjectId } from 'mongodb';
import request from 'supertest';
import { seedJourney } from '../src/seed';
import { asUser, book, newUsers, startTestApp, type TestContext } from './helpers';

const hmac = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('hex');
const past = () => new Date(Date.now() - 60_000);

describe('payment (MICRO_DESIGN sections 4 and 5)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('payment');
  });
  afterAll(() => t.close());

  // A user holding a seat on a fresh journey, who has pressed "pay".
  async function holdAndPay(seats = 1) {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: seats });
    const [user] = newUsers(1);
    const held = await book(t, user!, journeyId);
    const bookingId = held.body.booking.id as string;
    const pay = await asUser(t, user!).post(`/api/bookings/${bookingId}/pay`);
    return {
      journeyId,
      user: user!,
      bookingId,
      bookingOid: new ObjectId(bookingId),
      seatOid: new ObjectId(held.body.booking.seat.id as string),
      orderId: pay.body.orderId as string,
      pay,
    };
  }

  function webhook(event: object, opts: { eventId?: string; secret?: string } = {}) {
    const body = JSON.stringify(event);
    return request(t.server)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Razorpay-Signature', hmac(opts.secret ?? t.config.RAZORPAY_WEBHOOK_SECRET!, body))
      .set('x-razorpay-event-id', opts.eventId ?? `evt_${new ObjectId().toHexString()}`)
      .send(body);
  }

  const paymentEvent = (event: string, p: { id: string; order_id: string; amount: number; status?: string }) => ({
    entity: 'event',
    event,
    contains: ['payment'],
    payload: { payment: { entity: { currency: 'INR', status: 'captured', ...p } } },
    created_at: 1_700_000_000,
  });

  function verify(user: ObjectId, bookingId: string, body: object) {
    return asUser(t, user).post(`/api/bookings/${bookingId}/verify`).send(body);
  }

  describe('starting payment', () => {
    test('extends the hold once and creates one order for the booking amount', async () => {
      const { user, bookingId, seatOid, pay } = await holdAndPay();

      expect(pay.status).toBe(200);
      expect(pay.body).toMatchObject({ orderId: expect.any(String), amount: 75_500, currency: 'INR', keyId: t.gateway.keyId });
      const seat = await t.c.seats.findOne({ _id: seatOid });
      expect(seat?.payStarted).toBe(true);
      // The test hold is 10 s; the pay window is 300 s.
      expect(seat!.holdExpiresAt!.getTime() - Date.now()).toBeGreaterThan(250_000);
      expect(t.gateway.orders.filter((o) => o.receipt === bookingId)).toEqual([
        expect.objectContaining({ amount: 75_500, receipt: bookingId }),
      ]);

      const again = await asUser(t, user).post(`/api/bookings/${bookingId}/pay`);
      expect(again.status).toBe(200);
      expect(again.body.orderId).toBe(pay.body.orderId);
      expect(t.gateway.orders.filter((o) => o.receipt === bookingId)).toHaveLength(1);
      expect((await t.c.seats.findOne({ _id: seatOid }))?.holdExpiresAt).toEqual(seat?.holdExpiresAt);
    });

    test('never shortens a hold that has more time left than the pay window', async () => {
      // Found in the real test-mode run: a 10-minute hold was cut to 5 when Pay was pressed.
      const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
      const [user] = newUsers(1);
      const held = await book(t, user!, journeyId);
      const later = new Date(Date.now() + 20 * 60_000);
      await t.c.seats.updateOne({ journeyId }, { $set: { holdExpiresAt: later } });

      const pay = await asUser(t, user!).post(`/api/bookings/${held.body.booking.id}/pay`);

      expect(pay.status).toBe(200);
      const seat = await t.c.seats.findOne({ journeyId });
      expect(seat?.payStarted).toBe(true);
      expect(seat?.holdExpiresAt).toEqual(later);
      expect(new Date(pay.body.holdExpiresAt as string)).toEqual(later);
    });

    test('a hold that already ran out gets 410 and no order', async () => {
      const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
      const [user] = newUsers(1);
      const held = await book(t, user!, journeyId);
      await t.c.seats.updateOne({ journeyId }, { $set: { holdExpiresAt: past() } });

      const pay = await asUser(t, user!).post(`/api/bookings/${held.body.booking.id}/pay`);

      expect(pay.status).toBe(410);
      expect(pay.body.error).toBe('hold_gone');
      expect(t.gateway.orders.filter((o) => o.receipt === held.body.booking.id)).toHaveLength(0);
    });

    test('nobody else can start payment for my booking', async () => {
      const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
      const [alice, mallory] = newUsers(2);
      const held = await book(t, alice!, journeyId);

      const pay = await asUser(t, mallory!).post(`/api/bookings/${held.body.booking.id}/pay`);

      expect(pay.status).toBe(404);
      expect((await t.c.seats.findOne({ journeyId }))?.payStarted).toBe(false);
    });
  });

  describe('client callback after Checkout', () => {
    test('a bad signature is refused and nothing changes', async () => {
      const { user, bookingId, bookingOid, seatOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId);

      const res = await verify(user, bookingId, {
        razorpay_order_id: orderId,
        razorpay_payment_id: payment.id,
        razorpay_signature: hmac('not-the-key-secret', `${orderId}|${payment.id}`),
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('bad_signature');
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'pending_payment' });
      expect(await t.c.seats.findOne({ _id: seatOid })).toMatchObject({ status: 'held' });
    });

    test('a good signature for a captured payment confirms the booking and its seat', async () => {
      const { user, bookingId, bookingOid, seatOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId);

      const res = await verify(user, bookingId, {
        razorpay_order_id: orderId,
        razorpay_payment_id: payment.id,
        razorpay_signature: hmac(t.config.RAZORPAY_KEY_SECRET!, `${orderId}|${payment.id}`),
      });

      expect(res.status).toBe(200);
      expect(res.body.booking.status).toBe('confirmed');
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'confirmed', active: true, razorpayPaymentId: payment.id });
      expect(await t.c.seats.findOne({ _id: seatOid })).toMatchObject({ status: 'confirmed', bookingId: bookingOid, holdExpiresAt: null });
    });

    test('a good signature before the payment is captured leaves it to the webhook', async () => {
      const { user, bookingId, bookingOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId, { status: 'authorized' });

      const res = await verify(user, bookingId, {
        razorpay_order_id: orderId,
        razorpay_payment_id: payment.id,
        razorpay_signature: hmac(t.config.RAZORPAY_KEY_SECRET!, `${orderId}|${payment.id}`),
      });

      expect(res.status).toBe(202);
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'pending_payment' });
    });

    test('a signature made with the order id Checkout sent back, not ours, is refused', async () => {
      const { user, bookingId, orderId } = await holdAndPay();
      const other = await holdAndPay();
      const payment = t.gateway.pay(other.orderId);

      const res = await verify(user, bookingId, {
        razorpay_order_id: other.orderId,
        razorpay_payment_id: payment.id,
        razorpay_signature: hmac(t.config.RAZORPAY_KEY_SECRET!, `${other.orderId}|${payment.id}`),
      });

      expect(res.status).toBe(400);
      expect(orderId).not.toBe(other.orderId);
    });
  });

  describe('webhook', () => {
    test('a bad signature is refused and nothing changes', async () => {
      const { bookingOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId);

      const res = await webhook(paymentEvent('payment.captured', payment), { secret: 'not-the-webhook-secret' });

      expect(res.status).toBe(400);
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'pending_payment' });
    });

    test('payment.captured confirms the booking and its seat', async () => {
      const { user, bookingOid, seatOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId);

      const res = await webhook(paymentEvent('payment.captured', payment), { eventId: 'evt_confirm_1' });

      expect(res.status).toBe(200);
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'confirmed', razorpayPaymentId: payment.id });
      const seat = await t.c.seats.findOne({ _id: seatOid });
      expect(seat).toMatchObject({ status: 'confirmed', bookingId: bookingOid });
      expect(seat?.heldBy?.equals(user)).toBe(true);
      expect(await t.c.webhookEvents.countDocuments({ eventId: 'evt_confirm_1' })).toBe(1);
    });

    test('the same event delivered several times confirms once', async () => {
      const { bookingOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId);
      const event = paymentEvent('payment.captured', payment);

      const first = await Promise.all([1, 2, 3].map(() => webhook(event, { eventId: 'evt_dup_1' })));
      const later = await webhook(event, { eventId: 'evt_dup_1' });

      expect([...first, later].every((r) => r.status === 200)).toBe(true);
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'confirmed', razorpayPaymentId: payment.id });
      expect(await t.c.webhookEvents.countDocuments({ eventId: 'evt_dup_1' })).toBe(1);
      expect(t.gateway.refunds.filter((r) => r.payment_id === payment.id)).toHaveLength(0);
    });

    test('the webhook and the client callback for one payment confirm it once', async () => {
      const { user, bookingId, bookingOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId);

      const [hook, callback] = await Promise.all([
        webhook(paymentEvent('order.paid', payment)),
        verify(user, bookingId, {
          razorpay_order_id: orderId,
          razorpay_payment_id: payment.id,
          razorpay_signature: hmac(t.config.RAZORPAY_KEY_SECRET!, `${orderId}|${payment.id}`),
        }),
      ]);

      expect(hook.status).toBe(200);
      expect(callback.status).toBe(200);
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'confirmed', razorpayPaymentId: payment.id });
      expect(t.gateway.refunds.filter((r) => r.payment_id === payment.id)).toHaveLength(0);
    });

    test('a payment for the wrong amount does not confirm', async () => {
      const { bookingOid, seatOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId, { amount: 100 });

      const res = await webhook(paymentEvent('payment.captured', payment));

      expect(res.status).toBe(200);
      expect(res.body.ignored).toBe('amount_mismatch');
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'pending_payment' });
      expect(await t.c.seats.findOne({ _id: seatOid })).toMatchObject({ status: 'held' });
    });

    test('a crash between the seat and booking writes is repaired by the next delivery', async () => {
      const { bookingOid, seatOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId);
      // As if the process stopped right after confirming the seat.
      await t.c.seats.updateOne({ _id: seatOid }, { $set: { status: 'confirmed', holdExpiresAt: null } });

      const res = await webhook(paymentEvent('payment.captured', payment));

      expect(res.status).toBe(200);
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'confirmed', razorpayPaymentId: payment.id });
      expect(t.gateway.refunds.filter((r) => r.payment_id === payment.id)).toHaveLength(0);
    });

    test('a payment that arrives after the hold was lost is refunded, once (I6)', async () => {
      const { journeyId, bookingOid, seatOid, orderId } = await holdAndPay();
      // The pay window runs out and someone else takes the seat.
      await t.c.seats.updateOne({ _id: seatOid }, { $set: { holdExpiresAt: past() } });
      const [bob] = newUsers(1);
      expect((await book(t, bob!, journeyId)).status).toBe(201);
      const payment = t.gateway.pay(orderId);

      const res = await webhook(paymentEvent('payment.captured', payment));
      const again = await webhook(paymentEvent('order.paid', payment));

      expect(res.status).toBe(200);
      expect(again.status).toBe(200);
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'refunded', active: false, razorpayPaymentId: payment.id });
      expect(t.gateway.refunds.filter((r) => r.payment_id === payment.id)).toEqual([expect.objectContaining({ amount: 75_500 })]);
      // Bob keeps the seat.
      expect((await t.c.seats.findOne({ _id: seatOid }))?.heldBy?.equals(bob)).toBe(true);
    });

    test('other events are acknowledged and change nothing', async () => {
      const { bookingOid, orderId } = await holdAndPay();
      const payment = t.gateway.pay(orderId, { status: 'authorized' });

      const res = await webhook(paymentEvent('payment.failed', { ...payment, status: 'failed' }));

      expect(res.status).toBe(200);
      expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'pending_payment' });
    });
  });
});

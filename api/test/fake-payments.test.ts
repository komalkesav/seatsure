import { createHmac } from 'node:crypto';
import { ObjectId } from 'mongodb';
import request from 'supertest';
import { loadConfig } from '../src/config';
import { seedJourney } from '../src/seed';
import { asUser, book, newUsers, startTestApp, type TestContext } from './helpers';

// PAYMENTS=fake (stage 8): the load test pays through an in-memory gateway, so
// thousands of payments need no Razorpay account and move no money. Everything
// after the gateway is the real code: the signed webhook, confirm and refund.

const hmac = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest('hex');

describe('PAYMENTS=fake is refused where it could be mistaken for real payments', () => {
  const base = {
    MONGO_URL: 'mongodb://127.0.0.1:27017/?replicaSet=rs0',
    JWT_SECRET: 'x'.repeat(32),
    PAYMENTS: 'fake',
    RAZORPAY_WEBHOOK_SECRET: 'load-test-webhook-secret',
  };

  test('starts with only a webhook secret', () => {
    expect(loadConfig(base).PAYMENTS).toBe('fake');
  });

  test('refuses to start while Razorpay keys are set', () => {
    expect(() => loadConfig({ ...base, RAZORPAY_KEY_ID: 'rzp_test_abc' })).toThrow(/PAYMENTS=fake/);
    expect(() => loadConfig({ ...base, RAZORPAY_KEY_SECRET: 'secret' })).toThrow(/PAYMENTS=fake/);
  });

  test('refuses to start without a webhook secret, which the load test signs with', () => {
    expect(() => loadConfig({ ...base, RAZORPAY_WEBHOOK_SECRET: '' })).toThrow(/RAZORPAY_WEBHOOK_SECRET/);
  });

  test('refuses to start with more than one API process, which would each keep their own orders', () => {
    expect(() => loadConfig({ ...base, API_WORKERS: '3' })).toThrow(/API_WORKERS/);
  });

  test('is off unless asked for', () => {
    expect(loadConfig({ ...base, PAYMENTS: undefined }).PAYMENTS).toBe('razorpay');
  });
});

describe('paying through the fake gateway', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('fakepay', { payments: 'fake' });
  });
  afterAll(() => t.close());

  // What k6 does: press pay, pay the order on the fake gateway, then deliver
  // the webhook Razorpay would send, signed with the webhook secret.
  async function holdPayAndDeliver() {
    const journeyId = await seedJourney(t.db, { coaches: 1, seatsPerCoach: 1 });
    const [user] = newUsers(1);
    const held = await book(t, user!, journeyId);
    const bookingId = held.body.booking.id as string;
    const pay = await asUser(t, user!).post(`/api/bookings/${bookingId}/pay`);
    expect(pay.status).toBe(200);
    const paid = await request(t.server).post('/api/fake-gateway/pay').send({ orderId: pay.body.orderId });
    expect(paid.status).toBe(200);
    const deliver = () => {
      const body = JSON.stringify({
        event: 'payment.captured',
        payload: { payment: { entity: paid.body.payment } },
      });
      return request(t.server)
        .post('/api/payments/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Razorpay-Signature', hmac(t.config.RAZORPAY_WEBHOOK_SECRET!, body))
        .set('x-razorpay-event-id', `evt_${new ObjectId().toHexString()}`)
        .send(body);
    };
    return { bookingOid: new ObjectId(bookingId), paymentId: paid.body.payment.id as string, deliver };
  }

  test('starts payment without Razorpay keys', async () => {
    expect(t.config.RAZORPAY_KEY_ID).toBeUndefined();
    expect(t.config.RAZORPAY_KEY_SECRET).toBeUndefined();
    const { bookingOid } = await holdPayAndDeliver();
    expect((await t.c.bookings.findOne({ _id: bookingOid }))?.razorpayOrderId).toMatch(/^order_fake/);
  });

  test('a captured payment delivered by the signed webhook confirms the booking and its seat', async () => {
    const { bookingOid, paymentId, deliver } = await holdPayAndDeliver();
    expect((await deliver()).status).toBe(200);
    expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'confirmed', razorpayPaymentId: paymentId });
    expect(await t.c.seats.findOne({ bookingId: bookingOid })).toMatchObject({ status: 'confirmed' });
  });

  test('a payment for a hold that was lost is refunded on the fake gateway (I6)', async () => {
    const { bookingOid, paymentId, deliver } = await holdPayAndDeliver();
    // The hold ran out and someone else took the seat.
    await t.c.seats.updateOne({ bookingId: bookingOid }, { $set: { bookingId: new ObjectId(), heldBy: new ObjectId() } });
    expect((await deliver()).status).toBe(200);
    expect(await t.c.bookings.findOne({ _id: bookingOid })).toMatchObject({ status: 'refunded' });
    expect(t.gateway.refunds.filter((r) => r.payment_id === paymentId)).toHaveLength(1);
  });

  test('the fake gateway pays only orders it made', async () => {
    const res = await request(t.server).post('/api/fake-gateway/pay').send({ orderId: 'order_real123' });
    expect(res.status).toBe(404);
  });
});

describe('without PAYMENTS=fake', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await startTestApp('nofakepay');
  });
  afterAll(() => t.close());

  test('the fake gateway route does not exist', async () => {
    const res = await request(t.server).post('/api/fake-gateway/pay').send({ orderId: 'order_fake1' });
    expect(res.status).toBe(404);
  });
});

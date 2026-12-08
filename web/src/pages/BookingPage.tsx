import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, localTime, messageFor } from '../api';
import { startPayment } from '../book';
import { cancelBooking, cancelLabel, cancelQuestion, canCancel } from '../cancel';
import { Countdown } from '../components/Countdown';
import { BOOKING_STATUS, formatRupees } from '../format';
import { payWithCheckout, type CheckoutSuccess } from '../razorpay';
import type { Booking, Journey } from '../types';
import { useApi } from '../useApi';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// One booking: the held seat with its countdown, Pay, Cancel, and the result.
export function BookingPage({ id, email }: { id: string; email: string }) {
  const [booking, setBooking] = useState<Booking | null>(null);
  const [missing, setMissing] = useState(false);
  const [holdUntil, setHoldUntil] = useState<number | null>(null);
  const [holdRanOut, setHoldRanOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const journey = useApi<{ journey: Journey }>(booking ? `/journeys/${booking.journeyId}` : null);

  // There is no GET for one booking; the list holds the user's latest 50.
  const refresh = useCallback(async () => {
    const { data } = await api<{ bookings: Booking[] }>('GET', '/bookings');
    const found = data.bookings.find((b) => b.id === id) ?? null;
    setBooking(found);
    setMissing(!found);
    return found;
  }, [id]);

  useEffect(() => {
    refresh().catch((err: unknown) => setError(messageFor(err)));
  }, [refresh]);

  // The server's hold end, on this browser's clock. Paying may move it later.
  const serverHold = booking?.seat?.holdExpiresAt ? localTime(booking.seat.holdExpiresAt) : null;
  const until = holdUntil ?? serverHold;

  async function onHoldRanOut() {
    setHoldRanOut(true);
    // The sweeper closes run-out holds every 5 s; then the booking says "expired".
    await sleep(6000);
    await refresh().catch(() => {});
  }

  async function confirmPayment(result: CheckoutSuccess) {
    try {
      const { status, data } = await api<{ booking: Booking }>('POST', `/bookings/${id}/verify`, { body: result });
      if (status === 200) {
        setBooking(data.booking);
        setNotice(null);
        return;
      }
      // 202: the signature is good but Razorpay has not captured the money yet.
      // The webhook will confirm it; ask again for about a minute.
      setNotice('Payment received. Waiting for Razorpay to confirm it…');
      for (let i = 0; i < 20; i++) {
        await sleep(3000);
        const fresh = await refresh();
        if (fresh && fresh.status !== 'pending_payment') {
          setNotice(null);
          return;
        }
      }
      setNotice('Razorpay has not confirmed the payment yet. Reload this page in a minute to see it.');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'hold_lost_refunded') {
        setBooking(err.body.booking as Booking);
        setNotice(null);
        setError('The payment arrived after your hold ran out and the seat had gone, so the payment is being refunded.');
        return;
      }
      throw err;
    }
  }

  async function pay() {
    if (!booking) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const order = await startPayment(booking.id);
      setHoldUntil(localTime(order.holdExpiresAt)); // starting payment extends the hold once
      const seat = booking.seat ? `coach ${booking.seat.coach}, seat ${booking.seat.number}` : 'seat';
      const train = journey.data?.journey.trainNumber ?? 'train';
      const outcome = await payWithCheckout(order, `${train}, ${seat}`, email);
      if (outcome.kind === 'closed') {
        setNotice(
          outcome.lastError
            ? `Payment failed: ${outcome.lastError} You can try again while the seat is held.`
            : 'Payment not finished. You can pay while the seat is still held.',
        );
        return;
      }
      setNotice('Payment done. Checking it with the server…');
      await confirmPayment(outcome.result);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'already_paid' || err.code === 'hold_gone')) {
        await refresh().catch(() => {});
      }
      setNotice(null);
      setError(err instanceof ApiError ? messageFor(err) : err instanceof Error ? err.message : messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!booking || !window.confirm(cancelQuestion(booking))) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const out = await cancelBooking(id);
      setBooking(out.booking);
      setError(out.problem);
    } catch (err) {
      setError(messageFor(err));
      await refresh().catch(() => {});
    }
    setBusy(false);
  }

  if (missing) return <p className="error">No such booking. <a href="#/bookings">My bookings</a></p>;
  if (!booking) return error ? <p className="error" role="alert">{error}</p> : <p>Loading…</p>;

  const j = journey.data?.journey;
  const seatName = booking.seat ? `Coach ${booking.seat.coach}, seat ${booking.seat.number}` : null;
  const holding = booking.status === 'pending_payment' && booking.seat?.status === 'held' && until !== null;

  return (
    <section className="narrow">
      <h1>{booking.status === 'confirmed' ? 'Booked' : 'Your booking'}</h1>
      {j && (
        <p>
          {j.trainNumber} {j.trainName}: {j.from} → {j.to}
        </p>
      )}
      <dl className="facts">
        <dt>Seat</dt>
        <dd>{seatName ?? '—'}</dd>
        <dt>Class</dt>
        <dd>{j?.classes.find((c) => c.code === booking.class)?.name ?? booking.class}</dd>
        <dt>Fare</dt>
        <dd>{formatRupees(booking.amount)}</dd>
        <dt>Status</dt>
        <dd>
          {BOOKING_STATUS[booking.status] ?? booking.status}
          {booking.fromWaitlist && ' (a seat from the waitlist)'}
        </dd>
      </dl>

      {holding && (
        <div className="panel">
          <p className="big">
            {holdRanOut ? 'Your hold ran out.' : <>Pay within <Countdown until={until} onExpire={() => void onHoldRanOut()} /></>}
          </p>
          <p className="hint">
            The seat is yours until then. Pressing Pay gives you at least 5 more minutes, once. Test mode: in Checkout
            choose Cards and use a Razorpay test card (a real UPI app cannot pay the test QR); no real money moves.
          </p>
          <div className="row">
            <button type="button" onClick={() => void pay()} disabled={busy || holdRanOut}>
              Pay {formatRupees(booking.amount)}
            </button>
            <button type="button" className="secondary" onClick={() => void cancel()} disabled={busy}>
              {cancelLabel(booking)}
            </button>
          </div>
        </div>
      )}
      {booking.status === 'confirmed' && <p className="success big">Payment verified. {seatName} is yours.</p>}
      {booking.status === 'expired' && (
        <p>The hold ran out before payment, so the seat went to the next person waiting, or back on sale.</p>
      )}
      {booking.status === 'cancelled' && (
        <p>
          Cancelled. The seat went to the next person waiting, or back on sale.
          {booking.refundDue && ' The refund has not gone through yet.'}
        </p>
      )}
      {booking.status === 'refunded' && <p>Refunded in full: the money goes back the way you paid (test mode: no real money moves).</p>}
      {canCancel(booking) && booking.status !== 'pending_payment' && (
        <p>
          <button type="button" className="secondary" onClick={() => void cancel()} disabled={busy}>
            {cancelLabel(booking)}
          </button>
        </p>
      )}
      {notice && <p className="notice" aria-live="polite">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <p>
        <a href="#/bookings">My bookings</a>
        {j && (
          <>
            {' · '}
            <a href={`#/journeys/${j.id}`}>Back to the train</a>
          </>
        )}
      </p>
    </section>
  );
}

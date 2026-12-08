import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError, messageFor } from '../api';
import { bookSeat } from '../book';
import { QueuePanel } from '../components/QueuePanel';
import { SeatMap } from '../components/SeatMap';
import { WaitlistPanel } from '../components/WaitlistPanel';
import { formatRupees, formatWhen } from '../format';
import { go } from '../router';
import type { Session } from '../session';
import type { Journey } from '../types';
import { useApi } from '../useApi';
import { useLiveSeats } from '../useLiveSeats';

export function JourneyPage({ id, session }: { id: string; session: Session }) {
  const journey = useApi<{ journey: Journey }>(`/journeys/${id}`);
  // Loaded once, then kept current by live batches (stage 7).
  const seats = useLiveSeats(id, session.token);
  const [picked, setPicked] = useState<string | null>(null);

  const j = journey.data?.journey;
  const cls = picked ?? j?.classes[0]?.code ?? null;
  const classSeats = useMemo(() => (seats.seats ?? []).filter((s) => s.class === cls), [seats.seats, cls]);
  const soldOut = classSeats.length > 0 && classSeats.every((s) => s.status !== 'free');

  // Page readiness (PERFORMANCE.md): after loading this page directly, read
  // performance.getEntriesByName('seatmap-ready') in the browser's dev tools.
  const loaded = seats.seats !== null;
  useEffect(() => {
    if (loaded && performance.getEntriesByName('seatmap-ready').length === 0) performance.mark('seatmap-ready');
  }, [loaded]);

  if (journey.error && !j) return <p className="error" role="alert">{journey.error}</p>;
  if (!j || !cls) return <p>Loading…</p>;
  const fare = j.classes.find((c) => c.code === cls);

  return (
    <section>
      <h1>
        {j.trainNumber} {j.trainName}
      </h1>
      <p>
        {j.from} → {j.to} · departs {formatWhen(j.departure)}
      </p>

      {j.classes.length > 1 && (
        <fieldset className="classes">
          <legend>Class</legend>
          {j.classes.map((c) => (
            <label key={c.code}>
              <input type="radio" name="class" checked={c.code === cls} onChange={() => setPicked(c.code)} /> {c.name}{' '}
              {formatRupees(c.pricePaise)}
            </label>
          ))}
        </fieldset>
      )}
      {fare && (
        <p>
          {fare.name}, {formatRupees(fare.pricePaise)}. You get the next free seat in this class: in a rush, seats picked
          by hand would mostly be gone by the time you pressed.
        </p>
      )}

      <BookPanel journey={j} cls={cls} session={session} />
      <WaitlistPanel token={session.token} journey={j} cls={cls} soldOut={soldOut} />

      <div className="row">
        <h2>Seats</h2>
        <span className={seats.live ? 'live on' : 'live'}>
          {seats.live ? 'Live' : 'Live updates off: reload the page to see changes'}
        </span>
      </div>
      {seats.error && <p className="error">{seats.error}</p>}
      {seats.seats ? <SeatMap seats={classSeats} /> : !seats.error && <p>Loading seats…</p>}
    </section>
  );
}

function BookPanel({ journey, cls, session }: { journey: Journey; cls: string; session: Session }) {
  const [step, setStep] = useState<'start' | 'queue' | 'booking'>('start');
  const [queueRound, setQueueRound] = useState(0);
  const [error, setError] = useState<ReactNode>(null);
  const verifyLink = `#/verify?next=/journeys/${journey.id}`;

  async function book() {
    setStep('booking');
    setError(null);
    try {
      const booking = await bookSeat(journey.id, cls);
      go(`/bookings/${booking.id}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'not_admitted') {
        // The admission (2 minutes) ran out before the booking got through.
        setError('Your turn ran out before the booking went through, so you are back in the queue.');
        setQueueRound((r) => r + 1);
        setStep('queue');
        return;
      }
      setError(
        err instanceof ApiError && err.code === 'already_booked' ? (
          <>
            You already have a booking on this train. <a href="#/bookings">Open My bookings</a>.
          </>
        ) : (
          messageFor(err)
        ),
      );
      setStep('start');
    }
  }

  if (journey.rush && !session.emailVerified) {
    return (
      <div className="panel">
        <p>This train opens with a rush, so bookings go through a waiting queue, and only verified accounts can join it.</p>
        <a className="button" href={verifyLink}>
          Verify your email
        </a>
      </div>
    );
  }

  return (
    <div className="panel">
      {step === 'start' && (
        <button
          type="button"
          onClick={() => {
            if (!journey.rush) return void book();
            setError(null);
            setStep('queue');
          }}
        >
          {journey.rush ? 'Join the queue' : 'Book a seat'}
        </button>
      )}
      {step === 'queue' && (
        <QueuePanel
          key={queueRound}
          journeyId={journey.id}
          onAdmitted={() => void book()}
          onNotVerified={() => go(verifyLink.slice(1))}
        />
      )}
      {step === 'booking' && <p className="big">{journey.rush ? "You're in. " : ''}Getting your seat…</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

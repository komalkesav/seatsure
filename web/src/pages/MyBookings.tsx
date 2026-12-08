import { useState } from 'react';
import { api, messageFor } from '../api';
import { BOOKING_STATUS, formatRupees, formatWhen } from '../format';
import type { Booking, Journey } from '../types';
import { useApi } from '../useApi';

export function MyBookings() {
  const bookings = useApi<{ bookings: Booking[] }>('/bookings');
  const journeys = useApi<{ journeys: Journey[] }>('/journeys');
  const [error, setError] = useState<string | null>(null);
  const trains = new Map(journeys.data?.journeys.map((j) => [j.id, j]));

  async function cancel(b: Booking) {
    if (!window.confirm('Cancel this booking? The seat goes back on sale.')) return;
    setError(null);
    try {
      await api('POST', `/bookings/${b.id}/cancel`);
    } catch (err) {
      setError(messageFor(err));
    }
    bookings.reload();
  }

  return (
    <section>
      <h1>My bookings</h1>
      {(error ?? bookings.error) && <p className="error" role="alert">{error ?? bookings.error}</p>}
      {!bookings.data && !bookings.error && <p>Loading…</p>}
      {bookings.data?.bookings.length === 0 && (
        <p>
          No bookings yet. <a href="#/">Find a train</a>.
        </p>
      )}
      <ul className="cards">
        {bookings.data?.bookings.map((b) => {
          const j = trains.get(b.journeyId);
          return (
            <li key={b.id} className="card">
              <strong>{j ? `${j.trainNumber} ${j.trainName}` : 'Train'}</strong>
              {j && <span>Departs {formatWhen(j.departure)}</span>}
              <span>
                {b.seat ? `Coach ${b.seat.coach}, seat ${b.seat.number}` : 'No seat'} ·{' '}
                {j?.classes.find((c) => c.code === b.class)?.name ?? b.class} · {formatRupees(b.amount)}
              </span>
              <span className={`status status-${b.status}`}>{BOOKING_STATUS[b.status] ?? b.status}</span>
              <span className="row">
                <a href={`#/bookings/${b.id}`}>{b.status === 'pending_payment' ? 'Pay or view' : 'View'}</a>
                {/* Only a held, unpaid booking can be cancelled for now; a paid one needs a refund first. */}
                {b.status === 'pending_payment' && (
                  <button type="button" className="link" onClick={() => void cancel(b)}>
                    Cancel
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

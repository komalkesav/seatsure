import { useEffect, useState } from 'react';
import { api, ApiError, messageFor } from '../api';
import { liveSocket } from '../live';
import type { Journey, WaitlistEntry } from '../types';
import { useApi } from '../useApi';

interface Props {
  token: string;
  journey: Journey;
  cls: string;
  soldOut: boolean; // no free seat in this class on the live map
}

// The waitlist for one class (MICRO_DESIGN section 8), shown once the class is
// sold out on the live map. While anyone waits, no seat of the class shows as
// free (I7), so a waiting user always sees this panel. When a seat frees up, the API
// holds it for the user who has waited longest; the banner at the top of
// every page (PromotionBanner) says so.
export function WaitlistPanel({ token, journey, cls, soldOut }: Props) {
  const mine = useApi<{ entries: WaitlistEntry[] }>(soldOut ? '/waitlist' : null);
  const { reload } = mine;

  // Promoted while looking at this page: show the offer instead of the place in line.
  useEffect(() => {
    const socket = liveSocket(token);
    socket.on('promoted', reload);
    return () => {
      socket.off('promoted', reload);
    };
  }, [token, reload]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fare = journey.classes.find((c) => c.code === cls);
  const entry = mine.data?.entries.find((e) => e.journeyId === journey.id && e.class === cls);
  const offer = entry?.status === 'done' && entry.booking?.status === 'pending_payment' ? entry.booking : null;
  const waiting = entry?.status === 'waiting' ? entry : null;

  async function act(path: string) {
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/journeys/${journey.id}/waitlist${path}`, { body: { class: cls } });
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'waitlist_full'
          ? `The waitlist for this class is full: at most ${String(err.body.cap)} people can wait. Try again later; places open up as people leave or get seats.`
          : messageFor(err),
      );
    }
    mine.reload();
    setBusy(false);
  }

  if (!fare || !soldOut || !mine.data) return null;
  if (offer) {
    return (
      <div className="panel">
        <p className="big">A seat from the waitlist is held for you.</p>
        <a className="button" href={`#/bookings/${offer.id}`}>
          Pay now
        </a>
      </div>
    );
  }
  if (waiting) {
    return (
      <div className="panel">
        <p className="big">You are number {waiting.position} on the waitlist for {fare.name}.</p>
        <p className="hint">
          When a seat frees up it is held for the person who has waited longest, with 5 minutes to pay. You will see a
          notice at the top of the page. Your place was read when this page loaded.
        </p>
        <div className="row">
          <button type="button" className="secondary" disabled={busy} onClick={() => void act('/leave')}>
            Leave the waitlist
          </button>
          <button type="button" className="link" onClick={mine.reload}>
            Refresh my place
          </button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    );
  }
  if (fare.waitlistCap === 0) return <p>Sold out. This class has no waitlist.</p>;
  return (
    <div className="panel">
      <p className="big">Sold out. You can join the waitlist.</p>
      <p className="hint">
        {fare.waiting} waiting when this page loaded, at most {fare.waitlistCap}. If a seat frees up, it is held for the
        person who has waited longest, with 5 minutes to pay.
      </p>
      <button type="button" disabled={busy} onClick={() => void act('')}>
        Join the waitlist
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}

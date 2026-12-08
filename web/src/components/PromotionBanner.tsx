import { useCallback, useEffect, useState } from 'react';
import { api, localTime } from '../api';
import { liveSocket } from '../live';
import type { WaitlistEntry } from '../types';
import { Countdown } from './Countdown';

// "A seat from the waitlist is held for you", on every page. The API sends a
// `promoted` message to the user's socket the moment it happens; the stored
// entry (GET /api/waitlist) shows the same after a reload or a later login.
export function PromotionBanner({ token, path }: { token: string; path: string }) {
  const [offers, setOffers] = useState<WaitlistEntry[]>([]);

  const load = useCallback(async () => {
    try {
      const { data } = await api<{ entries: WaitlistEntry[] }>('GET', '/waitlist');
      setOffers(data.entries.filter((e) => e.status === 'done' && e.booking?.status === 'pending_payment'));
    } catch {
      // The banner is extra: a failed read leaves it as it was.
    }
  }, []);

  // Read again on each page change, so a paid or expired offer goes away.
  useEffect(() => {
    void load();
  }, [load, path]);

  useEffect(() => {
    const socket = liveSocket(token);
    const onPromoted = () => void load();
    socket.on('promoted', onPromoted);
    return () => {
      socket.off('promoted', onPromoted);
    };
  }, [token, load]);

  const shown = offers.filter((o) => o.booking && path !== `/bookings/${o.booking.id}`);
  if (shown.length === 0) return null;
  return (
    <>
      {shown.map((o) => {
        const b = o.booking!;
        const until = b.seat?.holdExpiresAt ? localTime(b.seat.holdExpiresAt) : null;
        return (
          <p key={b.id} className="notice promoted" role="status">
            A seat from the waitlist is held for you
            {b.seat ? `: coach ${b.seat.coach}, seat ${b.seat.number}` : ''}.
            {until !== null && (
              <>
                {' '}
                Pay within <Countdown until={until} onExpire={() => void load()} />.
              </>
            )}{' '}
            <a href={`#/bookings/${b.id}`}>Pay now</a>
          </p>
        );
      })}
    </>
  );
}

import { useEffect, useRef, useState } from 'react';
import { api, ApiError, messageFor } from '../api';
import type { QueueStatus } from '../types';
import { Countdown } from './Countdown';

// Each check-in also keeps the place: the API gives up a place whose page has
// not checked in for 30 s. The wait is random between 3 and 5 s so thousands
// of open pages do not all ask in the same instant (PERFORMANCE rule 4).
const nextCheckIn = () => 3000 + Math.random() * 2000;

// Worth asking again: no answer, too many requests, or the server or queue is down.
const retryable = (err: unknown) => err instanceof ApiError && (err.status === 0 || err.status === 429 || err.status >= 500);

interface Props {
  journeyId: string;
  onAdmitted: () => void;
  onNotVerified: () => void;
}

export function QueuePanel({ journeyId, onAdmitted, onNotVerified }: Props) {
  const [status, setStatus] = useState<QueueStatus | null>(null);
  const [opensAt, setOpensAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [stoppedWith, setStoppedWith] = useState<string | null>(null);
  // The loop below starts once per journey; it calls the latest callbacks through this.
  const callbacks = useRef({ onAdmitted, onNotVerified });
  callbacks.current = { onAdmitted, onNotVerified };

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = (method: 'GET' | 'POST', ms: number) => {
      timer = setTimeout(() => void checkIn(method), ms);
    };

    // POST joins (joining again just answers your place); GET checks in.
    async function checkIn(method: 'GET' | 'POST') {
      try {
        const { data } = await api<QueueStatus>(method, `/journeys/${journeyId}/queue`);
        if (stopped) return;
        if (data.state === 'not_in_queue') {
          setNotice('You lost your place because this page stopped checking in. Joining again at the back.');
          later('POST', 0);
          return;
        }
        if (method === 'GET') setNotice(null);
        setStatus(data);
        if (data.state === 'pre_queue') {
          const at = Date.now() + data.opensInSeconds * 1000;
          // Moved only for a real change, so the countdown does not jump a second on each check-in.
          setOpensAt((old) => (old !== null && Math.abs(old - at) < 2000 ? old : at));
        }
        if (data.state === 'admitted') {
          callbacks.current.onAdmitted();
          return;
        }
        later('GET', nextCheckIn());
      } catch (err) {
        if (stopped) return;
        if (err instanceof ApiError && err.code === 'email_not_verified') {
          callbacks.current.onNotVerified();
          return;
        }
        if (!retryable(err)) {
          setStoppedWith(messageFor(err));
          return;
        }
        setNotice(messageFor(err));
        later(method, err instanceof ApiError && err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : nextCheckIn());
      }
    }

    void checkIn('POST');
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [journeyId]);

  if (stoppedWith) return <p className="error" role="alert">{stoppedWith}</p>;
  return (
    <div className="queue" aria-live="polite">
      {status === null && <p>Joining the queue…</p>}
      {status?.state === 'pre_queue' && opensAt !== null && (
        <>
          <p className="big">
            Bookings open in <Countdown until={opensAt} />
          </p>
          <p>
            You are in the pre-queue. When bookings open, everyone who joined before then gets a place in a random
            order, so joining early or late before the opening makes no difference. Keep this page open.
          </p>
        </>
      )}
      {status?.state === 'opening' && <p className="big">Opening now: drawing places…</p>}
      {status?.state === 'waiting' && (
        <>
          <p className="big">You are number {status.position} in the queue</p>
          <p>Keep this page open. It checks in every few seconds; a place whose page stops checking in is given up.</p>
        </>
      )}
      {status?.state === 'admitted' && <p className="big">You're in. Getting your seat…</p>}
      {notice && <p className="warning">{notice}</p>}
    </div>
  );
}

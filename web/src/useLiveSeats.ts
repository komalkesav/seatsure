import { useEffect, useState } from 'react';
import { api, messageFor } from './api';
import { liveSocket } from './live';
import { afterLoad, applyBatch, behind, type LiveSeats, type SeatBatch } from './liveSeats';
import type { Seat } from './types';

// The seat list of a journey, kept current by live batches. Loaded once over
// HTTP; loaded again only when a batch was missed (a skipped number, or the
// journey had moved on when the page joined its room after a (re)connect).
export function useLiveSeats(journeyId: string, token: string) {
  const [seats, setSeats] = useState<Seat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const socket = liveSocket(token);
    let alive = true;
    let current: LiveSeats | null = null;
    let buffer: SeatBatch[] | null = null; // batches that come while the list loads
    let watchedSeq: number | null = null;
    let loads = 0;
    let reloadsInARow = 0;

    const show = (state: LiveSeats) => {
      current = state;
      reloadsInARow = 0;
      setSeats(state.seats);
      setError(null);
    };

    async function load(): Promise<void> {
      const mine = ++loads;
      buffer = [];
      try {
        const { data } = await api<LiveSeats>('GET', `/journeys/${journeyId}/seats`);
        if (!alive || mine !== loads) return;
        const next = afterLoad(data, buffer, watchedSeq);
        buffer = null;
        // Three reloads that each came back behind: show what we have rather
        // than load forever; the next batch or reconnect tries again.
        if (next === 'reload' && ++reloadsInARow <= 3) return load();
        show(next === 'reload' ? data : next);
      } catch (err) {
        if (!alive || mine !== loads) return;
        buffer = null;
        setError(messageFor(err));
      }
    }

    async function watch(): Promise<void> {
      try {
        const answer = (await socket.timeout(5000).emitWithAck('watch', journeyId)) as { seq?: number };
        if (!alive || typeof answer.seq !== 'number') return;
        watchedSeq = answer.seq;
        setLive(true);
        // Joined after the list arrived: if the journey moved on in between, a batch was missed.
        if (current && buffer === null && behind(current, answer.seq)) void load();
      } catch {
        if (alive) setLive(false);
      }
    }

    function onBatch(batch: SeatBatch) {
      if (!alive || batch.journeyId !== journeyId) return;
      if (buffer) {
        buffer.push(batch);
        return;
      }
      if (!current) return;
      const next = applyBatch(current, batch);
      if (next === 'reload') void load();
      else show(next);
    }
    const onConnect = () => void watch(); // also after every reconnect
    const onDisconnect = () => setLive(false);
    const onResync = () => void load(); // the server lost its change stream for a moment

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('seats', onBatch);
    socket.on('resync', onResync);
    if (socket.connected) void watch();
    void load();

    return () => {
      alive = false;
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
      socket.off('seats', onBatch);
      socket.off('resync', onResync);
      socket.emit('unwatch');
    };
  }, [journeyId, token]);

  return { seats, error, live };
}

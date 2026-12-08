import type { Seat, SeatStatus } from './types';

// Keeping a seat list current from live batches (MICRO_DESIGN section 9).
// The list comes over HTTP with the `seq` of the last batch it includes; each
// batch has the next number. A number that skips means a batch was missed, and
// the page reloads the list instead of guessing.

// What the API sends to a journey's room (api/src/live.ts).
export interface SeatBatch {
  journeyId: string;
  seq: number;
  seats: { id: string; status: SeatStatus }[];
}

export interface LiveSeats {
  seq: number;
  seats: Seat[];
}

export function applyBatch(state: LiveSeats, batch: SeatBatch): LiveSeats | 'reload' {
  if (batch.seq <= state.seq) return state; // already in the list
  if (batch.seq !== state.seq + 1) return 'reload';
  const changed = new Map(batch.seats.map((s) => [s.id, s.status]));
  // Seats that did not change keep their objects, so the seat map redraws
  // only the coaches that have a change (PERFORMANCE rule 8).
  const seats = state.seats.map((s) => {
    const status = changed.get(s.id);
    return status && status !== s.status ? { ...s, status } : s;
  });
  return { seq: batch.seq, seats };
}

// The list has arrived. `buffered`: batches that came while it loaded.
// `watchedSeq`: what the journey's seq was when the page joined its room, if
// it has; any batch up to it was sent before the page could hear it.
export function afterLoad(snapshot: LiveSeats, buffered: SeatBatch[], watchedSeq: number | null): LiveSeats | 'reload' {
  let state = snapshot;
  for (const batch of [...buffered].sort((a, b) => a.seq - b.seq)) {
    const next = applyBatch(state, batch);
    if (next === 'reload') return 'reload';
    state = next;
  }
  return watchedSeq !== null && behind(state, watchedSeq) ? 'reload' : state;
}

// After (re)joining the room: a list older than the journey's seq at that
// moment missed a batch that will never come.
export function behind(state: LiveSeats, watchedSeq: number): boolean {
  return state.seq < watchedSeq;
}

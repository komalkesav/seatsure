import { memo, useMemo } from 'react';
import type { Seat, SeatStatus } from '../types';

const WORD: Record<SeatStatus, string> = { free: 'free', held: 'held', confirmed: 'booked' };

// The API sorts coach names as text (S1, S10, S2). A numeric collator puts
// them the way a passenger expects: S1, S2, ..., S10.
const byName = new Intl.Collator('en', { numeric: true }).compare;

// Seats of one class, drawn coach by coach. It shows availability only: the
// API gives each booking the next free seat, so seats are not clickable.
export function SeatMap({ seats }: { seats: Seat[] }) {
  const { coaches, counts } = useMemo(() => {
    const counts: Record<SeatStatus, number> = { free: 0, held: 0, confirmed: 0 };
    const groups = new Map<string, Seat[]>();
    for (const seat of seats) {
      counts[seat.status]++;
      const group = groups.get(seat.coach);
      if (group) group.push(seat);
      else groups.set(seat.coach, [seat]);
    }
    const coaches = [...groups.entries()]
      .sort(([a], [b]) => byName(a, b))
      .map(([name, list]) => ({ name, seats: list.sort((a, b) => a.number - b.number) }));
    return { coaches, counts };
  }, [seats]);

  if (seats.length === 0) return <p>No seats in this class.</p>;
  return (
    <div className="seat-map">
      <p className="seat-counts">
        <span className="count-free">{counts.free} free</span>
        <span className="count-held">{counts.held} held</span>
        <span className="count-booked">{counts.confirmed} booked</span>
      </p>
      <div className="coaches">
        {coaches.map((coach) => (
          <Coach key={coach.name} name={coach.name} seats={coach.seats} />
        ))}
      </div>
    </div>
  );
}

// A coach redraws only when one of its seats changed. Live batches keep the
// objects of unchanged seats (liveSeats.ts), so comparing them one by one is
// enough, and far cheaper than redrawing a thousand seats on every batch.
const Coach = memo(
  function Coach({ name, seats }: { name: string; seats: Seat[] }) {
    return (
      <figure className="coach" aria-label={`Coach ${name}`}>
        <figcaption>{name}</figcaption>
        <ol className="seats">
          {seats.map((s) => {
            const label = `${s.coach} seat ${s.number}, ${WORD[s.status]}`;
            return (
              <li key={s.id} className={`seat ${s.status}`} aria-label={label} title={label}>
                {s.number}
              </li>
            );
          })}
        </ol>
      </figure>
    );
  },
  (a, b) => a.name === b.name && a.seats.length === b.seats.length && a.seats.every((s, i) => s === b.seats[i]),
);

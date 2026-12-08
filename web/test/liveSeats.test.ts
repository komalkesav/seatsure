import { describe, expect, it } from 'vitest';
import { afterLoad, applyBatch, behind, type LiveSeats, type SeatBatch } from '../src/liveSeats';
import type { Seat, SeatStatus } from '../src/types';

const seat = (number: number, status: SeatStatus = 'free'): Seat => ({ id: `s${number}`, class: 'SL', coach: 'S1', number, status });
const loaded = (seq: number, ...seats: Seat[]): LiveSeats => ({ seq, seats });
const batch = (seq: number, ...changes: [number, SeatStatus][]): SeatBatch => ({
  journeyId: 'j1',
  seq,
  seats: changes.map(([n, status]) => ({ id: `s${n}`, status })),
});

// MICRO_DESIGN section 9: the page loads the seat list, then applies batches.
describe('applying live seat batches', () => {
  it('applies the next batch to the seats it names', () => {
    const next = applyBatch(loaded(4, seat(1), seat(2), seat(3)), batch(5, [2, 'held'], [3, 'confirmed']));
    expect(next).toEqual(loaded(5, seat(1), seat(2, 'held'), seat(3, 'confirmed')));
  });

  it('keeps the objects of seats that did not change, so only their coaches redraw', () => {
    const before = loaded(0, seat(1), seat(2), seat(3, 'held'));
    const next = applyBatch(before, batch(1, [2, 'held'], [3, 'held']));
    if (next === 'reload') throw new Error('unexpected reload');
    expect(next.seats[0]).toBe(before.seats[0]);
    expect(next.seats[1]).not.toBe(before.seats[1]);
    expect(next.seats[2]).toBe(before.seats[2]); // same status as before
  });

  it('ignores a batch the seat list already includes', () => {
    const state = loaded(7, seat(1, 'held'));
    expect(applyBatch(state, batch(7, [1, 'free']))).toBe(state);
    expect(applyBatch(state, batch(3, [1, 'free']))).toBe(state);
  });

  it('asks for a reload when a batch number is skipped', () => {
    expect(applyBatch(loaded(2, seat(1)), batch(4, [1, 'held']))).toBe('reload');
  });

  it('a seat it does not know is left out (another class, or a seat added later)', () => {
    expect(applyBatch(loaded(0, seat(1)), batch(1, [9, 'held']))).toEqual(loaded(1, seat(1)));
  });
});

describe('batches that arrive while the seat list loads', () => {
  it('drops those the list includes and applies the later ones in order', () => {
    const buffered = [batch(6, [1, 'confirmed']), batch(4, [1, 'free']), batch(5, [1, 'held'])];
    expect(afterLoad(loaded(4, seat(1)), buffered, null)).toEqual(loaded(6, seat(1, 'confirmed')));
  });

  it('asks for a reload when the buffered ones leave a gap', () => {
    expect(afterLoad(loaded(4, seat(1)), [batch(6, [1, 'held'])], null)).toBe('reload');
  });

  it('asks for a reload when the journey was already past the list when the page started watching', () => {
    // Watching answered seq 5, the list says 4, and batch 5 was sent before the page joined.
    expect(afterLoad(loaded(4, seat(1)), [], 5)).toBe('reload');
    expect(afterLoad(loaded(5, seat(1)), [], 5)).toEqual(loaded(5, seat(1)));
  });
});

describe('after (re)connecting', () => {
  it('a list older than the seq that watch answered has missed a batch', () => {
    expect(behind(loaded(3, seat(1)), 4)).toBe(true);
    expect(behind(loaded(4, seat(1)), 4)).toBe(false);
    expect(behind(loaded(5, seat(1)), 4)).toBe(false);
  });
});

import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SeatMap } from '../src/components/SeatMap';
import type { Seat, SeatStatus } from '../src/types';

const seat = (coach: string, number: number, status: SeatStatus = 'free'): Seat => ({
  id: `${coach}-${number}`,
  class: 'SL',
  coach,
  number,
  status,
});

const coachNames = () => screen.getAllByRole('figure').map((f) => f.getAttribute('aria-label'));

describe('SeatMap', () => {
  afterEach(cleanup);

  it('puts coaches in number order: S2 before S10', () => {
    // The API sorts coach names as text (S1, S10, S2), see PROGRESS stage 3.
    render(<SeatMap seats={[seat('S1', 1), seat('S10', 1), seat('S2', 1)]} />);
    expect(coachNames()).toEqual(['Coach S1', 'Coach S2', 'Coach S10']);
  });

  it('puts seats in number order inside a coach', () => {
    render(<SeatMap seats={[seat('S1', 10), seat('S1', 2), seat('S1', 1)]} />);
    const coach = screen.getByRole('figure', { name: 'Coach S1' });
    expect(within(coach).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['1', '2', '10']);
  });

  it('says what state each seat is in, in words as well as colour', () => {
    render(<SeatMap seats={[seat('S1', 1, 'free'), seat('S1', 2, 'held'), seat('S1', 3, 'confirmed')]} />);
    expect(screen.getByLabelText('S1 seat 1, free')).toBeTruthy();
    expect(screen.getByLabelText('S1 seat 2, held')).toBeTruthy();
    expect(screen.getByLabelText('S1 seat 3, booked')).toBeTruthy();
  });

  it('counts free, held and booked seats', () => {
    render(
      <SeatMap
        seats={[seat('S1', 1), seat('S1', 2), seat('S2', 1, 'held'), seat('S2', 2, 'confirmed'), seat('S2', 3, 'confirmed')]}
      />,
    );
    expect(screen.getByText('2 free')).toBeTruthy();
    expect(screen.getByText('1 held')).toBeTruthy();
    expect(screen.getByText('2 booked')).toBeTruthy();
  });

  it('shows a plain message when there are no seats', () => {
    render(<SeatMap seats={[]} />);
    expect(screen.getByText('No seats in this class.')).toBeTruthy();
  });

  it("shows a seat's new state when a live batch changes it, and leaves the other coaches alone", () => {
    const before = [seat('S1', 1), seat('S1', 2), seat('S2', 1)];
    const { rerender } = render(<SeatMap seats={before} />);
    const untouched = screen.getByLabelText('S2 seat 1, free');

    // As applyBatch does: a new object for the changed seat only.
    rerender(<SeatMap seats={[before[0]!, { ...before[1]!, status: 'held' }, before[2]!]} />);

    expect(screen.getByLabelText('S1 seat 2, held')).toBeTruthy();
    expect(screen.getByText('2 free')).toBeTruthy();
    expect(screen.getByText('1 held')).toBeTruthy();
    expect(screen.getByLabelText('S2 seat 1, free')).toBe(untouched);
  });
});

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Countdown } from '../src/components/Countdown';

const shown = () => screen.getByRole('timer').textContent;

describe('Countdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows minutes and seconds left', () => {
    render(<Countdown until={Date.now() + 125_000} />);
    expect(shown()).toBe('2:05');
  });

  it('counts down once a second', () => {
    render(<Countdown until={Date.now() + 125_000} />);
    act(() => vi.advanceTimersByTime(1000));
    expect(shown()).toBe('2:04');
    act(() => vi.advanceTimersByTime(60_000));
    expect(shown()).toBe('1:04');
  });

  it('shows hours when there are any', () => {
    render(<Countdown until={Date.now() + 3_725_000} />);
    expect(shown()).toBe('1:02:05');
  });

  it('stops at 0:00 and calls onExpire exactly once', () => {
    const onExpire = vi.fn();
    render(<Countdown until={Date.now() + 2000} onExpire={onExpire} />);
    act(() => vi.advanceTimersByTime(1000));
    expect(onExpire).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1000));
    expect(shown()).toBe('0:00');
    expect(onExpire).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(5000));
    expect(shown()).toBe('0:00');
    expect(onExpire).toHaveBeenCalledTimes(1);
  });

  it('calls onExpire at once when the time has already passed', () => {
    const onExpire = vi.fn();
    render(<Countdown until={Date.now() - 5000} onExpire={onExpire} />);
    expect(shown()).toBe('0:00');
    expect(onExpire).toHaveBeenCalledTimes(1);
  });

  it('follows a new end time, as when paying extends the hold', () => {
    const onExpire = vi.fn();
    const { rerender } = render(<Countdown until={Date.now() + 60_000} onExpire={onExpire} />);
    rerender(<Countdown until={Date.now() + 300_000} onExpire={onExpire} />);
    expect(shown()).toBe('5:00');
    act(() => vi.advanceTimersByTime(61_000));
    expect(onExpire).not.toHaveBeenCalled(); // the old end time no longer counts
  });
});

import { useEffect, useRef, useState } from 'react';

interface Props {
  until: number; // ms, on this browser's clock (see localTime in api.ts)
  onExpire?: () => void;
}

const secondsLeft = (until: number, now: number) => Math.max(0, Math.ceil((until - now) / 1000));

function format(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// Time left until `until`. Worked out from the clock on every tick rather than
// by counting ticks, so a late or throttled timer (a background tab) never
// makes it drift. onExpire runs once per end time.
export function Countdown({ until, onExpire }: Props) {
  const [now, setNow] = useState(Date.now);
  const expiredFor = useRef<number | null>(null);
  const callback = useRef(onExpire);
  callback.current = onExpire;

  useEffect(() => {
    setNow(Date.now());
    if (until <= Date.now()) return;
    // Four times a second, so the shown second turns over on time.
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= until) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [until]);

  const left = secondsLeft(until, now);
  useEffect(() => {
    if (left === 0 && expiredFor.current !== until) {
      expiredFor.current = until;
      callback.current?.();
    }
  }, [left, until]);

  return <span role="timer">{format(left)}</span>;
}

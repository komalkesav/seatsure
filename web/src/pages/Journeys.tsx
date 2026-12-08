import { formatRupees, formatWhen } from '../format';
import type { Journey } from '../types';
import { useApi } from '../useApi';

export function Journeys() {
  const { data, error } = useApi<{ journeys: Journey[] }>('/journeys');

  return (
    <section>
      <h1>Trains</h1>
      {error && <p className="error" role="alert">{error}</p>}
      {!data && !error && <p>Loading…</p>}
      {data?.journeys.length === 0 && <p>No trains yet. Seed one with npm.cmd run seed.</p>}
      <ul className="cards">
        {data?.journeys.map((j) => (
          <li key={j.id}>
            <a className="card" href={`#/journeys/${j.id}`}>
              <strong>
                {j.trainNumber} {j.trainName}
              </strong>
              <span>
                {j.from} → {j.to}
              </span>
              <span>Departs {formatWhen(j.departure)}</span>
              <span>{j.classes.map((c) => `${c.name} ${formatRupees(c.pricePaise)}`).join(' · ')}</span>
              {j.rush && (
                <span className="badge">
                  Rush: waiting queue{j.opensAt ? `, opens ${formatWhen(j.opensAt)}` : ''}
                </span>
              )}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

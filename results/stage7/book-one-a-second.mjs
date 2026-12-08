// Books n seats one at a time, 1 s apart, through the local API and prints
// when each request was sent and answered (Date.now(), same PC clock as the
// browser). Usage: node results/stage7/book-one-a-second.mjs <journeyId> <n> <prefix>
const [journeyId, n, prefix] = process.argv.slice(2);
const base = 'http://127.0.0.1:4000/api';
const tokens = [];
for (let i = 0; i < Number(n); i++) {
  const reg = await fetch(`${base}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${prefix}${i}@example.test`, password: `local-helper-${i}-pw` }),
  });
  tokens.push((await reg.json()).token);
}
const rows = [];
for (const token of tokens) {
  await new Promise((r) => setTimeout(r, 1000));
  const sent = Date.now();
  const res = await fetch(`${base}/bookings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify({ journeyId, class: 'SL' }),
  });
  const body = await res.json();
  const answered = Date.now();
  const s = body.booking?.seat;
  rows.push({ status: res.status, seat: s ? `${s.coach} seat ${s.number}` : body.error, sent, answered });
}
console.log(JSON.stringify(rows));

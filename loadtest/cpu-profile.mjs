// Loaded before the API with `node --import ./loadtest/cpu-profile.mjs` in
// profiling runs only (stage 8). Records where the API's CPU time goes for
// PROFILE_SECONDS, using Node's built-in inspector, then writes:
//   PROFILE_OUT-<pid>.cpuprofile   (opens in Chrome DevTools or VS Code)
//   PROFILE_OUT-<pid>-top.json     self time by function and by package
// The run script stops the API with a kill, so `node --cpu-prof`, which writes
// only on a clean exit, would never write; this writes on a timer instead.
// The profiler itself costs CPU, so numbers from a profiling run are not used
// for anything else.
import { writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';

const out = process.env.PROFILE_OUT;
const seconds = Number(process.env.PROFILE_SECONDS);

if (out && seconds > 0) {
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.start');
  setTimeout(async () => {
    const { profile } = await session.post('Profiler.stop');
    const base = `${out}-${process.pid}`;
    writeFileSync(`${base}.cpuprofile`, JSON.stringify(profile));
    writeFileSync(`${base}-top.json`, JSON.stringify(top(profile, seconds), null, 2));
  }, seconds * 1000).unref();
}

// Where a function lives: a package under node_modules, a file of ours, or Node itself.
function area(url) {
  if (!url) return '(no file)';
  const pkg = url.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
  if (pkg) return pkg[1];
  if (url.startsWith('node:')) return 'node';
  const ours = url.match(/seatsure\/(.+)$/);
  return ours ? ours[1] : url;
}

function top(profile, seconds) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const selfUs = new Map();
  profile.samples.forEach((id, i) => selfUs.set(id, (selfUs.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));

  const fns = new Map();
  const areas = new Map();
  let total = 0;
  for (const [id, us] of selfUs) {
    const { functionName, url, lineNumber } = byId.get(id).callFrame;
    total += us;
    const fn = `${functionName || '(anonymous)'} ${area(url)}:${lineNumber + 1}`;
    fns.set(fn, (fns.get(fn) ?? 0) + us);
    const where = url ? area(url) : functionName; // (idle), (program), (garbage collector)
    areas.set(where, (areas.get(where) ?? 0) + us);
  }
  const rank = (map, n) =>
    [...map]
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([name, us]) => ({ name, ms: Math.round(us / 1000), percent: Math.round((1000 * us) / total) / 10 }));
  return { profiledSeconds: seconds, sampledMs: Math.round(total / 1000), byArea: rank(areas, 25), byFunction: rank(fns, 40) };
}

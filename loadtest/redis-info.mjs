// Redis's own counters, read before and after a run (stage 8). Memurai runs as
// a Windows service, so the run script cannot read its CPU from the process
// list (stage 5 recorded 0); INFO reports it from inside.
//
//   node loadtest/redis-info.mjs              prints JSON
//   node loadtest/redis-info.mjs --clean P    deletes the keys that start with P
import Redis from 'ioredis';

const redis = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', { lazyConnect: true });
await redis.connect();
try {
  const clean = process.argv.indexOf('--clean');
  if (clean !== -1) {
    const prefix = process.argv[clean + 1];
    if (!prefix) throw new Error('--clean needs a key prefix');
    let deleted = 0;
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 1000);
      cursor = next;
      if (keys.length > 0) deleted += await redis.unlink(...keys);
    } while (cursor !== '0');
    console.log(JSON.stringify({ prefix, deleted }));
  } else {
    const fields = {};
    for (const section of ['server', 'cpu', 'stats', 'memory']) {
      for (const line of (await redis.info(section)).split('\r\n')) {
        const [key, value] = line.split(':');
        if (value !== undefined) fields[key] = value;
      }
    }
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        server: fields.memurai_version ? `memurai ${fields.memurai_version}` : `redis ${fields.redis_version}`,
        usedCpuSys: Number(fields.used_cpu_sys),
        usedCpuUser: Number(fields.used_cpu_user),
        totalCommandsProcessed: Number(fields.total_commands_processed),
        usedMemoryMB: Math.round(Number(fields.used_memory) / 1048576),
        usedMemoryPeakMB: Math.round(Number(fields.used_memory_peak) / 1048576),
      }),
    );
  }
} finally {
  redis.disconnect();
}

import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { parseArgs } from 'node:util';
import { measureStatus } from './system-status-load.mjs';

const { values } = parseArgs({
  options: {
    clients: { type: 'string', default: '10' },
    seconds: { type: 'string', default: '20' },
    warmup: { type: 'string', default: '5' },
    runs: { type: 'string', default: '3' },
  },
});
function positiveInt(key) {
  const n = Number(values[key]);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Invalid --${key}: ${values[key]}`);
  return n;
}
const clients = positiveInt('clients');
const seconds = positiveInt('seconds');
const warmup = positiveInt('warmup');
const runs = positiveInt('runs');
const baseUrl = `http://127.0.0.1:${process.env.PORT || 3000}`;
const url = baseUrl + '/api/system/status';
const preload = new URL('./count-status-probes.mjs', import.meta.url);
const gateway = fork(
  fileURLToPath(new URL('../../apps/api-gateway/dist/main.js', import.meta.url)),
  {
    execArgv: ['--import', preload.href],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  },
);

async function waitForGateway() {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (!gateway.connected) throw new Error('Benchmark gateway exited before it became ready');
    const response = await fetch(baseUrl + '/health/ready', {
      signal: globalThis.AbortSignal.timeout(1000),
    }).catch(() => undefined);
    if (response) {
      await response.arrayBuffer();
      if (response.ok) return;
    }
    await sleep(250);
  }
  throw new Error('Benchmark gateway is not ready');
}

function snapshot() {
  const reply = once(gateway, 'message', { signal: globalThis.AbortSignal.timeout(5000) });
  gateway.send('snapshot');
  return reply.then(([counts]) => counts);
}

try {
  await waitForGateway();
  console.log(JSON.stringify({ url, clients, seconds, warmup, runs, node: process.version }));
  for (let run = 1; run <= runs; run++) {
    const warm = await measureStatus(url, clients, warmup * 1000);
    if (warm.errors) throw new Error(`Run ${run}: ${warm.errors} warm-up errors`);
    const before = await snapshot();
    const result = await measureStatus(url, clients, seconds * 1000);
    const after = await snapshot();
    const live = after.live - before.live;
    const ready = after.ready - before.ready;
    const perThousand = result.responses ? (1000 * (live + ready)) / result.responses : null;
    console.log(
      JSON.stringify({
        run,
        ...result,
        rps: (1000 * result.responses) / result.elapsedMs,
        live,
        ready,
        probesPer1000Responses: perThousand,
      }),
    );
    if (result.errors) process.exitCode = 1;
  }
} finally {
  gateway.kill();
}

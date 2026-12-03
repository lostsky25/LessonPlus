import { performance } from 'node:perf_hooks';

const serviceNames = ['subscriptions', 'schedule', 'attendance', 'transfers', 'notifications'];
const requestTimeoutMs = 10_000;

function isHealthy(status) {
  const services = status?.services;
  return (
    Array.isArray(services) &&
    services.length === serviceNames.length &&
    serviceNames.every((name) =>
      services.some((item) => item?.name === name && item.live === 'up' && item.ready === 'up'),
    )
  );
}

export async function measureStatus(url, clients, durationMs) {
  if (
    !Number.isSafeInteger(clients) ||
    clients < 1 ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    throw new RangeError('Expected positive client count and duration');
  }

  const latencies = [];
  let responses = 0;
  let errors = 0;
  const started = performance.now();
  const deadline = started + durationMs;

  async function runClient() {
    while (performance.now() < deadline) {
      const requestStart = performance.now();
      try {
        const response = await fetch(url, {
          signal: globalThis.AbortSignal.timeout(requestTimeoutMs),
          redirect: 'manual',
        });
        responses += 1;
        const body = await response.text();
        if (response.status !== 200 || !isHealthy(JSON.parse(body))) {
          errors += 1;
        }
      } catch {
        errors += 1;
      }
      latencies.push(performance.now() - requestStart);
    }
  }

  await Promise.all(Array.from({ length: clients }, runClient));
  const elapsedMs = performance.now() - started;
  latencies.sort((left, right) => left - right);
  const percentile = (fraction) => latencies[Math.ceil(fraction * latencies.length) - 1] ?? null;

  return {
    elapsedMs,
    requests: latencies.length,
    responses,
    errors,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
  };
}

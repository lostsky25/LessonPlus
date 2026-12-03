import { channel } from 'node:diagnostics_channel';

// Preloaded only in the isolated benchmark gateway. Count outbound HTTP writes.
const probes = { live: 0, ready: 0 };
channel('undici:client:sendHeaders').subscribe(({ request }) => {
  if (request.method !== 'GET') return;
  if (request.path === '/health/live') probes.live++;
  if (request.path === '/health/ready') probes.ready++;
});

process.on('message', (message) => {
  if (message === 'snapshot') process.send(probes);
});

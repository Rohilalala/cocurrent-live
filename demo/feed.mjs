import { readFile, lstat } from 'node:fs/promises';
import { createDemoClient } from '../packages/adapters/dist/index.js';
import { renderDemoStatus } from '../packages/analysis/dist/index.js';

if (process.argv.length !== 3) throw new Error('Usage: node demo/feed.mjs <config.json>');
const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
if (config.host !== '127.0.0.1' || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
  throw new Error('Demo feed requires a literal loopback endpoint.');
}
const info = await lstat(config.tokenFile);
if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) throw new Error('Token file must be owned by this user and private.');
const token = (await readFile(config.tokenFile, 'utf8')).trim();
if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid local token format.');
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());
const client = createDemoClient({ baseUrl: `http://127.0.0.1:${config.port}`,
  tokenFile: config.tokenFile, binding: config.bindings[0], timeoutMs: 3000 });
let lastText = null;
async function showCurrentStatus() {
  const outcome = await client.status();
  let text;
  if (outcome.kind !== 'status') {
    text = `VERIFICATION UNAVAILABLE\n${JSON.stringify(outcome)}`;
  } else {
    const status = outcome.status;
    // A supersededProjection can retain its original green heading. Never send
    // that saved object to a presentation function as though it were current.
    if (status.stale === true || status.state === 'capture_unavailable') {
      text = `NOT CURRENT — awaiting verification of current saved source\n${JSON.stringify({
        state: status.state, sourcePosition: status.sourcePosition,
        candidate: status.candidate, attempt: status.attempt,
      })}`;
    } else if (status.state === 'current' && status.projection) {
      text = renderDemoStatus(status.projection);
    } else {
      text = `VERIFICATION PENDING OR UNAVAILABLE\n${JSON.stringify({
        state: status.state, candidate: status.candidate, attempt: status.attempt,
        sourcePosition: status.sourcePosition,
      })}`;
    }
  }
  if (!stop.signal.aborted && text !== lastText) {
    console.log(`\n${text}`);
    lastText = text;
  }
}

try {
  const response = await fetch(`http://127.0.0.1:${config.port}/demo/events`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    redirect: 'error', signal: stop.signal,
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error(`Event feed unavailable: HTTP ${response.status}`);
  }
  console.log('Cocurrent live verification — current source identity and scoped check results');
  let buffered = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    buffered += decoder.decode(chunk, { stream: true });
    if (buffered.length > 262144) throw new Error('Event exceeds demo feed limit.');
    let boundary;
    while ((boundary = buffered.indexOf('\n\n')) !== -1) {
      const block = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (data) {
        JSON.parse(data); // Events trigger retrieval; their arrival order never establishes currency.
        await showCurrentStatus();
      }
    }
  }
  if (!stop.signal.aborted) throw new Error('Event feed disconnected; verification status is unknown until reconnected.');
} catch (error) {
  if (!stop.signal.aborted) throw error;
}

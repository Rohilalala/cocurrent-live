import { readFile, lstat } from 'node:fs/promises';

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
      if (data) console.log(JSON.stringify(JSON.parse(data))); // Escape control characters from candidate logs.
    }
  }
  if (!stop.signal.aborted) throw new Error('Event feed disconnected; verification status is unknown until reconnected.');
} catch (error) {
  if (!stop.signal.aborted) throw error;
}

// HTTP client for the companion routes (PLAN §8.3), under the device credential.
// An answer is returned as {status, body}; only a missing answer (network failure) throws.
// Without the guard a peer that resets a new connection ends the process (build contracts first).
import '../../../packages/contracts/dist/socket-guard.js';
// The same rule as the connector's: this is the part that sends source with the credential.
import { serverOrigin } from '../../../packages/contracts/dist/server-origin.js';

export class TransportUnavailable extends Error {
  constructor(cause) {
    super('the server did not answer');
    this.name = 'TransportUnavailable';
    this.code = 'UNREACHABLE';
    this.cause = cause;
  }
}

const room = (roomId) => `/rooms/${encodeURIComponent(roomId)}`;

// How long to wait for an answer. Heartbeats bring their own (companion.mjs) and the pin read has
// a fixed one, so a capture never waits long for it. The others give up early at first and each
// consecutive timeout of the same kind doubles the wait (up to the maximum), so a slow server still
// gets through. A blob upload keeps the maximum.
const FIRST_TIMEOUT_MS = { manifest: 10_000, events: 5_000, receipt: 5_000 };
const PIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;

/** @param {{origin: string, credential: string, fetchImpl?: typeof fetch}} options */
export function createTransport({ origin: named, credential, fetchImpl = fetch }) {
  const origin = serverOrigin(named);
  const timeoutMs = { ...FIRST_TIMEOUT_MS };
  // Aborted once, by a companion that is stopping: every request still waiting ends unanswered.
  const cut = new AbortController();
  async function request(method, path, body, { extra = {}, kind, withinMs } = {}) {
    const raw = Buffer.isBuffer(body);
    const late = AbortSignal.timeout(withinMs ?? timeoutMs[kind] ?? MAX_TIMEOUT_MS);
    const signal = AbortSignal.any([late, cut.signal]);
    const unavailable = (cause) => {
      if (late.aborted && kind in timeoutMs) timeoutMs[kind] = Math.min(timeoutMs[kind] * 2, MAX_TIMEOUT_MS);
      return new TransportUnavailable(cause);
    };
    let res;
    try {
      res = await fetchImpl(`${origin}/pilot/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${credential}`,
          ...(body === undefined ? {} : { 'content-type': raw ? 'application/octet-stream' : 'application/json' }),
          ...extra,
        },
        ...(body === undefined ? {} : { body: raw ? new Uint8Array(body) : JSON.stringify(body) }),
        // The body is this person's source: it goes to the address they accepted and no other.
        redirect: 'error',
        signal,
      });
    } catch (cause) {
      throw unavailable(cause);
    }
    let parsed = null;
    try {
      parsed = await res.json();
    } catch (cause) {
      if (signal.aborted) throw unavailable(cause); // the body never arrived: no answer
      parsed = null;
    }
    if (kind in timeoutMs) timeoutMs[kind] = FIRST_TIMEOUT_MS[kind];
    return { status: res.status, body: parsed };
  }
  return {
    abort: () => cut.abort(),
    putBlob: (roomId, sha256, bytes) => request('PUT', `${room(roomId)}/blobs/${sha256}`, bytes),
    // What a comparison of teammates' work needs; a server that compares nothing answers 404.
    putOriginal: (roomId, sha256, bytes) => request('PUT', `${room(roomId)}/originals/${sha256}`, bytes),
    postChanges: (roomId, body) => request('POST', `${room(roomId)}/changes`, body, { kind: 'manifest' }),
    postSnapshot: (roomId, manifest) => request('POST', `${room(roomId)}/snapshots`, manifest, { kind: 'manifest' }),
    latest: (roomId) => request('GET', `${room(roomId)}/snapshots/latest`, undefined, { withinMs: PIN_TIMEOUT_MS }),
    // The feature asks the answer to carry the captureOrder the server holds.
    heartbeat: (beat, { withinMs }) =>
      request('POST', '/participants/heartbeat', beat, { extra: { 'cocurrent-features': 'capture-order' }, withinMs }),
    events: (roomId, after, limit) => request('GET', `${room(roomId)}/events?after=${after}&limit=${limit}`, undefined, { kind: 'events' }),
    receipt: (roomId, throughSeq) => request('POST', `${room(roomId)}/receipts`, { throughSeq }, { kind: 'receipt' }),
  };
}

/**
 * What an answer is: `ok`, a `refused` of the server's own (its JSON error envelope, not a passing
 * status), or a `fault`, which includes anything a proxy, VPN or portal says in the server's place.
 */
export function verdict({ status, body }) {
  if (status === 200) return body?.ok === true ? 'ok' : 'fault';
  const passing = status >= 500 || [408, 425, 429].includes(status);
  return !passing && typeof body?.error?.code === 'string' ? 'refused' : 'fault';
}

/** The stable reason a refusal carries as its first detail, or the error code. */
export function refusalReason(answer) {
  return answer?.body?.error?.details?.[0] ?? answer?.body?.error?.code ?? `HTTP_${answer?.status}`;
}

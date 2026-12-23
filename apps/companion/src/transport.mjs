// HTTP client for the companion routes (PLAN §8.3), under the device credential.
// An answer is returned as {status, body}; only a missing answer (network failure) throws.

export class TransportUnavailable extends Error {
  constructor(cause) {
    super('the server did not answer');
    this.name = 'TransportUnavailable';
    this.code = 'UNREACHABLE';
    this.cause = cause;
  }
}

const room = (roomId) => `/rooms/${encodeURIComponent(roomId)}`;

// How long to wait for an answer. A hung request holds back everything queued behind it, so the
// small ones give up early; each consecutive timeout doubles the wait (up to the maximum), so a
// slow server still gets through. A blob upload keeps the maximum.
const FIRST_TIMEOUT_MS = { small: 5_000, manifest: 10_000 };
const MAX_TIMEOUT_MS = 30_000;

/** @param {{origin: string, credential: string, fetchImpl?: typeof fetch}} options */
export function createTransport({ origin, credential, fetchImpl = fetch }) {
  const timeoutMs = { ...FIRST_TIMEOUT_MS };
  async function request(method, path, body, { extra = {}, kind = 'small', withinMs } = {}) {
    const raw = Buffer.isBuffer(body);
    const signal = AbortSignal.timeout(withinMs ?? timeoutMs[kind] ?? MAX_TIMEOUT_MS);
    const unavailable = (cause) => {
      if (signal.aborted && kind in timeoutMs) timeoutMs[kind] = Math.min(timeoutMs[kind] * 2, MAX_TIMEOUT_MS);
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
    putBlob: (roomId, sha256, bytes) => request('PUT', `${room(roomId)}/blobs/${sha256}`, bytes, { kind: 'blob' }),
    postSnapshot: (roomId, manifest) => request('POST', `${room(roomId)}/snapshots`, manifest, { kind: 'manifest' }),
    latest: (roomId) => request('GET', `${room(roomId)}/snapshots/latest`),
    // The feature asks the answer to carry the captureOrder the server holds.
    heartbeat: (beat, { withinMs } = {}) =>
      request('POST', '/participants/heartbeat', beat, { extra: { 'cocurrent-features': 'capture-order' }, withinMs }),
    events: (roomId, after, limit) => request('GET', `${room(roomId)}/events?after=${after}&limit=${limit}`),
    receipt: (roomId, throughSeq) => request('POST', `${room(roomId)}/receipts`, { throughSeq }),
  };
}

/** The stable reason a refusal carries as its first detail, or the error code. */
export function refusalReason(answer) {
  return answer?.body?.error?.details?.[0] ?? answer?.body?.error?.code ?? `HTTP_${answer?.status}`;
}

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

/** @param {{origin: string, credential: string, fetchImpl?: typeof fetch}} options */
export function createTransport({ origin, credential, fetchImpl = fetch }) {
  async function request(method, path, body, extra = {}) {
    const raw = Buffer.isBuffer(body);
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
        signal: AbortSignal.timeout(30_000),
      });
    } catch (cause) {
      throw new TransportUnavailable(cause);
    }
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  }
  return {
    putBlob: (roomId, sha256, bytes) => request('PUT', `${room(roomId)}/blobs/${sha256}`, bytes),
    postSnapshot: (roomId, manifest) => request('POST', `${room(roomId)}/snapshots`, manifest),
    latest: (roomId) => request('GET', `${room(roomId)}/snapshots/latest`),
    // The feature asks the answer to carry the captureOrder the server holds.
    heartbeat: (beat) => request('POST', '/participants/heartbeat', beat, { 'cocurrent-features': 'capture-order' }),
    events: (roomId, after, limit) => request('GET', `${room(roomId)}/events?after=${after}&limit=${limit}`),
    receipt: (roomId, throughSeq) => request('POST', `${room(roomId)}/receipts`, { throughSeq }),
  };
}

/** The stable reason a refusal carries as its first detail, or the error code. */
export function refusalReason(answer) {
  return answer?.body?.error?.details?.[0] ?? answer?.body?.error?.code ?? `HTTP_${answer?.status}`;
}

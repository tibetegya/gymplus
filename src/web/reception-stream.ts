// Reception desk live feed over fetch-based SSE (EventSource cannot send auth headers).
//
// The server re-authorizes the tablet periodically and ends the stream with
// `event: revoked` when that fails. Usually that is just the access token
// expiring mid-stream, so `revoked` is a reconnect condition: reconnect at once
// with a fresh token from getToken() and let the reconnect's 401/403 decide
// whether the tablet is actually no longer authorised.

export type StreamStatus = 'live' | 'reconnecting';

export interface FollowStreamOptions {
  url: string;
  /** Request headers for this attempt. Called before every connect, so it can refresh the token. */
  headers: () => Promise<Record<string, string>>;
  onEvent: (event: string, data: string) => void;
  onStatus: (status: StreamStatus) => void;
  /** Runs before every connect (e.g. fetch events missed while disconnected). */
  beforeConnect?: () => Promise<void>;
  signal: AbortSignal;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Follows the stream until aborted ('aborted') or the server answers 401/403 ('unauthorized'). */
export async function followReceptionStream(o: FollowStreamOptions): Promise<'aborted' | 'unauthorized'> {
  const doFetch = o.fetch ?? ((...args) => globalThis.fetch(...args));
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  let retryMs = 1000;
  while (!o.signal.aborted) {
    try {
      await o.beforeConnect?.();
      const res = await doFetch(o.url, { headers: await o.headers(), signal: o.signal });
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel();
        return 'unauthorized';
      }
      if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
      o.onStatus('live');
      retryMs = 1000;
      const ended = await readSse(res.body, o.onEvent);
      if (o.signal.aborted) break;
      o.onStatus('reconnecting');
      if (ended === 'revoked') continue; // token likely expired: reconnect now, the 401/403 decides
    } catch {
      if (o.signal.aborted) break;
      o.onStatus('reconnecting');
    }
    await sleep(retryMs);
    retryMs = Math.min(retryMs * 2, 30_000);
  }
  return 'aborted';
}

/** Minimal Server-Sent Events reader; returns the name of the last event received. */
export async function readSse(body: ReadableStream<Uint8Array>, onEvent: (event: string, data: string) => void): Promise<string | null> {
  const reader = body.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>).getReader();
  let buffer = '';
  let last: string | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return last;
    buffer += value;
    let cut: number;
    while ((cut = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data.push(line.slice(6));
      }
      if (data.length) {
        last = event;
        onEvent(event, data.join('\n'));
      }
    }
  }
}

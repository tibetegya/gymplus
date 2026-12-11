// SERVER-ONLY. Minimal node:http adapter for the onboarding API (local runs and
// HTTP-level tests). A Next.js route handler would do the same mapping.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiRequest, ApiResponse } from './api.ts';

const DEFAULT_MAX_BODY_BYTES = 16 * 1024;

class BodyTooLargeError extends Error {}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Keep draining a modestly oversize body so the client reliably receives the 413
    // instead of a reset connection; give up on anything absurd.
    if (size > maxBytes * 4) throw new BodyTooLargeError('body_too_large');
    if (size <= maxBytes) chunks.push(chunk as Buffer);
  }
  if (size > maxBytes) throw new BodyTooLargeError('body_too_large');
  if (size === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function toNodeHandler(api: (req: ApiRequest) => Promise<ApiResponse>, options: { maxBodyBytes?: number } = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let response: ApiResponse;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
      response = await api({
        method: req.method ?? 'GET',
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers,
        body: await readBody(req, maxBodyBytes),
        remoteAddress: req.socket.remoteAddress,
      });
    } catch (error) {
      // 413 (not 400) for an oversize body, so clients can split the request instead of
      // treating it as malformed (the workout outbox halves the batch and retries).
      response = error instanceof BodyTooLargeError
        ? { status: 413, body: { error: 'payload_too_large' }, headers: { connection: 'close' } }
        : { status: 400, body: { error: 'invalid_body' } };
    }
    res.writeHead(response.status, { 'content-type': 'application/json; charset=utf-8', ...response.headers });
    res.end(response.status === 304 ? undefined : JSON.stringify(response.body));
  };
}

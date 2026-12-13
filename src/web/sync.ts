// W3 outbox wiring for the PWA (client-safe). The outbox itself
// (src/domain/workout-outbox.ts) decides what is sent; this module only decides
// WHEN: the four flush triggers the W3 contract requires (ADR 0003, OPERATIONS
// §11 item 1, M-OUTBOX-TRIGGERS) plus durable storage.
import { IdbOutboxStore } from '../domain/idb-outbox-store.ts';
import { WorkoutOutbox, type FlushReport, type SyncTransport } from '../domain/workout-outbox.ts';

export const FLUSH_INTERVAL_MS = 60_000;

export type FlushTrigger = 'start' | 'sign_in' | 'online' | 'timer' | 'manual';

export interface OutboxSync {
  /** Manual "sync now" / Retry. */
  flush(trigger?: FlushTrigger): Promise<FlushReport | null>;
  stop(): void;
}

/**
 * Starts flushing `outbox` now (app start, or right after sign-in), on every
 * `online` event and every `intervalMs`. Flushes never overlap (the outbox
 * shares one in-flight flush) and a failed flush never throws into the page:
 * entries stay pending/failed in the outbox and the next trigger retries.
 */
export function startOutboxSync(options: {
  outbox: WorkoutOutbox;
  transport: SyncTransport;
  /** `window` in the PWA. */
  events: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  initialTrigger: 'start' | 'sign_in';
  intervalMs?: number;
  /** Defaults to navigator.onLine. */
  isOnline?: () => boolean;
  onFlushed?: (report: FlushReport | null, trigger: FlushTrigger) => void;
}): OutboxSync {
  let stopped = false;
  const isOnline = options.isOnline ?? (() => globalThis.navigator?.onLine !== false);
  const flush = async (trigger: FlushTrigger = 'manual'): Promise<FlushReport | null> => {
    if (stopped) return null;
    let report: FlushReport | null = null;
    try {
      // Known offline: do not spend retry attempts (they count towards retry_exhausted).
      if (isOnline()) {
        if (trigger === 'online') {
          // Connectivity is back: entries waiting out a network backoff are due now.
          for (const e of await options.outbox.entries()) {
            if (e.state === 'pending' && e.last_error === 'network' && e.next_attempt_at !== null) await options.outbox.retry(e.event.event_id);
          }
        }
        report = await options.outbox.flush(options.transport);
      }
    } catch {
      // Storage or transport threw: nothing was lost (entries stay in IndexedDB); the next trigger retries.
    }
    options.onFlushed?.(report, trigger);
    return report;
  };
  const onOnline = () => void flush('online');
  options.events.addEventListener('online', onOnline);
  const timer = setInterval(() => void flush('timer'), options.intervalMs ?? FLUSH_INTERVAL_MS);
  void flush(options.initialTrigger);
  return {
    flush,
    stop() {
      stopped = true;
      clearInterval(timer);
      options.events.removeEventListener('online', onOnline);
    },
  };
}

/** Stable, non-secret per-user key for the IndexedDB outbox: base64url(SHA-256(sub)). */
export async function outboxUserKey(userId: string): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(`gymplus-outbox:${userId}`)));
  let bin = '';
  for (const b of digest) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Opens the signed-in user's durable outbox and asks the browser not to evict it. */
export async function openUserOutbox(userId: string, nav: { storage?: { persist?: () => Promise<boolean> } } = globalThis.navigator): Promise<{
  outbox: WorkoutOutbox;
  store: IdbOutboxStore;
  persisted: boolean;
}> {
  const store = await IdbOutboxStore.open({ userKey: await outboxUserKey(userId) });
  const persisted = await (nav?.storage?.persist?.() ?? Promise.resolve(false)).catch(() => false);
  return { outbox: new WorkoutOutbox(store), store, persisted };
}

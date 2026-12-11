// SERVER-ONLY. The receptionist tablet's view of access decisions.
//
// Two transports, one payload (ReceptionEvent, minimum display data only):
//   * Supabase Realtime: the tablet subscribes to postgres_changes INSERTs on
//     public.reception_events (it is in the supabase_realtime publication).
//     Realtime re-checks reception_events_select_staff and the column grants
//     for every row, so a tablet only ever receives its own gym's events.
//   * Self-hosted: createReceptionFeed() LISTENs on `gymplus_reception` (the
//     trigger sends ids only) and re-reads each event under the SUBSCRIBER's
//     own RLS before delivering it, after re-checking the tablet's role and
//     trusted device. serveReceptionStream() exposes it as SSE.
// listReceptionEvents() is the catch-up read used after a reconnect.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool, PoolClient } from 'pg';
import { nextActionFor, type AccessDenialReason, type ReceptionEvent } from '../../domain/access.ts';
import { withUserRead } from '../onboarding/common.ts';

interface EventRow {
  id: string;
  desk_id: string;
  decision: 'granted' | 'denied';
  reason: AccessDenialReason | null;
  member_display_name: string | null;
  entitlement_expires_on: string | null;
  occurred_at: Date;
}

const COLUMNS = `id, desk_id, decision, reason, member_display_name,
                 to_char(entitlement_expires_on, 'YYYY-MM-DD') as entitlement_expires_on, occurred_at`;

export function toReceptionEvent(r: EventRow): ReceptionEvent {
  return {
    id: r.id,
    deskRef: r.desk_id,
    decision: r.decision,
    reason: r.reason,
    nextAction: nextActionFor(r.reason),
    memberDisplayName: r.member_display_name,
    entitlementExpiresOn: r.entitlement_expires_on,
    occurredAt: r.occurred_at.toISOString(),
  };
}

/** Recent events for the staff member's gym (optionally one desk), newest first, under their own RLS. */
export async function listReceptionEvents(
  pool: Pool, userId: string, gymId: string, options: { deskId?: string | null; since?: Date | null; limit?: number } = {},
): Promise<ReceptionEvent[]> {
  return withUserRead(pool, userId, async (c) =>
    (
      await c.query<EventRow>(
        `select ${COLUMNS} from public.reception_events
          where gym_id = $1 and ($2::uuid is null or desk_id = $2) and ($3::timestamptz is null or occurred_at > $3)
          order by occurred_at desc, id limit $4`,
        [gymId, options.deskId ?? null, options.since ?? null, Math.min(Math.max(options.limit ?? 20, 1), 100)],
      )
    ).rows.map(toReceptionEvent),
  );
}

export interface FeedSubscription {
  userId: string;
  gymId: string;
  deskId: string | null;
  onEvent: (event: ReceptionEvent) => void;
  /**
   * Re-checks the tablet's authorization (staff role AND trusted device)
   * before every delivery. When it resolves false or throws, the subscription
   * is dropped and onRevoked is called; nothing is delivered.
   */
  authorize?: () => Promise<boolean>;
  onRevoked?: () => void;
}

export interface ReceptionFeed {
  /** The caller must already have authorised the tablet (staff role + trusted device). */
  subscribe(sub: FeedSubscription): () => void;
  close(): Promise<void>;
}

/** Holds one pooled connection for LISTEN for the feed's lifetime. */
export async function createReceptionFeed(pool: Pool, onError: (error: unknown) => void = () => undefined): Promise<ReceptionFeed> {
  const subs = new Set<FeedSubscription>();
  const listener: PoolClient = await pool.connect();
  listener.on('notification', (msg) => {
    if (msg.channel !== 'gymplus_reception' || !msg.payload) return;
    let note: { id: string; gym_id: string; desk_id: string };
    try {
      note = JSON.parse(msg.payload);
    } catch {
      return;
    }
    for (const sub of subs) {
      if (sub.gymId !== note.gym_id || (sub.deskId && sub.deskId !== note.desk_id)) continue;
      // Re-check the tablet (role + device), then re-read as the subscriber:
      // RLS decides what is delivered, not the notification.
      const deliver = async () => {
        if (sub.authorize && !(await sub.authorize().catch(() => false))) {
          if (subs.delete(sub)) sub.onRevoked?.();
          return;
        }
        const row = await withUserRead(pool, sub.userId, async (c) =>
          (await c.query<EventRow>(`select ${COLUMNS} from public.reception_events where id = $1`, [note.id])).rows[0]);
        if (row && subs.has(sub)) sub.onEvent(toReceptionEvent(row));
      };
      deliver().catch(onError);
    }
  });
  await listener.query('listen gymplus_reception');
  return {
    subscribe(sub) {
      subs.add(sub);
      return () => subs.delete(sub);
    },
    async close() {
      subs.clear();
      try {
        await listener.query('unlisten gymplus_reception');
      } finally {
        listener.release();
      }
    },
  };
}

export interface StreamOptions {
  /** Periodic re-authorization of an idle stream (default 30 s). */
  reauthorizeMs?: number;
  /** Hard cap on one stream's lifetime; the tablet reconnects (default 1 h). */
  maxLifetimeMs?: number;
}

/**
 * Streams a subscription as Server-Sent Events on a node:http response.
 * `authorize` must perform the same checks as the tablet routes (staff role
 * and trusted device) and throw on denial; its result scopes the
 * subscription. It is re-run before every event, every `reauthorizeMs`, and
 * the stream ends after `maxLifetimeMs`: a device revoked or a role removed
 * mid-stream stops delivery (`event: revoked`) instead of lasting until the
 * tablet disconnects.
 */
export function serveReceptionStream(
  feed: ReceptionFeed,
  authorize: (req: IncomingMessage) => Promise<{ userId: string; gymId: string; deskId: string | null }>,
  options: StreamOptions = {},
) {
  const reauthorizeMs = options.reauthorizeMs ?? 30_000;
  const maxLifetimeMs = options.maxLifetimeMs ?? 3_600_000;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let scope: { userId: string; gymId: string; deskId: string | null };
    try {
      scope = await authorize(req);
    } catch (error) {
      const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 403;
      const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'forbidden';
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: code }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': connected\n\n');
    let open = true;
    const stillAuthorized = async (): Promise<boolean> => {
      try {
        const now = await authorize(req);
        return now.userId === scope.userId && now.gymId === scope.gymId;
      } catch {
        return false;
      }
    };
    const finish = (reason: 'revoked' | 'expired') => {
      if (!open) return;
      open = false;
      clearInterval(keepAlive);
      clearInterval(recheck);
      clearTimeout(lifetime);
      unsubscribe();
      res.write(`event: ${reason}\ndata: ${JSON.stringify({ reason: reason === 'revoked' ? 'tablet_not_authorized' : 'reconnect' })}\n\n`);
      res.end();
    };
    const unsubscribe = feed.subscribe({
      ...scope,
      authorize: stillAuthorized,
      onRevoked: () => finish('revoked'),
      onEvent: (event) => {
        if (open) res.write(`event: access\ndata: ${JSON.stringify(event)}\n\n`);
      },
    });
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 25_000);
    const recheck = setInterval(() => {
      void stillAuthorized().then((ok) => {
        if (!ok) finish('revoked');
      });
    }, reauthorizeMs);
    const lifetime = setTimeout(() => finish('expired'), maxLifetimeMs);
    req.on('close', () => {
      open = false;
      clearInterval(keepAlive);
      clearInterval(recheck);
      clearTimeout(lifetime);
      unsubscribe();
    });
  };
}

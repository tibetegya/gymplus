// SERVER-ONLY. The receptionist tablet's view of access decisions.
//
// Two transports, one payload (ReceptionEvent, minimum display data only):
//   * Supabase Realtime: the tablet subscribes to postgres_changes INSERTs on
//     public.reception_events (it is in the supabase_realtime publication).
//     Realtime re-checks reception_events_select_staff and the column grants
//     for every row, so a tablet only ever receives its own gym's events.
//   * Self-hosted: createReceptionFeed() LISTENs on `gymplus_reception` (the
//     trigger sends ids only) and re-reads each event under the SUBSCRIBER's
//     own RLS before delivering it. serveReceptionStream() exposes it as SSE.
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
      // Re-read as the subscriber: RLS decides, not the notification.
      withUserRead(pool, sub.userId, async (c) => (await c.query<EventRow>(`select ${COLUMNS} from public.reception_events where id = $1`, [note.id])).rows[0])
        .then((row) => {
          if (row && subs.has(sub)) sub.onEvent(toReceptionEvent(row));
        })
        .catch(onError);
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

/**
 * Streams a subscription as Server-Sent Events on a node:http response.
 * `authorize` must perform the same checks as the tablet routes and throw on
 * denial; its result scopes the subscription.
 */
export function serveReceptionStream(
  feed: ReceptionFeed,
  authorize: (req: IncomingMessage) => Promise<{ userId: string; gymId: string; deskId: string | null }>,
) {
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
    const unsubscribe = feed.subscribe({
      ...scope,
      onEvent: (event) => res.write(`event: access\ndata: ${JSON.stringify(event)}\n\n`),
    });
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  };
}

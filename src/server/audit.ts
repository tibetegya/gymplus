import type { ClientBase } from 'pg';
import { redactSecrets, redactText } from '../domain/redaction.ts';
import type { AuditResult } from '../domain/states.ts';

export interface AuditEventInput {
  gymId: string | null;
  action: string;
  result: AuditResult;
  actorUserId?: string | null;
  reason?: string | null;
  targetTable?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Records an audit event through the service-role-only RPC. Use it for
 * decisions that do not write a row (denials, errors); row changes are
 * audited by database triggers. Metadata is redacted here and again in SQL.
 * `client` must already be running as service_role (see withCaller).
 */
export async function recordAuditEvent(
  client: ClientBase,
  event: AuditEventInput,
  knownSecrets: readonly string[] = [],
): Promise<string> {
  const metadata = redactSecrets(event.metadata ?? {}, knownSecrets);
  const reason = event.reason == null ? null : redactSecrets(redactText(event.reason), knownSecrets);
  const { rows } = await client.query<{ id: string }>(
    `select public.record_audit_event($1, $2, $3::public.audit_result, $4, $5, $6, $7::jsonb, $8) as id`,
    [
      event.gymId,
      event.action,
      event.result,
      reason,
      event.targetTable ?? null,
      event.targetId ?? null,
      JSON.stringify(metadata),
      event.actorUserId ?? null,
    ],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error('record_audit_event returned no id');
  return id;
}

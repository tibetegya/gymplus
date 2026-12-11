// SERVER-ONLY helpers shared by the W2 onboarding services.
import { createHash } from 'node:crypto';
import type { ClientBase, Pool } from 'pg';
import { recordAuditEvent, type AuditEventInput } from '../audit.ts';
import { withCaller } from '../db-context.ts';

/** A failure that maps to a stable, client-safe error code. Never carries secrets or ids. */
export class OnboardingError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(status: number, code: string, details: Record<string, unknown> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

/** Runs `fn` as service_role (server-authoritative writes) and commits. */
export async function withService<T>(pool: Pool, fn: (c: ClientBase) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await withCaller(client, { kind: 'service' }, fn);
  } finally {
    client.release();
  }
}

/** Runs `fn` under the user's own RLS identity (read paths); always rolled back. */
export async function withUserRead<T>(pool: Pool, userId: string, fn: (c: ClientBase) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    return await withCaller(client, { kind: 'user', userId }, fn, { rollback: true });
  } finally {
    client.release();
  }
}

/** Records an audit event in its own committed transaction (survives a rolled-back request). */
export async function audit(pool: Pool, event: AuditEventInput, knownSecrets: readonly string[] = []): Promise<void> {
  await withService(pool, (c) => recordAuditEvent(c, event, knownSecrets));
}

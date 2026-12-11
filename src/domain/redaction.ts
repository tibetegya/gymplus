// Secret redaction applied to anything that leaves the request boundary
// (audit metadata, logs, error payloads). The database applies the same rules
// again in private.redact_jsonb() as defense in depth.

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY =
  /(pass(word)?|secret|token|api[_-]?key|service[_-]?role|authorization|cookie|otp|pin|signature|hmac|private[_-]?key|credential|session)/i;
const JWT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const AUTH_SCHEME = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

export function redactText(text: string): string {
  return text.replace(JWT, REDACTED).replace(AUTH_SCHEME, `$1 ${REDACTED}`);
}

export function redactSecrets<T>(value: T, knownSecrets: readonly string[] = []): T {
  const secrets = knownSecrets.filter((s) => s.length >= 8);
  const walk = (input: unknown): unknown => {
    if (typeof input === 'string') {
      let out = redactText(input);
      for (const secret of secrets) out = out.split(secret).join(REDACTED);
      return out;
    }
    if (Array.isArray(input)) return input.map(walk);
    if (input !== null && typeof input === 'object') {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>).map(([key, v]) => [key, isSensitiveKey(key) ? REDACTED : walk(v)]),
      );
    }
    return input;
  };
  return walk(value) as T;
}

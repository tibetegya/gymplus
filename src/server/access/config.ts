// SERVER-ONLY. W4 configuration. The live-pass key never leaves the server; it
// only makes the displayed pass code unpredictable. It is NOT an access
// credential (check-in never accepts a pass code), so rotating it is harmless.
import { SecretValue, ServerOnlyError, assertServerRuntime } from '../env.ts';

export function loadPassKey(source: Record<string, string | undefined> = process.env): SecretValue {
  assertServerRuntime();
  const key = source.GYMPLUS_PASS_KEY;
  if (!key || key.length < 32) throw new ServerOnlyError('GYMPLUS_PASS_KEY must be set (>= 32 random characters)');
  return new SecretValue(key);
}

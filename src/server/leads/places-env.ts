// SERVER-ONLY. Places API credential for the P1 lead pipeline.
// Separate from src/server/env.ts so W1 startup never requires it: the member
// pilot runs without any Places configuration.
import { assertServerRuntime, SecretValue, ServerOnlyError } from '../env.ts';

export function loadPlacesApiKey(source: Record<string, string | undefined> = process.env): SecretValue {
  assertServerRuntime();
  for (const name of Object.keys(source)) {
    if (/^NEXT_PUBLIC_.*PLACES/i.test(name)) {
      throw new ServerOnlyError(`Refusing to start: ${name} would expose the Places API key to the client bundle`);
    }
  }
  const key = source.GOOGLE_PLACES_API_KEY;
  if (!key) throw new ServerOnlyError('GOOGLE_PLACES_API_KEY is not set (only needed for the P1 lead pipeline)');
  return new SecretValue(key);
}

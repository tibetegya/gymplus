import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REDACTED, redactSecrets, redactText } from '../../src/domain/redaction.ts';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnLWZha2U';

test('redacts sensitive keys at any depth and keeps safe values', () => {
  const out = redactSecrets({
    password: 'p', nested: { apiKey: 'k', list: [{ session_id: 's' }, 'ok'] }, Authorization: 'x', safe: 1, gym_id: 'g',
  });
  assert.deepEqual(out, { password: REDACTED, nested: { apiKey: REDACTED, list: [{ session_id: REDACTED }, 'ok'] }, Authorization: REDACTED, safe: 1, gym_id: 'g' });
});

test('redacts JWTs and bearer/basic credentials inside free text', () => {
  assert.equal(redactText(`token ${JWT} end`), `token ${REDACTED} end`);
  assert.equal(redactText('Authorization: Bearer abc.def'), `Authorization: Bearer ${REDACTED}`);
  assert.equal(redactText('basic dXNlcjpwYXNz'), `basic ${REDACTED}`);
});

test('redacts explicitly known secret values wherever they appear', () => {
  const key = 'fixture-service-role-value-123';
  const out = redactSecrets({ msg: `upstream said ${key}!`, arr: [key] }, [key]);
  assert.ok(!JSON.stringify(out).includes(key));
});

test('does not mutate the input', () => {
  const input = { password: 'p' };
  redactSecrets(input);
  assert.equal(input.password, 'p');
});

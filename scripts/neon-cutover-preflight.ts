// Read-only cutover preflight (docs/runbooks/NEON_CUTOVER_PREP.md, gate G1).
//
//   npm run neon:cutover-preflight   # with the production inputs injected from the secret store
//
// Checks the environment only: no network, no database, no writes. Prints one
// line per check with the variable NAME and verdict, never a value. Exit 1 when
// anything is missing, a placeholder, mis-shaped, or a SUPABASE_* name remains.
// Exit 0 is gate G1 evidence only; it is not a go-live approval.
import { cutoverPreflight, preflightPassed } from './lib/cutover-preflight.ts';

const checks = cutoverPreflight(process.env);
for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`);
const passed = preflightPassed(checks);
console.log(passed
  ? 'preflight: inputs ready for G1. NOT a go-live approval: the release gate stays BLOCKED until every gate and M-* row is signed.'
  : 'preflight: BLOCKED (fix every FAIL above; nothing was changed)');
process.exitCode = passed ? 0 : 1;

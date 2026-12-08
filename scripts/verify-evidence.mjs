import { readFileSync } from 'node:fs';
import { verifyEvidence } from '../src/store.mjs';
try {
  const bundle = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (!Array.isArray(bundle.audit) || !bundle.audit.length) throw new Error('No audit records in this bundle.');
  const valid = verifyEvidence(bundle);
  console.log(valid ? `Chain valid: ${bundle.audit.length} records. Compare the final hash with your trusted copy.` : 'INVALID: audit chain was modified.');
  process.exitCode = valid ? 0 : 1;
} catch (error) { console.error(error.message); process.exitCode = 1; }

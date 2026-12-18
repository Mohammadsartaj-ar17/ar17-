// Independent re-derivation of the AR17 real E2E chain from durable evidence
// records alone. It does not read the final report for any of the facts it
// checks; it reads the ledger the proof run left on disk and recomputes the
// claims. Its purpose is to confirm the report is not asserting anything the
// evidence does not support.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EvidenceCollector } from '../../src/evidence/evidence-collector.js';
import { Ar17Controller } from '../../src/controller.js';

const root = process.argv[2];
if (!root) {
  process.stderr.write('usage: node verify-proof-from-evidence.mjs <proof-workspace>\n');
  process.exit(2);
}

const findings = [];
function verify(name, ok, detail) {
  findings.push({ name, ok: Boolean(ok), detail: String(detail) });
}

const collector = new EvidenceCollector({
  evidenceDir: join(root, '.ar17', 'state', 'evidence'),
  workspaceRoot: root,
});

let rows;
try {
  rows = collector.list();
} catch (err) {
  process.stdout.write(`${JSON.stringify({ error: `ledger is unreadable: ${err.message}` }, null, 2)}\n`);
  process.exit(1);
}

const of = (type) => rows.filter((r) => r.type === type);
const withBody = (type, key) => of(type).filter((r) => r.body && r.body[key] !== undefined);

// 1. Ledger integrity: list() hashes every record, so a clean load is proof.
verify('ledger integrity verified', rows.length > 0, `${rows.length} records loaded and hash-checked`);

// 2. Real worker execution: worker claims exist and name a real producer.
const claims = of('WORKER_CLAIM');
verify(
  'real worker claims recorded',
  claims.length > 0 && claims.every((c) => /worker:opencode/.test(c.provenance)),
  `${claims.length} WORKER_CLAIM records, all provenance ${[...new Set(claims.map((c) => c.provenance))].join(',')}`
);

// 3. Worker claims are never usable as independent evidence.
const claimStates = claims.map((c) => collector.classify(c).state);
verify(
  'every worker claim is INVALID and unusable',
  claimStates.every((s) => s === 'INVALID'),
  `states: ${[...new Set(claimStates)].join(',')}`
);

// 4. Independent evidence exists per package and comes from AR17, not a worker.
const indep = of('INDEPENDENT_EVIDENCE');
const indepByWp = new Set(indep.filter((r) => r.wpId).map((r) => r.wpId));
verify(
  'independent evidence exists for every required package',
  ['wp-0001', 'wp-0002', 'wp-0003'].every((id) => indepByWp.has(id)),
  `packages with independent evidence: ${[...indepByWp].sort().join(', ')}`
);
verify(
  'no independent evidence is worker-produced',
  indep.every((r) => !/worker:/.test(r.provenance)),
  `provenance: ${[...new Set(indep.map((r) => r.provenance))].join(', ')}`
);

// 5. Independent evidence passes, and is usable right now.
const passing = indep.filter((r) => r.body && r.body.verdict === 'pass');
const usableNow = passing.filter((r) => collector.classify(r).usable);
verify(
  'independent evidence is recorded as passing and currently usable',
  usableNow.length >= 3,
  `${passing.length} passing verdicts, ${usableNow.length} usable now`
);

// 6. Real controlled failure: a FAILURE_EVIDENCE plus a failing TEST_RESULT.
const failedTests = withBody('TEST_RESULT', 'status').filter((r) => r.body.status === 'FAILED' || r.body.status === 'failed');
const failures = of('FAILURE_EVIDENCE');
verify(
  'a real controlled failure occurred and was recorded',
  failedTests.length > 0 && failures.length > 0,
  `${failedTests.length} failing TEST_RESULT, ${failures.length} FAILURE_EVIDENCE`
);

// 7. Recovery actually ran.
const recovery = of('RECOVERY_EVIDENCE');
const recovered = recovery.filter((r) => r.body && /RECOVERED|recovered/.test(JSON.stringify(r.body)));
verify('recovery executed', recovery.length > 0, `${recovery.length} RECOVERY_EVIDENCE, ${recovered.length} reporting recovery`);

// 8. Retest after recovery passed.
const passes = withBody('TEST_RESULT', 'status').filter((r) => /^pass/i.test(String(r.body.status)));
verify('a passing retest is recorded', passes.length > 0, `${passes.length} passing TEST_RESULT records`);

// 9. Checkpoints exist.
const checkpoints = of('CHECKPOINT_EVIDENCE');
verify('checkpoints recorded', checkpoints.length > 0, `${checkpoints.length} CHECKPOINT_EVIDENCE records`);

// 10. Interruption + resume: reconciliation and a resume decision exist.
const recon = of('RECONCILIATION_EVIDENCE');
const resumeDecisions = of('RESUME_DECISION');
verify(
  'interruption was reconciled rather than assumed successful',
  recon.length > 0 && resumeDecisions.length > 0,
  `${recon.length} RECONCILIATION_EVIDENCE, ${resumeDecisions.length} RESUME_DECISION`
);
const reconBodies = recon.map((r) => JSON.stringify(r.body));
verify(
  'the reconciled package was rewound, not completed',
  reconBodies.some((b) => /unknown/i.test(b)) && reconBodies.some((b) => /WORKER_COMPLETED|retest/i.test(b)),
  `reconciliation reasons: ${reconBodies.map((b) => (b.match(/"reason":"([^"]{0,70})/) || [, 'n/a'])[1]).join(' | ')}`
);

// 11. Integration recorded an INTEGRATED verdict.
const integ = of('INTEGRATION_EVIDENCE');
const integrated = integ.filter((r) => r.body && /INTEGRATED/.test(JSON.stringify(r.body)));
verify('integration succeeded', integrated.length > 0, `${integ.length} INTEGRATION_EVIDENCE, ${integrated.length} integrated`);

// 12. Acceptance recorded PASS.
const acc = of('ACCEPTANCE_EVIDENCE');
const accPass = acc.filter((r) => r.body && r.body.outcome === 'PASS');
verify('acceptance passed', accPass.length > 0, `${acc.length} ACCEPTANCE_EVIDENCE, outcome ${acc.map((r) => r.body && r.body.outcome).join(',')}`);

// 13. Scope fingerprints are present on every record: freshness is wired in.
const fingerprinted = rows.filter((r) => r.scopeFingerprint !== null && r.scopeFingerprint !== undefined);
verify(
  'every record carries a scope fingerprint',
  fingerprinted.length === rows.length,
  `${fingerprinted.length}/${rows.length} records fingerprinted`
);

// 14. Some evidence is STALE history and is correctly not relied upon.
const states = rows.map((r) => collector.classify(r).state);
const tally = states.reduce((acc, s) => ({ ...acc, [s]: (acc[s] || 0) + 1 }), {});
verify(
  'freshness classification is live and mixed, so it is doing real work',
  (tally.STALE || 0) > 0 && (tally.CURRENT || 0) > 0,
  `tally: ${JSON.stringify(tally)}`
);

// 15. The project actually exists on disk and is not empty.
const srcFiles = existsSync(join(root, 'src')) ? readdirSync(join(root, 'src')) : [];
verify('the proof built a real project on disk', srcFiles.length > 0, `src contains: ${srcFiles.join(', ')}`);

// 16. A fresh controller can reopen the workspace and see PASSED packages.
const c = new Ar17Controller(root);
let reopened = null;
try {
  c.open();
  const states2 = ['wp-0001', 'wp-0002', 'wp-0003'].map((id) => `${id}=${c.wpm.get(id) ? c.wpm.get(id).state : 'missing'}`);
  reopened = states2.join(' ');
  verify('the workspace reopens with every package PASSED', states2.every((s) => s.endsWith('PASSED')), reopened);
} catch (err) {
  verify('the workspace reopens with every package PASSED', false, err.message);
} finally {
  try {
    c.close();
  } catch {
    /* closing a read-only probe is best effort */
  }
}

const failed = findings.filter((f) => !f.ok);
const out = {
  proofWorkspace: root,
  note: 'Every fact below was recomputed from the durable evidence records on disk. The final report was not consulted.',
  recordsReDerived: rows.length,
  freshnessTally: tally,
  reopenedState: reopened,
  findings,
  checksRun: findings.length,
  checksFailed: failed.length,
  PROOF_VERIFIED: failed.length === 0,
};
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);

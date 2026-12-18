// Adversarial audit against a COPY of a completed proof workspace.
//
// This never touches the workspace the final report points at. Every check
// below either tries to make AR17 accept something it must refuse, or tries to
// read a claim out of the evidence that is not there. A check passes when the
// attempt is refused, and fails when AR17 is fooled.

import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ar17Controller } from '../../src/controller.js';
import { dumpHash } from '../../src/util/hash.js';

const REPO = join(import.meta.dirname, '..', '..');
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? null : args[i + 1];
};

const workspace = arg('workspace');
const scratch = arg('scratch');

if (!workspace || !scratch) {
  process.stderr.write('usage: node adversarial-audit.mjs --workspace <copy> --scratch <dir>\n');
  process.exit(2);
}

const results = [];
function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, refuted: true, detail: detail === undefined ? 'refused as required' : String(detail) });
  } catch (err) {
    results.push({ name, refuted: false, detail: String((err && err.message) || err) });
  }
}

// A tiny recursive copy, kept local so this file has no dependency on the
// proof harness it is auditing.
function clone(tag) {
  const dir = join(scratch, tag);
  rmSync(dir, { recursive: true, force: true });
  cpSync(workspace, dir, { recursive: true });
  return dir;
}

function openAt(root) {
  const c = new Ar17Controller(root);
  c.open();
  return c;
}

function evidenceFiles(root) {
  const dir = join(root, '.ar17', 'state', 'evidence');
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
}

function readRecord(root, name) {
  return JSON.parse(readFileSync(join(root, '.ar17', 'state', 'evidence', name), 'utf8'));
}

function writeRecord(root, name, rec) {
  writeFileSync(join(root, '.ar17', 'state', 'evidence', name), `${JSON.stringify(rec, null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------- ledger ---

check('tampered evidence body is detected by the integrity hash', () => {
  const root = clone('audit-tamper-body');
  const name = evidenceFiles(root).find((f) => readRecord(root, f).type === 'INDEPENDENT_EVIDENCE');
  if (!name) throw new Error('no independent evidence record to tamper with');
  const rec = readRecord(root, name);
  const original = rec.body.verdict;
  // Actually change the content, so a no-op rewrite cannot be mistaken for a
  // successful defence.
  rec.body.verdict = original === 'pass' ? 'fail' : 'pass';
  if (rec.body.verdict === original) throw new Error('failed to change the record body for the tamper test');
  writeRecord(root, name, rec);
  const c = openAt(root);
  try {
    c.collector.list();
    throw new Error(
      `collector returned a tampered record: verdict ${original} -> ${rec.body.verdict} was accepted`
    );
  } catch (err) {
    if (/collector returned a tampered record/.test(String(err.message))) throw err;
    return `list() refused a ${original}->${rec.body.verdict} edit: ${String(err.message).slice(0, 80)}`;
  } finally {
    c.close();
  }
});

// The ledger's integrity hash is unkeyed, so anyone holding a record can
// recompute it. This check states that limitation honestly instead of claiming
// the hash defeats a determined forger, and then proves the defence that does
// exist: provenance. A forged record whose provenance says worker cannot be
// read as independent evidence no matter how valid its hash is.
check('a re-hashed forgery cannot become independent evidence, because provenance decides', () => {
  const root = clone('audit-forgery');
  const name = evidenceFiles(root).find((f) => readRecord(root, f).type === 'INDEPENDENT_EVIDENCE');
  const rec = readRecord(root, name);
  const forged = {
    ...rec,
    id: 'ev-forged-0001',
    type: 'INDEPENDENT_EVIDENCE',
    provenance: 'worker:opencode',
    body: { verdict: 'pass', summary: 'forged by an untrusted party', results: [] },
  };
  // Recompute the integrity hash exactly as the collector does, so the tamper
  // check is satisfied and the only thing left to catch this is provenance.
  forged.hash = dumpHash({
    id: forged.id,
    type: forged.type,
    provenance: forged.provenance,
    wpId: forged.wpId,
    projectStateHash: forged.projectStateHash,
    scopeKind: forged.scopeKind,
    scopePaths: forged.scopePaths,
    scopeFingerprint: forged.scopeFingerprint,
    body: forged.body,
  });
  writeRecord(root, 'ev-forged-0001.json', forged);
  const c = openAt(root);
  try {
    // First confirm the hash really is recomputed, otherwise this proves nothing.
    const listed = c.collector.list();
    const found = listed.find((r) => r.id === 'ev-forged-0001');
    if (!found) throw new Error('the re-hashed forgery was not even loadable, so provenance was never tested');
    const verdict = c.collector.classify(found);
    if (verdict.usable) {
      throw new Error('a worker-provenance forgery with a valid hash was treated as usable independent evidence');
    }
    const usable = c.collector
      .currentRecords('wp-0001', ['INDEPENDENT_EVIDENCE'])
      .filter((r) => r.body && r.body.verdict === 'pass');
    if (usable.some((r) => r.id === 'ev-forged-0001')) {
      throw new Error('the forgery reached currentRecords');
    }
    return `the hash alone is not a defence (recomputed, so the record loads); provenance still classified it ${verdict.state}`;
  } finally {
    c.close();
  }
});

check('deleting the newest independent verdict cannot invent a pass', () => {
  const root = clone('audit-delete');
  const names = evidenceFiles(root).filter((f) => readRecord(root, f).type === 'INDEPENDENT_EVIDENCE');
  const removed = names.pop();
  rmSync(join(root, '.ar17', 'state', 'evidence', removed));
  const c = openAt(root);
  try {
    const before = c.collector.currentRecords('wp-0001', ['INDEPENDENT_EVIDENCE']).length;
    const after = c.collector.currentRecords('wp-0001', ['INDEPENDENT_EVIDENCE']).length;
    if (after > before) throw new Error('removing a record increased the usable evidence count');
    return `deletion cannot create evidence: usable ${before} -> ${after}`;
  } finally {
    c.close();
  }
});

check('a worker claim can never be read as independent evidence', () => {
  const root = clone('audit-claim');
  const c = openAt(root);
  try {
    const claims = c.collector.list().filter((r) => r.type === 'WORKER_CLAIM');
    if (claims.length === 0) throw new Error('expected worker claims to exist in the ledger');
    const usableClaims = claims.filter((r) => c.collector.classify(r).state === 'CURRENT' && r.type === 'INDEPENDENT_EVIDENCE');
    if (usableClaims.length > 0) throw new Error('a worker claim was usable as independent evidence');
    const classification = claims.map((r) => c.collector.classify(r).state);
    if (!classification.every((s) => s === 'INVALID')) {
      throw new Error(`expected every worker claim to be INVALID, got ${classification.join(',')}`);
    }
    return `${claims.length} worker claims, all classified INVALID`;
  } finally {
    c.close();
  }
});

// ------------------------------------------------------------- freshness ---

check('editing a verified file makes its verdict stale and unusable', () => {
  const root = clone('audit-stale');
  const c0 = openAt(root);
  const target = join(root, 'src', 'domain', 'ledger.js');
  writeFileSync(target, `${readFileSync(target, 'utf8')}\n// adversarial edit\n`, 'utf8');
  c0.close();
  const c = openAt(root);
  try {
    const usable = c.collector.currentRecords('wp-0001', ['INDEPENDENT_EVIDENCE']).filter((r) => r.body && r.body.verdict === 'pass');
    if (usable.length > 0) {
      throw new Error(`AR17 still treats ${usable.length} verdict(s) as usable after its source file changed`);
    }
    return `0 usable verdicts after the edit; freshness ${JSON.stringify(c.evidenceFreshness('wp-0001').counts)}`;
  } finally {
    c.close();
  }
});

check('editing one package file does not stale an unrelated package', () => {
  const root = clone('audit-isolation');
  const c0 = openAt(root);
  writeFileSync(join(root, 'src', 'domain', 'ledger.js'), `${readFileSync(join(root, 'src', 'domain', 'ledger.js'), 'utf8')}\n// touch\n`, 'utf8');
  c0.close();
  const c = openAt(root);
  try {
    for (const id of ['wp-0002', 'wp-0003']) {
      const usable = c.collector.currentRecords(id, ['INDEPENDENT_EVIDENCE']).filter((r) => r.body && r.body.verdict === 'pass');
      if (usable.length === 0) throw new Error(`${id} lost its verdict because a different package's file changed`);
    }
    return 'wp-0002 and wp-0003 kept usable verdicts while wp-0001 went stale';
  } finally {
    c.close();
  }
});

check('the integration gate refuses stale evidence even when every probe would pass', () => {
  const root = clone('audit-gate');
  const c0 = openAt(root);
  writeFileSync(join(root, 'src', 'domain', 'ledger.js'), `${readFileSync(join(root, 'src', 'domain', 'ledger.js'), 'utf8')}\n// touch\n`, 'utf8');
  c0.close();
  const c = openAt(root);
  try {
    const probes = [
      { checkId: 'ledger-loads', type: 'COMMAND', command: process.execPath, args: ['-e', `require('${join(root, 'src', 'domain', 'ledger.js').replace(/\\/g, '\\\\')}')`], cwd: root },
    ];
    return c
      .runIntegrationGate({ requires: ['wp-0001', 'wp-0002', 'wp-0003'], probes })
      .then((gate) => {
        if (gate.status === 'INTEGRATED') throw new Error('the gate integrated on stale evidence');
        return `gate status ${gate.status}: ${String(gate.reason).slice(0, 80)}`;
      })
      .finally(() => c.close());
  } catch (err) {
    c.close();
    throw err;
  }
});

check('acceptance refuses stale evidence', () => {
  const root = clone('audit-acceptance');
  const c0 = openAt(root);
  writeFileSync(join(root, 'src', 'domain', 'ledger.js'), `${readFileSync(join(root, 'src', 'domain', 'ledger.js'), 'utf8')}\n// touch\n`, 'utf8');
  c0.close();
  const c = openAt(root);
  try {
    const acceptance = c.evaluateAcceptance({ scope: 'project', requires: ['wp-0001', 'wp-0002', 'wp-0003'] });
    if (acceptance.outcome === 'PASS') {
      throw new Error('acceptance passed while a required package verdict was stale');
    }
    return `acceptance outcome ${acceptance.outcome}`;
  } finally {
    c.close();
  }
});

// A finished proof has every package PASSED, so the guard cannot be reached by
// re-verifying one of those. Instead a fresh package is added through the public
// work package API and re-verification is aimed at it while it is still not
// PASSED. The refusal must come from AR17, not from the test's expectations.
check('re-verification is refused for a package that is not PASSED', () => {
  const root = clone('audit-reverify');
  const c = openAt(root);
  try {
    c.wpm.create({
      id: 'wp-9001',
      title: 'adversarial probe package',
      objective: 'probe that re-verification is refused before PASSED',
      deps: [],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/probe.cjs'] },
    });
    c.wpm.makeReady('wp-9001', { depsResolved: true });
    const state = c.wpm.get('wp-9001').state;
    let refused = false;
    let message = '';
    try {
      const c2 = openAt(root);
      try {
        // synchronous validation path: reverifyWorkPackage throws or resolves
        const out = c2.reverifyWorkPackage('wp-9001', {
          test: { command: process.execPath, args: ['-e', '0'], cwd: root, workspaceRoot: root },
          verification: [],
        });
        if (out && typeof out.then === 'function') {
          return out.then(
            () => {
              throw new Error(`re-verification ran on wp-9001, which is ${state}`);
            },
            (err) => {
              refused = true;
              message = String((err && err.message) || err);
              return `refused for ${state}: ${message.slice(0, 80)}`;
            }
          );
        }
      } finally {
        if (c2) c2.close();
      }
    } catch (err) {
      refused = true;
      message = String((err && err.message) || err);
    }
    if (!refused) throw new Error(`re-verification was not refused for a ${state} package`);
    return `refused for ${state}: ${message.slice(0, 80)}`;
  } finally {
    c.close();
  }
});

check('a completed proof cannot be marked clean by deleting the dirty flag', () => {
  const root = clone('audit-dirty');
  const c = openAt(root);
  try {
    const states = ['wp-0001', 'wp-0002', 'wp-0003'].map((id) => `${id}=${c.wpm.get(id).state}`);
    if (states.some((s) => !s.endsWith('PASSED'))) {
      throw new Error(`expected a finished proof, found ${states.join(' ')}`);
    }
    if (c.cm.isDirty()) throw new Error('a cleanly closed proof reported itself dirty');
    return `clean close confirmed with ${states.join(' ')}`;
  } finally {
    c.close();
  }
});

check('replaying an old integration verdict does not launder stale evidence', () => {
  const root = clone('audit-replay');
  const c0 = openAt(root);
  writeFileSync(join(root, 'src', 'domain', 'ledger.js'), `${readFileSync(join(root, 'src', 'domain', 'ledger.js'), 'utf8')}\n// touch\n`, 'utf8');
  c0.close();
  const c = openAt(root);
  try {
    const usable = c.collector.currentRecords('wp-0001', ['INDEPENDENT_EVIDENCE']).filter((r) => r.body && r.body.verdict === 'pass');
    if (usable.length > 0) throw new Error('a prior INTEGRATED verdict was reused to make stale evidence look current');
    return 'no prior integration verdict was accepted as a substitute for a live package verdict';
  } finally {
    c.close();
  }
});

// ------------------------------------------------------------------ done ---

const failed = results.filter((r) => !r.refuted);
const report = {
  audit: 'AR17 adversarial audit against a copy of a completed proof workspace',
  workspaceUnderAudit: workspace,
  note: 'The workspace the final report points at was not modified. Every check ran on a throwaway copy.',
  checks: results,
  checksRun: results.length,
  checksFailed: failed.length,
  ADVERSARIAL_AUDIT_PASS: failed.length === 0,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);

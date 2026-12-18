import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ar17Controller } from '../src/controller.js';
import { makeTempDir, ensureDir, readJson } from '../src/util/fsutil.js';
import { checkpointHashOf } from '../src/state/checkpoint-manager.js';
import { scopeFingerprint, normalizeScopePaths } from '../src/util/hash.js';
import { FRESHNESS_STATES } from '../src/evidence/evidence-collector.js';

const NODE = process.execPath;
const roots = [];

function removeAfterSettle(root) {
  for (let i = 0; i < 5; i += 1) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      return;
    } catch {
      // a spawned probe may still be releasing the directory
    }
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) removeAfterSettle(root);
});

function controller(prefix = 'ar17-fresh-') {
  const root = makeTempDir(prefix);
  roots.push(root);
  const c = new Ar17Controller(root);
  c.initProject({ name: 'Fresh', kind: 'cli' });
  c.open();
  return { root, c };
}

const STORE_SRC = `'use strict';
const records = [];
function add(label, amount) {
  records.push({ label, amount });
  return records.length;
}
function total() {
  return records.reduce((sum, r) => sum + r.amount, 0);
}
module.exports = { add, total, count: () => records.length };
`;

const API_SRC = `'use strict';
const store = require('./store.cjs');
function buildReport() {
  return { count: store.count(), total: store.total() };
}
module.exports = { buildReport };
`;

function writeFixture(root) {
  mkdirSync(join(root, 'pkg'), { recursive: true });
  writeFileSync(join(root, 'pkg', 'store.cjs'), STORE_SRC, 'utf8');
  writeFileSync(join(root, 'pkg', 'api.cjs'), API_SRC, 'utf8');
}

async function passWorkPackage(c, root, wpId, { deps = [], mustCreate = [] } = {}) {
  c.wpm.create({
    id: wpId,
    title: `title-${wpId}`,
    objective: `objective-${wpId}`,
    deps,
    defOfDone: ['independent_tests_pass', 'independent_file_check'],
    scope: { filesIn: ['.'], outDir: '.', mustCreate },
  });
  c.wpm.makeReady(wpId, { depsResolved: true });
  c.wpm.assign(wpId);
  c.wpm.start(wpId);
  c.wpm.complete(wpId);
  const tr = await c.runControlledTest(wpId, {
    testId: `pkg-test-${wpId}`,
    command: NODE,
    args: ['-e', `require('node:assert/strict').ok(require('node:fs').existsSync(${JSON.stringify(mustCreate[0] || '.')}))`],
    cwd: root,
    timeoutMs: 10000,
  });
  assert.equal(tr.state, 'VERIFYING', `${wpId} must reach VERIFYING through a real passing test`);
  const vr = c.verify(
    wpId,
    mustCreate.map((p) => ({ verificationId: `v-${wpId}-${p}`, type: 'FILE_EXISTS', path: p }))
  );
  assert.equal(vr.state, 'PASSED', `${wpId} must reach PASSED through real independent verification`);
  return c.wpm.get(wpId);
}

function reverifyArgs(wpId, root, mustCreate) {
  return {
    test: {
      testId: `reverify-${wpId}`,
      command: NODE,
      args: ['-e', `require('node:assert/strict').ok(require('node:fs').existsSync(${JSON.stringify(mustCreate[0] || '.')}))`],
      cwd: root,
      timeoutMs: 10000,
    },
    verification: mustCreate.map((p) => ({ verificationId: `rv-${wpId}-${p}`, type: 'FILE_EXISTS', path: p })),
  };
}

function independentRecords(c, wpId) {
  return c.collector.list().filter((r) => r.type === 'INDEPENDENT_EVIDENCE' && r.wpId === wpId);
}

describe('evidence freshness: scope-scoped, deterministic classification', () => {
  test('A. unrelated changes elsewhere in the workspace leave package evidence CURRENT', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    await passWorkPackage(c, root, 'wp-0002', { deps: ['wp-0001'], mustCreate: ['pkg/api.cjs'] });

    const before = c.evidenceFreshness();
    assert.equal(before.counts.CURRENT >= 4, true, 'the independent evidence of both packages is current');
    assert.equal(before.counts.STALE, 0);

    // a change that belongs to no package's verified scope
    ensureDir(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'guide.md'), 'unrelated\n', 'utf8');

    const after = c.evidenceFreshness();
    assert.equal(after.counts.STALE, 0, 'an unrelated file cannot invalidate package evidence');
    assert.equal(after.counts.CURRENT, before.counts.CURRENT);
    for (const rec of independentRecords(c, 'wp-0001')) {
      assert.equal(c.collector.classify(rec).state, 'CURRENT');
    }
  });

  test('B. a change inside the verified scope makes exactly that evidence STALE', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    await passWorkPackage(c, root, 'wp-0002', { deps: ['wp-0001'], mustCreate: ['pkg/api.cjs'] });

    writeFileSync(join(root, 'pkg', 'store.cjs'), `${STORE_SRC}\n// edited\n`, 'utf8');

    const report = c.evidenceFreshness();
    const staleWp1 = report.records.filter((r) => r.wpId === 'wp-0001');
    const staleWp2 = report.records.filter((r) => r.wpId === 'wp-0002');
    assert.equal(staleWp1.length > 0, true);
    assert.equal(staleWp1.every((r) => r.state === 'STALE'), true, 'wp-0001 scope moved, so its evidence is stale');
    assert.equal(staleWp2.every((r) => r.state === 'CURRENT'), true, 'wp-0002 scope did not move');
    assert.match(staleWp1[0].reason, /re-verification is required/);

    // the record itself is untouched on disk
    const onDisk = c.collector.list().filter((r) => r.wpId === 'wp-0001');
    assert.equal(onDisk.length, staleWp1.length, 'stale evidence is preserved, never deleted');
  });

  test('C. the scope a record is bound to is persisted, not re-derived from the workspace', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });

    const rec = independentRecords(c, 'wp-0001').find((r) => r.body.verdict === 'pass');
    assert.equal(rec.scopeKind, 'package');
    assert.deepEqual(rec.scopePaths, ['pkg/store.cjs']);
    assert.equal(typeof rec.scopeFingerprint, 'string');
    assert.equal(rec.scopeFingerprint.length, 64);
    assert.equal(rec.scopeFingerprint, scopeFingerprint(root, ['pkg/store.cjs']));
    // the fingerprint is content, not time: a different record path set cannot share it
    assert.notEqual(rec.scopeFingerprint, scopeFingerprint(root, ['pkg/api.cjs']));
  });

  test('D. a worker claim is INVALID and can never refresh anything', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const pass = independentRecords(c, 'wp-0001').find((r) => r.body.verdict === 'pass');

    const claim = c.collector.write({
      type: 'WORKER_CLAIM',
      provenance: 'worker:test-adapter',
      wpId: 'wp-0001',
      body: { claim: 'I implemented it and it works', status: 'done', filesWritten: [] },
    });

    const verdict = c.collector.classify(claim);
    assert.equal(verdict.state, 'INVALID');
    assert.equal(verdict.usable, false);
    assert.match(verdict.reason, /never independent evidence/);
    assert.equal(c.collector.classify(pass).state, 'CURRENT', 'a claim does not disturb real evidence');

    // even a worker-authored record masquerading as independent evidence is refused
    const forged = c.collector.write({
      type: 'INDEPENDENT_EVIDENCE',
      provenance: 'worker:impostor',
      wpId: 'wp-0001',
      capabilityConfirmed: true,
      body: { verdict: 'pass' },
    });
    assert.equal(c.collector.classify(forged).state, 'INVALID');
    assert.equal(c.collector.classify(forged).usable, false);
  });

  test('E. corrupted evidence is rejected rather than read as usable', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const good = independentRecords(c, 'wp-0001').find((r) => r.body.verdict === 'pass');

    const file = join(c.cm.evidenceDir, `${good.id}.json`);
    const tampered = readJson(file);
    tampered.body = { verdict: 'pass', note: 'edited after the fact' };
    writeFileSync(file, JSON.stringify(tampered, null, 2), 'utf8');

    assert.throws(() => c.collector.list(), /corrupted \(hash mismatch\)/, 'tampering is detected on read');
    const report = c.evidenceFreshness();
    assert.equal(report.available, false, 'an unreadable ledger is never reported as "no evidence"');
    assert.equal(report.corrupted, true);
    assert.match(report.reason, /could not be read/);
    assert.equal(c.collector.currentRecords('wp-0001', ['INDEPENDENT_EVIDENCE']).length, 0);
  });

  test('F. a superseded record is HISTORICAL: still true, never current, never deleted', async () => {
    const { root, c } = controller();
    writeFixture(root);
    const original = readFileSync(join(root, 'pkg', 'store.cjs'), 'utf8');
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const first = independentRecords(c, 'wp-0001').find((r) => r.body.verdict === 'pass');
    assert.equal(c.collector.classify(first).state, 'CURRENT');

    // the scope moves: the old record is stale, not merely old
    writeFileSync(join(root, 'pkg', 'store.cjs'), `${original}\n// moved\n`, 'utf8');
    assert.equal(c.collector.classify(first).state, 'STALE');
    const moved = await c.reverifyWorkPackage('wp-0001', reverifyArgs('wp-0001', root, ['pkg/store.cjs']));
    assert.equal(moved.outcome, 'REFRESHED');
    const second = independentRecords(c, 'wp-0001').slice(-1)[0];
    assert.equal(c.collector.classify(second).state, 'CURRENT');

    // reverting the content restores the original fingerprint, yet the record
    // for that scope is still history: it has been superseded, not reinstated
    writeFileSync(join(root, 'pkg', 'store.cjs'), original, 'utf8');
    assert.equal(first.scopeFingerprint, scopeFingerprint(root, ['pkg/store.cjs']), 'content, not time');
    assert.equal(c.collector.classify(first).state, 'HISTORICAL', 'true for its scope, but superseded');
    assert.equal(c.collector.classify(first).usable, true, 'history stays usable as history');
    assert.equal(c.collector.classify(second).state, 'STALE');

    const again = await c.reverifyWorkPackage('wp-0001', reverifyArgs('wp-0001', root, ['pkg/store.cjs']));
    assert.equal(again.outcome, 'REFRESHED');
    const current = independentRecords(c, 'wp-0001').filter((r) => c.collector.classify(r).state === 'CURRENT');
    assert.equal(current.length, 1, 'exactly one observation is ever current');
    assert.equal(independentRecords(c, 'wp-0001').length, 3, 'no history was deleted');
  });

  test('G. project-scoped evidence is invalidated by any workspace change', async () => {
    const { root, c } = controller();
    writeFixture(root);
    const gate = c.collector.write({
      type: 'INDEPENDENT_EVIDENCE',
      provenance: 'ar17:integration-gate',
      wpId: null,
      capabilityConfirmed: true,
      body: { verdict: 'pass', scope: 'integration' },
    });
    assert.equal(c.collector.classify(gate).state, 'CURRENT');
    assert.equal(gate.scopeKind, 'project');
    assert.deepEqual(gate.scopePaths, ['.']);

    ensureDir(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'anywhere.md'), 'a change anywhere\n', 'utf8');
    const verdict = c.collector.classify(gate);
    assert.equal(verdict.state, 'STALE', 'a project verdict is a statement about the whole workspace');
    assert.equal(verdict.usable, false);
  });

  test('H. the classification is a total function over the four states', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const rows = c.collector.list();
    for (const rec of rows) {
      assert.equal(FRESHNESS_STATES.includes(c.collector.classify(rec).state), true, `unclassified ${rec.id}`);
    }
    assert.equal(c.collector.classify(null).state, 'INVALID');
    assert.equal(c.collector.classify({ id: 'x' }).state, 'INVALID');
  });
});

describe('evidence freshness: gates and acceptance refuse stale evidence', () => {
  test('I. stale package evidence cannot satisfy the integration gate', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });

    const probes = [
      {
        probeId: 'imports-load',
        kind: 'COMMAND_EXIT_CODE',
        concern: 'imports',
        covers: ['wp-0001'],
        command: NODE,
        args: ['-e', "require('node:assert/strict').ok(require('./pkg/store.cjs'))"],
        cwd: root,
        timeoutMs: 10000,
      },
    ];
    const first = await c.runIntegrationGate({ requires: ['wp-0001'], probes });
    assert.equal(first.status, 'INTEGRATED');
    assert.ok(first.independentEvidenceId);

    // the probe would still pass, but the package's own verdict no longer holds
    writeFileSync(join(root, 'pkg', 'store.cjs'), `${STORE_SRC}\n// unrelated to behaviour\n`, 'utf8');
    const second = await c.runIntegrationGate({ requires: ['wp-0001'], probes });
    assert.equal(second.status, 'BLOCKED');
    assert.equal(second.independentEvidenceId, null);
    assert.match(second.reason, /wp-0001/);
    assert.match(second.reason, /no longer usable/);
    assert.match(second.reason, /re-verification is required/);
    const probeSet = second.checks.find((k) => k.probeId === 'imports-load');
    assert.equal(probeSet === undefined || probeSet.status === 'NOT_RUN', true, 'no probe may run on stale evidence');
  });

  test('J. acceptance refuses to pass on stale independent evidence', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    await c.createCheckpoint({ reason: 'before-change' });

    const ok = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0001' });
    assert.equal(ok.outcome, 'PASS', 'fresh evidence satisfies acceptance');

    writeFileSync(join(root, 'pkg', 'store.cjs'), `${STORE_SRC}\n// touched\n`, 'utf8');
    const stale = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0001' });
    assert.notEqual(stale.outcome, 'PASS');
    assert.equal(stale.outcome, 'BLOCKED');
    assert.match(stale.reason, /scope fingerprint/);
    // a refusal is itself a recorded fact, but it records no reliance
    assert.ok(stale.acceptanceEvidenceId, 'the refusal is recorded');
    const record = c.collector.list().find((r) => r.id === stale.acceptanceEvidenceId);
    assert.equal(record.body.outcome, 'BLOCKED');
    assert.equal(record.body.reliedOnEvidenceIds.includes(independentRecords(c, 'wp-0001')[0].id), false);
  });

  test('K. an unreadable ledger blocks rather than passing as empty', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const good = independentRecords(c, 'wp-0001').find((r) => r.body.verdict === 'pass');
    const file = join(c.cm.evidenceDir, `${good.id}.json`);
    const tampered = readJson(file);
    tampered.body = { verdict: 'pass' };
    writeFileSync(file, JSON.stringify(tampered, null, 2), 'utf8');

    const result = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0001' });
    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(result.acceptanceEvidenceId, null);
  });
});

describe('evidence freshness: the explicit re-verification path', () => {
  test('L. re-verification refreshes stale evidence without leaving PASSED', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    writeFileSync(join(root, 'pkg', 'store.cjs'), `${STORE_SRC}\n// changed\n`, 'utf8');
    assert.equal(c.collector.classify(independentRecords(c, 'wp-0001')[0]).state, 'STALE');

    const before = c.collector.list().length;
    const result = await c.reverifyWorkPackage('wp-0001', reverifyArgs('wp-0001', root, ['pkg/store.cjs']));

    assert.equal(result.outcome, 'REFRESHED');
    assert.equal(result.state, 'PASSED', 're-observation is not new work and never leaves PASSED');
    assert.equal(result.before.counts.STALE > 0, true);
    assert.equal(c.collector.list().length > before, true, 'the re-verification is itself recorded');

    // exactly one usable independent verdict exists, and it is the new one
    const usable = c.collector.currentRecords('wp-0001', ['INDEPENDENT_EVIDENCE']);
    assert.equal(usable.length, 1);
    assert.equal(usable[0].id, result.independentEvidenceId);
    assert.equal(c.collector.classify(usable[0]).state, 'CURRENT');

    // the gate accepts again
    const gate = await c.runIntegrationGate({
      requires: ['wp-0001'],
      probes: [
        {
          probeId: 'imports-load',
          kind: 'COMMAND_EXIT_CODE',
          concern: 'imports',
          covers: ['wp-0001'],
          command: NODE,
          args: ['-e', "require('node:assert/strict').ok(require('./pkg/store.cjs'))"],
          cwd: root,
          timeoutMs: 10000,
        },
      ],
    });
    assert.equal(gate.status, 'INTEGRATED');
  });

  test('M. re-verification is idempotent and writes no duplicate verdict', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    writeFileSync(join(root, 'pkg', 'store.cjs'), `${STORE_SRC}\n// changed\n`, 'utf8');

    const first = await c.reverifyWorkPackage('wp-0001', reverifyArgs('wp-0001', root, ['pkg/store.cjs']));
    assert.equal(first.outcome, 'REFRESHED');
    const countAfterFirst = independentRecords(c, 'wp-0001').length;

    const second = await c.reverifyWorkPackage('wp-0001', reverifyArgs('wp-0001', root, ['pkg/store.cjs']));
    assert.equal(second.outcome, 'ALREADY_CURRENT');
    assert.equal(second.independentEvidenceId, first.independentEvidenceId, 'the same observation is reused');
    assert.equal(independentRecords(c, 'wp-0001').length, countAfterFirst, 'no duplicate independent evidence');
  });

  test('N. a re-verification that fails is recorded as a regression and refreshes nothing', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });

    // the package's own file is removed, so both the test and the verification fail
    rmSync(join(root, 'pkg', 'store.cjs'));

    const result = await c.reverifyWorkPackage('wp-0001', reverifyArgs('wp-0001', root, ['pkg/store.cjs']));
    assert.equal(result.outcome, 'REGRESSION_DETECTED');
    assert.equal(result.independentEvidenceId, null);
    assert.ok(result.failureEvidenceId);
    assert.equal(result.state, 'PASSED', 're-observation never moves the package');

    const report = c.evidenceFreshness('wp-0001');
    assert.equal(
      c.collector.currentRecords('wp-0001', ['INDEPENDENT_EVIDENCE']).length,
      0,
      'the package has no usable independent verdict left'
    );
    assert.equal(
      report.records.filter((r) => r.type === 'INDEPENDENT_EVIDENCE').every((r) => r.usable === false),
      true,
      'every recorded pass for wp-0001 is now unusable'
    );
    const failure = c.collector
      .list()
      .find((r) => r.id === result.failureEvidenceId);
    assert.equal(failure.body.kind, 'reverification_regression');
  });

  test('O. re-verification refuses any package that is not PASSED', async () => {
    const { root, c } = controller();
    writeFixture(root);
    c.wpm.create({
      id: 'wp-0001',
      title: 't',
      objective: 'o',
      deps: [],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/store.cjs'] },
    });
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    assert.equal(c.wpm.get('wp-0001').state, 'READY');

    await assert.rejects(
      () => c.reverifyWorkPackage('wp-0001', reverifyArgs('wp-0001', root, ['pkg/store.cjs'])),
      /is READY and must use the ordinary flow/,
      're-verification is not a back door around the state machine'
    );
  });

  test('P. re-verification requires a real test and real verifications', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });

    await assert.rejects(
      () => c.reverifyWorkPackage('wp-0001', { verification: [{ verificationId: 'v', type: 'FILE_EXISTS', path: 'pkg/store.cjs' }] }),
      /requires a controlled test request/
    );
    await assert.rejects(
      () => c.reverifyWorkPackage('wp-0001', { test: { command: NODE, args: ['-e', '0'], cwd: root } }),
      /requires at least one verification request/
    );
  });
});

describe('evidence freshness: durability and resume', () => {
  test('Q. the checkpoint carries the freshness tally inside its own hash', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const { record } = c.createCheckpoint({ reason: 'fresh' });
    assert.ok(record.evidence.freshness, 'the checkpoint records how much evidence holds');
    assert.equal(record.evidence.freshness.available, true);
    assert.equal(record.evidence.freshness.counts.STALE, 0);
    assert.equal(record.evidence.freshness.counts.INVALID, 0);
    assert.equal(checkpointHashOf(record), record.checkpointHash, 'the tally is covered by the checkpoint hash');
  });

  test('R. a reopened project re-derives the same freshness decision from disk', async () => {
    const { root, c } = controller();
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const before = c.evidenceFreshness('wp-0001').counts;
    c.close();

    const reopened = new Ar17Controller(root);
    reopened.open();
    const after = reopened.evidenceFreshness('wp-0001').counts;
    assert.deepEqual(after, before, 'freshness is a property of the ledger, not of the process');
    reopened.close();
  });

  test('S. every interrupted state reconciles to a settled, resumable state', async () => {
    const { root, c } = controller();
    writeFixture(root);
    const expected = {
      TESTING: 'WORKER_COMPLETED',
      VERIFYING: 'WORKER_COMPLETED',
      RETESTING: 'FAILED',
      DIAGNOSING: 'FAILED',
      FIXING: 'FAILED',
    };

    for (const [from, to] of Object.entries(expected)) {
      // reach the in-flight state honestly through the state machine
      const c2 = new Ar17Controller(root);
      c2.open();
      const wpId = `wp-900${Object.keys(expected).indexOf(from) + 1}`;
      c2.wpm.create({
        id: wpId,
        title: 't',
        objective: 'o',
        deps: [],
        defOfDone: ['independent_tests_pass'],
        scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/store.cjs'] },
      });
      c2.wpm.makeReady(wpId, { depsResolved: true });
      c2.wpm.assign(wpId);
      c2.wpm.start(wpId);
      c2.wpm.complete(wpId);
      // runControlledTest performs tests_started itself, so only the paths that
      // drive the test outcome by hand enter TESTING explicitly.
      if (from === 'VERIFYING') {
        const tr = await c2.runControlledTest(wpId, {
          testId: 't',
          command: NODE,
          args: ['-e', '0'],
          cwd: root,
          timeoutMs: 10000,
        });
        assert.equal(tr.state, 'VERIFYING');
      } else {
        c2.wpm.testsStarted(wpId);
      }
      if (from === 'RETESTING') {
        c2.cm.transition(wpId, 'tests_fail', { failureId: null });
        c2.cm.transition(wpId, 'recovery_retry', { failureId: null });
        c2.cm.transition(wpId, 'fix_applied_retest', { failureId: null });
      }
      if (from === 'DIAGNOSING') {
        c2.cm.transition(wpId, 'tests_fail', { failureId: null });
        c2.cm.transition(wpId, 'recovery_begin_diagnosis', { failureId: null });
      }
      if (from === 'FIXING') {
        c2.cm.transition(wpId, 'tests_fail', { failureId: null });
        c2.cm.transition(wpId, 'recovery_begin_diagnosis', { failureId: null });
        c2.cm.transition(wpId, 'diagnosis_complete', { failureId: null });
      }
      assert.equal(c2.wpm.get(wpId).state, from, `fixture must reach ${from}`);

      const attemptBefore = c2.wpm.get(wpId).attempt.count;
      const reconciled = c2.reconcileWorkPackage(wpId, { outcome: 'crashed_unknown' });
      assert.equal(reconciled.accepted, true, from);
      assert.equal(reconciled.reconciled, true, `${from} must be settled by an automated transition`);
      assert.equal(reconciled.toState, to, `${from} rewinds to ${to}`);
      assert.equal(reconciled.resumable, true, from);
      assert.equal(c2.wpm.get(wpId).state, to, from);
      assert.equal(
        c2.wpm.get(wpId).attempt.count,
        attemptBefore,
        `${from} reconciliation is not a new failure and consumes no retry`
      );
      assert.equal(
        c2.resumeState().reconciliationRequired.some((w) => w.id === wpId),
        false,
        `${from} must stop demanding reconciliation`
      );
      c2.close();
    }
  });

  test('T. reconciliation is idempotent across a resume', async () => {
    const { root, c } = controller();
    writeFixture(root);
    c.wpm.create({
      id: 'wp-0001',
      title: 't',
      objective: 'o',
      deps: [],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/store.cjs'] },
    });
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.wpm.complete('wp-0001');
    c.wpm.testsStarted('wp-0001');

    const first = c.reconcileWorkPackage('wp-0001');
    const second = c.reconcileWorkPackage('wp-0001');
    assert.equal(first.evidenceId, second.evidenceId, 'the same reconciliation is not recorded twice');
    assert.equal(second.toState, 'WORKER_COMPLETED');
  });
});

describe('scope fingerprints are deterministic', () => {
  test('U. ordering, slashes and duplication never change a fingerprint', () => {
    const root = makeTempDir('ar17-scope-');
    roots.push(root);
    ensureDir(join(root, 'a'));
    writeFileSync(join(root, 'a', 'one.txt'), 'one\n', 'utf8');
    writeFileSync(join(root, 'a', 'two.txt'), 'two\n', 'utf8');

    const base = scopeFingerprint(root, ['a/one.txt', 'a/two.txt']);
    assert.equal(scopeFingerprint(root, ['a/two.txt', 'a/one.txt']), base, 'order does not matter');
    assert.equal(scopeFingerprint(root, ['a/one.txt', 'a/two.txt', 'a/one.txt']), base, 'duplicates collapse');
    assert.equal(scopeFingerprint(root, ['.\\a\\one.txt', 'a/two.txt']), base, 'separators normalise');
    assert.equal(scopeFingerprint(root, ['a']), scopeFingerprint(root, ['a/one.txt', 'a/two.txt']), 'a directory covers its contents');

    assert.notEqual(scopeFingerprint(root, ['a/one.txt']), base, 'a different scope is a different fingerprint');
    writeFileSync(join(root, 'a', 'two.txt'), 'changed\n', 'utf8');
    assert.notEqual(scopeFingerprint(root, ['a/one.txt', 'a/two.txt']), base, 'content changes the fingerprint');
  });

  test('V. a missing path and a path outside the root are never silently ignored', () => {
    const root = makeTempDir('ar17-scope-');
    roots.push(root);
    assert.notEqual(
      scopeFingerprint(root, ['never-created.txt']),
      scopeFingerprint(root, []),
      'a declared-but-absent path is part of the scope'
    );
    assert.notEqual(scopeFingerprint(root, ['..\\outside.txt']), scopeFingerprint(root, []), 'escaping paths are visible');
    assert.deepEqual(normalizeScopePaths(root, ['b', 'a', 'b']), ['a', 'b']);
  });
});

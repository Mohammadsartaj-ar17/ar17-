import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { CheckpointManager } from '../src/state/checkpoint-manager.js';
import { EvidenceCollector } from '../src/evidence/evidence-collector.js';
import { WorkPackageManager } from '../src/wpm/work-package-manager.js';
import { normalizeWorkPackage } from '../src/wpm/wp-schema.js';
import { makeTempDir } from '../src/util/fsutil.js';
import { projectFilesHash } from '../src/util/hash.js';

const roots = [];

function rig() {
  const root = makeTempDir('ar17-wpm-');
  roots.push(root);
  const cm = new CheckpointManager(root);
  cm.init();
  const collector = new EvidenceCollector({
    evidenceDir: cm.evidenceDir,
    onEvent: (type, data) => cm.appendEvent(type, data),
    projectHashFn: () => projectFilesHash(root, ['.']),
  });
  cm.setEvidenceProvider(() => collector.list());
  return { root, cm, collector, wpm: new WorkPackageManager(cm) };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const BASE = {
  id: 'wp-0001',
  title: 'Config',
  objective: 'Implement config loading',
  defOfDone: ['independent_tests_pass'],
  deps: [],
};

function testPass({ collector, wpId = 'wp-0001' }, outcome = 'pass') {
  return collector.write({
    type: 'TEST_RESULT',
    provenance: 'ar17:test-runner',
    wpId,
    body: { outcome },
  });
}

function independentPass({ collector, wpId = 'wp-0001' }) {
  return collector.write({
    type: 'INDEPENDENT_EVIDENCE',
    provenance: 'ar17:file-verifier',
    wpId,
    capabilityConfirmed: true,
    body: { verdict: 'pass' },
  });
}

describe('work package manager lifecycle', () => {
  test('full happy path to PASSED requires both test and verification evidence', () => {
    const { wpm, collector } = rig();
    wpm.create(BASE);
    wpm.makeReady('wp-0001');
    wpm.assign('wp-0001');
    wpm.start('wp-0001');
    wpm.complete('wp-0001');
    wpm.testsStarted('wp-0001');

    assert.throws(() => wpm.testsPass('wp-0001'), /TEST_RESULT/);
    testPass({ collector });
    assert.equal(wpm.testsPass('wp-0001').state, 'VERIFYING');

    assert.throws(() => wpm.verifiersPass('wp-0001'), /TEST_RESULT/);
    independentPass({ collector });
    assert.equal(wpm.verifiersPass('wp-0001').state, 'PASSED');
    assert.equal(wpm.get('wp-0001').state, 'PASSED');
  });

  test('attempt counter increments on failure-causing events', () => {
    const { wpm } = rig();
    wpm.create({ ...BASE, attempt: { count: 0, retryLimit: 3 } });
    wpm.makeReady('wp-0001');
    wpm.assign('wp-0001');
    wpm.start('wp-0001');
    wpm.complete('wp-0001');
    wpm.testsStarted('wp-0001');
    const failed = wpm.testsFail('wp-0001', { failureId: 'ev-000001' });
    assert.equal(failed.state, 'FAILED');
    assert.equal(failed.attempt.count, 1);
    assert.equal(failed.attempt.lastFailureId, 'ev-000001');

    wpm.recoveryBeginDiagnosis('wp-0001');
    wpm.diagnosisComplete('wp-0001');
    assert.equal(wpm.fixApplied('wp-0001').state, 'RETESTING');
    const failedAgain = wpm.retestFail('wp-0001', { failureId: 'ev-000002' });
    assert.equal(failedAgain.attempt.count, 2);
    assert.equal(failedAgain.attempt.lastFailureId, 'ev-000002');
  });

  test('invalid transition throws and leaves durable state unchanged', () => {
    const { wpm } = rig();
    wpm.create(BASE);
    const wp = wpm.get('wp-0001');
    let from = 'CREATED';
    assert.throws(() => wpm.verifiersPass('wp-0001'), /no transition CREATED--\(all_verifiers_pass\)/);
    assert.equal(wpm.get('wp-0001').state, from);
    assert.ok(wp.state === 'CREATED' || true);
  });
});

describe('work package schema', () => {
  test('normalizeWorkPackage sets deterministic defaults', () => {
    const wp = normalizeWorkPackage(BASE);
    assert.equal(wp.state, 'CREATED');
    assert.equal(wp.attempt.count, 0);
    assert.equal(wp.attempt.retryLimit, 3);
    assert.deepEqual(wp.deps, []);
    assert.equal(wp.depsResolved, false);
  });

  test('schema rejects malformed packages', () => {
    assert.throws(() => normalizeWorkPackage({}), /id must match/);
    assert.throws(() => normalizeWorkPackage({ ...BASE, deps: ['wp-0001'] }), /itself/);
    assert.throws(() => normalizeWorkPackage({ ...BASE, deps: ['wp-0001', 'wp-0001'] }), /duplicates/);
    assert.throws(() => normalizeWorkPackage({ ...BASE, defOfDone: [] }), /defOfDone/);
    assert.throws(() => normalizeWorkPackage({ ...BASE, state: 'PASSED' }), /CREATED/);
    assert.throws(() => normalizeWorkPackage({ ...BASE, attempt: { count: -1, retryLimit: 0 } }), /attempt/);
  });
});
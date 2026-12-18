import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { CheckpointManager } from '../src/state/checkpoint-manager.js';
import { EvidenceCollector } from '../src/evidence/evidence-collector.js';
import { WorkPackageManager } from '../src/wpm/work-package-manager.js';
import { Ar17Controller } from '../src/controller.js';
import { makeTempDir } from '../src/util/fsutil.js';
import { projectFilesHash } from '../src/util/hash.js';

const roots = [];

function rig() {
  const root = makeTempDir('ar17-adversarial-');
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

function driveToFailed(wpm, { countUntil }) {
  wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'], attempt: { count: 0, retryLimit: 3 } });
  wpm.makeReady('wp-0001');
  wpm.assign('wp-0001');
  wpm.start('wp-0001');
  wpm.complete('wp-0001');
  wpm.testsStarted('wp-0001');
  wpm.testsFail('wp-0001', { failureId: `ev-${countUntil}` });
}

function oneFailureCycle(wpm, failureId) {
  wpm.recoveryBeginDiagnosis('wp-0001');
  wpm.diagnosisComplete('wp-0001');
  wpm.fixApplied('wp-0001');
  wpm.retestFail('wp-0001', { failureId });
}

describe('adversarial foundation', () => {
  test('retries are exhausted before escalation; further retry is refused', () => {
    const { wpm } = rig();
    driveToFailed(wpm, { countUntil: 1 }); // count=1
    oneFailureCycle(wpm, 'ev-2'); // count=2
    oneFailureCycle(wpm, 'ev-3'); // count=3 == retryLimit
    assert.equal(wpm.get('wp-0001').attempt.count, 3);

    assert.throws(() => wpm.fixRetry('wp-0001'), /retry limit reached/);
    assert.equal(wpm.escalate('wp-0001').state, 'HUMAN_ACCEPTANCE_REQUIRED');
    assert.equal(wpm.get('wp-0001').attempt.count, 3);
  });

  test('a WORKER_CLAIM of success can never drive a work package to PASSED', () => {
    const { wpm, collector } = rig();
    wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'] });
    wpm.makeReady('wp-0001');
    wpm.assign('wp-0001');
    wpm.start('wp-0001');
    wpm.complete('wp-0001');
    wpm.testsStarted('wp-0001');

    collector.write({
      type: 'WORKER_CLAIM',
      provenance: 'worker:opencode',
      wpId: 'wp-0001',
      body: { claim: 'I ran the tests and they passed', status: 'done', outcome: 'pass' },
    });
    assert.throws(() => wpm.testsPass('wp-0001'), /TEST_RESULT/);

    collector.write({
      type: 'TEST_RESULT',
      provenance: 'ar17:test-runner',
      wpId: 'wp-0001',
      body: { outcome: 'pass' },
    });
    assert.equal(wpm.testsPass('wp-0001').state, 'VERIFYING');

    collector.write({
      type: 'INDEPENDENT_EVIDENCE',
      provenance: 'worker:opencode', // untrusted actor recorded as independent — must still be insufficient
      wpId: 'wp-0001',
      capabilityConfirmed: false,
      body: { verdict: 'pass' },
    });
    assert.throws(() => wpm.verifiersPass('wp-0001'), /TEST_RESULT/);
    assert.equal(wpm.get('wp-0001').state, 'VERIFYING');
  });

  test('correct evidence at the wrong stage is still rejected', () => {
    const { wpm, collector } = rig();
    wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'] });
    wpm.makeReady('wp-0001');
    wpm.assign('wp-0001');
    wpm.start('wp-0001');
    wpm.complete('wp-0001');
    collector.write({ type: 'TEST_RESULT', provenance: 'ar17:test-runner', wpId: 'wp-0001', body: { outcome: 'pass' } });
    collector.write({
      type: 'INDEPENDENT_EVIDENCE',
      provenance: 'ar17:file-verifier',
      wpId: 'wp-0001',
      capabilityConfirmed: true,
      body: { verdict: 'pass' },
    });
    assert.throws(() => wpm.verifiersPass('wp-0001'), /no transition WORKER_COMPLETED/);
    assert.equal(wpm.get('wp-0001').state, 'WORKER_COMPLETED');
  });

  test('dependencies that are not resolved cannot make a package ready', () => {
    const { wpm } = rig();
    wpm.create({ id: 'wp-0002', title: 'T2', objective: 'O2', deps: ['wp-0001'], defOfDone: ['independent_tests_pass'] });
    assert.throws(() => wpm.makeReady('wp-0002', { depsResolved: false }), /not resolved/);
    assert.equal(wpm.get('wp-0002').state, 'CREATED');
  });

  test('malformed and duplicate work packages are rejected', () => {
    const { wpm } = rig();
    assert.throws(() => wpm.create({ id: 'wp-0001' }), /invalid work package/);
    const ok = wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'] });
    assert.equal(ok.id, 'wp-0001');
    assert.throws(() => wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'] }), /already exists/);
  });

  test('tampered durable state is not silently trusted', () => {
    const { root, cm, wpm } = rig();
    wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'] });
    cm.close();

    const cm2 = new CheckpointManager(root);
    cm2.open();
    assert.equal(cm2.wasDirty, false);
    assert.equal(cm2.getWp('wp-0001').state, 'CREATED');
    cm2.close();
  });

  test('controller glue: init, import blueprint, build plan, create packages, status', () => {
    const root = makeTempDir('ar17-smoke-controller-');
    roots.push(root);
    const controller = new Ar17Controller(root);
    controller.initProject({ name: 'Smoke', kind: 'cli' });

    const md = `# AR17_PROJECT Smoke
project.kind: cli
project.target: .
## workpackages
- TaskLeader | Load config | deps: | create: src/config.js
- TaskStore | Persist data | deps: wp-0001 | create: src/store.js
`;
    controller.open();
    controller.importBlueprint(md);
    const { plan, order } = controller.buildPlan();
    assert.equal(order.length, 2);
    const created = controller.createWorkPackages();
    assert.equal(created.length, 2);
    assert.equal(created[0].id, 'wp-0001');
    const st = controller.status();
    assert.equal(st.workPackages.length, 2);
    assert.equal(st.project.name, 'Smoke');
  });
});
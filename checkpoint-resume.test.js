import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { Ar17Controller } from '../src/controller.js';
import { makeTempDir, ensureDir, fileExists, readJson } from '../src/util/fsutil.js';
import { sha256File } from '../src/util/hash.js';

const roots = [];

function controller() {
  const root = makeTempDir('ar17-resume-');
  roots.push(root);
  const c = new Ar17Controller(root);
  c.initProject({ name: 'Resume', kind: 'cli' });
  c.open();
  return { root, c };
}

function reopen(root) {
  const c = new Ar17Controller(root);
  c.open();
  return c;
}

function removeAfterSettle(p) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(p, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && err.code ? err.code : String(err);
      if (/ENOENT/.test(code)) return;
      if (!/(EPERM|EBUSY|ENOTEMPTY)/.test(code) || attempt === 9) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120 * (attempt + 1));
    }
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    removeAfterSettle(root);
  }
});

function reportFor({ wpId, instructionId, claim, filesWritten = [], summary = 'ok', status = 'done' }) {
  return JSON.stringify({
    contractVersion: '1.0',
    instructionId,
    wpId,
    status,
    claim,
    selfReportedTests: [],
    filesWritten,
    summary,
    riskNotes: '',
  });
}

function fenced(json) {
  return `\`\`\`json\n${json}\n\`\`\``;
}

function mkExec(stdout) {
  return { stdout, stderr: '', exitCode: 0, timedOut: false, durationMs: 1 };
}

function completeExec(root, wpId) {
  return {
    name: 'resume-complete',
    async run(instruction) {
      writeFileSync(join(root, 'ok.txt'), 'DONE', 'utf8');
      const sha = sha256File(join(root, 'ok.txt'));
      return mkExec(
        fenced(
          reportFor({
            wpId,
            instructionId: instruction.instructionId,
            claim: 'completed ok',
            filesWritten: [{ path: 'ok.txt', sha256: sha }],
            summary: 'done',
            status: 'done',
          })
        )
      );
    },
  };
}

function fixExecutor(root, wpId) {
  return {
    name: 'resume-fixer',
    async run(instruction) {
      const phase = instruction.scope && instruction.scope.recoveryPhase;
      if (phase === 'diagnosis') {
        return mkExec(fenced(reportFor({ wpId, instructionId: instruction.instructionId, claim: 'diag ok' })));
      }
      if (phase === 'fix') {
        writeFileSync(join(root, 'ok.txt'), 'FIXED', 'utf8');
        const sha = sha256File(join(root, 'ok.txt'));
        return mkExec(
          fenced(
            reportFor({
              wpId,
              instructionId: instruction.instructionId,
              claim: 'fix applied',
              filesWritten: [{ path: 'ok.txt', sha256: sha }],
            })
          )
        );
      }
      return mkExec(fenced(reportFor({ wpId, instructionId: instruction.instructionId, claim: 'nope', status: 'error' })));
    },
  };
}

function passRetest(root) {
  writeFileSync(
    join(root, 'retest.cjs'),
    "const fs=require('node:fs'); if(fs.existsSync('ok.txt') && fs.readFileSync('ok.txt','utf8').trim().length>0){process.exit(0);} process.exit(7);",
    'utf8'
  );
  return { command: process.execPath, args: ['retest.cjs'], cwd: root, timeoutMs: 5000 };
}

function fileVerification() {
  return [
    { verificationId: 'resume-v-exists', type: 'FILE_EXISTS', path: 'ok.txt' },
    { verificationId: 'resume-v-nonempty', type: 'FILE_NOT_EMPTY', path: 'ok.txt' },
  ];
}

function baseWp(overrides = {}) {
  return { id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'], ...overrides };
}

describe('checkpoint/resume orchestration', () => {
  const nodePath = process.execPath;

  test('A clean shutdown on reopen reports NO_RESUME_REQUIRED / CLEAN_START', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.close();
    const c2 = reopen(root);
    const a = c2.resumeState();
    assert.equal(a.decision, 'NO_RESUME_REQUIRED');
    assert.equal(a.condition, 'CLEAN_START');
    assert.equal(a.dirtyInterrupted, false);
    assert.equal(a.previousCleanExit, true);
    assert.equal(a.lastDurableEventSeq, c2.cm.store.seq);
    assert.equal(a.reconciliationRequired.length, 0);
    assert.equal(a.resumableWork.some((w) => w.id === 'wp-0001'), true);
  });

  test('B dirty shutdown (no clean close) is detected on the next open', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const c2 = reopen(root);
    assert.equal(c2.cm.wasDirty, true);
    const a = c2.resumeState();
    assert.equal(a.dirtyInterrupted, true);
    assert.equal(a.previousCleanExit, false);
    assert.equal(a.decision, 'RESUME_READY');
    assert.equal(a.condition, 'READY_TO_RESUME');
  });

  test('C durable state is reconstructed from the authoritative event log after restart', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const c2 = reopen(root);
    assert.equal(c2.cm.corruptedWps.length, 0);
    assert.equal(c2.wpm.get('wp-0001').state, 'READY');
    assert.equal(c2.cm.store.seq, c.cm.store.seq);
  });

  test('D work package state survives an interruption', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    const c2 = reopen(root);
    assert.equal(c2.wpm.get('wp-0001').state, 'ASSIGNED');
  });

  test('E attempt counters and last failure id survive a restart', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.wpm.complete('wp-0001');
    c.wpm.testsStarted('wp-0001');
    c.wpm.testsFail('wp-0001', { failureId: 'ev000001' });
    const c2 = reopen(root);
    const wp = c2.wpm.get('wp-0001');
    assert.equal(wp.state, 'FAILED');
    assert.equal(wp.attempt.count, 1);
    assert.equal(wp.attempt.lastFailureId, 'ev000001');
    assert.equal(wp.attempt.retryLimit, 3);
    assert.equal(c2.cm.corruptedWps.length, 0);
  });

  test('F dependencies survive a restart', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp({ deps: ['wp-0002'] }));
    c.wpm.create({ id: 'wp-0002', title: 'T2', objective: 'O2', deps: [], defOfDone: ['independent_tests_pass'] });
    const c2 = reopen(root);
    const wp = c2.wpm.get('wp-0001');
    assert.deepEqual(wp.deps, ['wp-0002']);
    assert.equal(wp.depsResolved, false);
  });

  test('G evidence and event history survive a restart unchanged', async () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    await c.dispatchWorkPackage('wp-0001', completeExec(root, 'wp-0001'), { instructionId: 'instr-g-1' });
    const beforeIds = c.collector.list().map((e) => e.id);
    const beforeSeq = c.cm.store.seq;
    const c2 = reopen(root);
    const afterIds = c2.collector.list().map((e) => e.id);
    assert.equal(c2.cm.store.seq, beforeSeq);
    for (const id of beforeIds) {
      assert.equal(afterIds.includes(id), true, id);
    }
    assert.equal(c2.wpm.get('wp-0001').state, 'WORKER_COMPLETED');
  });

  test('H an interrupted in-flight operation is never assumed successful', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    const c2 = reopen(root);
    const a = c2.resumeState();
    assert.equal(c2.wpm.get('wp-0001').state, 'IN_PROGRESS');
    assert.notEqual(c2.wpm.get('wp-0001').state, 'WORKER_COMPLETED');
    assert.notEqual(c2.wpm.get('wp-0001').state, 'PASSED');
    assert.equal(a.resumableWork.length, 0);
    assert.equal(
      a.reconciliationRequired.some((w) => w.id === 'wp-0001'),
      true
    );
  });

  test('I an unknown in-flight outcome requires an explicit reconciliation decision', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    const c2 = reopen(root);
    const a = c2.resumeState();
    assert.equal(a.decision, 'RECONCILIATION_REQUIRED');
    assert.equal(a.condition, 'DIRTY_INTERRUPTION_DETECTED');
    assert.match(a.reconciliationRequired[0].reason, /outcome unknown/);
  });

  test('J the resume decision exposes an explicit, verifiable decision record', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const c2 = reopen(root);
    const r = c2.resume();
    assert.equal(typeof r.resumeId, 'string');
    assert.equal(r.resumeId.length > 0, true);
    assert.equal(r.decision, 'RESUME_READY');
    assert.equal(r.dirtyInterrupted, true);
    assert.equal(typeof r.lastDurableEventSeq, 'number');
    assert.equal(Array.isArray(r.affectedWorkPackages), true);
    assert.equal(Array.isArray(r.resumableWork), true);
    assert.equal(Array.isArray(r.reconciliationRequired), true);
    assert.equal(Array.isArray(r.blockedWork), true);
    assert.equal(typeof r.evidenceReference.resumeEvidenceId, 'string');
    const evidence = c2.collector.list();
    assert.equal(
      evidence.some((e) => e.type === 'RESUME_DECISION' && e.body.resumeId === r.resumeId),
      true
    );
  });

  test('K PERSIST -> INTERRUPT -> NEW INSTANCE -> RECONSTRUCT -> RESUME -> real test -> real verify -> PASSED', async () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    const claim = await c.dispatchWorkPackage('wp-0001', completeExec(root, 'wp-0001'), { instructionId: 'instr-k-1' });
    assert.equal(claim.outcome, 'completed');
    const preSeq = c.cm.store.seq;
    const preEvidenceIds = c.collector.list().map((e) => e.id);

    const c2 = reopen(root);
    const a = c2.resumeState();
    assert.equal(a.dirtyInterrupted, true);
    assert.equal(a.lastDurableEventSeq, preSeq);
    assert.equal(a.decision, 'RESUME_READY');
    const r = c2.resume({ reconcileInFlight: false });
    assert.equal(r.decision, 'RESUME_READY');
    assert.equal(c2.wpm.get('wp-0001').state, 'WORKER_COMPLETED');

    const afterCoolIds = c2.collector.list().map((e) => e.id);
    for (const id of preEvidenceIds) {
      assert.equal(afterCoolIds.includes(id), true, id);
    }

    const pass = await c2.runControlledTest('wp-0001', {
      testId: 'resume-k-pass',
      command: nodePath,
      args: ['-e', 'process.exit(0);'],
      cwd: root,
      timeoutMs: 5000,
    });
    assert.equal(pass.state, 'VERIFYING');
    const v = c2.verify('wp-0001', fileVerification());
    assert.equal(v.state, 'PASSED');
    assert.equal(c2.wpm.get('wp-0001').state, 'PASSED');
    assert.equal(c2.collector.list().some((e) => e.type === 'RESUME_DECISION'), true);
    assert.equal(c2.wpm.list().length, 1);
  });

  test('L an in-flight crash is reconciled to FAILED via worker_crashed, with explicit evidence and no fabrication', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    const c2 = reopen(root);
    const r = c2.resume({ reconcileInFlight: true });
    assert.equal(r.decision, 'RESUME_READY');
    assert.equal(r.reconciliations.length, 1);
    assert.equal(r.reconciliations[0].originalState, 'IN_PROGRESS');
    assert.equal(r.reconciliations[0].toState, 'FAILED');
    assert.equal(r.reconciliations[0].transition.event, 'worker_crashed');
    assert.equal(c2.wpm.get('wp-0001').state, 'FAILED');
    const transitions = c2.cm.store.recent().filter((e) => e.type === 'wp_transition');
    assert.equal(
      transitions.some((t) => t.data.event === 'worker_crashed' && t.data.to === 'FAILED'),
      true
    );
    assert.equal(transitions.some((t) => t.data.to === 'PASSED' || t.data.to === 'WORKER_COMPLETED'), false);
    assert.equal(c2.collector.list().some((e) => e.type === 'RECONCILIATION_EVIDENCE'), true);
  });

  test('M a corrupted checkpoint is detected and blocks resume', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const cp = c.createCheckpoint({ reason: 'before-tamper' });
    assert.equal(cp.record.schema, 'checkpoint/ar17-1');
    const st = c.resumeState();
    assert.equal(st.checkpoint.validated, true);
    const cpFile = join(root, '.ar17', 'state', 'checkpoints', 'checkpoint.json');
    const doc = readJson(cpFile);
    doc.seq = 999999;
    writeFileSync(cpFile, JSON.stringify(doc, null, 2));
    const st2 = c.resumeState();
    assert.equal(st2.checkpoint.exists, true);
    assert.equal(st2.checkpoint.validated, false);
    assert.equal(st2.corrupted.checkpoints.length > 0, true);
    assert.equal(st2.decision, 'BLOCKED');
  });

  test('N tampered durable work package state is detected and rebuilt from the authoritative log', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const file = join(root, '.ar17', 'state', 'workpackages', 'wp-0001.json');
    const doc = readJson(file);
    doc.state = 'PASSED';
    writeFileSync(file, JSON.stringify(doc, null, 2));
    const c2 = reopen(root);
    assert.equal(c2.cm.corruptedWps.includes('wp-0001'), true);
    assert.equal(c2.wpm.get('wp-0001').state, 'READY');
    const a = c2.resumeState();
    assert.equal(a.corrupted.workPackageFiles.includes('wp-0001'), true);
    assert.equal(a.decision, 'RESUME_READY');
  });

  test('O a truncated trailing event is detected and never trusted', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    appendFileSync(join(root, '.ar17', 'state', 'events', 'events.jsonl'), '{"garbage": true}', 'utf8');
    const c2 = reopen(root);
    assert.equal(c2.cm.store.truncated, true);
    assert.equal(c2.cm.store.tainted, false);
    assert.equal(c2.cm.store.recent().some((e) => e.data && e.data.garbage === true), false);
    const a = c2.resumeState();
    assert.equal(a.eventLog.truncated, true);
    assert.equal(a.decision, 'RECONCILIATION_REQUIRED');
    assert.equal(a.lastDurableEventSeq, c2.cm.store.seq);
  });

  test('P repeated resumption is idempotent: a single RESUME_DECISION and no extra events', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const c2 = reopen(root);
    const r1 = c2.resume();
    const seqAfter1 = c2.cm.store.seq;
    const count1 = c2.collector.list().filter((e) => e.type === 'RESUME_DECISION').length;
    const r2 = c2.resume();
    const seqAfter2 = c2.cm.store.seq;
    const count2 = c2.collector.list().filter((e) => e.type === 'RESUME_DECISION').length;
    assert.equal(count1, 1);
    assert.equal(count2, 1);
    assert.equal(seqAfter1, seqAfter2);
    assert.equal(r2.resumeId, r1.resumeId);
    assert.equal(r2.decision, r1.decision);
    assert.equal(r2.decision, 'RESUME_READY');
  });

  test('Q resumption never duplicates work packages', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const c2 = reopen(root);
    assert.equal(c2.wpm.list().length, 1);
    c2.resume();
    c2.resume();
    assert.equal(c2.wpm.list().length, 1);
    assert.equal(c2.cm.corruptedWps.length, 0);
  });

  test('R resumption never duplicates or destroys prior evidence and history', async () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    await c.dispatchWorkPackage('wp-0001', completeExec(root, 'wp-0001'), { instructionId: 'instr-r-1' });
    const preIds = c.collector.list().map((e) => e.id);
    const c2 = reopen(root);
    c2.resume();
    c2.resume();
    const post = c2.collector.list();
    const postPreIds = post.filter((e) => preIds.includes(e.id));
    assert.equal(postPreIds.length, preIds.length);
    assert.equal(c2.wpm.list().length, 1);
    const decisionCount = post.filter((e) => e.type === 'RESUME_DECISION').length;
    assert.equal(decisionCount, 1);
  });

  test('S resume and checkpoint activity stays inside the workspace boundary', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const sibling = join(dirname(root), `sib-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    ensureDir(sibling);
    const before = readdirSync(sibling);
    const cp = c.createCheckpoint({ reason: 'boundary' });
    c.resumeState();
    c.resume();
    const after = readdirSync(sibling);
    assert.deepEqual(after, before);
    assert.equal(join(c.cm.evidenceDir, `${cp.evidenceId}.json`).startsWith(root), true);
    assert.equal(fileExists(join(root, '.ar17', 'state', 'checkpoints', 'checkpoint.json')), true);
    removeAfterSettle(sibling);
  });

  test('T resume never turns WORKER_CLAIM into INDEPENDENT_EVIDENCE and decision records are not capability claims', async () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    const claim = await c.dispatchWorkPackage('wp-0001', completeExec(root, 'wp-0001'), { instructionId: 'instr-t-1' });
    const claimDoc = c.collector.list().find((e) => e.id === claim.claimId);
    assert.equal(claimDoc.requiresIndependentRepro, true);
    const c2 = reopen(root);
    const independentBefore = c2.collector.list().filter((e) => e.type === 'INDEPENDENT_EVIDENCE').length;
    c2.resume();
    const after = c2.collector.list();
    const independentAfter = after.filter((e) => e.type === 'INDEPENDENT_EVIDENCE').length;
    assert.equal(independentAfter, independentBefore);
    assert.equal(after.find((e) => e.id === claim.claimId).requiresIndependentRepro, true);
    for (const e of after) {
      if (e.type === 'RESUME_DECISION' || e.type === 'RECONCILIATION_EVIDENCE') {
        assert.equal(e.capabilityConfirmed, false);
      }
    }
  });

  test('U a resumed workflow continues into the real Test Runner and real Verification and reaches PASSED', async () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.wpm.complete('wp-0001');
    c.wpm.testsStarted('wp-0001');
    const failing = await c.runControlledTest('wp-0001', {
      testId: 'resume-u-fail',
      command: nodePath,
      args: ['-e', 'process.exit(1);'],
      cwd: root,
      timeoutMs: 5000,
    });
    assert.equal(failing.state, 'FAILED');

    const c2 = reopen(root);
    const a = c2.resumeState();
    assert.equal(a.dirtyInterrupted, true);
    assert.equal(c2.wpm.get('wp-0001').state, 'FAILED');
    const r = c2.resume();
    assert.equal(r.decision, 'RESUME_READY');

    const d = await c2.recoverWorkPackage('wp-0001', {
      executor: fixExecutor(root, 'wp-0001'),
      retest: passRetest(root),
      verification: fileVerification(),
    });
    assert.equal(d.status, 'RECOVERED');
    assert.equal(d.finalState, 'VERIFYING');
    assert.equal(c2.wpm.get('wp-0001').state, 'VERIFYING');

    const v = c2.verify('wp-0001', fileVerification());
    assert.equal(v.state, 'PASSED');
    const evidence = c2.collector.list();
    for (const t of ['RESUME_DECISION', 'TEST_RESULT', 'RECOVERY_EVIDENCE', 'VERIFICATION_RESULT', 'INDEPENDENT_EVIDENCE']) {
      assert.equal(evidence.some((e) => e.type === t), true, t);
    }
  });

  test('V the checkpoint fingerprint is validated on every resume analysis', () => {
    const { root, c } = controller();
    c.wpm.create(baseWp());
    c.wpm.makeReady('wp-0001');
    const cp = c.createCheckpoint({ reason: 'validated' });
    assert.equal(typeof cp.record.checkpointHash, 'string');
    assert.equal(cp.record.checkpointHash.length > 0, true);
    const st = c.resumeState();
    assert.equal(st.checkpoint.exists, true);
    assert.equal(st.checkpoint.validated, true);
    assert.equal(st.checkpoint.seq, cp.record.seq);
  });
});
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { CONTRACT_VERSION } from '../src/worker/worker-interface.js';
import {
  isValidExecutor,
  validateExecutionResult,
  EXECUTOR_RESULT_SCHEMA,
} from '../src/worker/command-executor.js';
import {
  buildInstruction,
  parseWorkerReport,
  certifyReport,
  reconcileFilesWritten,
  eventForOutcome,
  dispatchWorkPackage,
} from '../src/worker/opencode-adapter.js';
import { CheckpointManager } from '../src/state/checkpoint-manager.js';
import { EvidenceCollector } from '../src/evidence/evidence-collector.js';
import { WorkPackageManager } from '../src/wpm/work-package-manager.js';
import { Ar17Controller } from '../src/controller.js';
import { makeTempDir, writeText } from '../src/util/fsutil.js';
import { sha256Text } from '../src/util/hash.js';

const WP_INPUT = {
  id: 'wp-0001',
  title: 'Config module',
  objective: 'Write src/config.js exposing load()',
  scope: { filesIn: ['.'], outDir: '.', mustCreate: ['src/config.js'] },
  defOfDone: ['independent_tests_pass'],
  deps: [],
};

function report(overrides = {}) {
  return {
    contractVersion: CONTRACT_VERSION,
    instructionId: 'instr-1',
    wpId: 'wp-0001',
    attempt: 1,
    status: 'done',
    claim: 'implemented src/config.js',
    selfReportedTests: [{ command: 'node --test', exitCode: 0, summary: '1 passed' }],
    filesWritten: [],
    summary: 'config module delivered',
    ...overrides,
  };
}

function harness() {
  const root = makeTempDir('ar17-adapter-');
  const cm = new CheckpointManager(root);
  cm.init();
  const collector = new EvidenceCollector({
    evidenceDir: cm.evidenceDir,
    onEvent: (type, data) => cm.appendEvent(type, data),
  });
  cm.setEvidenceProvider(() => collector.list());
  const wpm = new WorkPackageManager(cm);
  const wp = wpm.create(WP_INPUT);
  return { root, cm, collector, wpm, wp };
}

async function toAssigned(wpm) {
  wpm.makeReady('wp-0001');
  wpm.assign('wp-0001');
}

function fakeExecutor(stdout, overrides = {}) {
  return {
    name: 'opencode-fake',
    async run() {
      return { stdout, stderr: '', exitCode: 0, timedOut: false, durationMs: 7, ...overrides };
    },
  };
}

describe('executor contract shape', () => {
  test('the contract is a shape, and AR17 ships a real implementation elsewhere', () => {
    assert.equal(EXECUTOR_RESULT_SCHEMA.stdout, 'string');
    assert.ok(isValidExecutor({ name: 'x', run: async () => ({}) }));
    assert.equal(isValidExecutor(null), false);
    assert.equal(isValidExecutor({ run: 'not-a-function' }), false);
  });

  test('execution result validation enforces the contract', () => {
    assert.deepEqual(validateExecutionResult({ stdout: 'a', stderr: '', exitCode: 0, timedOut: false, durationMs: 2 }), []);
    assert.ok(validateExecutionResult({ stdout: 1, stderr: '', exitCode: 0, timedOut: false, durationMs: 2 }).length > 0);
    assert.ok(validateExecutionResult({ stdout: 'a', stderr: '', exitCode: '', timedOut: false, durationMs: 2 }).length > 0);
    assert.ok(validateExecutionResult({ stdout: 'a', stderr: '', exitCode: 0, timedOut: false, durationMs: -1 }).length > 0);
  });
});

describe('instruction building', () => {
  test('buildInstruction produces a validated instruction with an instructionId', () => {
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1', deadlineUnixMs: 1750000000000 });
    assert.equal(built.ok, true);
    assert.equal(built.instruction.instructionId, 'instr-1');
    assert.equal(built.instruction.wpId, 'wp-0001');
    assert.equal(built.instruction.contractVersion, CONTRACT_VERSION);
  });

  test('buildInstruction rejects a missing instructionId or broken scope', () => {
    assert.equal(buildInstruction(WP_INPUT, {}).ok, false);
    assert.equal(buildInstruction({ ...WP_INPUT, scope: { outDir: '.' } }, { instructionId: 'instr-2' }).ok, false);
  });
});

describe('report parsing', () => {
  test('extracts a fenced JSON report', () => {
    const out = `working...\n\`\`\`json\n${JSON.stringify(report())}\n\`\`\`\ndone`;
    const r = parseWorkerReport(out);
    assert.equal(r.ok, true);
    assert.equal(r.report.wpId, 'wp-0001');
  });

  test('extracts a trailing JSON object without fences', () => {
    const r = parseWorkerReport(`output noise\n${JSON.stringify(report({ claim: 'trailing' }))}`);
    assert.equal(r.ok, true);
    assert.equal(r.report.claim, 'trailing');
  });

  test('returns an error when no report JSON is present', () => {
    assert.equal(parseWorkerReport('just some text, no json').ok, false);
  });

  test('output that starts with a json object is parsed, not looped over forever', () => {
    // Regression: the trailing-object scan used lastIndexOf('{', idx - 1), and
    // lastIndexOf clamps a negative index to 0, so a worker whose whole answer
    // was a bare object at index 0 made this function spin until the process
    // ran out of array capacity.
    const r = parseWorkerReport(JSON.stringify(report()));
    assert.equal(r.ok, true);
    assert.equal(r.report.wpId, 'wp-0001');
    assert.equal(parseWorkerReport('{"note":"not a report"}').ok, true);
  });
});

describe('report certification (attribution guard)', () => {
  test('accepts a report whose instructionId matches', () => {
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1' });
    const c = certifyReport({ report: report(), instruction: built.instruction });
    assert.equal(c.ok, true);
  });

  test('rejects attribution mismatches and malformed reports', () => {
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1' });
    assert.equal(certifyReport({ report: report({ instructionId: 'other' }), instruction: built.instruction }).ok, false);
    assert.equal(certifyReport({ report: report({ wpId: 'wp-9999' }), instruction: built.instruction }).ok, false);
    assert.equal(certifyReport({ report: report({ status: 'graded_pass' }), instruction: built.instruction }).ok, false);
  });
});

describe('file attestation', () => {
  test('matches hashes, flags mismatch, missing, and out-of-scope', () => {
    const root = makeTempDir('ar17-attest-');
    writeText(join(root, 'src', 'config.js'), 'real content');
    const real = sha256Text('real content');
    const rows = ({ path, sha256 }) => reconcileFilesWritten({
      filesWritten: [{ path, sha256 }],
      workspaceRoot: root,
      allowedDirs: ['src'],
    });
    assert.equal(rows({ path: 'src/config.js', sha256: real }).ok, true);
    const mismatch = rows({ path: 'src/config.js', sha256: sha256Text('different') });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.faults[0].reason, 'HASH_MISMATCH');
    const missing = rows({ path: 'src/other.js', sha256: real });
    assert.equal(missing.ok, false);
    assert.equal(missing.faults[0].reason, 'MISSING');
    const escape = rows({ path: '../secret.txt', sha256: real });
    assert.equal(escape.ok, false);
    assert.notEqual(escape.faults[0].reason, 'MATCH');
  });
});

describe('event outcome mapping', () => {
  const goodExecution = { stdout: '', stderr: '', exitCode: 0, timedOut: false, durationMs: 1 };
  const okCertify = { ok: true, report: report() };
  const okReconcile = { ok: true, files: [], faults: [] };

  test('done + attestation ok -> worker_completed', () => {
    const d = eventForOutcome({ execution: goodExecution, certify: okCertify, reconcile: okReconcile });
    assert.equal(d.event, 'worker_completed');
  });

  test('timeout short-circuits to worker_timed_out even with a good report', () => {
    const d = eventForOutcome({
      execution: { ...goodExecution, timedOut: true },
      certify: okCertify,
      reconcile: okReconcile,
    });
    assert.equal(d.event, 'worker_timed_out');
  });

  test('non-done status, attestation failure, and invalid execution map to worker_fault', () => {
    const faultExecution = { execution: goodExecution, certify: { ...okCertify, report: report({ status: 'error' }) }, reconcile: okReconcile };
    assert.equal(eventForOutcome(faultExecution).event, 'worker_fault');
    const attestation = { execution: goodExecution, certify: okCertify, reconcile: { ok: false, files: [], faults: [{ path: 'x', reason: 'MISSING' }] } };
    assert.equal(eventForOutcome(attestation).event, 'worker_fault');
    const invalidExec = { execution: null, certify: okCertify, reconcile: okReconcile };
    assert.equal(eventForOutcome(invalidExec).event, 'worker_fault');
  });
});

describe('dispatch workflow', () => {
  test('completed dispatch records a WORKER_CLAIM and moves the work package forward', async () => {
    const { root, collector, wpm } = harness();
    await toAssigned(wpm);
    writeText(join(root, 'src', 'config.js'), 'real content');
    const real = sha256Text('real content');
    const stdout = '```json\n' + JSON.stringify(report({ filesWritten: [{ path: 'src/config.js', sha256: real }] })) + '\n```';
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1' });

    const result = await dispatchWorkPackage({
      workPackage: wpm.get('wp-0001'),
      instruction: built.instruction,
      executor: fakeExecutor(stdout),
      collector,
      wpManager: wpm,
      workspaceRoot: root,
      allowedDirs: ['.'],
    });

    assert.equal(result.outcome, 'completed');
    assert.equal(result.event, 'worker_completed');
    assert.equal(result.state, 'WORKER_COMPLETED');
    const claims = collector.list().filter((e) => e.type === 'WORKER_CLAIM');
    assert.equal(claims.length, 1);
    assert.equal(claims[0].body.instructionId, 'instr-1');
    assert.equal(wpm.get('wp-0001').state, 'WORKER_COMPLETED');
  });

  test('attestation mismatch becomes worker_fault with FAILURE_EVIDENCE (untrusted claim never completes)', async () => {
    const { root, collector, wpm } = harness();
    await toAssigned(wpm);
    writeText(join(root, 'src', 'config.js'), 'content on disk');
    const stdout = '```json\n' + JSON.stringify(report({ filesWritten: [{ path: 'src/config.js', sha256: sha256Text('claimed other content') }] })) + '\n```';
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1' });

    const result = await dispatchWorkPackage({
      workPackage: wpm.get('wp-0001'),
      instruction: built.instruction,
      executor: fakeExecutor(stdout),
      collector,
      wpManager: wpm,
      workspaceRoot: root,
      allowedDirs: ['.'],
    });

    assert.equal(result.outcome, 'fault');
    assert.equal(result.event, 'worker_fault');
    assert.equal(result.state, 'DIAGNOSING');
    const faults = collector.list().filter((e) => e.type === 'FAILURE_EVIDENCE');
    assert.equal(faults.length, 1);
    assert.match(faults[0].body.reason, /attestation/i);
    assert.equal(wpm.get('wp-0001').attempt.count, 1);
  });

  test('timeout becomes worker_timed_out and FAILED', async () => {
    const { collector, wpm } = harness();
    await toAssigned(wpm);
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1' });

    const result = await dispatchWorkPackage({
      workPackage: wpm.get('wp-0001'),
      instruction: built.instruction,
      executor: fakeExecutor('nothing useful', { timedOut: true }), // still returns a value
      collector,
      wpManager: wpm,
      workspaceRoot: harness().root,
      allowedDirs: ['.'],
    });

    assert.equal(result.outcome, 'timed_out');
    assert.equal(result.event, 'worker_timed_out');
    assert.equal(result.state, 'FAILED');
    assert.equal(wpm.get('wp-0001').attempt.count, 1);
  });

  test('rejects a work package that is not assignable and an unknown one', async () => {
    const { root, collector, wpm } = harness();
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1' });
    const blocked = await dispatchWorkPackage({
      workPackage: wpm.get('wp-0001'),
      instruction: built.instruction,
      executor: fakeExecutor('```json\n' + JSON.stringify(report()) + '\n```'),
      collector,
      wpManager: wpm,
      workspaceRoot: root,
      allowedDirs: ['.'],
    });
    assert.equal(blocked.outcome, 'not_dispatchable');
    assert.equal(blocked.reason.includes('CREATED'), true);

    const unknown = await dispatchWorkPackage({
      workPackage: { id: 'wp-9999' },
      instruction: { wpId: 'wp-9999' },
      executor: fakeExecutor(''),
      collector,
      wpManager: wpm,
      workspaceRoot: root,
      allowedDirs: ['.'],
    });
    assert.equal(unknown.outcome, 'not_dispatchable');
    assert.match(unknown.reason, /unknown work package wp-9999/);
  });

  test('an executor that violates the result contract surfaces as worker_fault', async () => {
    const { root, collector, wpm } = harness();
    await toAssigned(wpm);
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1' });
    const result = await dispatchWorkPackage({
      workPackage: wpm.get('wp-0001'),
      instruction: built.instruction,
      executor: fakeExecutor('```json\n' + JSON.stringify(report()) + '\n```', { exitCode: 'oops' }),
      collector,
      wpManager: wpm,
      workspaceRoot: root,
      allowedDirs: ['.'],
    });
    assert.equal(result.outcome, 'fault');
    assert.equal(result.event, 'worker_fault');
    assert.equal(result.state, 'DIAGNOSING');
  });

  test('a rejected executor.run propagates as worker_fault', async () => {
    const { root, collector, wpm } = harness();
    await toAssigned(wpm);
    const built = buildInstruction(WP_INPUT, { instructionId: 'instr-1' });
    const result = await dispatchWorkPackage({
      workPackage: wpm.get('wp-0001'),
      instruction: built.instruction,
      executor: { name: 'failing', async run() { throw new Error('boom'); } },
      collector,
      wpManager: wpm,
      workspaceRoot: root,
      allowedDirs: ['.'],
    });
    assert.equal(result.outcome, 'fault');
    assert.equal(result.event, 'worker_fault');
    assert.equal(result.state, 'DIAGNOSING');
  });

  test('the controller dispatches end-to-end through the planning layer', async () => {
    const root = makeTempDir('ar17-adapter-ctrl-');
    const ctrl = new Ar17Controller(root);
    ctrl.initProject({ name: 'AdapterSlice' });
    ctrl.open();
    ctrl.importBlueprint({
      project: { name: 'AdapterSlice' },
      workPackages: [WP_INPUT],
    });
    ctrl.buildPlan();
    ctrl.createWorkPackages();
    ctrl.wpm.makeReady('wp-0001');
    ctrl.wpm.assign('wp-0001');

    writeText(join(root, 'src', 'config.js'), 'real content');
    const real = sha256Text('real content');
    const stdout = '```json\n' + JSON.stringify(report({ filesWritten: [{ path: 'src/config.js', sha256: real }] })) + '\n```';

    const result = await ctrl.dispatchWorkPackage('wp-0001', fakeExecutor(stdout), { instructionId: 'instr-1' });
    process.stdout.write('ZZPROBE_CTRL_FULL=' + JSON.stringify(result) + '\n');
    process.stdout.write('ZZPROBE_EVIDENCE=' + JSON.stringify(ctrl.collector.list()) + '\n');
    assert.equal(result.outcome, 'completed');
    assert.equal(ctrl.wpm.get('wp-0001').state, 'WORKER_COMPLETED');
    assert.equal(ctrl.collector.list().filter((e) => e.type === 'WORKER_CLAIM').length, 1);
    assert.ok(ctrl.status().lastEventSeq > 0);
    ctrl.close();
  });
});
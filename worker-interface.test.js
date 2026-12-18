import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTRACT_VERSION,
  validateInstruction,
  validateReport,
  isValidReport,
  claimFromReport,
  WORKER_STATUSES,
} from '../src/worker/worker-interface.js';

const INSTRUCTION = {
  contractVersion: CONTRACT_VERSION,
  instructionId: 'instr-wp-0001-1',
  wpId: 'wp-0001',
  objective: 'Implement config loading',
  scope: { filesIn: ['src'], outDir: 'src', mustCreate: ['src/config.js'] },
  defOfDone: ['independent_tests_pass'],
  rules: ['no external network', 'no paid API'],
  requireReport: ['claim', 'tests', 'files', 'diff_summary'],
  deadlineUnixMs: 1750000000000,
};

const REPORT = {
  contractVersion: CONTRACT_VERSION,
  instructionId: 'instr-wp-0001-1',
  wpId: 'wp-0001',
  attempt: 1,
  status: 'done',
  claim: 'Defined config module; tests self-reported green.',
  selfReportedTests: [{ command: 'node --test', exitCode: 0, summary: '3 passed' }],
  filesWritten: [
    { path: 'src/config.js', sha256: 'a'.repeat(64) },
  ],
  summary: 'implemented',
  riskNotes: '',
};

describe('worker interface contracts', () => {
  test('valid instruction passes validation', () => {
    assert.deepEqual(validateInstruction(INSTRUCTION), []);
  });

  test('instruction validation rejects malformed fields', () => {
    assert.ok(validateInstruction({ ...INSTRUCTION, contractVersion: '9.9' }).length > 0);
    assert.ok(validateInstruction({ ...INSTRUCTION, wpId: 'nope' }).length > 0);
    assert.ok(validateInstruction({ ...INSTRUCTION, objective: '' }).length > 0);
    assert.ok(validateInstruction({ ...INSTRUCTION, defOfDone: [] }).length > 0);
    assert.ok(validateInstruction({ ...INSTRUCTION, deadlineUnixMs: 'soon' }).length > 0);
    assert.ok(validateInstruction({ ...INSTRUCTION, instructionId: '' }).length > 0);
    assert.ok(validateInstruction({ ...INSTRUCTION, instructionId: 42 }).length > 0);
  });

  test('valid report passes validation', () => {
    assert.deepEqual(validateReport(REPORT), []);
    assert.equal(isValidReport(REPORT), true);
  });

  test('report validation rejects worker overclaims and malformed fields', () => {
    assert.ok(validateReport({ ...REPORT, status: 'graded_pass' }).length > 0);
    assert.equal(WORKER_STATUSES.includes('graded_pass'), false);
    assert.ok(validateReport({ ...REPORT, claim: 42 }).length > 0);
    assert.ok(validateReport({ ...REPORT, filesWritten: [{ path: 'x' }] }).length > 0);
    assert.ok(validateReport({ ...REPORT, selfReportedTests: [{ command: 'node --test' }] }).length > 0);
    assert.ok(validateReport({ ...REPORT, wpId: 'wp-0001' }).length === 0);
  });

  test('report converts to an untrusted WORKER_CLAIM document', () => {
    const claim = claimFromReport(REPORT, 'opencode');
    assert.equal(claim.type, 'WORKER_CLAIM');
    assert.equal(claim.provenance, 'worker:opencode');
    assert.equal(claim.wpId, 'wp-0001');
    assert.equal(claim.body.selfReportedTests[0].exitCode, 0);
    assert.equal(claim.body.instructionId, 'instr-wp-0001-1');
    assert.ok('claim' in claim.body);
  });

  test('instructionId is optional at the raw contract level', () => {
    const { instructionId, ...noAttribution } = INSTRUCTION;
    assert.deepEqual(validateInstruction(noAttribution), []);
    const { instructionId: rid, ...reportNoAttribution } = REPORT;
    assert.deepEqual(validateReport(reportNoAttribution), []);
  });

  test('claimFromReport rejects invalid reports', () => {
    assert.throws(() => claimFromReport({ ...REPORT, wpId: 'bad' }), /invalid worker report/);
  });
});
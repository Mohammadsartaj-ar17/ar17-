import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { makeTempDir } from '../src/util/fsutil.js';
import {
  TEST_STATUSES,
  runTest,
  validateTestRequest,
  isValidTestRequest,
  testStatusToOutcome,
} from '../src/exec/controlled-test-runner.js';
import { isValidControlledExecutionResult } from '../src/exec/controlled-executor.js';

const roots = [];

function ws(prefix = 'ar17-runner-') {
  const root = makeTempDir(prefix);
  roots.push(root);
  return root;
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

describe('independent test runner', () => {
  const nodePath = process.execPath;

  test('A: a successful test command reports PASSED with real execution evidence', async () => {
    const root = ws();
    const result = await runTest({
      testId: 'test-a',
      command: nodePath,
      args: ['-e', 'console.log("AR17_RUNNER_A");'],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 5000,
    });
    assert.equal(result.status, 'PASSED');
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.match(result.stdout, /AR17_RUNNER_A/);
  });

  test('B: a failing test command reports FAILED', async () => {
    const root = ws();
    const result = await runTest({
      testId: 'test-b',
      command: nodePath,
      args: ['-e', 'process.exit(3);'],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 5000,
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.exitCode, 3);
    assert.equal(result.timedOut, false);
    assert.match(result.reason || '', /exit.*3/);
  });

  test('C: a timed-out test command reports TIMED_OUT', async () => {
    const root = ws();
    const result = await runTest({
      testId: 'test-c',
      command: nodePath,
      args: ['-e', 'setTimeout(() => {}, 60000);'],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 300,
    });
    assert.equal(result.status, 'TIMED_OUT');
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null);
    assert.ok(result.durationMs >= 0);
  });

  test('D: stdout and stderr are preserved separately', async () => {
    const root = ws();
    const result = await runTest({
      testId: 'test-d',
      command: nodePath,
      args: ['-e', 'process.stdout.write("OUT_D"); process.stderr.write("ERR_D");'],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 5000,
    });
    assert.equal(result.status, 'PASSED');
    assert.equal(result.stdout, 'OUT_D');
    assert.equal(result.stderr, 'ERR_D');
    assert.notEqual(result.stdout, result.stderr);
  });

  test('E: a missing execution context is rejected as UNVERIFIABLE and never spawns', async () => {
    const result = await runTest(undefined);
    assert.equal(result.status, 'UNVERIFIABLE');
    assert.equal(result.execution, null);
    assert.match(result.reason || '', /invalid test request/);
  });

  test('E2: a malformed request (missing timeout) is rejected as UNVERIFIABLE', async () => {
    const root = ws();
    const result = await runTest({
      testId: 'test-e2',
      command: nodePath,
      args: ['-e', 'console.log("never");'],
      cwd: root,
      workspaceRoot: root,
    });
    assert.equal(result.status, 'UNVERIFIABLE');
    assert.equal(result.stdout, '');
    assert.match(result.reason || '', /timeoutMs/);
  });

  test('F: a cwd outside the authorized workspace is rejected before running', async () => {
    const root = ws();
    const outside = ws('ar17-runner-out-');
    const result = await runTest({
      testId: 'test-f',
      command: nodePath,
      args: ['-e', 'console.log("SHOULD_NOT_RUN");'],
      cwd: outside,
      workspaceRoot: root,
      timeoutMs: 5000,
    });
    assert.equal(result.status, 'UNVERIFIABLE');
    assert.equal(result.stdout, '');
    assert.match(result.reason || '', /boundary violation/);
    assert.equal(result.execution.outcome, 'fault');
  });

  test('G: execution flows through the controlled command executor', async () => {
    const root = ws();
    const result = await runTest({
      testId: 'test-g',
      command: nodePath,
      args: ['-e', 'process.stdout.write("CTRL");'],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 5000,
    });
    assert.equal(result.status, 'PASSED');
    assert.ok(result.execution, 'execution evidence must be preserved');
    assert.equal(isValidControlledExecutionResult(result.execution), true);
    assert.equal(result.execution.outcome, 'completed');
    assert.equal(result.execution.workspaceRoot, root);
    assert.equal(result.execution.cwd, root);
    assert.equal(result.execution.stdout, 'CTRL');
  });

  test('the result structure carries full structured fields', async () => {
    const root = ws();
    const result = await runTest({
      testId: 'schema',
      command: nodePath,
      args: ['-e', 'console.log("x");'],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 5000,
    });
    assert.ok(TEST_STATUSES.includes(result.status));
    assert.equal(typeof result.command, 'string');
    assert.ok(Array.isArray(result.args));
    assert.equal(typeof result.cwd, 'string');
    assert.equal(typeof result.workspaceRoot, 'string');
    assert.equal(Number.isInteger(result.startedAtUnixMs), true);
    assert.equal(Number.isInteger(result.endedAtUnixMs), true);
    assert.ok(result.durationMs >= 0);
    assert.equal(typeof result.stdout, 'string');
    assert.equal(typeof result.stderr, 'string');
    assert.equal(Number.isInteger(result.exitCode), true);
    assert.equal(typeof result.timedOut, 'boolean');
  });

  test('status-to-outcome mapping feeds the evidence contract', () => {
    assert.equal(testStatusToOutcome('PASSED'), 'pass');
    assert.equal(testStatusToOutcome('FAILED'), 'fail');
    assert.equal(testStatusToOutcome('TIMED_OUT'), 'timed_out');
    assert.equal(testStatusToOutcome('UNVERIFIABLE'), 'unverifiable');
  });

  test('request validation rejects missing required fields', () => {
    assert.equal(isValidTestRequest(undefined), false);
    assert.equal(isValidTestRequest(null), false);
    assert.equal(isValidTestRequest({}), false);
    assert.ok(validateTestRequest({ testId: 'x' }).some((e) => /command/.test(e)));
    const valid = {
      testId: 'ok',
      command: nodePath,
      args: [],
      cwd: process.cwd(),
      workspaceRoot: process.cwd(),
      timeoutMs: 1000,
    };
    assert.deepEqual(validateTestRequest(valid), []);
    assert.equal(isValidTestRequest(valid), true);
  });
});
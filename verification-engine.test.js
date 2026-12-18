import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from '../src/util/fsutil.js';
import { runControlledCommand } from '../src/exec/controlled-executor.js';
import { runTest } from '../src/exec/controlled-test-runner.js';
import {
  VERIFICATION_TYPES,
  VERIFICATION_STATUSES,
  verifyRequest,
  isValidVerificationRequest,
} from '../src/exec/verification-engine.js';

const roots = [];

function ws(prefix = 'ar17-verify-') {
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

async function realExitCode(root, code) {
  return runControlledCommand({
    command: process.execPath,
    args: ['-e', `process.exit(${code});`],
    cwd: root,
    workspaceRoot: root,
    allowedDirs: ['.'],
    timeoutMs: 5000,
    metadata: { source: 'verification-engine-test' },
  });
}

describe('verification engine', () => {
  const nodePath = process.execPath;

  test('H: COMMAND_EXIT_CODE matches the observed exit code -> PASSED', async () => {
    const root = ws();
    const execution = await realExitCode(root, 7);
    const result = verifyRequest({
      verificationId: 'v-h',
      type: 'COMMAND_EXIT_CODE',
      workspaceRoot: root,
      expectedExitCode: 7,
      execution,
    });
    assert.equal(result.status, 'PASSED');
    assert.equal(result.passed, true);
    assert.equal(result.evidence.exitCode, 7);
  });

  test('I: COMMAND_EXIT_CODE with the wrong expected code -> FAILED', async () => {
    const root = ws();
    const execution = await realExitCode(root, 7);
    const result = verifyRequest({
      verificationId: 'v-i',
      type: 'COMMAND_EXIT_CODE',
      workspaceRoot: root,
      expectedExitCode: 0,
      execution,
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.passed, false);
    assert.match(result.reason || '', /expected 0/);
  });

  test('J: FILE_EXISTS present file -> PASSED', async () => {
    const root = ws();
    writeFileSync(join(root, 'need.txt'), 'data', 'utf8');
    const result = verifyRequest({
      verificationId: 'v-j',
      type: 'FILE_EXISTS',
      workspaceRoot: root,
      path: 'need.txt',
    });
    assert.equal(result.status, 'PASSED');
    assert.equal(result.passed, true);
  });

  test('K: FILE_EXISTS missing file -> FAILED', async () => {
    const root = ws();
    const result = verifyRequest({
      verificationId: 'v-k',
      type: 'FILE_EXISTS',
      workspaceRoot: root,
      path: 'missing.txt',
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.passed, false);
  });

  test('L: FILE_NOT_EMPTY non-empty file -> PASSED', async () => {
    const root = ws();
    writeFileSync(join(root, 'full.txt'), 'content', 'utf8');
    const result = verifyRequest({
      verificationId: 'v-l',
      type: 'FILE_NOT_EMPTY',
      workspaceRoot: root,
      path: 'full.txt',
    });
    assert.equal(result.status, 'PASSED');
    assert.ok(result.evidence.size > 0);
  });

  test('M: FILE_NOT_EMPTY empty file -> FAILED', async () => {
    const root = ws();
    writeFileSync(join(root, 'empty.txt'), '', 'utf8');
    const result = verifyRequest({
      verificationId: 'v-m',
      type: 'FILE_NOT_EMPTY',
      workspaceRoot: root,
      path: 'empty.txt',
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.passed, false);
    assert.match(result.reason || '', /empty/);
  });

  test('N: DIRECTORY_EXISTS existing directory -> PASSED', async () => {
    const root = ws();
    mkdirSync(join(root, 'sub'), { recursive: true });
    const result = verifyRequest({
      verificationId: 'v-n',
      type: 'DIRECTORY_EXISTS',
      workspaceRoot: root,
      path: 'sub',
    });
    assert.equal(result.status, 'PASSED');
  });

  test('O: DIRECTORY_EXISTS missing directory -> FAILED', async () => {
    const root = ws();
    const result = verifyRequest({
      verificationId: 'v-o',
      type: 'DIRECTORY_EXISTS',
      workspaceRoot: root,
      path: 'nosuch',
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.passed, false);
  });

  test('P: TEST_RESULT with a real passing test -> PASSED', async () => {
    const root = ws();
    const testResult = await runTest({
      testId: 'v-p',
      command: nodePath,
      args: ['-e', 'console.log("ok");'],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 5000,
    });
    const result = verifyRequest({
      verificationId: 'v-p2',
      type: 'TEST_RESULT',
      workspaceRoot: root,
      testResult,
    });
    assert.equal(result.status, 'PASSED');
    assert.equal(result.passed, true);
  });

  test('Q: TEST_RESULT with a real failing test -> FAILED', async () => {
    const root = ws();
    const testResult = await runTest({
      testId: 'v-q',
      command: nodePath,
      args: ['-e', 'process.exit(1);'],
      cwd: root,
      workspaceRoot: root,
      timeoutMs: 5000,
    });
    const result = verifyRequest({
      verificationId: 'v-q2',
      type: 'TEST_RESULT',
      workspaceRoot: root,
      testResult,
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.passed, false);
  });

  test('R: a malformed verification request -> UNVERIFIABLE', () => {
    const result = verifyRequest({ verificationId: 'v-r', type: 'NOPE', workspaceRoot: '/x' });
    assert.equal(result.status, 'UNVERIFIABLE');
    assert.equal(result.passed, false);
    assert.match(result.reason || '', /invalid verification request/);

    const mine = verifyRequest({
      verificationId: 'v-r2',
      type: 'COMMAND_EXIT_CODE',
      workspaceRoot: ws(),
      execution: { exitCode: 0, timedOut: false },
    });
    assert.equal(mine.status, 'UNVERIFIABLE');
    assert.match(mine.reason || '', /expectedExitCode/);
  });

  test('S: a path outside the authorized workspace -> rejected', () => {
    const root = ws();
    const outside = ws('ar17-verify-out-');
    const abs = verifyRequest({
      verificationId: 'v-s1',
      type: 'FILE_EXISTS',
      workspaceRoot: root,
      path: outside,
    });
    assert.equal(abs.status, 'UNVERIFIABLE');
    assert.equal(abs.passed, false);
    assert.match(abs.reason || '', /escapes the authorized workspace/);

    const escaped = verifyRequest({
      verificationId: 'v-s2',
      type: 'FILE_NOT_EMPTY',
      workspaceRoot: root,
      path: '../../escape.txt',
    });
    assert.equal(escaped.status, 'UNVERIFIABLE');
    assert.match(escaped.reason || '', /escapes the authorized workspace/);
  });

  test('T: a WORKER_CLAIM can never produce independent verification PASS', async () => {
    const root = ws();
    const claim = {
      id: 'ev000099',
      type: 'WORKER_CLAIM',
      provenance: 'worker:opencode',
      wpId: 'wp-0001',
      body: { claim: 'tests passed', status: 'done', exitCode: 0, outcome: 'pass', durationMs: 10, timedOut: false },
    };
    const asTest = verifyRequest({
      verificationId: 'v-t1',
      type: 'TEST_RESULT',
      workspaceRoot: root,
      testResult: claim,
    });
    assert.equal(asTest.status, 'UNVERIFIABLE');
    assert.equal(asTest.passed, false);
    assert.match(asTest.reason || '', /WORKER_CLAIM/);

    const asExec = verifyRequest({
      verificationId: 'v-t2',
      type: 'COMMAND_EXIT_CODE',
      workspaceRoot: root,
      expectedExitCode: 0,
      execution: claim,
    });
    assert.equal(asExec.status, 'UNVERIFIABLE');
    assert.equal(asExec.passed, false);
    assert.match(asExec.reason || '', /WORKER_CLAIM/);
  });

  test('a textual worker claim does not become independent evidence', () => {
    const root = ws();
    const asText = verifyRequest({
      verificationId: 'v-text',
      type: 'TEST_RESULT',
      workspaceRoot: root,
      testResult: 'tests passed',
    });
    assert.equal(asText.status, 'UNVERIFIABLE');
    assert.equal(asText.passed, false);
    assert.match(asText.reason || '', /not an object/);

    const claimObject = verifyRequest({
      verificationId: 'v-textobj',
      type: 'TEST_RESULT',
      workspaceRoot: root,
      testResult: { status: 'PASSED', claim: 'I ran the tests and they passed' },
    });
    assert.equal(claimObject.status, 'UNVERIFIABLE');
    assert.match(claimObject.reason || '', /worker claim/);
  });

  test('a fabricated bare status object is not accepted as evidence', () => {
    const root = ws();
    const bare = verifyRequest({
      verificationId: 'v-bare',
      type: 'TEST_RESULT',
      workspaceRoot: root,
      testResult: { status: 'PASSED' },
    });
    assert.equal(bare.status, 'UNVERIFIABLE');
    assert.match(bare.reason || '', /execution markers/);

    const bareExec = verifyRequest({
      verificationId: 'v-barex',
      type: 'COMMAND_EXIT_CODE',
      workspaceRoot: root,
      expectedExitCode: 0,
      execution: { exitCode: 0 },
    });
    assert.equal(bareExec.status, 'UNVERIFIABLE');
    assert.match(bareExec.reason || '', /execution markers/);
  });

  test('a worker-originated TEST_RESULT record is not accepted as independent', () => {
    const root = ws();
    const result = verifyRequest({
      verificationId: 'v-workerprov',
      type: 'TEST_RESULT',
      workspaceRoot: root,
      testResult: {
        id: 'ev000100',
        type: 'TEST_RESULT',
        provenance: 'worker:opencode',
        wpId: 'wp-0001',
        body: { status: 'PASSED', exitCode: 0, durationMs: 4, timedOut: false },
      },
    });
    assert.equal(result.status, 'UNVERIFIABLE');
    assert.match(result.reason || '', /worker/);
  });

  test('the exported contracts describe the verification surface', () => {
    assert.ok(VERIFICATION_TYPES.length === 5);
    assert.ok(VERIFICATION_STATUSES.length === 3);
    assert.deepEqual(VERIFICATION_STATUSES, ['PASSED', 'FAILED', 'UNVERIFIABLE']);
    assert.equal(isValidVerificationRequest({}), false);
  });
});
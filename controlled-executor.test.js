import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CONTROLLED_EXEC_SCHEMA,
  CONTROLLED_EXEC_RESULT_SCHEMA,
  validateControlledContext,
  isValidControlledContext,
  runControlledCommand,
  isValidControlledExecutionResult,
  validateControlledExecutionResult,
} from '../src/exec/controlled-executor.js';

function makeTempWorkspace() {
  return mkdtempSync(join(tmpdir(), 'ar17-ctrl-'));
}

function removeAfterSettle(p) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(p, { recursive: true, force: true });
      return;
    } catch (err) {
      const hasEperm = /EPERM|EBUSY|ENOTEMPTY/.test(err && err.code ? err.code : String(err));
      const hasEnoent = /ENOENT/.test(err && err.code ? err.code : String(err));
      if (hasEnoent) return;
      if (!hasEperm || attempt === 9) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120 * (attempt + 1));
    }
  }
}


describe('controlled executor', () => {
  const nodePath = process.execPath;

  test('A: successful command execution produces a completed result', async () => {
    const ws = makeTempWorkspace();
    try {
      const result = await runControlledCommand({
        command: nodePath,
        args: ['-e', 'console.log("AR17_CTRL_A")'],
        cwd: ws,
        workspaceRoot: ws,
        allowedDirs: ['.'],
        timeoutMs: 5000,
        metadata: { slice: 'controlled-executor', test: 'A' },
      });
      assert.equal(result.outcome, 'completed');
      assert.equal(result.success, true);
      assert.equal(result.exitCode, 0);
      assert.equal(result.timedOut, false);
      assert.match(result.stdout, /AR17_CTRL_A/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('B: stdout is captured verbatim in the result', async () => {
    const ws = makeTempWorkspace();
    try {
      const result = await runControlledCommand({
        command: nodePath,
        args: ['-e', 'process.stdout.write("LINE_ONE"); process.stdout.write("LINE_TWO");'],
        cwd: ws,
        workspaceRoot: ws,
        allowedDirs: ['.'],
        timeoutMs: 5000,
        metadata: { slice: 'controlled-executor', test: 'B' },
      });
      assert.equal(result.success, true);
      assert.equal(result.stdout, 'LINE_ONE' + 'LINE_TWO');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('C: stderr is captured separately from stdout', async () => {
    const ws = makeTempWorkspace();
    try {
      const result = await runControlledCommand({
        command: nodePath,
        args: ['-e', 'process.stdout.write("OUT_C"); process.stderr.write("ERR_C");'],
        cwd: ws,
        workspaceRoot: ws,
        allowedDirs: ['.'],
        timeoutMs: 5000,
        metadata: { slice: 'controlled-executor', test: 'C' },
      });
      assert.equal(result.success, true);
      assert.equal(result.stdout, 'OUT_C');
      assert.equal(result.stderr, 'ERR_C');
      assert.notEqual(result.stdout, result.stderr);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('D: a non-zero exit code yields a fault result', async () => {
    const ws = makeTempWorkspace();
    try {
      const result = await runControlledCommand({
        command: nodePath,
        args: ['-e', 'process.exit(3);'],
        cwd: ws,
        workspaceRoot: ws,
        allowedDirs: ['.'],
        timeoutMs: 5000,
        metadata: { slice: 'controlled-executor', test: 'D' },
      });
      assert.equal(result.outcome, 'fault');
      assert.equal(result.success, false);
      assert.equal(result.exitCode, 3);
      assert.equal(result.timedOut, false);
      assert.match(result.reason || '', /exited with code 3|exit code 3/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('E: exceeding the timeout produces a timed_out result', async () => {
    const ws = makeTempWorkspace();
    try {
      const result = await runControlledCommand({
        command: nodePath,
        args: ['-e', 'setTimeout(() => {}, 60000);'],
        cwd: ws,
        workspaceRoot: ws,
        allowedDirs: ['.'],
        timeoutMs: 300,
        metadata: { slice: 'controlled-executor', test: 'E' },
      });
      assert.equal(result.outcome, 'timed_out');
      assert.equal(result.success, false);
      assert.equal(result.timedOut, true);
      assert.equal(result.exitCode, null);
      assert.ok(result.durationMs >= 0);
    } finally {
      removeAfterSettle(ws);
    }
  });

  test('F: an invalid or missing execution context is a fault that never spawns', async () => {
    const invalid = await runControlledCommand(undefined);
    assert.equal(invalid.outcome, 'fault');
    assert.equal(invalid.success, false);
    assert.match(invalid.reason || '', /invalid execution context|execution context/);

    const missingTimeout = await runControlledCommand({
      command: nodePath,
      args: ['-e', 'console.log("never");'],
      cwd: join(process.cwd(), 'src'),
      workspaceRoot: process.cwd(),
      allowedDirs: ['.'],
      metadata: { fault: true },
    });
    assert.equal(missingTimeout.outcome, 'fault');
    assert.equal(missingTimeout.success, false);
    assert.match(missingTimeout.reason || '', /timeoutMs/);
    assert.equal(missingTimeout.stdout, '');
  });

  test('G: a cwd outside the workspace boundary is rejected before running', async () => {
    const ws = makeTempWorkspace();
    const outside = mkdtempSync(join(tmpdir(), 'ar17-outside-'));
    try {
      const result = await runControlledCommand({
        command: nodePath,
        args: ['-e', 'console.log("SHOULD_NOT_RUN");'],
        cwd: outside,
        workspaceRoot: ws,
        allowedDirs: ['.'],
        timeoutMs: 5000,
        metadata: { slice: 'controlled-executor', test: 'G' },
      });
      assert.equal(result.outcome, 'fault');
      assert.equal(result.success, false);
      assert.match(result.reason || '', /boundary violation/);
      assert.equal(result.stdout, '');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('H: execution succeeds inside an authorized temporary workspace', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'ar17-auth-'));
    const inner = join(ws, 'work');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(inner);
    try {
      const result = await runControlledCommand({
        command: nodePath,
        args: ['-e', 'console.log("INSIDE_AUTHORIZED_WS");'],
        cwd: inner,
        workspaceRoot: ws,
        allowedDirs: ['work'],
        timeoutMs: 5000,
        metadata: { slice: 'controlled-executor', test: 'H' },
      });
      assert.equal(result.outcome, 'completed');
      assert.equal(result.success, true);
      assert.match(result.stdout, /INSIDE_AUTHORIZED_WS/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('I: the result structure carries full execution evidence', async () => {
    const ws = makeTempWorkspace();
    try {
      const result = await runControlledCommand({
        command: nodePath,
        args: ['-e', 'process.stdout.write("EVID");'],
        cwd: ws,
        workspaceRoot: ws,
        allowedDirs: ['.'],
        timeoutMs: 5000,
        metadata: { slice: 'controlled-executor', test: 'I', runId: 'run-9001' },
      });
      assert.equal(result.outcome, 'completed');
      assert.equal(isValidControlledExecutionResult(result), true);
      assert.deepEqual(validateControlledExecutionResult(result), []);
      assert.equal(typeof result.stdout, 'string');
      assert.equal(typeof result.stderr, 'string');
      assert.equal(Number.isInteger(result.exitCode), true);
      assert.equal(typeof result.timedOut, 'boolean');
      assert.equal(Number.isInteger(result.durationMs), true);
      assert.ok(result.durationMs >= 0);
      assert.equal(typeof result.command, 'string');
      assert.ok(Array.isArray(result.args));
      assert.equal(typeof result.cwd, 'string');
      assert.equal(typeof result.workspaceRoot, 'string');
      assert.equal(typeof result.metadata, 'object');
      assert.equal(result.metadata.runId, 'run-9001');
      assert.equal(result.startedAtUnixMs > 0, true);
      assert.equal(result.endedAtUnixMs >= result.startedAtUnixMs, true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('context validation rejects malformed inputs but accepts a valid context', () => {
    assert.equal(isValidControlledContext(undefined), false);
    assert.equal(isValidControlledContext(null), false);
    assert.equal(isValidControlledContext({}), false);
    assert.ok(validateControlledContext({}).some((e) => /command/.test(e)));
    const valid = {
      command: nodePath,
      args: ['-e', 'console.log("x");'],
      cwd: process.cwd(),
      workspaceRoot: process.cwd(),
      allowedDirs: ['.'],
      timeoutMs: 1000,
    };
    assert.deepEqual(validateControlledContext(valid), []);
    assert.equal(isValidControlledContext(valid), true);
  });

  test('the exported schemas are frozen and describe the contract', () => {
    assert.equal(Object.isFrozen(CONTROLLED_EXEC_SCHEMA), true);
    assert.equal(Object.isFrozen(CONTROLLED_EXEC_RESULT_SCHEMA), true);
    assert.equal(typeof CONTROLLED_EXEC_SCHEMA.command, 'string');
    assert.equal(typeof CONTROLLED_EXEC_RESULT_SCHEMA.exitCode, 'string');
  });
});


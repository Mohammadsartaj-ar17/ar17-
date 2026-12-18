import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  OpencodeExecutor,
  buildOpencodePrompt,
  buildReportRetryPrompt,
  extractSentinelReport,
  resolveOpencodeCommand,
  resolveShimTarget,
  resolveOpencodeLaunch,
  OPENCODE_EXECUTOR_NAME,
  OPENCODE_PROMPT_VERSION,
  createOpencodeExecutor,
} from '../src/worker/opencode-executor.js';
import { makeTempDir } from '../src/util/fsutil.js';
import { buildInstruction, parseWorkerReport } from '../src/worker/opencode-adapter.js';

const NODE = process.execPath;
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* windows may still hold a handle; the temp dir is disposable */
    }
  }
});

function workspace(prefix = 'ar17-oce-') {
  const root = makeTempDir(prefix);
  roots.push(root);
  mkdirSync(join(root, 'tools'), { recursive: true });
  return root;
}

// A stub that stands in for the opencode CLI binary. It is not a worker: it only
// proves that AR17's executor boundary really spawns a process, passes the whole
// prompt as one argument, captures the output, and enforces the boundary.
function stubWorker(root, { body = '', sleepMs = 0, exitCode = 0, answers = null, stdoutBody = null, stderrBody = null } = {}) {
  const file = join(root, 'tools', 'stub-opencode.cjs');
  const compliant =
    'report follows\n```json\n{"contractVersion":"1.0","instructionId":"' +
    '__PROMPT_ID__' +
    '","wpId":"wp-0001","status":"done","claim":"stub","selfReportedTests":[],"filesWritten":[],"summary":"stub"}\n```\n';
  const scripted = answers
    ? `const answers = ${JSON.stringify(answers)};\nconst answer = answers[Math.min(n, answers.length - 1)] || '';`
    : `const answer = ${JSON.stringify(compliant)};`;
  writeFileSync(
    file,
    `'use strict';
const prompt = process.argv[process.argv.length - 1];
const fs = require('node:fs');
${sleepMs > 0 ? `const until = Date.now() + ${sleepMs};\nwhile (Date.now() < until) {}\n` : ''}
// A real process with real state: it counts how many times it was asked and
// answers differently on the first and later attempts.
let n = 0;
try { n = Number(fs.readFileSync('tools/.attempt', 'utf8')) || 0; } catch {}
fs.writeFileSync('tools/.attempt', String(n + 1));
fs.writeFileSync('tools/prompt-' + n + '.txt', prompt);
${scripted}
if (${JSON.stringify(body)}) fs.writeFileSync('worker-wrote.txt', ${JSON.stringify(body)}, 'utf8');
if (${JSON.stringify(stderrBody)}) process.stderr.write(${JSON.stringify(stderrBody)} + '\\n');
if (${JSON.stringify(stdoutBody)}) {
  process.stdout.write(${JSON.stringify(stdoutBody)});
} else {
  process.stdout.write(String(answer).replace('__PROMPT_ID__', (prompt.match(/Instruction id: ([^\\n]+)/) || [, 'unknown'])[1]));
}
process.exit(${exitCode});
`,
    'utf8'
  );
  return file;
}

function instructionFor(overrides = {}) {
  const wp = {
    id: 'wp-0001',
    title: 't',
    objective: 'do the thing',
    deps: [],
    defOfDone: ['independent_tests_pass'],
    scope: { filesIn: ['src'], outDir: 'src', mustCreate: ['src/thing.cjs'] },
    ...overrides,
  };
  const built = buildInstruction(wp, { instructionId: 'instr-test-1' });
  assert.equal(built.ok, true, built.errors ? built.errors.join('; ') : '');
  return built.instruction;
}

describe('opencode executor: windows shim resolution', () => {
  // A global npm install on Windows is normally an opencode.cmd shim. Starting a
  // .cmd requires a shell, and a shell joins the argument list into one command
  // line, which silently truncates a multi-line prompt at its first newline. The
  // executor therefore resolves the real binary the shim launches and starts that
  // directly, so the prompt travels as one real argument.
  const SHIM = '@ECHO off\r\n:start\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n';

  test('a .cmd shim is followed to the executable it launches', () => {
    const target = 'C:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe';
    const found = resolveShimTarget('C:\\npm\\opencode.cmd', {
      exists: (p) => p === target,
      readFile: () => SHIM,
    });
    assert.deepEqual(found, { command: target, args: [], kind: 'executable' });
  });

  test('a shim that launches a node script is run with node, not a shell', () => {
    const script = 'C:\\npm\\node_modules\\opencode-ai\\bin\\opencode.js';
    const found = resolveShimTarget('C:\\npm\\opencode.cmd', {
      exists: (p) => p === script,
      readFile: () => `@ECHO off\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.js" %*\r\n`,
    });
    assert.equal(found.kind, 'node-script');
    assert.equal(found.command, process.execPath);
    assert.deepEqual(found.args, [script]);
  });

  test('a target that is not there is not resolved to a substitute', () => {
    assert.equal(
      resolveShimTarget('C:\\npm\\opencode.cmd', { exists: () => false, readFile: () => SHIM }),
      null
    );
  });

  test('a shim with no launch line resolves to nothing', () => {
    assert.equal(
      resolveShimTarget('C:\\npm\\opencode.cmd', { exists: () => true, readFile: () => '@ECHO off\r\n' }),
      null
    );
  });

  test('a non-shim path is never followed', () => {
    assert.equal(resolveShimTarget('C:\\bin\\opencode.exe', { exists: () => true, readFile: () => SHIM }), null);
  });

  test('an explicitly configured command is used verbatim, shim or not', () => {
    const target = 'C:\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe';
    const launch = resolveOpencodeLaunch({
      explicit: 'C:\\npm\\opencode.cmd',
      env: {},
      platform: 'win32',
      exists: (p) => p === target,
      readFile: () => SHIM,
    });
    assert.equal(launch.command, 'C:\\npm\\opencode.cmd');
    assert.equal(launch.shim, null);
  });

  test('auto-discovery on windows resolves past the shim to the real binary', () => {
    const appdata = 'C:\\Users\\x\\AppData\\Roaming';
    const shimPath = `${appdata}\\npm\\opencode.cmd`;
    // %dp0% is the shim's own directory, so the target sits under the same npm
    // directory the shim was discovered in.
    const target = `${appdata}\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe`;
    const launch = resolveOpencodeLaunch({
      env: { APPDATA: appdata },
      platform: 'win32',
      exists: (p) => p === shimPath || p === target,
      readFile: (p) => (p === shimPath ? SHIM : ''),
    });
    assert.equal(launch.command, target);
    assert.equal(launch.kind, 'executable');
    assert.equal(launch.shim, shimPath);
  });
});

describe('opencode executor: command resolution', () => {
  test('an explicit command always wins', () => {
    const resolved = resolveOpencodeCommand({ explicit: '  C:/tools/opencode.exe  ', env: {}, platform: 'linux' });
    assert.equal(resolved, 'C:/tools/opencode.exe');
  });

  test('OPENCODE_COMMAND is used when no explicit command is given', () => {
    const resolved = resolveOpencodeCommand({ env: { OPENCODE_COMMAND: 'D:/custom/oc.cmd' }, platform: 'win32' });
    assert.equal(resolved, 'D:/custom/oc.cmd');
  });

  test('on win32 the npm global install is preferred over a bare name', () => {
    const root = workspace('ar17-oce-resolve-');
    const npmDir = join(root, 'npm');
    mkdirSync(npmDir, { recursive: true });
    writeFileSync(join(npmDir, 'opencode.cmd'), '@echo off\r\n', 'utf8');
    const resolved = resolveOpencodeCommand({ env: { APPDATA: root }, platform: 'win32' });
    assert.equal(resolved, join(npmDir, 'opencode.cmd'));
  });

  test('a non-win32 platform falls back to a bare command name', () => {
    assert.equal(resolveOpencodeCommand({ env: {}, platform: 'linux' }), 'opencode');
  });

  test('an explicitly configured command is used verbatim even when it does not exist', async () => {
    const root = workspace('ar17-oce-missing-');
    const resolved = resolveOpencodeCommand({ explicit: 'opencode-not-installed-anywhere', env: {}, platform: 'win32' });
    assert.equal(resolved, 'opencode-not-installed-anywhere');
    const executor = new OpencodeExecutor({ command: resolved, workspaceRoot: root, timeoutMs: 15000 });
    const result = await executor.run(instructionFor());
    assert.equal(result.exitCode, null, 'a missing binary surfaces as an execution fault, not as output');
    assert.equal(result.stdout, '');
  });
});

describe('opencode executor: prompt contract', () => {
  test('the prompt inlines the real instruction id, work package, and report contract', () => {
    const prompt = buildOpencodePrompt(instructionFor());
    assert.match(prompt, /Instruction id: instr-test-1/);
    assert.match(prompt, /Work package: wp-0001/);
    assert.match(prompt, /src\/thing\.cjs/);
    assert.match(prompt, /"instructionId":"instr-test-1"/);
    assert.match(prompt, /"wpId":"wp-0001"/);
    assert.match(prompt, /"contractVersion":"1.0"/);
    assert.match(prompt, /node tools\/ar17-report\.cjs/);
    assert.match(prompt, /Do not modify or delete any test file/);
  });

  test('the recovery phases get their own explicit instructions', () => {
    const diagnosis = buildOpencodePrompt(
      instructionFor({ scope: { filesIn: ['src'], outDir: 'src', recoveryPhase: 'diagnosis' } })
    );
    assert.match(diagnosis, /Phase: DIAGNOSIS/);
    assert.match(diagnosis, /Do NOT modify any file/);
    assert.match(diagnosis, /Run the failing test command/);

    const fix = buildOpencodePrompt(
      instructionFor({ scope: { filesIn: ['src'], outDir: 'src', recoveryPhase: 'fix' } })
    );
    assert.match(fix, /Phase: FIX/);
    assert.match(fix, /Do not weaken, skip, or rewrite the test/);
  });
});

describe('opencode executor: real process boundary', () => {
  test('a real child process runs, the prompt arrives intact, and the report is capturable', async () => {
    const root = workspace();
    const stub = stubWorker(root);
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      allowedDirs: ['.'],
      timeoutMs: 30000,
    });
    assert.equal(executor.name, OPENCODE_EXECUTOR_NAME);

    const result = await executor.run(instructionFor());

    assert.equal(typeof result.stdout, 'string');
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    // the prompt travelled as one argument, so the stub could read the real id back
    assert.match(result.stdout, /"instructionId":"instr-test-1"/);
  });

  test('the worker process may write inside the workspace and AR17 records nothing extra', async () => {
    const root = workspace();
    const stub = stubWorker(root, { body: 'written by the stub worker' });
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
    });

    const result = await executor.run(instructionFor());

    assert.equal(result.exitCode, 0);
    assert.equal(existsSync(join(root, 'worker-wrote.txt')), true);
    assert.equal(readFileSync(join(root, 'worker-wrote.txt'), 'utf8'), 'written by the stub worker');
  });

  test('a cwd outside the authorized workspace never reaches the worker process', async () => {
    const root = workspace();
    const outside = makeTempDir('ar17-oce-outside-');
    roots.push(outside);
    const stub = stubWorker(root, { body: 'should never run' });
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      cwd: outside,
      workspaceRoot: root,
      timeoutMs: 30000,
    });

    const result = await executor.run(instructionFor());

    assert.equal(result.exitCode, null, 'a refused execution reports no exit code');
    assert.equal(existsSync(join(root, 'worker-wrote.txt')), false);
  });

  test('a hanging worker is killed at the timeout and reported as timed out', async () => {
    const root = workspace();
    const stub = stubWorker(root, { sleepMs: 5000 });
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 400,
    });

    const result = await executor.run(instructionFor());

    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null);
  });

  test('the worker run is recorded as a command observation, never as proof of the work', async () => {
    const root = workspace();
    const stub = stubWorker(root);
    const written = [];
    const collector = {
      write(record) {
        written.push(record);
        return { id: `ev${written.length}` };
      },
    };
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
      collector,
      wpId: 'wp-0001',
    });

    await executor.run(instructionFor());

    assert.equal(written.length, 1);
    const record = written[0];
    assert.equal(record.type, 'COMMAND_RESULT');
    assert.equal(record.provenance, 'ar17:opencode-executor');
    assert.equal(record.wpId, 'wp-0001');
    assert.equal(record.body.capabilityConfirmed, false);
    assert.equal(record.body.instructionId, 'instr-test-1');
    assert.equal(record.body.exitCode, 0);
    assert.match(record.body.stdout, /"wpId":"wp-0001"/);
  });

  test('the prompt version and factory are stable public surface', () => {
    assert.equal(OPENCODE_PROMPT_VERSION, 'opencode-prompt/ar17-1');
    const root = workspace();
    const executor = createOpencodeExecutor({ command: NODE, workspaceRoot: root });
    assert.equal(executor instanceof OpencodeExecutor, true);
    assert.deepEqual(executor.buildArgs('PROMPT'), ['run', '--dir', root, 'PROMPT']);
  });
});

describe('opencode executor: report contract re-ask', () => {
  const PROSE = 'I created src/thing.cjs and the tests pass. Done.';
  const COMPLIANT =
    '```json\n{"contractVersion":"1.0","instructionId":"instr-test-1","wpId":"wp-0001","status":"done",' +
    '"claim":"stub","selfReportedTests":[],"filesWritten":[],"summary":"stub"}\n```';

  test('a worker that answers in prose is re-asked once and the compliant answer is used', async () => {
    const root = workspace();
    const stub = stubWorker(root, { answers: [PROSE, COMPLIANT] });
    const written = [];
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
      collector: { write: (r) => (written.push(r), { id: `ev${written.length}` }) },
    });

    const result = await executor.run(instructionFor());

    assert.equal(result.exitCode, 0);
    assert.equal(parseWorkerReport(result.stdout).ok, true, 'the returned stdout carries the real json report');
    assert.equal(parseWorkerReport(result.stdout).report.instructionId, 'instr-test-1');
    assert.equal(written.length, 2, 'both real worker runs are recorded');
    assert.equal(written[0].body.requestPhase, 'instruction');
    assert.equal(written[1].body.requestPhase, 'report-retry-1');
    assert.equal(written[0].body.capabilityConfirmed, false);
    assert.equal(written[1].body.capabilityConfirmed, false);
  });

  test('the re-ask states what was rejected and asks for re-verification from disk', async () => {
    const root = workspace();
    const stub = stubWorker(root, { answers: [PROSE, COMPLIANT] });
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
    });

    await executor.run(instructionFor());

    const retry = readFileSync(join(root, 'tools', 'prompt-1.txt'), 'utf8');
    assert.match(retry, /it is the only thing that is wrong/);
    assert.match(retry, /no report helper block|no parseable report JSON/);
    assert.match(retry, /node tools\/ar17-report\.cjs/);
    assert.match(retry, /do the thing/);
    assert.match(retry, /src\/thing\.cjs/);
    assert.match(retry, /instr-test-1/);
    assert.match(retry, /wp-0001/);
  });

  test('the re-ask is still an implementation prompt, not a request to audit', async () => {
    const root = workspace();
    const stub = stubWorker(root, { answers: [PROSE, COMPLIANT] });
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
    });

    await executor.run(instructionFor());

    const retry = readFileSync(join(root, 'tools', 'prompt-1.txt'), 'utf8');
    assert.match(retry, /Do the work/);
    assert.match(retry, /If the work is not finished, finish it now/);
    assert.match(retry, /Phase: IMPLEMENTATION|You are the coding worker/);
    assert.equal(/you are a verifier|audit only/i.test(retry), false);
  });

  test('a worker that never complies is never repaired by the executor', async () => {
    const root = workspace();
    const stub = stubWorker(root, { answers: [PROSE, 'still prose, sorry'] });
    const written = [];
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
      collector: { write: (r) => (written.push(r), { id: `ev${written.length}` }) },
    });

    const result = await executor.run(instructionFor());

    assert.equal(parseWorkerReport(result.stdout).ok, false, 'the caller still receives an unreportable answer');
    assert.equal(written.length, 2, 'the second attempt is bounded, not endless');
    assert.equal(result.stdout.includes('still prose'), true, 'the real last answer is returned verbatim');
  });

  test('reportRetries 0 keeps the strict single-attempt behaviour', async () => {
    const root = workspace();
    const stub = stubWorker(root, { answers: [PROSE, COMPLIANT] });
    const written = [];
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
      reportRetries: 0,
      collector: { write: (r) => (written.push(r), { id: `ev${written.length}` }) },
    });

    const result = await executor.run(instructionFor());

    assert.equal(written.length, 1);
    assert.equal(parseWorkerReport(result.stdout).ok, false);
    assert.equal(result.stdout, PROSE);
  });

  test('a json object that is not a worker report is also re-asked, not accepted', async () => {
    const root = workspace();
    const stub = stubWorker(root, { answers: ['{"note":"I think it works"}', COMPLIANT] });
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
    });

    const result = await executor.run(instructionFor());

    assert.equal(parseWorkerReport(result.stdout).report.claim, 'stub');
  });
});

describe('opencode executor: report helper channel', () => {
  // Models answer in prose, so the worker is told to run an AR17 helper that
  // formats the report. A terminal transcript carries that output on stderr; these
  // tests drive the real behaviour of the path.
  const HELPER_BLOCK =
    '<<<AR17_REPORT_BEGIN>>>\n{"contractVersion":"1.0","instructionId":"instr-test-1","wpId":"wp-0001",' +
    '"status":"done","claim":"wrote it","selfReportedTests":[{"command":"node test/x.cjs","exitCode":0,' +
    '"summary":"ok"}],"filesWritten":[{"path":"src/thing.cjs","sha256":"' + 'a'.repeat(64) + '"}],' +
    '"summary":"wrote it"}\n<<<AR17_REPORT_END>>>';

  test('a report helper block on stderr is promoted into the contract channel', async () => {
    const root = workspace();
    const stub = stubWorker(root, {
      stdoutBody: 'wp-0001 is done.',
      stderrBody: `$ node tools/ar17-report.cjs\n${HELPER_BLOCK}`,
    });
    const written = [];
    const executor = new OpencodeExecutor({
      command: NODE,
      commandArgs: [stub],
      subcommand: null,
      workspaceRoot: root,
      timeoutMs: 30000,
      collector: { write: (r) => (written.push(r), { id: `ev${written.length}` }) },
    });

    const result = await executor.run(instructionFor());

    const parsed = parseWorkerReport(result.stdout);
    assert.equal(parsed.ok, true, 'the report reaches the caller through stdout');
    assert.equal(parsed.report.claim, 'wrote it');
    assert.equal(parsed.report.filesWritten[0].sha256.length, 64);
    assert.equal(written.length, 1, 'a compliant helper run needs no re-ask');
    assert.equal(written[0].body.stdout.includes('wp-0001 is done'), true, 'the evidence keeps the real stdout');
    assert.equal(written[0].body.stderr.includes('AR17_REPORT_BEGIN'), true, 'the evidence keeps the real stderr');
  });

  test('the sentinels must both be present, so ordinary output is never mistaken', () => {
    assert.equal(extractSentinelReport('prose only').ok, false);
    assert.equal(extractSentinelReport('<<<AR17_REPORT_BEGIN>>>\n{not closed').ok, false);
    assert.equal(extractSentinelReport('<<<AR17_REPORT_BEGIN>>>\n[1,2]\n<<<AR17_REPORT_END>>>').ok, false);
    const ok = extractSentinelReport(`noise\n${HELPER_BLOCK}\nmore noise`);
    assert.equal(ok.ok, true);
    assert.equal(ok.channel, 'report-helper');
    assert.equal(ok.report.claim, 'wrote it');
  });

  test('the last helper block wins when a transcript contains more than one', () => {
    const first = HELPER_BLOCK.replace('"claim":"wrote it"', '"claim":"first"');
    const last = HELPER_BLOCK.replace('"claim":"wrote it"', '"claim":"last"');
    const found = extractSentinelReport(`${first}\n${last}`);
    assert.equal(found.ok, true);
    assert.equal(found.report.claim, 'last');
  });

  test('the prompt tells the worker to run the helper with its real ids', () => {
    const prompt = buildOpencodePrompt(instructionFor());
    assert.match(prompt, /node tools\/ar17-report\.cjs/);
    assert.match(prompt, /--wp wp-0001/);
    assert.match(prompt, /--instruction instr-test-1/);
    assert.match(prompt, /computes the sha256/);
    const retry = buildReportRetryPrompt(instructionFor(), { reason: 'no report block' });
    assert.match(retry, /node tools\/ar17-report\.cjs/);
    assert.match(retry, /--wp wp-0001/);
    assert.match(retry, /--instruction instr-test-1/);
    assert.match(retry, /no report block/);
    assert.match(retry, /You are the coding worker/);
  });
});

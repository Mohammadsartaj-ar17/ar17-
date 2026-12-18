// Regression tests for the documented repeatable CLI option --test-arg.
//
// The defect these cover was found by the real-project proof: parseArgs keyed its
// flags by the literal option text after "--", so the documented --test-arg was
// stored under "test-arg" while testCommandFrom read flags.testArg. The
// documented spelling was therefore accepted and silently ignored, and the
// controlled test degenerated to running the bare command, which exits 0 and is
// recorded as a pass.
//
// These tests drive the real parsing functions exported by bin/ar17.js (importing
// that file runs nothing) and the real Controlled Test Runner, so nothing here
// asserts a result it did not observe.

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, testCommandFrom } from '../bin/ar17.js';
import { makeTempDir } from '../src/util/fsutil.js';
import { sha256File } from '../src/util/hash.js';
import { Ar17Controller } from '../src/controller.js';
import { initProject, planProject, runProject } from '../src/cli/onboarding.js';

const NODE = process.execPath;
const BIN = fileURLToPath(new URL('../bin/ar17.js', import.meta.url));

const roots = [];

function tmpRoot() {
  const r = makeTempDir('ar17-testarg-');
  roots.push(r);
  return r;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        break;
      } catch (err) {
        if (attempt === 9) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60 * (attempt + 1));
      }
    }
  }
});

// Exactly what bin/ar17.js does with its argv: parse the flags, then read the
// test command out of them. Nothing is stubbed between the option text and the
// object the Controlled Test Runner receives.
function testCommandFor(argv) {
  const { flags } = parseArgs(argv);
  return testCommandFrom(flags);
}

const SPEC_EXEC = `# AR17_PROJECT Adder
project.kind: library
project.target: .
evidence: tests
constraint: stay inside this workspace

## workpackages
- wp-0001 | Adder | add two numbers, with a test | deps: | create: src/add.js, test/add.test.js

## acceptance
- acc-1 | all_work_packages_pass | TEST_RESULT
`;

const SRC_ADD = 'export function add(a, b) { return a + b; }\n';

const TEST_ADD = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/add.js';
test('adds two numbers', () => { assert.equal(add(2, 3), 5); });
`;

// A runnable project. The declared test only passes once the package is really
// implemented, so a PASSED below always means real files satisfied a real run.
function writeExecutableProject(root) {
  initProject(root, { name: 'Adder' });
  writeFileSync(join(root, 'project.spec.md'), SPEC_EXEC, 'utf8');
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify(
      { name: 'adder', version: '1.0.0', private: true, type: 'module', scripts: { test: 'node --test test/add.test.js' } },
      null,
      2
    )}\n`,
    'utf8'
  );
}

function fenced(json) {
  return `\`\`\`json\n${json}\n\`\`\``;
}

function contentFor(rel) {
  const norm = rel.replace(/\\/g, '/');
  if (norm.endsWith('src/add.js')) return SRC_ADD;
  if (norm.endsWith('test/add.test.js')) return TEST_ADD;
  return `// produced ${rel}\nexport const ok = true;\n`;
}

// The worker is stood in for, as it is in the existing entry-layer suite. The
// controlled test that follows is still a real execution of real files.
function writingWorker(root) {
  return {
    name: 'testarg-fake-worker',
    async run(instruction) {
      const files = [];
      for (const rel of instruction.scope.mustCreate || []) {
        const abs = join(root, rel);
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, contentFor(rel), 'utf8');
        files.push({ path: rel, sha256: sha256File(abs) });
      }
      return {
        stdout: fenced(
          JSON.stringify({
            contractVersion: '1.0',
            instructionId: instruction.instructionId,
            wpId: instruction.wpId,
            status: 'done',
            claim: 'implemented the package',
            selfReportedTests: [],
            filesWritten: files,
            summary: 'done',
            riskNotes: '',
          })
        ),
        stderr: '',
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
      };
    },
  };
}

function workerFactory(root) {
  return () => writingWorker(root);
}

function testEvidence(root) {
  const c = new Ar17Controller(root);
  c.open();
  try {
    return c.collector.list().filter((r) => r.type === 'TEST_RESULT');
  } finally {
    c.close();
  }
}

function runCli(args) {
  try {
    const stdout = execFileSync(NODE, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    return { code: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

describe('P. the documented --test-arg option is the one that works', () => {
  // A. The exact command line from the proof report. Before the fix it produced
  // {"command":"node","args":[]}, because the documented spelling was stored
  // under a key nobody read.
  test('the command line from the proof report now carries its arguments', () => {
    assert.deepEqual(
      testCommandFor(['run', 'C:/work/project', '--test-command', 'node', '--test-arg', 'tools/test.js', '--test-arg', 'money']),
      { command: 'node', args: ['tools/test.js', 'money'] }
    );
  });

  test('the repeatable option is read under its documented spelling', () => {
    const { flags } = parseArgs(['run', 'C:/work/project', '--test-command', 'node', '--test-arg', 'tools/test.js']);
    assert.deepEqual(flags['test-arg'], ['tools/test.js'], 'the documented key must be the key that is read');
    assert.equal('testArg' in flags, false, 'the alias resolves to the documented key, it is not a second key');
  });

  test('a single documented argument is preserved verbatim', () => {
    assert.deepEqual(testCommandFor(['--test-command', 'node', '--test-arg', 'tools/test.js']), {
      command: 'node',
      args: ['tools/test.js'],
    });
  });

  // B. Repeating the option keeps every value, in the order it was typed.
  test('repeated --test-arg preserves argument order', () => {
    assert.deepEqual(
      testCommandFor([
        '--test-command',
        'npm.cmd',
        '--test-arg',
        'run',
        '--test-arg',
        'test/ledger.test.cjs',
        '--test-arg',
        'money',
        '--test-arg',
        'zzz',
      ]),
      { command: 'npm.cmd', args: ['run', 'test/ledger.test.cjs', 'money', 'zzz'] }
    );
  });

  test('an argument containing spaces or separators stays one argument', () => {
    assert.deepEqual(
      testCommandFor(['--test-command', 'node', '--test-arg', 'a b c', '--test-arg', 'x=y', '--test-arg', 'C:/tmp/a b/']),
      { command: 'node', args: ['a b c', 'x=y', 'C:/tmp/a b/'] }
    );
  });

  test('the arguments are handed over as a copy, so the parse cannot be mutated later', () => {
    const { flags } = parseArgs(['--test-command', 'node', '--test-arg', 'one']);
    const command = testCommandFrom(flags);
    flags['test-arg'].push('two');
    assert.deepEqual(command.args, ['one']);
  });

  // C. A test command with no arguments is still a valid test command.
  test('a test command without test args still works', () => {
    assert.deepEqual(testCommandFor(['run', 'C:/work/project', '--test-command', 'npm.cmd']), {
      command: 'npm.cmd',
      args: [],
    });
  });

  test('no test options at all still falls back to the project test script', () => {
    assert.equal(testCommandFor(['run', 'C:/work/project', '--max', '1']), null);
  });

  test('the surrounding options are parsed exactly as before', () => {
    const parsed = parseArgs([
      'run',
      'C:/work/project',
      '--spec',
      'other.spec.md',
      '--max',
      '2',
      '--only',
      'wp-0001,wp-0002',
      '--model',
      'some-model',
      '--timeout',
      '1000',
      '--opencode-command',
      'opencode.exe',
      '--json',
      '--no-recover',
      '--test-command',
      'node',
      '--test-arg',
      'tools/test.js',
    ]);
    assert.deepEqual(parsed.positional, ['run', 'C:/work/project']);
    assert.equal(parsed.flags.spec, 'other.spec.md');
    assert.equal(parsed.flags.max, '2');
    assert.equal(parsed.flags.only, 'wp-0001,wp-0002');
    assert.equal(parsed.flags.model, 'some-model');
    assert.equal(parsed.flags.timeout, '1000');
    assert.equal(parsed.flags['opencode-command'], 'opencode.exe');
    assert.equal(parsed.flags.json, true);
    assert.equal(parsed.flags.recover, false);
    assert.deepEqual(testCommandFrom(parsed.flags), { command: 'node', args: ['tools/test.js'] });
  });

  // D. The undocumented spelling is retained as an alias, and it is identical.
  test('the undocumented --testArg spelling is still accepted as an alias', () => {
    const alias = testCommandFor(['--test-command', 'node', '--testArg', 'tools/test.js', '--testArg', 'money']);
    const documented = testCommandFor(['--test-command', 'node', '--test-arg', 'tools/test.js', '--test-arg', 'money']);
    assert.deepEqual(alias, { command: 'node', args: ['tools/test.js', 'money'] });
    assert.deepEqual(alias, documented, 'the alias may not behave differently from the documented option');
  });

  test('a single --testArg argument is still accepted', () => {
    assert.deepEqual(testCommandFor(['--test-command', 'node', '--testArg', 'tools/test.js']), {
      command: 'node',
      args: ['tools/test.js'],
    });
  });

  test('both spellings together collect into one ordered list', () => {
    assert.deepEqual(testCommandFor(['--test-command', 'node', '--test-arg', 'one', '--testArg', 'two']), {
      command: 'node',
      args: ['one', 'two'],
    });
    assert.deepEqual(testCommandFor(['--test-command', 'node', '--testArg', 'one', '--test-arg', 'two']), {
      command: 'node',
      args: ['one', 'two'],
    });
  });
});

describe('Q. a malformed or empty test argument is reported, never dropped', () => {
  // E. Every one of these used to be accepted and ignored, which is how a bare
  // command could be recorded as a passing test.
  test('a --test-arg with no value is refused', () => {
    assert.throws(() => testCommandFor(['run', 'C:/work/project', '--test-command', 'node', '--test-arg']), /--test-arg requires a value/);
  });

  test('a --test-arg followed by another option is refused and does not eat it', () => {
    assert.throws(
      () => testCommandFor(['run', 'C:/work/project', '--test-command', 'node', '--test-arg', '--json']),
      /--test-arg requires a value/
    );
    assert.throws(() => parseArgs(['--test-arg', '--json']), /--test-arg requires a value/);
  });

  test('an argument that begins with -- is refused in the space form, and says how to write it', () => {
    // The parser reads any token starting with -- as an option, so a value like
    // --test cannot be taken after a space. That is reported rather than
    // silently discarded, and the message names the form that does work.
    assert.throws(
      () => testCommandFor(['--test-command', 'node', '--test-arg', '--test']),
      /an argument may not begin with "--"; write it as --test-arg=<arg>/
    );
    assert.throws(
      () => testCommandFor(['--test-command', 'node', '--testArg', '--test']),
      /write it as --test-arg=<arg>/
    );
  });

  test('an empty or whitespace-only argument is refused', () => {
    for (const value of ['', '   ']) {
      assert.throws(
        () => testCommandFor(['--test-command', 'node', '--test-arg', value]),
        /--test-arg requires a non-empty value/
      );
    }
  });

  test('a test argument without a test command is refused', () => {
    assert.throws(
      () => testCommandFor(['run', 'C:/work/project', '--test-arg', 'tools/test.js']),
      /--test-arg requires --test-command/
    );
  });

  test('an empty or valueless test command is refused rather than silently ignored', () => {
    assert.throws(() => testCommandFor(['--test-command', '']), /--test-command requires a value/);
    assert.throws(() => testCommandFor(['run', 'C:/work/project', '--test-command']), /--test-command requires a value/);
    assert.throws(
      () => testCommandFor(['--test-command', '--json']),
      /--test-command requires a value/
    );
  });

  test('nothing to parse at all is safe', () => {
    assert.deepEqual(parseArgs([]), { positional: [], flags: {} });
    assert.equal(testCommandFor([]), null);
  });
});

describe('R. the generated controlled test command really contains the arguments', () => {
  test('the bare configured command exits zero, which is why dropping the arguments was dangerous', () => {
    // With the arguments lost, the test command is `node` alone: it exits 0 at
    // once without running anything, and AR17 records that as a passing test.
    const bare = spawnSync(NODE, [], { encoding: 'utf8' });
    assert.equal(bare.status, 0, 'a bare node is a vacuous pass');
  });

  // F. The whole path, from the documented option text to the child process.
  test('the documented arguments reach the real controlled test run', async () => {
    const root = tmpRoot();
    writeExecutableProject(root);
    planProject(root);

    const command = testCommandFor([
      'run',
      root,
      '--test-command',
      NODE,
      '--test-arg',
      'test/add.test.js',
    ]);
    const result = await runProject(root, { createExecutor: workerFactory(root), testCommand: command });

    assert.equal(result.packages[0].test.status, 'PASSED', `test failed: ${JSON.stringify(result.packages[0].test)}`);
    assert.equal(result.packages[0].finalState, 'PASSED');

    const evidence = testEvidence(root);
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].body.command, NODE);
    assert.deepEqual(evidence[0].body.args, ['test/add.test.js'], 'the evidence must record the argument that was supplied');
    assert.match(evidence[0].body.stdout, /adds two numbers/, 'the supplied argument really selected the test');
  });

  test('every repeated argument is recorded, in order, on the command that ran', async () => {
    const root = tmpRoot();
    writeExecutableProject(root);
    planProject(root);

    const command = testCommandFor([
      'run',
      root,
      '--test-command',
      NODE,
      '--test-arg',
      'tools/report.js',
      '--test-arg',
      'money',
      '--test-arg',
      'ledger',
    ]);
    assert.deepEqual(command, { command: NODE, args: ['tools/report.js', 'money', 'ledger'] });

    const result = await runProject(root, { createExecutor: workerFactory(root), testCommand: command });

    // The arguments point at a runner this project does not have, so the test
    // must fail: proof that the arguments were used, not dropped.
    assert.notEqual(result.packages[0].test.status, 'PASSED');
    assert.notEqual(result.packages[0].finalState, 'PASSED');

    const evidence = testEvidence(root);
    assert.equal(evidence[0].body.command, NODE);
    assert.deepEqual(evidence[0].body.args, ['tools/report.js', 'money', 'ledger']);
    assert.equal(evidence[0].body.exitCode !== 0, true, 'a missing runner is a real non-zero exit');
  });

  test('a test command with no arguments still runs the command it was given', async () => {
    const root = tmpRoot();
    writeExecutableProject(root);
    planProject(root);

    const command = testCommandFor(['run', root, '--test-command', NODE, '--test-arg', 'test/add.test.js']);
    const noArgs = { ...command, args: [] };
    const result = await runProject(root, { createExecutor: workerFactory(root), testCommand: noArgs });

    // Bare node exits zero, so this is exactly the vacuous pass the defect
    // produced: it is only acceptable when the caller really asked for it.
    assert.equal(result.packages[0].test.status, 'PASSED');
    assert.deepEqual(testEvidence(root)[0].body.args, []);
    assert.match(readFileSync(join(root, 'package.json'), 'utf8'), /"test": "node --test test\/add\.test\.js"/);
  });

// The real case the attached form exists for: a flag plus a file, such as
// `node --test <file>`. The flag has to reach the child process, or the run
// degenerates to bare node, which exits zero without running anything.
//
// The flag used here is not --test itself: this suite runs under `node --test`,
// so the child inherits NODE_TEST_CONTEXT and node then refuses to run test files
// recursively ("skipping running files"), which would be a vacuous pass produced
// by the test environment rather than by anything AR17 did.
test('an argument beginning with -- reaches the real controlled test run', async () => {
    const root = tmpRoot();
    writeExecutableProject(root);
    planProject(root);

    const command = testCommandFor([
      'run',
      root,
      '--test-command',
      NODE,
      '--test-arg=--test-reporter=spec',
      '--test-arg',
      'test/add.test.js',
    ]);
    assert.deepEqual(command, { command: NODE, args: ['--test-reporter=spec', 'test/add.test.js'] });

    const result = await runProject(root, { createExecutor: workerFactory(root), testCommand: command });

    assert.equal(result.packages[0].test.status, 'PASSED', `test failed: ${JSON.stringify(result.packages[0].test)}`);
    assert.equal(result.packages[0].finalState, 'PASSED');

    const evidence = testEvidence(root);
    assert.equal(evidence[0].body.command, NODE);
    assert.deepEqual(
      evidence[0].body.args,
      ['--test-reporter=spec', 'test/add.test.js'],
      'the flag argument must be recorded as an argument'
    );
    assert.equal(evidence[0].body.exitCode, 0);
    // Depending on the surrounding runner, node writes the test report to either
    // stream, so both are read.
    assert.match(
      `${evidence[0].body.stdout || ''}\n${evidence[0].body.stderr || ''}`,
      /adds two numbers/,
      'the flag and the file really ran the test'
    );
  });

  test('a file the flag names that does not exist fails, where bare node would pass', async () => {
    const root = tmpRoot();
    writeExecutableProject(root);
    planProject(root);

    const command = testCommandFor(['run', root, '--test-command', NODE, '--test-arg=--check', '--test-arg', 'test/missing.test.js']);
    assert.deepEqual(command, { command: NODE, args: ['--check', 'test/missing.test.js'] });

    const result = await runProject(root, { createExecutor: workerFactory(root), testCommand: command, recover: false });

    // Both the flag and the file were used: node refuses a file it cannot find.
    // With the arguments dropped, bare node exits zero and would pass.
    assert.notEqual(result.packages[0].test.status, 'PASSED');
    assert.notEqual(result.packages[0].finalState, 'PASSED');
    assert.equal(testEvidence(root)[0].body.exitCode !== 0, true);
  });

  test('a flag argument that the child rejects fails the test instead of passing vacuously', async () => {
    const root = tmpRoot();
    writeExecutableProject(root);
    planProject(root);

    // The flag is real and reaches node, which rejects it: proof the argument is
    // used. Bare node would have exited zero and been recorded as a pass.
    const command = testCommandFor(['run', root, '--test-command', NODE, '--test-arg=--not-a-real-node-flag']);
    assert.deepEqual(command, { command: NODE, args: ['--not-a-real-node-flag'] });

    const result = await runProject(root, { createExecutor: workerFactory(root), testCommand: command, recover: false });

    assert.notEqual(result.packages[0].test.status, 'PASSED');
    assert.notEqual(result.packages[0].finalState, 'PASSED');
    assert.equal(testEvidence(root)[0].body.args.length, 1);
  });
});

describe('S. the CLI process itself rejects the malformed spellings', () => {
  test('running ar17 with no command still prints the usage text', () => {
    const result = runCli([]);
    assert.equal(result.code, 2);
    assert.match(result.stdout, /usage: ar17 <command> \[options\]/);
    assert.match(result.stdout, /--test-arg <arg>\s+argument for --test-command \(repeatable\)/);
  });

  test('a --test-arg with no value stops the run and says why', () => {
    const result = runCli(['run', 'C:/work/project', '--test-command', 'node', '--test-arg']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /ar17: --test-arg requires a value/);
  });

  test('a --test-arg with no test command stops the run and says why', () => {
    const result = runCli(['run', 'C:/work/project', '--test-arg', 'tools/test.js']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /ar17: --test-arg requires --test-command <cmd>/);
  });

  test('the usage text names the attached form for an argument beginning with --', () => {
    const result = runCli([]);
    assert.match(result.stdout, /--test-arg=<arg>\s+the same, for an argument that begins with --/);
  });
});

// T. The CLI grammar has no end-of-options delimiter: any token beginning with
// "--" is read as an option. Rather than guess which tokens are values, the
// repeatable option accepts its value attached to the option itself
// (--test-arg=--test), which is split at the first "=" and needs no lookahead.
describe('T. an argument that begins with -- is attached to the option', () => {
  test('the attached form passes a value that begins with --', () => {
    assert.deepEqual(testCommandFor(['--test-command', 'node', '--test-arg=--test', '--test-arg', 'test/add.test.js']), {
      command: 'node',
      args: ['--test', 'test/add.test.js'],
    });
  });

  test('the attached form is identical for the alias spelling', () => {
    assert.deepEqual(testCommandFor(['--test-command', 'node', '--testArg=--test']), {
      command: 'node',
      args: ['--test'],
    });
  });

  test('both attached and space arguments collect into one ordered list', () => {
    assert.deepEqual(
      testCommandFor([
        '--test-command',
        'npm.cmd',
        '--test-arg=--silent',
        '--test-arg',
        'run',
        '--testArg=--if-present',
        '--test-arg',
        'test/x.test.js',
      ]),
      { command: 'npm.cmd', args: ['--silent', 'run', '--if-present', 'test/x.test.js'] }
    );
  });

  test('the value is everything after the first =, so = inside it is kept', () => {
    assert.deepEqual(testCommandFor(['--test-command', 'node', '--test-arg=--test-reporter=tap']), {
      command: 'node',
      args: ['--test-reporter=tap'],
    });
  });

  test('an attached value that looks like an AR17 option is an argument, not an option', () => {
    const { flags } = parseArgs(['--test-arg=--no-recover', '--test-arg=--json']);
    assert.deepEqual(flags['test-arg'], ['--no-recover', '--json']);
    assert.equal(flags.recover, undefined, '--no-recover was an argument, not a directive');
    assert.equal(flags.json, undefined, '--json was an argument, not a directive');
    assert.equal('json' in flags, false, 'no option key may be created from an attached value');
  });

  test('the attached form does not swallow the token after it', () => {
    const { flags } = parseArgs(['run', 'C:/work/project', '--test-arg=--test', '--json', '--no-recover']);
    assert.deepEqual(flags['test-arg'], ['--test']);
    assert.equal(flags.json, true);
    assert.equal(flags.recover, false);
  });

  test('an attached value with no test command is still refused', () => {
    assert.throws(() => testCommandFor(['run', 'C:/work/project', '--test-arg=--test']), /--test-arg requires --test-command/);
  });

  test('an empty attached value is refused', () => {
    assert.throws(() => testCommandFor(['--test-command', 'node', '--test-arg=']), /--test-arg requires a non-empty value/);
    assert.throws(
      () => testCommandFor(['--test-command', 'node', '--test-arg=   ']),
      /--test-arg requires a non-empty value/
    );
  });

  test('a bare -- is not a delimiter here and never becomes a test argument', () => {
    // The grammar has no end-of-options marker, and this hardening did not add
    // one: the attached form is the explicit way to pass a leading --.
    const { flags } = parseArgs(['--test-command', 'node', '--', 'test/add.test.js']);
    assert.equal('test-arg' in flags, false, 'the tokens after a bare -- are not AR17 test arguments');
    assert.deepEqual(testCommandFrom(flags), { command: 'node', args: [] });
  });

  test('no other option gained an attached value form', () => {
    // Only the repeatable option is split at "=". Every other option keeps the
    // grammar it had, so nothing else changes meaning here.
    const { flags } = parseArgs(['run', 'C:/work/project', '--max=2', '--test-command', 'node']);
    assert.equal(flags.max, undefined, '--max=2 was never a supported spelling');
    assert.deepEqual(testCommandFrom(flags), { command: 'node', args: [] });
  });

  test('the space form keeps its own behaviour for every other option', () => {
    const parsed = parseArgs([
      'run',
      'C:/work/project',
      '--spec',
      'a.spec.md',
      '--max',
      '2',
      '--only',
      'wp-0001,wp-0002',
      '--model',
      'm',
      '--timeout',
      '1000',
      '--opencode-command',
      'opencode.exe',
      '--json',
      '--no-recover',
      '--test-command',
      'node',
      '--test-arg=--test',
    ]);
    assert.deepEqual(parsed.positional, ['run', 'C:/work/project']);
    assert.equal(parsed.flags.spec, 'a.spec.md');
    assert.equal(parsed.flags.max, '2');
    assert.equal(parsed.flags.only, 'wp-0001,wp-0002');
    assert.equal(parsed.flags.model, 'm');
    assert.equal(parsed.flags.timeout, '1000');
    assert.equal(parsed.flags['opencode-command'], 'opencode.exe');
    assert.equal(parsed.flags.json, true);
    assert.equal(parsed.flags.recover, false);
    assert.deepEqual(testCommandFrom(parsed.flags), { command: 'node', args: ['--test'] });
  });

  test('the CLI process passes an argument beginning with -- through to the test command', () => {
    // The alias spelling reaches the project layer rather than the parser, so a
    // parse error would be reported instead. Here the project simply does not
    // exist, which is the first real check after parsing.
    const result = runCli(['run', 'C:/work/project', '--test-command', 'node', '--test-arg=--test']);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /--test-arg requires/);
    assert.match(result.stderr, /no AR17 project/);
  });
});
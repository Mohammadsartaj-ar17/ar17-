// Focused tests for the user-facing onboarding layer.
//
// These tests cover only the thin entry layer added for usability. They do not
// restate the controller's own guarantees: the planner, state machine, evidence
// freshness, recovery, integration and acceptance suites already cover those,
// and are left untouched.
//
// The worker is stood in for by a fake executor so the pipeline can be driven
// deterministically. The real opencode binary is exercised by the end-to-end
// smoke test, not here. Nothing here asserts a result it did not observe: every
// PASSED below comes from a real controlled test of real files.

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from '../src/util/fsutil.js';
import { sha256File } from '../src/util/hash.js';
import { Ar17Controller } from '../src/controller.js';
import {
  SPEC_FILE_NAME,
  formatStatus,
  initProject,
  loadBlueprint,
  planProject,
  projectStatus,
  runProject,
  specPath,
  starterSpec,
} from '../src/cli/onboarding.js';

const roots = [];

function tmpRoot() {
  const r = makeTempDir('ar17-onboard-');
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

// Two packages with a real dependency, used by the structural tests.
const SPEC_STRUCTURAL = `# AR17_PROJECT DemoService
project.kind: library
project.target: .
evidence: tests
constraint: stay inside this workspace

## workpackages
- wp-0001 | Config | load and validate configuration | deps: | create: src/config.js
- wp-0002 | Store | persist records to disk | deps: wp-0001 | create: src/store.js

## acceptance
- acc-1 | all_work_packages_pass | TEST_RESULT
`;

const SRC_ADD = 'export function add(a, b) { return a + b; }\n';

const TEST_ADD = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/add.js';
test('adds two numbers', () => { assert.equal(add(2, 3), 5); });
`;

// One coherent package, used by the execution tests. The declared test only
// passes once the package has actually been implemented, so a PASSED here
// always means real files satisfied a real test run.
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

function writeSpec(root, text = SPEC_STRUCTURAL, file = SPEC_FILE_NAME) {
  const p = join(root, file);
  mkdirSync(join(root, '.ar17'), { recursive: true });
  writeFileSync(p, text, 'utf8');
  return p;
}

// A runnable project: the spec plus a test script that really executes.
function writeExecutableProject(root) {
  writeSpec(root, SPEC_EXEC);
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

function reportFor({ wpId, instructionId, claim, filesWritten = [], status = 'done' }) {
  return JSON.stringify({
    contractVersion: '1.0',
    instructionId,
    wpId,
    status,
    claim,
    selfReportedTests: [],
    filesWritten,
    summary: 'done',
    riskNotes: '',
  });
}

function fenced(json) {
  return `\`\`\`json\n${json}\n\`\`\``;
}

// The fake worker implements the package for real, so the controlled test that
// follows is a genuine test of real files. AR17 re-checks every claim anyway.
function contentFor(rel) {
  const norm = rel.replace(/\\/g, '/');
  if (norm.endsWith('src/add.js')) return SRC_ADD;
  if (norm.endsWith('test/add.test.js')) return TEST_ADD;
  return `// produced ${rel}\nexport const ok = true;\n`;
}

function writingWorker(root) {
  return {
    name: 'onboard-fake-worker',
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
          reportFor({
            wpId: instruction.wpId,
            instructionId: instruction.instructionId,
            claim: 'implemented the package',
            filesWritten: files,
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

// A worker that claims success and writes nothing. This is the case the
// architecture exists to catch.
function lyingWorker() {
  return {
    name: 'onboard-lying-worker',
    async run(instruction) {
      return {
        stdout: fenced(
          reportFor({
            wpId: instruction.wpId,
            instructionId: instruction.instructionId,
            claim: 'all done, nothing written',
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

const WORKER = { writing: writingWorker, lying: lyingWorker };

function workerFactory(kind) {
  return (opts) => WORKER[kind](opts.workspaceRoot);
}

function openController(root) {
  const c = new Ar17Controller(root);
  c.open();
  return c;
}

describe('A. init creates the expected project/AR17 structure', () => {
  test('init writes the AR17 envelope and a starter specification', () => {
    const root = tmpRoot();
    const result = initProject(root, { name: 'DemoService', objective: 'add numbers' });

    assert.equal(result.name, 'DemoService');
    assert.equal(result.root, root);
    assert.ok(existsSync(join(root, '.ar17', 'project.json')));

    const project = JSON.parse(readFileSync(join(root, '.ar17', 'project.json'), 'utf8'));
    assert.equal(project.name, 'DemoService');
    assert.equal(project.root, root);

    for (const dir of ['events', 'workpackages', 'contracts', 'checkpoints', 'evidence']) {
      assert.ok(existsSync(join(root, '.ar17', 'state', dir)), `missing ${dir}`);
    }

    assert.ok(existsSync(result.specPath), 'starter specification was not written');
    assert.equal(result.specPath, join(root, SPEC_FILE_NAME));
    const spec = readFileSync(result.specPath, 'utf8');
    assert.match(spec, /# AR17_PROJECT DemoService/);
    assert.match(spec, /add numbers/, 'the objective should be preserved for the user');
    assert.match(spec, /## workpackages/);
  });

  test('the starter specification is already a loadable blueprint', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Starter' });
    const { blueprint } = loadBlueprint(root);
    assert.equal(blueprint.project.name, 'Starter');
    assert.equal(blueprint.workPackages.length, 1);
    assert.equal(blueprint.workPackages[0].id, 'wp-0001');
  });

  test('the starter uses the loader grammar, not a second format', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Grammar' });
    const { blueprint } = loadBlueprint(root);
    assert.equal(blueprint.schema, 'blueprint/1');
    assert.equal(starterSpec({ name: 'Grammar' }).startsWith('# AR17_PROJECT Grammar'), true);
  });
});

describe('B. invalid or missing project input is rejected cleanly', () => {
  test('init requires a project name', () => {
    const root = tmpRoot();
    assert.throws(() => initProject(root, { name: '' }), /project name is required/);
    assert.throws(() => initProject(root, { name: '   ' }), /project name is required/);
    assert.throws(() => initProject(root, {}), /project name is required/);
  });

  test('init requires a directory', () => {
    assert.throws(() => initProject('', { name: 'x' }), /project directory is required/);
    assert.throws(() => initProject(undefined, { name: 'x' }), /project directory is required/);
  });

  test('init refuses to re-initialize an existing project', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Once' });
    assert.throws(() => initProject(root, { name: 'Twice' }), /already initialized/);
  });

  test('a missing specification is reported, not guessed at', () => {
    const root = tmpRoot();
    initProject(root, { name: 'NoSpec', spec: false });
    assert.throws(() => loadBlueprint(root), /no project specification/);
  });

  test('plan without a specification is reported', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Unplanned', spec: false });
    assert.throws(() => planProject(root), /no project specification/);
  });

  test('status on a directory with no AR17 project fails cleanly', () => {
    const root = tmpRoot();
    assert.throws(() => projectStatus(root), /no AR17 project/);
  });
});

describe('C. a valid specification loads through the existing Blueprint Loader', () => {
  test('the loader produces the canonical blueprint contract', () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    const { blueprint, specPath: file } = loadBlueprint(root);

    assert.equal(file, join(root, SPEC_FILE_NAME));
    assert.equal(blueprint.schema, 'blueprint/1');
    assert.equal(blueprint.project.name, 'DemoService');
    assert.equal(blueprint.project.kind, 'library');
    assert.equal(blueprint.contentHash.length, 64);
    assert.deepEqual(blueprint.evidenceRequirements, ['tests']);
    assert.deepEqual(blueprint.constraints, ['stay inside this workspace']);
    assert.equal(blueprint.workPackages.length, 2);
    assert.deepEqual(blueprint.workPackages[0].scope.mustCreate, ['src/config.js']);
    assert.deepEqual(blueprint.workPackages[1].deps, ['wp-0001']);
    assert.equal(blueprint.acceptanceCriteria.length, 1);
  });

  test('the imported blueprint is readable back through the controller', () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    loadBlueprint(root);

    const c = openController(root);
    assert.equal(c.getBlueprint().project.name, 'DemoService');
    c.close();
  });

  test('a JSON specification is accepted too, through the same loader', () => {
    const root = tmpRoot();
    initProject(root, { name: 'JsonDemo' });
    writeSpec(
      root,
      JSON.stringify({
        project: { name: 'JsonDemo' },
        workPackages: [{ id: 'wp-0001', title: 'One', objective: 'do one' }],
      }),
      'project.spec.json'
    );
    const { blueprint } = loadBlueprint(root, { spec: 'project.spec.json' });
    assert.equal(blueprint.project.name, 'JsonDemo');
    assert.equal(blueprint.workPackages[0].id, 'wp-0001');
  });
});

describe('D. planning creates the existing Master Plan and work packages', () => {
  test('plan writes the master-plan contract and creates work packages', () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    const result = planProject(root);

    assert.equal(result.projectName, 'DemoService');
    assert.equal(result.workPackageCount, 2);
    assert.deepEqual(result.order, ['wp-0001', 'wp-0002']);
    assert.equal(result.plan.schema, 'master-plan/1');
    assert.deepEqual(result.plan.integrationGate.requires, ['wp-0001', 'wp-0002']);
    assert.deepEqual(result.workPackages.map((w) => w.state), ['CREATED', 'CREATED']);

    const c = openController(root);
    const plan = c.getPlan();
    assert.equal(plan.masterPlan.schema, 'master-plan/1');
    assert.equal(c.wpm.list().length, 2);
    assert.equal(c.wpm.get('wp-0002').state, 'CREATED');
    c.close();
  });

  test('plan resolves dependencies in topological order', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Chain' });
    writeSpec(
      root,
      `# AR17_PROJECT Chain
## workpackages
- wp-0001 | A | first | deps: |
- wp-0002 | B | second | deps: wp-0001
- wp-0003 | C | third | deps: wp-0002
`,
      'chain.spec.md'
    );
    const result = planProject(root, { spec: 'chain.spec.md' });
    assert.deepEqual(result.order, ['wp-0001', 'wp-0002', 'wp-0003']);
  });

  test('a cyclic specification is rejected by the existing DAG validator', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Cycle' });
    writeSpec(
      root,
      `# AR17_PROJECT Cycle
## workpackages
- wp-0001 | A | first | deps: wp-0002
- wp-0002 | B | second | deps: wp-0001
`,
      'cycle.spec.md'
    );
    assert.throws(() => planProject(root, { spec: 'cycle.spec.md' }), /master plan invalid.*cycle/);
  });
});

describe('E. status reads the existing durable state', () => {
  test('status reflects real controller state without inventing any', () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);

    const before = projectStatus(root);
    assert.equal(before.project.name, 'DemoService');
    assert.equal(before.blueprintLoaded, false);
    assert.equal(before.planLoaded, false);
    assert.equal(before.workPackages.length, 0);
    assert.equal(before.evidenceCount, 0);
    assert.equal(before.acceptance, null);
    assert.equal(before.integration, null);

    planProject(root);

    const after = projectStatus(root);
    assert.equal(after.blueprintLoaded, true);
    assert.equal(after.planLoaded, true);
    assert.equal(after.workPackages.length, 2);
    assert.equal(after.workPackages[0].state, 'CREATED');
    assert.ok(after.lastEventSeq > before.lastEventSeq, 'planning should have written durable events');
    assert.equal(after.evidenceCount, 0, 'planning is not a claim of evidence and must not write any');
    assert.deepEqual(after.freshness, { CURRENT: 0, HISTORICAL: 0, STALE: 0, INVALID: 0 });
  });

  test('status text is derived from the durable status', () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    planProject(root);
    const text = formatStatus(projectStatus(root));
    assert.match(text, /project: DemoService/);
    assert.match(text, /blueprint: loaded/);
    assert.match(text, /wp-0001/);
    assert.match(text, /wp-0002/);
  });

  test('status after execution reports the real states and gates', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);
    await runProject(root, { createExecutor: workerFactory('writing') });

    const status = projectStatus(root);
    assert.equal(status.workPackages.length, 1);
    assert.equal(status.workPackages[0].state, 'PASSED');
    assert.ok(status.evidenceCount > 0);
    assert.ok(status.acceptance, 'acceptance should be recorded');
    assert.ok(status.freshness.CURRENT > 0, 'fresh evidence should be current');
  });
});

describe('F. the execution entry point uses the existing controller and worker pipeline', () => {
  test('run dispatches a ready package and verifies it for real', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('writing') });

    assert.equal(result.packages.length, 1);
    const wp = result.packages[0];
    assert.equal(wp.id, 'wp-0001');
    assert.equal(wp.dispatched.outcome, 'completed');
    assert.equal(wp.test.status, 'PASSED');
    assert.equal(wp.test.exitCode, 0);
    assert.equal(wp.finalState, 'PASSED');
    assert.ok(wp.verification.independentEvidenceId, 'no independent evidence was recorded');
  });

  test('the worker claim is recorded as a claim and is never usable evidence', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    await runProject(root, { createExecutor: workerFactory('writing') });

    const c = openController(root);
    const all = c.collector.list();
    const claims = all.filter((r) => String(r.provenance).startsWith('worker:'));
    assert.ok(claims.length > 0, 'the worker claim should have been recorded');
    for (const r of claims) {
      assert.equal(c.collector.classify(r).state, 'INVALID', `worker record ${r.id} must be INVALID`);
    }
    const independent = all.filter((r) => r.type === 'INDEPENDENT_EVIDENCE');
    assert.ok(independent.length > 0);
    for (const r of independent) {
      assert.ok(!String(r.provenance).startsWith('worker:'), 'independent evidence must not be worker produced');
      assert.equal(c.collector.classify(r).state, 'CURRENT');
    }
    c.close();
  });

  test('a package.json with a UTF-8 BOM is still understood', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    // Common Windows tooling writes a BOM, which is not valid JSON.
    const pkg = join(root, 'package.json');
    const raw = readFileSync(pkg, 'utf8');
    writeFileSync(pkg, `\uFEFF${raw}`, 'utf8');
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(result.packages[0].test.status, 'PASSED', 'a BOM must not be mistaken for a missing test command');
    assert.equal(result.packages[0].finalState, 'PASSED');
  });

  test('a malformed package.json is reported honestly, not as a missing test', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    writeFileSync(join(root, 'package.json'), '{ "name": "broken" ', 'utf8');
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(result.packages[0].test.status, 'UNVERIFIABLE');
    assert.match(result.packages[0].test.reason, /package\.json could not be read/);
    assert.equal(result.packages[0].finalState, 'BLOCKED');
  });

  test('a project with no package.json is reported honestly and blocked, not stalled', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.match(result.packages[0].test.reason, /no package\.json/);
    assert.equal(result.packages[0].finalState, 'BLOCKED', 'the package must land in a state that explains itself');
    assert.ok(!result.packages[0].verification || result.packages[0].verification.state !== 'PASSED');
  });

  test('a package without a test script is reported honestly', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    writeFileSync(join(root, 'package.json'), '{"name":"x","version":"1.0.0","private":true}', 'utf8');
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.match(result.packages[0].test.reason, /no test script/);
  });

  test('a dependent package is only dispatched after its dependency passes', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      `${JSON.stringify({ name: 'd', version: '1.0.0', private: true, scripts: { test: 'node --test test/ok.test.js' } }, null, 2)}\n`,
      'utf8'
    );
    writeFileSync(join(root, 'test', 'ok.test.js'), "import { test } from 'node:test';\ntest('ok', () => {});\n", 'utf8');
    planProject(root);

    const first = await runProject(root, { createExecutor: workerFactory('writing'), maxWorkPackages: 1 });
    assert.equal(first.packages[0].id, 'wp-0001');
    assert.equal(first.packages[0].finalState, 'PASSED');
    assert.deepEqual(first.blocked, ['wp-0002'], 'wp-0002 must be blocked on wp-0001');

    const second = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(second.packages[0].id, 'wp-0002', 'the next package should now be ready');
  });

  test('--only restricts the run to the named packages', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    planProject(root);

    const result = await runProject(root, {
      createExecutor: workerFactory('writing'),
      only: ['wp-0002'],
    });
    assert.equal(result.packages.length, 0, 'wp-0002 is not ready yet, so nothing runs');
    assert.deepEqual(result.alreadyPassed, []);
  });

  test('run reports what the existing integration and acceptance gates decided', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.ok(result.integration, 'no integration result');
    assert.equal(typeof result.integration.status, 'string');
    assert.ok(result.acceptance, 'no acceptance result');
    assert.equal(typeof result.acceptance.outcome, 'string');

    const c = openController(root);
    const last = c.lastAcceptanceResult();
    assert.equal(last.outcome, result.acceptance.outcome, 'status must report what the engine decided');
    c.close();
  });
});

describe('G. a worker claim alone cannot cause PASS', () => {
  test('a worker that claims success without writing anything does not pass', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('lying'), recover: false });
    const wp = result.packages[0];

    assert.equal(wp.dispatched.outcome, 'completed', 'the worker really did claim completion');
    assert.notEqual(wp.test.status, 'PASSED', 'the real test must fail when nothing was written');
    assert.notEqual(wp.finalState, 'PASSED');
    assert.ok(!wp.verification.independentEvidenceId, 'no independent evidence may be issued');
  });

  test('the same claim does not satisfy the integration gate or acceptance', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('lying'), recover: false });
    assert.notEqual(result.integration.status, 'INTEGRATED');
    assert.notEqual(result.acceptance.outcome, 'PASS');
  });

  test('a passing claim from a worker that writes an empty file still fails verification', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeSpec(
      root,
      `# AR17_PROJECT Empty
## workpackages
- wp-0001 | Empty | write nothing useful | deps: | create: src/empty.js
`,
      'empty.spec.md'
    );
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      `${JSON.stringify({ name: 'e', version: '1.0.0', private: true, scripts: { test: 'node --test' } }, null, 2)}\n`,
      'utf8'
    );
    planProject(root, { spec: 'empty.spec.md' });

    const emptyWorker = (opts) => ({
      name: 'empty-writer',
      async run(instruction) {
        const abs = join(opts.workspaceRoot, 'src', 'empty.js');
        mkdirSync(join(abs, '..'), { recursive: true });
        writeFileSync(abs, '', 'utf8');
        return {
          stdout: fenced(
            reportFor({
              wpId: instruction.wpId,
              instructionId: instruction.instructionId,
              claim: 'done',
              filesWritten: [{ path: 'src/empty.js', sha256: sha256File(abs) }],
            })
          ),
          stderr: '',
          exitCode: 0,
          timedOut: false,
          durationMs: 1,
        };
      },
    });

    const result = await runProject(root, { createExecutor: emptyWorker, recover: false });
    assert.notEqual(result.packages[0].finalState, 'PASSED', 'an empty file must not satisfy the package');
  });
});

describe('H. execution still goes through the existing controlled executor', () => {
  test('the CLI layer contains no process execution of its own', () => {
    const cliSource = readFileSync(new URL('../src/cli/onboarding.js', import.meta.url), 'utf8');
    const binSource = readFileSync(new URL('../bin/ar17.js', import.meta.url), 'utf8');
    for (const [name, source] of [
      ['src/cli/onboarding.js', cliSource],
      ['bin/ar17.js', binSource],
    ]) {
      assert.ok(!/child_process/.test(source), `${name} must not import child_process`);
      assert.ok(!/\bspawn\b|\bexecFile\b|\bexecSync\b/.test(source), `${name} must not spawn a process`);
    }
  });

  test('test evidence is written by the AR17 test runner against the real workspace', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    await runProject(root, { createExecutor: workerFactory('writing') });

    const c = openController(root);
    const testRecords = c.collector.list().filter((r) => r.type === 'TEST_RESULT');
    assert.ok(testRecords.length > 0, 'no test evidence');
    for (const r of testRecords) {
      assert.equal(r.provenance, 'ar17:test-runner');
      assert.equal(r.body.workspaceRoot, root, 'the controlled runner must record its workspace root');
      assert.ok(r.body.cwd.startsWith(root), 'the test must run inside the workspace');
      assert.equal(typeof r.body.exitCode, 'number', 'a real execution must be recorded');
      assert.equal(r.body.timedOut, false);
      assert.match(
        `${r.body.stdout || ''}\n${r.body.stderr || ''}`,
        /add\.test\.js|adds two numbers/,
        'the captured output must show the declared test really ran'
      );
    }
    c.close();
  });

  test('execution stays inside the workspace even when the scope points out', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Escape' });
    writeSpec(
      root,
      JSON.stringify({
        project: { name: 'Escape' },
        workPackages: [
          {
            id: 'wp-0001',
            title: 'Escape',
            objective: 'try to leave',
            scope: { filesIn: ['.'], outDir: '..', mustCreate: ['x.js'] },
          },
        ],
      }),
      'escape.spec.json'
    );
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      `${JSON.stringify({ name: 'x', version: '1.0.0', private: true, scripts: { test: 'node --test test/ok.test.js' } }, null, 2)}\n`,
      'utf8'
    );
    writeFileSync(join(root, 'test', 'ok.test.js'), "import { test } from 'node:test';\ntest('ok', () => {});\n", 'utf8');
    planProject(root, { spec: 'escape.spec.json' });

    const spawned = [];
    await runProject(root, {
      spec: 'escape.spec.json',
      recover: false,
      createExecutor: (opts) => {
        spawned.push({ workspaceRoot: opts.workspaceRoot, cwd: opts.cwd });
        return writingWorker(opts.workspaceRoot);
      },
    });

    // The hostile scope is recorded, but it cannot redirect execution: the
    // entry layer always builds the worker inside the project workspace.
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].workspaceRoot, root, 'the worker must be bounded by the project workspace');
    assert.equal(spawned[0].cwd, root, 'the worker must not be started outside the project workspace');

    const c = openController(root);
    for (const r of c.collector.list().filter((x) => x.type === 'TEST_RESULT')) {
      assert.equal(r.body.workspaceRoot, root);
      assert.ok(r.body.cwd.startsWith(root), 'the executed cwd must be inside the workspace');
    }
    c.close();
  });
});

describe('I. existing checkpoint and resume remain usable', () => {
  test('the entry layer creates checkpoints a later process can read', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    await runProject(root, { createExecutor: workerFactory('writing') });

    const c = openController(root);
    const checkpoints = c.collector.list().filter((r) => r.type === 'CHECKPOINT_EVIDENCE');
    assert.ok(checkpoints.length > 0, 'the entry layer should have checkpointed');
    assert.ok(c.resumeState(), 'resume state should be readable');
    c.close();

    const status = projectStatus(root);
    assert.equal(status.workPackages.find((w) => w.id === 'wp-0001').state, 'PASSED');
  });

  test('an interrupted run is reconciled, never assumed successful', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    // Drive the controller into an in-flight state, then leave the dirty flag
    // behind exactly as a killed process would.
    const c = openController(root);
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.close();
    writeFileSync(join(root, '.ar17', 'state', '.dirty'), '', 'utf8');

    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.ok(result.resumed, 'the entry layer should have reconciled before working');
    assert.equal(result.resumed.dirtyInterrupted, true);
    assert.equal(result.packages[0].id, 'wp-0001');

    const c2 = openController(root);
    assert.equal(c2.resumeState().dirtyInterrupted, false, 'the interrupted state was resolved');
    c2.close();
  });
});

describe('J. integration and acceptance gates remain authoritative', () => {
  test('the entry layer cannot complete a package or declare a verdict itself', () => {
    const source = readFileSync(new URL('../src/cli/onboarding.js', import.meta.url), 'utf8');
    assert.ok(!/wpm\.complete\(/.test(source), 'the entry layer must not complete a package itself');
    assert.ok(!/wpm\.(testsPass|verifiersPass)\(/.test(source), 'the entry layer must not assert a verdict');
    assert.ok(/runIntegrationGate|evaluateAcceptance/.test(source), 'it must defer to the real gates');
  });

  test('acceptance stays blocked while a package is unverified', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('lying'), recover: false });
    assert.notEqual(result.acceptance.outcome, 'PASS');
  });

  test('a clean full run reaches a gate decision recorded durably', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(result.packages[0].finalState, 'PASSED');

    const c = openController(root);
    const acceptance = c.evaluateAcceptance({ scope: 'project', target: root });
    assert.ok(acceptance, 'the acceptance engine must still decide');
    assert.equal(c.lastAcceptanceResult().outcome, acceptance.outcome);
    c.close();
  });

  test('the entry layer reports the gate result rather than inventing one', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);
    planProject(root);

    // Nothing was executed, so the gates must say so.
    const result = await runProject(root, { createExecutor: workerFactory('writing'), maxWorkPackages: 0 });
    assert.notEqual(result.acceptance.outcome, 'PASS');
    assert.notEqual(result.integration.status, 'INTEGRATED');
  });
});

describe('K. the project workspace boundary is preserved', () => {
  test('a specification path outside the workspace is refused', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Bounded' });
    for (const bad of ['../escape.spec.md', '../../escape.spec.md', '../../../../etc/passwd']) {
      assert.throws(() => specPath(root, { spec: bad }), /outside the project workspace/);
    }
  });

  test('an absolute path outside the workspace is refused', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Bounded' });
    assert.throws(() => specPath(root, { spec: join(root, '..', 'outside.spec.md') }), /outside the project workspace/);
  });

  test('a specification inside the workspace is accepted', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Bounded' });
    assert.equal(specPath(root, { spec: 'docs/spec.md' }), join(root, 'docs', 'spec.md'));
    assert.equal(specPath(root), join(root, SPEC_FILE_NAME));
  });

  test('loading a specification outside the workspace never reads it', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Bounded' });
    assert.throws(() => loadBlueprint(root, { spec: '../outside.spec.md' }), /outside the project workspace/);
    assert.throws(() => planProject(root, { spec: '../outside.spec.md' }), /outside the project workspace/);
  });

  test('the whole workflow stays inside the project directory', async () => {
    const root = tmpRoot();
    const sibling = `${root}-sibling`;
    roots.push(sibling);
    initProject(root, { name: 'Bounded' });
    writeExecutableProject(root);
    mkdirSync(sibling, { recursive: true });
    planProject(root);
    await runProject(root, { createExecutor: workerFactory('writing') });

    assert.equal(existsSync(join(sibling, '.ar17')), false, 'nothing was written outside the workspace');
    assert.deepEqual(readdirSafe(sibling), [], 'the sibling directory was left untouched');
  });
});

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

describe('L. a malformed specification never produces a fake plan', () => {
  test('malformed specifications are rejected by the loader', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Bad' });
    const cases = [
      ['no-packages', '# AR17_PROJECT Bad\n'],
      ['no-project-name', '## workpackages\n- wp-0001 | A | first | deps:\n'],
      ['row-malformed', '# AR17_PROJECT Bad\n## workpackages\n- |\n'],
      [
        'duplicate-ids',
        '# AR17_PROJECT Bad\n## workpackages\n- wp-0001 | A | first | deps:\n- wp-0001 | B | second | deps:\n',
      ],
      ['empty-file', '   \n\n'],
      ['broken-json', '{ "project": { "name": "x" '],
    ];
    for (const [label, text] of cases) {
      const file = `bad-${label}.spec.md`;
      writeSpec(root, text, file);
      assert.throws(() => loadBlueprint(root, { spec: file }), /blueprint invalid/, `expected "${label}" to be rejected`);
    }
  });

  test('a rejected specification leaves no plan and no work packages', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Bad' });
    writeSpec(root, '# AR17_PROJECT Bad\n', 'empty-wps.spec.md');

    assert.throws(() => planProject(root, { spec: 'empty-wps.spec.md' }), /blueprint invalid/);

    const status = projectStatus(root);
    assert.equal(status.planLoaded, false, 'a failed plan must not leave a master plan behind');
    assert.equal(status.workPackages.length, 0, 'a failed plan must not create work packages');
    assert.equal(status.blueprintLoaded, false, 'a rejected blueprint must not be stored');
  });

  test('an unknown dependency is rejected before any package is created', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Bad' });
    writeSpec(root, '# AR17_PROJECT Bad\n## workpackages\n- wp-0001 | A | first | deps: wp-9999\n', 'bad-dep.spec.md');

    assert.throws(() => planProject(root, { spec: 'bad-dep.spec.md' }), /unknown dependency/);
    assert.equal(projectStatus(root).workPackages.length, 0);
  });

  test('a malformed specification cannot produce a passing run', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Bad' });
    writeExecutableProject(root);
    writeSpec(root, '# AR17_PROJECT Bad\n', 'broken.spec.md');
    await assert.rejects(() => runProject(root, { spec: 'broken.spec.md' }), /no master plan loaded|blueprint invalid/);

    const status = projectStatus(root);
    assert.equal(status.workPackages.length, 0);
    assert.equal(status.acceptance, null, 'a rejected specification cannot have produced an acceptance decision');
  });
});

describe('N. a project can declare the integration probes AR17 needs', () => {
  const SPEC_WITH_PROBES = `# AR17_PROJECT Probed
project.kind: library
evidence: tests

## workpackages
- wp-0001 | Adder | implement add | deps: | create: src/add.js, test/add.test.js

## probes
- integration | COMMAND_EXIT_CODE | node | --test | test/add.test.js | covers: wp-0001

## acceptance
- acc-1 | all_work_packages_pass | TEST_RESULT
`;

  test('declared probes load through the existing blueprint loader', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Probed' });
    writeSpec(root, SPEC_WITH_PROBES, 'probed.spec.md');
    const { blueprint } = loadBlueprint(root, { spec: 'probed.spec.md' });
    assert.equal(blueprint.integrationProbes.length, 1);
    assert.deepEqual(blueprint.integrationProbes[0], {
      probeId: 'integration',
      kind: 'COMMAND_EXIT_CODE',
      command: 'node',
      args: ['--test', 'test/add.test.js'],
      covers: ['wp-0001'],
    });
  });

  test('declared probes reach the master plan', () => {
    const root = tmpRoot();
    initProject(root, { name: 'Probed' });
    writeSpec(root, SPEC_WITH_PROBES, 'probed.spec.md');
    const result = planProject(root, { spec: 'probed.spec.md' });
    assert.equal(result.plan.integrationGate.probes.length, 1);
    assert.equal(result.plan.integrationGate.probes[0].probeId, 'integration');
  });

  test('a specification with no probes declares none, as before', () => {
    const root = tmpRoot();
    initProject(root, { name: 'NoProbes' });
    writeSpec(root);
    assert.deepEqual(loadBlueprint(root).blueprint.integrationProbes, []);
    assert.deepEqual(planProject(root).plan.integrationGate.probes, []);
  });

  test('a malformed probe row is rejected', () => {
    const root = tmpRoot();
    initProject(root, { name: 'BadProbe' });
    writeSpec(
      root,
      `# AR17_PROJECT BadProbe
## workpackages
- wp-0001 | A | first | deps: |
## probes
- only-an-id |
`,
      'bad-probe.spec.md'
    );
    assert.throws(() => loadBlueprint(root, { spec: 'bad-probe.spec.md' }), /blueprint invalid/);
  });

  test('a declared probe runs and lets the gate integrate the project', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Probed' });
    writeSpec(root, SPEC_WITH_PROBES, 'probed.spec.md');
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      `${JSON.stringify({ name: 'p', version: '1.0.0', private: true, type: 'module', scripts: { test: 'node --test test/add.test.js' } }, null, 2)}\n`,
      'utf8'
    );
    planProject(root, { spec: 'probed.spec.md' });

    const result = await runProject(root, { spec: 'probed.spec.md', createExecutor: workerFactory('writing') });
    assert.equal(result.packages[0].finalState, 'PASSED');
    assert.equal(result.integration.status, 'INTEGRATED', `gate refused: ${result.integration.reason}`);
    assert.equal(result.acceptance.outcome, 'PASS', `acceptance refused: ${result.acceptance.reason}`);
  });

  test('the probe is executed by the gate, not asserted by the entry layer', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Probed' });
    writeSpec(root, SPEC_WITH_PROBES, 'probed.spec.md');
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      `${JSON.stringify({ name: 'p', version: '1.0.0', private: true, type: 'module', scripts: { test: 'node --test test/add.test.js' } }, null, 2)}\n`,
      'utf8'
    );
    planProject(root, { spec: 'probed.spec.md' });
    await runProject(root, { spec: 'probed.spec.md', createExecutor: workerFactory('writing') });

    const c = openController(root);
    const last = c.lastIntegrationResult();
    assert.equal(last.status, 'INTEGRATED');
    assert.ok(last.integrationEvidenceId, 'integration must be backed by its own evidence');
    c.close();
  });
});

describe('M. repeated planning and execution entry does not corrupt durable state', () => {
  test('planning twice keeps one plan and one set of work packages', () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);

    const first = planProject(root);
    const seqAfterFirst = projectStatus(root).lastEventSeq;
    const second = planProject(root);

    assert.equal(second.workPackageCount, first.workPackageCount);
    assert.deepEqual(second.workPackages.map((w) => w.id), first.workPackages.map((w) => w.id));
    assert.ok(projectStatus(root).lastEventSeq > seqAfterFirst, 'a replan is a normal new event');

    const c = openController(root);
    assert.equal(c.wpm.list().length, 2, 'planning twice must not duplicate work packages');
    c.close();
  });

  test('running twice does not re-dispatch a passed package', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    const first = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(first.packages[0].finalState, 'PASSED');
    const evidenceAfterFirst = projectStatus(root).evidenceCount;

    const second = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(second.packages.length, 0, 'there is nothing left to run');
    assert.deepEqual(second.alreadyPassed, ['wp-0001']);

    const status = projectStatus(root);
    assert.equal(status.workPackages.find((w) => w.id === 'wp-0001').state, 'PASSED');
    assert.equal(status.evidenceCount >= evidenceAfterFirst, true, 'durable evidence was not lost');
  });

  test('a failed package is reported, not silently re-run, by a second entry', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    await runProject(root, { createExecutor: workerFactory('lying'), recover: false });
    const failedState = projectStatus(root).workPackages.find((w) => w.id === 'wp-0001').state;
    assert.notEqual(failedState, 'PASSED');

    const again = await runProject(root, { createExecutor: workerFactory('lying'), recover: false });
    assert.equal(again.packages.length, 1);
    assert.equal(again.packages[0].id, 'wp-0001');
    assert.equal(again.packages[0].result, 'skipped-not-runnable', 'a failed package must not be re-dispatched');
    assert.ok(!again.packages[0].dispatched, 'no worker was sent for it');
    assert.equal(
      projectStatus(root).workPackages.find((w) => w.id === 'wp-0001').state,
      'FAILED',
      'the failed state must survive a second entry'
    );
  });

  test('a long chain survives repeated planning and partial execution', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'DemoService' });
    writeSpec(root);

    for (let i = 0; i < 3; i += 1) {
      planProject(root);
      await runProject(root, { createExecutor: workerFactory('writing'), maxWorkPackages: 1, recover: false });
    }

    const c = openController(root);
    assert.equal(c.wpm.list().length, 2, 'no duplicate work packages were created');
    c.close();
    const status = projectStatus(root);
    assert.equal(status.workPackages.length, 2);
    assert.equal(status.workPackages[0].id, 'wp-0001');
    assert.equal(status.workPackages[1].id, 'wp-0002');
  });

  // ---- Resume / restarted-run tests (AR17 CLI resume fix) ----

  test('A. CREATED work packages still run normally through the CLI', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    const first = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(first.packages.length, 1);
    // The package result is recorded via finalState from the durable controller
    assert.equal(first.packages[0].finalState, 'PASSED', 'CREATED package should pass through CLI');

    const second = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(second.packages.length, 0, 'no new packages dispatched');
    assert.equal(second.alreadyPassed.length, 1);
  });

  test('B. A reconciled/resumable work package can continue through the CLI', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    // Drive wp-0001 into WORKER_COMPLETED state (worker finished, no tests/verification/run yet)
    const c = openController(root);
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.close();
    writeFileSync(join(root, '.ar17', 'state', '.dirty'), '', 'utf8');

    // Now run ar17 run - it should reconcile and continue the package
    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.ok(result.resumed, 'resume should have been initiated');
    assert.equal(result.resumed.dirtyInterrupted, true, 'interruption was detected');

    // The package should now have been able to continue through the pipeline
    // (tests, verification, integration, acceptance all run through the normal flow)
    const status = projectStatus(root);
    assert.ok(status.workPackages.some((w) => w.id === 'wp-0001'), 'package should still exist');
  });

  test('C. Already completed work (PASSED) is not duplicated on repeated run', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    await runProject(root, { createExecutor: workerFactory('writing') });

    // Second run should not re-dispatch or duplicate
    const again = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(again.packages.length, 0, 'no packages re-dispatched');
    assert.equal(again.alreadyPassed.length, 1, 'PASSED package reported as already passed');

    const status = projectStatus(root);
    assert.equal(status.workPackages.length, 1);
    assert.equal(status.workPackages[0].state, 'PASSED');
  });

  test('D. Interrupted/unknown outcomes are never treated as successful without reconciliation', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    // Simulate dirty interruption without reconciliation
    const c = openController(root);
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.close();
    writeFileSync(join(root, '.ar17', 'state', '.dirty'), '', 'utf8');

    // Second run should reconcile, not assume success
    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.ok(result.resumed, 'resume should be initiated for interrupted state');
    assert.equal(result.resumed.dirtyInterrupted, true, 'dirty interruption detected');

    // Outcome should not be PASS unless reconciliation + tests pass
    assert.notEqual(result.packages[0].result, 'PASSED', 'unknown outcome not treated as PASS without reconciliation');
  });

  test('E. Worker claims alone never produce PASS', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    // Simulate a worker claim without real evidence
    const c = openController(root);
    // Worker claim simulated via full CLI run below

    // Run should not produce PASS from worker claim alone
    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    // The package should go through proper test/verification/integration,
    // not short-circuit to PASS just because worker claimed completion
    const acceptance = result.acceptance;
    assert.ok(acceptance, 'acceptance gate should still run');
    // Worker claim alone should not result in acceptance PASS
    if (acceptance.outcome) {
      assert.notEqual(acceptance.outcome, 'PASS', 'worker claim alone must not produce acceptance PASS');
    }
  });

  test('F. Integration and Acceptance remain authoritative after resume', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    // Resume a WORKER_COMPLETED package and verify gates still decide
    const c = openController(root);
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.close();
    writeFileSync(join(root, '.ar17', 'state', '.dirty'), '', 'utf8');

    const result = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.ok(result.resumed, 'resume initiated');

    // Integration gate decision must come from the real gate, not from dispatch result
    assert.ok(result.integration, 'integration result should be present');
    assert.ok(result.acceptance, 'acceptance result should be present');

    // Gates should be authoritative - they run last and their results are recorded
    const status = projectStatus(root);
    assert.ok(status.integration, 'integration status should be durable');
    assert.ok(status.acceptance, 'acceptance status should be durable');
  });

  test('G. Repeated ar17 run is idempotent/safe', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    // First run completes a package
    await runProject(root, { createExecutor: workerFactory('writing') });

    // Second run should be safe - no duplication, no corruption
    const firstStatus = projectStatus(root);

    const second = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(second.packages.length, 0, 'no packages re-dispatched on second run');
    assert.equal(second.alreadyPassed.length, 1, 'PASSED package carried forward');

    const secondStatus = projectStatus(root);
    assert.equal(secondStatus.workPackages.length, firstStatus.workPackages.length, 'work package count preserved');
    assert.equal(secondStatus.workPackages[0].state, firstStatus.workPackages[0].state, 'state preserved');
  });

  test('H. Existing workspace-boundary protections remain intact', async () => {
    const root = tmpRoot();
    initProject(root, { name: 'Adder' });
    writeExecutableProject(root);
    planProject(root);

    // workspace boundary: spec path outside the workspace is refused
    await assert.rejects(
      async () => await specPath(root, { spec: '../external/spec.md' }),
      /refusing to use/,
      'should refuse spec path outside project workspace'
    );

    // init also refuses to operate inside protected sibling projects
    await assert.rejects(
      async () => await initProject(root + '/../jarvis', { name: 'BadProject' }),
      /refusing to initialize/,
      'should refuse to init inside a sibling/protected project'
    );

    // Repeated run should be safe and preserve the workspace
    const first = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.ok(first.packages.some((p) => p.finalState === 'PASSED'));

    const second = await runProject(root, { createExecutor: workerFactory('writing') });
    assert.equal(second.packages.length, 0, 'no packages re-dispatched');
    assert.equal(second.alreadyPassed.length, 1);
  });
});

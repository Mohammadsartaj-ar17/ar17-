import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ar17Controller } from '../src/controller.js';
import { makeTempDir, readJson } from '../src/util/fsutil.js';
import { sha256File, dumpHash } from '../src/util/hash.js';
import {
  AcceptanceEngine,
  ACCEPTANCE_SCHEMA,
  ACCEPTANCE_CONTRACT,
  ACCEPTANCE_PROVENANCE,
  ACCEPTANCE_OUTCOMES,
  ACCEPTANCE_STATUSES,
  ACCEPTANCE_FINDING_STATUSES,
  ACCEPTANCE_GATES,
  ACCEPTANCE_PREDICATES,
  validateAcceptanceRequest,
} from '../src/acceptance/acceptance-engine.js';
import { HAR } from '../src/constants.js';

const roots = [];
const NODE = process.execPath;
const REQUIRES = ['wp-0001', 'wp-0002'];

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
  for (const root of roots.splice(0)) removeAfterSettle(root);
});

function controller(prefix = 'ar17-acc-') {
  const root = makeTempDir(prefix);
  roots.push(root);
  const c = new Ar17Controller(root);
  c.initProject({ name: 'Acceptance', kind: 'cli' });
  c.open();
  return { root, c };
}

// ---------------------------------------------------------------------------
// a real two-package workspace: two dependent modules, an entry point, a real
// test tree, and a real regression suite. Nothing here is stubbed evidence.
// ---------------------------------------------------------------------------

const STORE_SRC = `'use strict';
const records = [];
function add(label, amount) {
  records.push({ label, amount });
  return records.length;
}
function total() {
  return records.reduce((sum, r) => sum + r.amount, 0);
}
module.exports = { add, total, count: () => records.length };
`;

const API_GOOD_SRC = `'use strict';
const store = require('./store.cjs');
function buildReport() {
  return { count: store.count(), total: store.total() };
}
module.exports = { buildReport };
`;

const API_BROKEN_SRC = `'use strict';
const store = require('./store.cjs');
const missing = require('./does-not-exist.cjs');
module.exports = { buildReport: () => ({ count: store.count(), total: store.total(), missing }) };
`;

const APP_SRC = `'use strict';
const store = require('./pkg/store.cjs');
const api = require('./pkg/api.cjs');
store.add('alpha', 2);
store.add('beta', 3);
const report = api.buildReport();
if (report.count !== 2 || report.total !== 5) {
  process.stderr.write('integrated report mismatch: ' + JSON.stringify(report) + '\\n');
  process.exit(3);
}
process.stdout.write('REPORT ' + report.count + ' ' + report.total + '\\n');
`;

const INTEGRATION_TEST_SRC = `'use strict';
const assert = require('node:assert/strict');
const store = require('../pkg/store.cjs');
const api = require('../pkg/api.cjs');
store.add('x', 4);
store.add('y', 5);
const report = api.buildReport();
assert.equal(report.count, 2);
assert.equal(report.total, 9);
process.stdout.write('INTEGRATION_OK\\n');
`;

const REGRESSION_TEST_SRC = `'use strict';
const assert = require('node:assert/strict');
const store = require('../pkg/store.cjs');
assert.equal(store.total(), 0, 'a fresh store must total zero (established behavior)');
store.add('r', 7);
assert.equal(store.total(), 7);
process.stdout.write('REGRESSION_OK\\n');
`;

const REGRESSION_BROKEN_SRC = `'use strict';
const assert = require('node:assert/strict');
const store = require('../pkg/store.cjs');
assert.equal(store.total(), 0, 'a fresh store must total zero (established behavior)');
store.add('r', 7);
assert.equal(store.total(), 0, 'established total() behavior regressed');
process.stdout.write('REGRESSION_OK\\n');
`;

function writeFixture(root, { api = API_GOOD_SRC, regression = REGRESSION_TEST_SRC } = {}) {
  mkdirSync(join(root, 'pkg'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'pkg', 'store.cjs'), STORE_SRC, 'utf8');
  writeFileSync(join(root, 'pkg', 'api.cjs'), api, 'utf8');
  writeFileSync(join(root, 'app.cjs'), APP_SRC, 'utf8');
  writeFileSync(join(root, 'test', 'integration.cjs'), INTEGRATION_TEST_SRC, 'utf8');
  writeFileSync(join(root, 'test', 'regression.cjs'), regression, 'utf8');
}

function fileExistsTest(wpId, path) {
  return {
    testId: `pkg-test-${wpId}`,
    command: NODE,
    args: [
      '-e',
      `require('node:assert/strict').ok(require('node:fs').existsSync(${JSON.stringify(path)}))`,
    ],
    cwd: null,
    timeoutMs: 10000,
  };
}

// One real work package through the real pipeline: created -> ready -> assigned
// -> started -> implementation complete -> real controlled test -> real
// independent verification -> PASSED.
async function passWorkPackage(c, root, wpId, { deps = [], mustCreate = [] } = {}) {
  c.wpm.create({
    id: wpId,
    title: `title-${wpId}`,
    objective: `objective-${wpId}`,
    deps,
    defOfDone: ['independent_tests_pass', 'independent_file_check'],
    scope: { filesIn: ['.'], outDir: '.', mustCreate },
  });
  c.wpm.makeReady(wpId, { depsResolved: true });
  c.wpm.assign(wpId);
  c.wpm.start(wpId);
  c.wpm.complete(wpId);
  const test = await c.runControlledTest(wpId, {
    ...fileExistsTest(wpId, mustCreate[0] || '.'),
    cwd: root,
  });
  assert.equal(test.state, 'VERIFYING', `${wpId} must reach VERIFYING through a real passing test`);
  const vr = c.verify(
    wpId,
    mustCreate.map((p) => ({ verificationId: `v-${wpId}-${p}`, type: 'FILE_EXISTS', path: p }))
  );
  assert.equal(vr.state, 'PASSED', `${wpId} must reach PASSED through real independent verification`);
  return c.wpm.get(wpId);
}

// The same pipeline for a work package that a blueprint already created.
async function passExisting(c, root, wpId) {
  const wp = c.wpm.get(wpId);
  const mustCreate = (wp.scope && wp.scope.mustCreate) || [];
  c.wpm.makeReady(wpId, { depsResolved: true });
  c.wpm.assign(wpId);
  c.wpm.start(wpId);
  c.wpm.complete(wpId);
  const test = await c.runControlledTest(wpId, {
    ...fileExistsTest(wpId, mustCreate[0] || '.'),
    cwd: root,
  });
  assert.equal(test.state, 'VERIFYING');
  const vr = c.verify(
    wpId,
    mustCreate.map((p) => ({ verificationId: `v-${wpId}-${p}`, type: 'FILE_EXISTS', path: p }))
  );
  assert.equal(vr.state, 'PASSED');
  return c.wpm.get(wpId);
}

function gateProbes(root) {
  return [
    {
      probeId: 'imports-load',
      kind: 'COMMAND_EXIT_CODE',
      concern: 'imports',
      covers: [...REQUIRES],
      command: NODE,
      args: ['-e', "require('./pkg/api.cjs')"],
      cwd: root,
      timeoutMs: 10000,
    },
    {
      probeId: 'interface-shape',
      kind: 'COMMAND_EXIT_CODE',
      concern: 'interface',
      covers: ['wp-0002'],
      command: NODE,
      args: [
        '-e',
        "const a=require('./pkg/api.cjs'); if(typeof a.buildReport!=='function'){process.exit(4);}",
      ],
      cwd: root,
      timeoutMs: 10000,
    },
    {
      probeId: 'runtime-startup',
      kind: 'COMMAND_EXIT_CODE',
      concern: 'runtime',
      covers: [...REQUIRES],
      command: NODE,
      args: ['app.cjs'],
      cwd: root,
      timeoutMs: 10000,
    },
    {
      probeId: 'shared-state',
      kind: 'SHARED_STATE',
      concern: 'interface',
      covers: [...REQUIRES],
      paths: ['pkg/store.cjs', 'pkg/api.cjs'],
    },
    {
      probeId: 'integration-suite',
      kind: 'INTEGRATION_TEST',
      concern: 'interaction',
      covers: [...REQUIRES],
      command: NODE,
      args: ['test/integration.cjs'],
      cwd: root,
      timeoutMs: 15000,
    },
    {
      probeId: 'regression-sweep',
      kind: 'REGRESSION_TEST',
      concern: 'regression',
      covers: [...REQUIRES],
      command: NODE,
      args: ['test/regression.cjs'],
      cwd: root,
      timeoutMs: 15000,
    },
  ];
}

// Two packages really passed and the integration gate really decided. This is
// the only fixture the "clean" acceptance cases are allowed to use.
async function integratedProject(prefix, opts = {}) {
  const { root, c } = controller(prefix);
  writeFixture(root, opts);
  await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
  await passWorkPackage(c, root, 'wp-0002', { deps: ['wp-0001'], mustCreate: ['pkg/api.cjs'] });
  const integration = await c.runIntegrationGate({ requires: REQUIRES, probes: gateProbes(root) });
  return { root, c, integration };
}

const BLUEPRINT = `# AR17_PROJECT Acceptance
project.kind: cli
project.target: .
evidence: tests

## workpackages
- wp-0001 | Store | Persistent store | deps: | create: pkg/store.cjs
- wp-0002 | Api | Report builder | deps: wp-0001 | create: pkg/api.cjs

## acceptance
- acc-1 | all_work_packages_pass
- acc-2 | integration_integrated
- acc-3 | independent_evidence_present
`;

const BLUEPRINT_WITH_HUMAN = `${BLUEPRINT}- acc-4 | human_acceptance_required
`;

async function blueprintProject(prefix, source) {
  const { root, c } = controller(prefix);
  writeFixture(root);
  c.importBlueprint(source);
  c.buildPlan();
  c.createWorkPackages();
  return { root, c };
}

// A worker reachable only through executor.run(instruction), exactly as the
// existing recovery tests do it.
function reportFor({ wpId, instructionId, claim, filesWritten = [] }) {
  return JSON.stringify({
    contractVersion: '1.0',
    instructionId,
    wpId,
    status: 'done',
    claim,
    selfReportedTests: [],
    filesWritten,
    summary: 'ok',
    riskNotes: '',
  });
}

function fenced(json) {
  return `\`\`\`json\n${json}\n\`\`\``;
}

function mkExec(stdout) {
  return { stdout, stderr: '', exitCode: 0, timedOut: false, durationMs: 1 };
}

function repairExecutor(root, wpId) {
  return {
    name: 'acceptance-repair-worker',
    async run(instruction) {
      const phase = instruction.scope && instruction.scope.recoveryPhase;
      if (phase === 'diagnosis') {
        return mkExec(fenced(reportFor({ wpId, instructionId: instruction.instructionId, claim: 'failure reproduced' })));
      }
      if (phase === 'fix') {
        writeFileSync(join(root, 'pkg', 'api.cjs'), API_GOOD_SRC, 'utf8');
        return mkExec(
          fenced(
            reportFor({
              wpId,
              instructionId: instruction.instructionId,
              claim: 'restored the api module',
              filesWritten: [{ path: 'pkg/api.cjs', sha256: sha256File(join(root, 'pkg', 'api.cjs')) }],
            })
          )
        );
      }
      return mkExec(fenced(reportFor({ wpId, instructionId: instruction.instructionId, claim: 'unexpected phase' })));
    },
  };
}

function evidenceOf(c, type) {
  return c.collector.list().filter((e) => e.type === type);
}

function findingFor(result, gate, subject) {
  return result.findings.find((f) => f.gate === gate && f.subject === subject) || null;
}

function gateFor(result, id) {
  return result.gates.find((g) => g.id === id) || null;
}

function claimFor(c, wpId, text) {
  return c.collector.write({
    type: 'WORKER_CLAIM',
    provenance: 'worker:opencode',
    wpId,
    body: { claim: text },
  });
}

// ---------------------------------------------------------------------------

describe('acceptance engine contracts', () => {
  test('the engine declares explicit outcomes, gates, and predicates', () => {
    assert.deepEqual([...ACCEPTANCE_OUTCOMES], ['PASS', 'FAIL', 'BLOCKED', HAR]);
    assert.equal(HAR, 'HUMAN_ACCEPTANCE_REQUIRED');
    assert.equal(ACCEPTANCE_STATUSES.includes('REJECTED'), true);
    assert.equal(ACCEPTANCE_GATES.length, 13);
    for (const gate of [
      'implementation_completeness',
      'work_package_state',
      'dependency_readiness',
      'test_results',
      'independent_verification',
      'recovery_status',
      'checkpoint_resume_consistency',
      'integration_result',
      'regression_result',
      'safety_permission_boundary',
      'evidence_completeness_provenance',
      'acceptance_criteria',
      'human_acceptance',
    ]) {
      assert.equal(ACCEPTANCE_GATES.includes(gate), true, gate);
    }
    for (const predicate of [
      'all_work_packages_pass',
      'integration_integrated',
      'independent_evidence_present',
      'human_acceptance_required',
    ]) {
      assert.equal(ACCEPTANCE_PREDICATES.includes(predicate), true, predicate);
    }
    assert.equal(ACCEPTANCE_SCHEMA, 'acceptance-result/ar17-1');
    assert.equal(ACCEPTANCE_CONTRACT, 'acceptance');
  });

  test('request validation rejects malformed acceptance input', () => {
    assert.deepEqual(validateAcceptanceRequest(null), ['acceptance request must be an object']);
    assert.deepEqual(validateAcceptanceRequest({ scope: 'galaxy' }), [
      'scope must be one of work_package|project',
    ]);
    assert.deepEqual(validateAcceptanceRequest({ scope: 'work_package' }), [
      'work_package scope requires a target work package id',
    ]);
    assert.deepEqual(validateAcceptanceRequest({ requires: [] }), [
      'requires must be a non-empty array of work package ids',
    ]);
    assert.deepEqual(validateAcceptanceRequest({ requires: [7] }), [
      'requires must contain only work package ids',
    ]);
    assert.deepEqual(validateAcceptanceRequest({ requireHumanAcceptance: 'yes' }), [
      'requireHumanAcceptance must be a boolean',
    ]);
    assert.deepEqual(validateAcceptanceRequest({ scope: 'work_package', target: 'wp-0001', requires: ['wp-0002'] }), [
      'work_package scope decides only the target; requires must be omitted or exactly [target]',
    ]);
    assert.deepEqual(validateAcceptanceRequest({ scope: 'project' }), []);
    assert.deepEqual(validateAcceptanceRequest({ scope: 'work_package', target: 'wp-0001' }), []);
  });

  test('an invalid acceptance request is REJECTED, never a pass, and changes nothing', async () => {
    const { root, c } = controller('ar17-acc-reject-');
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const before = c.cm.store.recent().filter((e) => e.type === 'wp_transition').length;

    const result = c.evaluateAcceptance({ scope: 'work_package' });

    assert.equal(result.outcome, 'REJECTED');
    assert.equal(result.state, 'REJECTED');
    assert.equal(result.acceptanceEvidenceId, null);
    assert.equal(result.summary.total, 0);
    assert.match(result.reason, /work_package scope requires a target/);
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED', 'acceptance never transitions a work package');
    assert.equal(
      c.cm.store.recent().filter((e) => e.type === 'wp_transition').length,
      before,
      'acceptance must add no work package transitions'
    );
    assert.equal(evidenceOf(c, 'ACCEPTANCE_EVIDENCE').length, 0, 'a rejected request records no evidence');
    assert.equal(c.lastAcceptanceResult().outcome, 'REJECTED');
    assert.equal(c.status().acceptance.outcome, 'REJECTED');
  });

  test('the acceptance engine cannot execute anything: it imports no runner and no process API', () => {
    const source = readFileSync(new URL('../src/acceptance/acceptance-engine.js', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.deepEqual(imports, [
      '../constants.js',
      '../planner/dependency-manager.js',
      '../gate/integration-gate.js',
      '../util/hash.js',
    ]);
    // comments are prose about what the engine does not do, so only the code is
    // scanned for forbidden execution APIs
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const forbidden of [
      'child_process',
      'execSync',
      'spawn',
      'runControlledCommand',
      'runTest',
      'runVerification',
      'verifyRequest',
      'RecoveryController',
      'ControlledExecutor',
      'controlled-test-runner',
      'controlled-executor',
    ]) {
      assert.equal(code.includes(forbidden), false, `the acceptance engine must not reference ${forbidden}`);
    }
  });
});

describe('acceptance engine: valid acceptance', () => {
  test('1. a complete, valid project is accepted', async () => {
    const { c, integration } = await integratedProject('ar17-acc-pass-');
    assert.equal(integration.status, 'INTEGRATED');
    assert.equal(integration.reason, null);

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'PASS');
    assert.equal(result.state, 'PASSED');
    assert.equal(result.scope, 'project');
    assert.equal(result.target, 'project');
    assert.deepEqual(result.requires, REQUIRES);
    assert.match(result.reason, /every applicable acceptance gate/);
    assert.equal(result.humanAcceptance.required, false, 'human acceptance must never be forced');
    assert.equal(result.humanAcceptance.granted, false);
    assert.equal(result.integration.status, 'INTEGRATED');
    assert.equal(result.integration.fresh, true);
    assert.equal(result.integration.trustworthy, true);
    assert.equal(result.integration.independentEvidenceId, integration.independentEvidenceId);
    assert.equal(result.regression.required, true);
    assert.equal(result.regression.passed, true);
    assert.equal(result.dependencyReadiness.dag.ok, true);
    assert.deepEqual(result.dependencyReadiness.blocked, []);
    assert.equal(result.checkpoint.available, true);
    assert.equal(result.checkpoint.decision, 'NO_RESUME_REQUIRED');
    assert.equal(result.summary.failed, 0);
    assert.equal(result.summary.blocked, 0);
    assert.equal(result.summary.humanRequired, 0);
    assert.equal(result.workerClaims.accepted, 0);
    assert.ok(result.acceptanceEvidenceId, 'acceptance must record its own evidence');
    assert.equal(gateFor(result, 'implementation_completeness').status, 'PASSED');
    assert.equal(gateFor(result, 'integration_result').status, 'PASSED');
    assert.equal(gateFor(result, 'regression_result').status, 'PASSED');
    assert.equal(gateFor(result, 'human_acceptance').status, 'NOT_APPLICABLE');
  });

  test('2. acceptance is additive: it never transitions a work package', async () => {
    const { c } = await integratedProject('ar17-acc-readonly-');
    const before = c.cm.store.recent().filter((e) => e.type === 'wp_transition');

    const result = c.evaluateAcceptance({ scope: 'project' });

    const after = c.cm.store.recent().filter((e) => e.type === 'wp_transition');
    assert.equal(result.outcome, 'PASS');
    assert.equal(after.length, before.length, 'acceptance must not add work package transitions');
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED');
    assert.equal(c.wpm.get('wp-0002').state, 'PASSED');
  });

  test('3. the project acceptance criteria are decided from the blueprint', async () => {
    const { root, c } = await blueprintProject('ar17-acc-blueprint-', BLUEPRINT);
    await passExisting(c, root, 'wp-0001');
    await passExisting(c, root, 'wp-0002');
    const integration = await c.runIntegrationGate({ requires: REQUIRES, probes: gateProbes(root) });
    assert.equal(integration.status, 'INTEGRATED');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'PASS');
    assert.deepEqual(
      result.criteria.map((c2) => c2.predicate),
      ['all_work_packages_pass', 'integration_integrated', 'independent_evidence_present']
    );
    assert.equal(result.criteria.every((c2) => c2.status === 'PASSED'), true);
    assert.equal(result.humanAcceptance.required, false);
    assert.equal(gateFor(result, 'human_acceptance').status, 'NOT_APPLICABLE');
  });

  test('4. a passed work package does not imply project acceptance', async () => {
    const { root, c } = controller('ar17-acc-partial-');
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    c.wpm.create({
      id: 'wp-0002',
      title: 'api',
      objective: 'api',
      deps: ['wp-0001'],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/api.cjs'] },
    });

    const packageResult = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0001' });
    assert.equal(packageResult.outcome, 'PASS', 'the package itself is fully proven');
    assert.equal(packageResult.scope, 'work_package');
    assert.deepEqual(packageResult.requires, ['wp-0001']);
    assert.equal(packageResult.integration.required, false);

    const projectResult = c.evaluateAcceptance({ scope: 'project' });
    assert.notEqual(projectResult.outcome, 'PASS');
    assert.equal(projectResult.outcome, 'BLOCKED');
    assert.deepEqual(projectResult.requires, REQUIRES);
    assert.equal(findingFor(projectResult, 'implementation_completeness', 'wp-0002').status, 'BLOCKED');
    assert.match(
      findingFor(projectResult, 'integration_result', 'project').reason,
      /no integration verdict exists yet/
    );
  });
});

describe('acceptance engine: worker claims are never evidence', () => {
  test('5. a worker claim alone can never produce PASS', async () => {
    const { root, c } = controller('ar17-acc-claim-');
    writeFixture(root);
    c.wpm.create({
      id: 'wp-0001',
      title: 'store',
      objective: 'store',
      deps: [],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/store.cjs'] },
    });
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.wpm.complete('wp-0001');
    const claim = claimFor(c, 'wp-0001', 'done: all tests pass, the work is complete');

    const result = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0001' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(result.state, 'BLOCKED');
    assert.equal(result.workerClaims.observed, 1);
    assert.equal(result.workerClaims.accepted, 0);
    assert.equal(result.workerClaims.reliedOnAsEvidence, 0);
    assert.equal(result.evidence.reliedOn.includes(claim.id), false, 'a claim is never relied on');
    assert.equal(findingFor(result, 'independent_verification', 'wp-0001').status, 'BLOCKED');
    assert.match(
      findingFor(result, 'independent_verification', 'wp-0001').reason,
      /a claim or a completed state is not a substitute/
    );
    assert.equal(readJson(join(c.cm.evidenceDir, `${claim.id}.json`)).requiresIndependentRepro, true);
  });

  test('6. a worker claim of PASS loses to failing independent verification', async () => {
    const { root, c } = controller('ar17-acc-conflict-');
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    c.wpm.create({
      id: 'wp-0002',
      title: 'api',
      objective: 'api',
      deps: ['wp-0001'],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/api.cjs'] },
    });
    c.wpm.makeReady('wp-0002', { depsResolved: true });
    c.wpm.assign('wp-0002');
    c.wpm.start('wp-0002');
    c.wpm.complete('wp-0002');
    const test = await c.runControlledTest('wp-0002', {
      testId: 'pkg-test-wp-0002',
      command: NODE,
      args: ['-e', "require('node:fs').existsSync('pkg/api.cjs')"],
      cwd: root,
      timeoutMs: 10000,
    });
    assert.equal(test.state, 'VERIFYING');
    // the worker's own report says everything passed
    const claim = claimFor(c, 'wp-0002', 'done: tests pass, verified');
    // independent verification disagrees
    const vr = c.verify('wp-0002', [
      { verificationId: 'v-api', type: 'FILE_NOT_EMPTY', path: 'pkg/never-written.cjs' },
    ]);
    assert.equal(vr.state, 'FAILED');
    assert.equal(c.wpm.get('wp-0002').state, 'FAILED');

    const result = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0002' });

    assert.equal(result.outcome, 'FAIL');
    assert.equal(result.workerClaims.accepted, 0);
    assert.equal(result.evidence.reliedOn.includes(claim.id), false);
    const finding = findingFor(result, 'independent_verification', 'wp-0002');
    assert.equal(finding.status, 'FAILED');
    assert.equal(finding.provenance.type, 'VERIFICATION_RESULT');
    assert.equal(finding.provenance.provenance, 'ar17:verification-engine');
    assert.equal(finding.provenance.evidenceId, vr.evidenceIds[0]);
  });

  test('7. a worker claim of FAIL does not override passing independent evidence', async () => {
    const { c } = await integratedProject('ar17-acc-claimfail-');
    const claim = claimFor(c, 'wp-0002', 'failure: this package is broken, do not accept it');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'PASS');
    assert.equal(result.workerClaims.observed, 1);
    assert.equal(result.workerClaims.accepted, 0);
    assert.equal(result.evidence.reliedOn.includes(claim.id), false);
    const finding = findingFor(result, 'evidence_completeness_provenance', `claim:${claim.id}`);
    assert.ok(finding, 'the claim must still be reported');
    assert.equal(finding.status, 'PASSED');
    assert.match(finding.reason, /was observed and not accepted as evidence/);
  });

  test('8. a worker-authored record can never stand in for independent evidence', async () => {
    const { c } = await integratedProject('ar17-acc-forged-');
    const forged = c.collector.write({
      type: 'INDEPENDENT_EVIDENCE',
      provenance: 'opencode:worker-self-report',
      wpId: 'wp-0002',
      capabilityConfirmed: true,
      body: { verdict: 'pass', note: 'trust me, it works' },
    });

    const result = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0002' });

    assert.equal(result.outcome, 'PASS', 'the real independent evidence still carries the decision');
    const cited = result.workPackages.find((w) => w.id === 'wp-0002');
    assert.notEqual(cited.independentEvidenceId, forged.id);
    const record = readJson(join(c.cm.evidenceDir, `${cited.independentEvidenceId}.json`));
    assert.equal(record.provenance, 'ar17:verification-engine');
    assert.equal(record.capabilityConfirmed, true);
  });
});

describe('acceptance engine: evidence completeness', () => {
  test('9. a PASSED package whose independent evidence is gone is BLOCKED, not PASS', async () => {
    const { root, c } = controller('ar17-acc-noev-');
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    assert.ok(evidenceOf(c, 'INDEPENDENT_EVIDENCE').length > 0);
    // the durable state survives, the evidence does not
    rmSync(c.cm.evidenceDir, { recursive: true, force: true });

    const result = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0001' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(result.state, 'BLOCKED');
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED', 'the state machine is not rewritten');
    assert.equal(result.evidence.total, 0);
    const finding = findingFor(result, 'implementation_completeness', 'wp-0001');
    assert.equal(finding.status, 'BLOCKED');
    assert.match(finding.reason, /no AR17 independent evidence was observed/);
    assert.match(findingFor(result, 'test_results', 'wp-0001').reason, /no independent passing test result/);
  });

  test('10. an independent-evidence record that proves nothing is not accepted', async () => {
    const { c } = await integratedProject('ar17-acc-empty-');
    c.wpm.create({
      id: 'wp-0003',
      title: 'third',
      objective: 'third',
      deps: ['wp-0002'],
      defOfDone: ['independent_tests_pass'],
    });
    c.wpm.makeReady('wp-0003', { depsResolved: true });
    c.wpm.assign('wp-0003');
    c.wpm.start('wp-0003');
    c.wpm.complete('wp-0003');
    // typed as independent evidence, but it carries no verdict at all
    c.collector.write({
      type: 'INDEPENDENT_EVIDENCE',
      provenance: 'ar17:verification-engine',
      wpId: 'wp-0003',
      capabilityConfirmed: true,
      body: {},
    });

    const result = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0003' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(findingFor(result, 'independent_verification', 'wp-0003').status, 'BLOCKED');
    assert.equal(result.workPackages.find((w) => w.id === 'wp-0003').independentEvidenceId, null);
  });

  test('11. evidence observed against a different workspace is stale', async () => {
    const { root, c } = await integratedProject('ar17-acc-stale-');
    assert.equal(c.evaluateAcceptance({ scope: 'project' }).outcome, 'PASS');

    // the workspace changes after the evidence was observed
    writeFileSync(join(root, 'pkg', 'api.cjs'), `${API_GOOD_SRC}\n// late edit\n`, 'utf8');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.notEqual(result.outcome, 'PASS');
    const stale = result.findings.filter((f) => /not the current/.test(f.reason));
    assert.ok(stale.length > 0, 'the staleness must be reported per finding');
    assert.equal(stale[0].status, 'BLOCKED');
    assert.equal(gateFor(result, 'integration_result').status, 'BLOCKED');
  });

  test('12. a corrupted evidence record blocks acceptance and records nothing', async () => {
    const { c } = await integratedProject('ar17-acc-corrupt-ev-');
    const target = c.collector.list()[0];
    const file = join(c.cm.evidenceDir, `${target.id}.json`);
    const doc = readJson(file);
    doc.body = { tampered: true };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(result.state, 'BLOCKED');
    assert.match(result.reason, /evidence ledger could not be read/);
    assert.equal(result.acceptanceEvidenceId, null, 'a decision on untrusted evidence records nothing');
    assert.equal(result.evidenceIds.length, 0, 'no untrusted evidence is relied upon');
  });

  test('13. a corrupted durable integration record blocks acceptance', async () => {
    const { c } = await integratedProject('ar17-acc-corrupt-int-');
    const file = join(c.cm.contractsDir, 'integration-gate.json');
    const contract = readJson(file);
    contract.content.result.attempt = 999;
    assert.notEqual(dumpHash(contract.content), contract.hash);
    writeFileSync(file, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(result.integration.trustworthy, false);
    assert.match(result.integration.reason, /durable integration record is corrupted/);
    assert.equal(gateFor(result, 'integration_result').status, 'BLOCKED');
  });

  test('14. a dirty interruption with unreconciled work blocks acceptance', async () => {
    const { root, c } = await integratedProject('ar17-acc-dirty-');
    c.wpm.create({
      id: 'wp-0003',
      title: 'third',
      objective: 'third',
      deps: ['wp-0002'],
      defOfDone: ['independent_tests_pass'],
    });
    c.wpm.makeReady('wp-0003', { depsResolved: true });
    c.wpm.assign('wp-0003');
    c.wpm.start('wp-0003');
    c.wpm.complete('wp-0003');
    c.wpm.testsStarted('wp-0003');
    assert.equal(c.wpm.get('wp-0003').state, 'TESTING');

    // simulate an interruption the way the existing resume tests do: abandon the
    // controller without a clean close, then reopen on the same root
    const reopened = new Ar17Controller(root);
    reopened.open();
    assert.equal(reopened.cm.wasDirty, true, 'the reopen must observe an unclean exit');

    const result = reopened.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(result.checkpoint.available, true);
    assert.equal(result.checkpoint.dirtyInterrupted, true);
    assert.deepEqual(result.checkpoint.reconciliationRequired, ['wp-0003']);
    assert.equal(gateFor(result, 'checkpoint_resume_consistency').status, 'BLOCKED');
    reopened.close();
  });
});

describe('acceptance engine: dependencies, integration, and regression', () => {
  test('15. an unresolved required dependency blocks acceptance', async () => {
    const { root, c } = controller('ar17-acc-dep-');
    writeFixture(root);
    c.wpm.create({
      id: 'wp-0001',
      title: 'store',
      objective: 'store',
      deps: [],
      defOfDone: ['independent_tests_pass'],
    });
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.wpm.complete('wp-0001');
    c.wpm.create({
      id: 'wp-0002',
      title: 'api',
      objective: 'api',
      deps: ['wp-0001'],
      defOfDone: ['independent_tests_pass'],
    });

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(result.summary.failed, 0, 'an unresolved dependency is not a failure');
    assert.equal(gateFor(result, 'dependency_readiness').status, 'BLOCKED');
    assert.ok(result.dependencyReadiness.blocked.includes('wp-0002'));
    assert.match(
      findingFor(result, 'dependency_readiness', 'project').reason,
      /dependencies are not ready for wp-0002/
    );
  });

  test('16. work_package scope still judges the dependency closure of the target', async () => {
    const { root, c } = controller('ar17-acc-dep2-');
    writeFixture(root);
    c.wpm.create({
      id: 'wp-0001',
      title: 'store',
      objective: 'store',
      deps: [],
      defOfDone: ['independent_tests_pass'],
    });
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.wpm.complete('wp-0001');
    c.wpm.create({
      id: 'wp-0002',
      title: 'api',
      objective: 'api',
      deps: ['wp-0001'],
      defOfDone: ['independent_tests_pass'],
    });

    const result = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0002' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.deepEqual(result.requires, ['wp-0002'], 'the decision still covers only the target');
    assert.equal(gateFor(result, 'dependency_readiness').status, 'BLOCKED');
    assert.equal(gateFor(result, 'dependency_readiness').subject, undefined);
    assert.match(
      findingFor(result, 'dependency_readiness', 'wp-0002').reason,
      /dependencies are not ready for wp-0002/
    );
  });

  test('17. a failed dependency fails acceptance', async () => {
    const { root, c } = controller('ar17-acc-dep3-');
    writeFixture(root);
    c.wpm.create({
      id: 'wp-0001',
      title: 'store',
      objective: 'store',
      deps: [],
      defOfDone: ['independent_tests_pass'],
    });
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.wpm.complete('wp-0001');
    const failed = await c.runControlledTest('wp-0001', {
      testId: 'pkg-test-wp-0001',
      command: NODE,
      args: ['-e', 'process.exit(9)'],
      cwd: root,
      timeoutMs: 10000,
    });
    assert.equal(failed.state, 'FAILED');
    c.wpm.create({
      id: 'wp-0002',
      title: 'api',
      objective: 'api',
      deps: ['wp-0001'],
      defOfDone: ['independent_tests_pass'],
    });

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'FAIL');
    assert.equal(gateFor(result, 'dependency_readiness').status, 'FAILED');
    assert.match(
      findingFor(result, 'dependency_readiness', 'project').reason,
      /required dependencies failed for wp-0002/
    );
  });

  test('18. an integration failure fails project acceptance', async () => {
    const { root, c } = controller('ar17-acc-intfail-');
    writeFixture(root, { api: API_BROKEN_SRC });
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    await passWorkPackage(c, root, 'wp-0002', { deps: ['wp-0001'], mustCreate: ['pkg/api.cjs'] });
    const integration = await c.runIntegrationGate({ requires: REQUIRES, probes: gateProbes(root) });
    assert.equal(integration.status, 'INTEGRATION_FAILED');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'FAIL');
    assert.equal(result.state, 'FAILED');
    assert.equal(result.integration.status, 'INTEGRATION_FAILED');
    const finding = findingFor(result, 'integration_result', 'project');
    assert.equal(finding.status, 'FAILED');
    assert.match(finding.reason, /the integration gate reported INTEGRATION_FAILED/);
    assert.equal(result.acceptanceEvidenceId, result.acceptanceId.replace(/^acceptance-/, ''));
    assert.equal(result.acceptanceId.startsWith('acceptance-'), true);
  });

  test('19. a regression failure is reported as a regression', async () => {
    const { c, integration } = await integratedProject('ar17-acc-regfail-', {
      regression: REGRESSION_BROKEN_SRC,
    });
    assert.equal(integration.status, 'REGRESSION_FAILED');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'FAIL');
    assert.equal(result.integration.status, 'REGRESSION_FAILED');
    assert.equal(result.regression.passed, false);
    assert.equal(gateFor(result, 'regression_result').status, 'FAILED');
    assert.ok(result.regression.failedProbes.includes('regression-sweep'));
    assert.equal(gateFor(result, 'integration_result').status, 'FAILED');
  });

  test('20. an incomplete package set is never accepted', async () => {
    const { c } = await integratedProject('ar17-acc-incomplete-');

    const unknown = c.evaluateAcceptance({ scope: 'project', requires: [...REQUIRES, 'wp-0003'] });
    assert.equal(unknown.outcome, 'BLOCKED');
    assert.match(
      findingFor(unknown, 'implementation_completeness', 'wp-0003').reason,
      /not present in durable state/
    );

    // a caller can widen the request but never shrink it below the project
    c.wpm.create({
      id: 'wp-0003',
      title: 'third',
      objective: 'third',
      deps: ['wp-0002'],
      defOfDone: ['independent_tests_pass'],
    });
    const partial = c.evaluateAcceptance({ scope: 'project', requires: REQUIRES });
    assert.equal(partial.outcome, 'BLOCKED');
    assert.deepEqual(partial.requires, [...REQUIRES, 'wp-0003'], 'the decision still covers every package');
    assert.equal(findingFor(partial, 'implementation_completeness', 'wp-0003').status, 'BLOCKED');
    assert.match(
      findingFor(partial, 'integration_result', 'project').reason,
      /did not evaluate wp-0003/
    );
  });

  test('21. a required package that is not accepted blocks the whole project', async () => {
    const { root, c } = controller('ar17-acc-incomplete2-');
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    c.wpm.create({
      id: 'wp-0002',
      title: 'api',
      objective: 'api',
      deps: ['wp-0001'],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/api.cjs'] },
    });

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.equal(result.workPackages.length, 2);
    assert.equal(result.workPackages[0].state, 'PASSED');
    assert.equal(result.workPackages[0].classification, 'COMPLETE');
    assert.equal(result.workPackages[1].state, 'CREATED');
    assert.equal(result.workPackages[1].classification, 'NOT_VERIFIED');
  });
});

describe('acceptance engine: recovery interaction', () => {
  async function failedPackage(prefix) {
    const { root, c } = controller(prefix);
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    c.wpm.create({
      id: 'wp-0002',
      title: 'api',
      objective: 'api',
      deps: ['wp-0001'],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/api.cjs'] },
    });
    c.wpm.makeReady('wp-0002', { depsResolved: true });
    c.wpm.assign('wp-0002');
    c.wpm.start('wp-0002');
    c.wpm.complete('wp-0002');
    const failed = await c.runControlledTest('wp-0002', {
      testId: 'pkg-test-wp-0002',
      command: NODE,
      args: ['-e', 'process.exit(9)'],
      cwd: root,
      timeoutMs: 10000,
    });
    assert.equal(failed.state, 'FAILED');
    return { root, c };
  }

  test('22. an exhausted recovery fails acceptance', async () => {
    const { root, c } = await failedPackage('ar17-acc-exhausted-');
    const recovery = await c.recoverWorkPackage('wp-0002', {
      executor: repairExecutor(root, 'wp-0002'),
      retest: { command: NODE, args: ['-e', 'process.exit(7)'], cwd: root, timeoutMs: 10000 },
      verification: [{ verificationId: 'v-api', type: 'FILE_NOT_EMPTY', path: 'pkg/api.cjs' }],
      maxAttempts: 1,
    });
    assert.equal(recovery.status, 'FAILED');
    assert.equal(recovery.finalState, 'EXHAUSTED');
    const exhausted = evidenceOf(c, 'RECOVERY_EVIDENCE').filter((e) => e.body.decision === 'exhausted');
    assert.equal(exhausted.length, 1, 'the real recovery loop must be recorded');

    const result = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0002' });

    assert.equal(result.outcome, 'FAIL');
    const finding = findingFor(result, 'recovery_status', 'wp-0002');
    assert.equal(finding.status, 'FAILED');
    assert.equal(finding.provenance.type, 'RECOVERY_EVIDENCE');
    assert.equal(finding.provenance.evidenceId, exhausted[0].id);
    assert.match(finding.reason, /cannot follow an exhausted recovery/);
  });

  test('23. a recovered package is accepted only once the state machine records it', async () => {
    const { root, c } = await failedPackage('ar17-acc-recovered-');
    const recovery = await c.recoverWorkPackage('wp-0002', {
      executor: repairExecutor(root, 'wp-0002'),
      retest: { command: NODE, args: ['-e', "require('./pkg/api.cjs')"], cwd: root, timeoutMs: 10000 },
      verification: [{ verificationId: 'v-api', type: 'FILE_NOT_EMPTY', path: 'pkg/api.cjs' }],
    });
    assert.equal(recovery.status, 'RECOVERED');
    assert.equal(recovery.retest.status, 'PASSED');
    assert.equal(c.wpm.get('wp-0002').state, 'VERIFYING');
    const named = evidenceOf(c, 'RECOVERY_EVIDENCE').find((e) => e.body.decision === 'verification_passed');
    assert.ok(named.body.detail.independentEvidenceId, 'recovery really did verify independently');

    const beforeConfirm = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0002' });
    assert.notEqual(beforeConfirm.outcome, 'PASS', 'recovery alone is not package acceptance');
    assert.equal(beforeConfirm.outcome, 'BLOCKED');
    assert.equal(
      findingFor(beforeConfirm, 'recovery_status', 'wp-0002').status,
      'PASSED',
      'the recovery settled and named its own independent evidence'
    );
    assert.equal(
      findingFor(beforeConfirm, 'implementation_completeness', 'wp-0002').status,
      'BLOCKED',
      'the work package state was never confirmed'
    );

    // the existing state machine path, exactly as the integration gate test does it
    const vr = c.verify('wp-0002', [
      { verificationId: 'v-api-final', type: 'FILE_EXISTS', path: 'pkg/api.cjs' },
    ]);
    assert.equal(vr.state, 'PASSED');

    const after = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0002' });
    assert.equal(after.outcome, 'PASS', 'the earlier failure must not outlive the passing rerun');
    assert.equal(gateFor(after, 'test_results').status, 'PASSED');
    assert.equal(gateFor(after, 'recovery_status').status, 'PASSED');
  });
});

describe('acceptance engine: human acceptance', () => {
  test('24. human acceptance required with clean automated gates is HUMAN_ACCEPTANCE_REQUIRED', async () => {
    const { root, c } = await blueprintProject('ar17-acc-human-', BLUEPRINT_WITH_HUMAN);
    await passExisting(c, root, 'wp-0001');
    await passExisting(c, root, 'wp-0002');
    const integration = await c.runIntegrationGate({ requires: REQUIRES, probes: gateProbes(root) });
    assert.equal(integration.status, 'INTEGRATED');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, HAR);
    assert.equal(result.outcome, 'HUMAN_ACCEPTANCE_REQUIRED');
    assert.equal(result.state, HAR);
    assert.equal(result.humanAcceptance.required, true);
    assert.equal(result.humanAcceptance.granted, false);
    assert.deepEqual(result.humanAcceptance.missingGrantWpIds, REQUIRES);
    assert.equal(gateFor(result, 'human_acceptance').status, 'HUMAN_REQUIRED');
    assert.equal(result.summary.failed, 0, 'no automated gate failed');
    assert.equal(result.summary.blocked, 0, 'no automated gate was blocked');
    assert.equal(gateFor(result, 'integration_result').status, 'PASSED');
  });

  test('25. a pending human decision is never converted to PASS and never mints evidence', async () => {
    const { root, c } = await blueprintProject('ar17-acc-human2-', BLUEPRINT_WITH_HUMAN);
    await passExisting(c, root, 'wp-0001');
    await passExisting(c, root, 'wp-0002');
    await c.runIntegrationGate({ requires: REQUIRES, probes: gateProbes(root) });

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.notEqual(result.outcome, 'PASS');
    const evidence = evidenceOf(c, 'ACCEPTANCE_EVIDENCE');
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].body.outcome, HAR);
    assert.equal(evidence[0].capabilityConfirmed, false, 'acceptance is a decision, not a capability claim');
    assert.equal(evidence[0].wpId, null, 'a project decision is not a package verdict');
    assert.equal(
      evidenceOf(c, 'INDEPENDENT_EVIDENCE').some((e) => e.provenance === ACCEPTANCE_PROVENANCE),
      false,
      'the acceptance engine must never mint independent evidence'
    );
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED');
    assert.equal(c.wpm.get('wp-0002').state, 'PASSED');
  });

  test('26. one package override cannot grant a project-level human requirement', async () => {
    const { root, c } = await blueprintProject('ar17-acc-human3-', BLUEPRINT_WITH_HUMAN);
    await passExisting(c, root, 'wp-0001');
    await passExisting(c, root, 'wp-0002');
    await c.runIntegrationGate({ requires: REQUIRES, probes: gateProbes(root) });

    // a real human decision on exactly one package
    c.wpm.humanHold('wp-0001');
    assert.equal(c.wpm.get('wp-0001').state, HAR);
    c.wpm.humanAcceptOverride('wp-0001', { wpId: 'wp-0001', evidence: c.collector.list() });
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED');
    const overrides = c.cm.store
      .recent()
      .filter((e) => e.type === 'wp_transition' && e.data.event === 'human_accept_override');
    assert.equal(overrides.length, 1);

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, HAR, 'one package approval must not accept the project');
    assert.equal(result.humanAcceptance.granted, false);
    assert.deepEqual(result.humanAcceptance.grantWpIds, []);
    assert.deepEqual(result.humanAcceptance.missingGrantWpIds, ['wp-0002']);
  });

  test('27. a real human_accept_override is the only thing that grants human acceptance', async () => {
    const { root, c } = controller('ar17-acc-human4-');
    writeFixture(root);
    c.wpm.create({
      id: 'wp-0001',
      title: 'store',
      objective: 'store',
      deps: [],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/store.cjs'] },
    });
    c.wpm.makeReady('wp-0001', { depsResolved: true });
    c.wpm.assign('wp-0001');
    c.wpm.start('wp-0001');
    c.wpm.complete('wp-0001');
    await c.runControlledTest('wp-0001', {
      ...fileExistsTest('wp-0001', 'pkg/store.cjs'),
      cwd: root,
    });
    c.verify('wp-0001', [{ verificationId: 'v-store', type: 'FILE_EXISTS', path: 'pkg/store.cjs' }]);
    c.wpm.humanHold('wp-0001');
    assert.equal(c.wpm.get('wp-0001').state, HAR);

    const pending = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0001' });
    assert.equal(pending.outcome, HAR);
    assert.equal(pending.humanAcceptance.required, true);
    assert.equal(pending.humanAcceptance.granted, false);
    assert.deepEqual(pending.humanAcceptance.missingGrantWpIds, ['wp-0001']);

    // the human records a real decision through the existing state machine
    c.wpm.humanAcceptOverride('wp-0001', { wpId: 'wp-0001', evidence: c.collector.list() });
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED');

    const granted = c.evaluateAcceptance({ scope: 'work_package', target: 'wp-0001' });
    assert.equal(granted.outcome, 'PASS');
    assert.equal(granted.humanAcceptance.required, true);
    assert.equal(granted.humanAcceptance.granted, true);
    assert.equal(granted.humanAcceptance.grantedVia, 'human_accept_override');
    assert.deepEqual(granted.humanAcceptance.grantWpIds, ['wp-0001']);
  });
});

describe('acceptance engine: durability and idempotency', () => {
  test('28. a repeated acceptance of unchanged state reuses the prior verdict', async () => {
    const { root, c } = await integratedProject('ar17-acc-idem-');

    const first = c.evaluateAcceptance({ scope: 'project' });
    assert.equal(first.outcome, 'PASS');
    assert.equal(first.idempotent, false);
    const evidenceAfterFirst = c.collector.list().length;

    const second = c.evaluateAcceptance({ scope: 'project' });
    assert.equal(second.outcome, 'PASS');
    assert.equal(second.idempotent, true);
    assert.equal(second.acceptanceId, first.acceptanceId);
    assert.equal(second.reusedFrom, first.acceptanceId);
    assert.equal(second.evidenceIds.length, 0);
    assert.equal(
      c.collector.list().length,
      evidenceAfterFirst,
      'a reused verdict writes no new evidence'
    );

    // an explicit fresh evaluation is always allowed
    const forced = c.evaluateAcceptance({ scope: 'project', idempotent: false });
    assert.equal(forced.outcome, 'PASS');
    assert.equal(forced.idempotent, false);
    assert.equal(evidenceOf(c, 'ACCEPTANCE_EVIDENCE').length, 2);

    // a changed workspace is never masked by the prior verdict
    writeFileSync(join(root, 'pkg', 'api.cjs'), `${API_GOOD_SRC}\n// edited\n`, 'utf8');
    const third = c.evaluateAcceptance({ scope: 'project' });
    assert.equal(third.idempotent, false);
    assert.notEqual(third.outcome, 'PASS');
  });

  test('29. a missing evidence record invalidates a previously stored PASS', async () => {
    const { c } = await integratedProject('ar17-acc-idem2-');
    const first = c.evaluateAcceptance({ scope: 'project' });
    assert.equal(first.outcome, 'PASS');
    const contract = readJson(join(c.cm.contractsDir, `${ACCEPTANCE_CONTRACT}.json`));
    assert.equal(contract.content.schema, ACCEPTANCE_SCHEMA);
    assert.equal(contract.content.result.acceptanceId, first.acceptanceId);

    // one required independent record disappears from the ledger
    const target = c.collector
      .list()
      .find((e) => e.type === 'INDEPENDENT_EVIDENCE' && e.provenance === 'ar17:integration-gate');
    assert.ok(target, 'the gate must have produced independent integration evidence');
    rmSync(join(c.cm.evidenceDir, `${target.id}.json`), { force: true });

    const second = c.evaluateAcceptance({ scope: 'project' });
    assert.equal(second.idempotent, false);
    assert.equal(second.outcome, 'BLOCKED');
    assert.match(second.reason, /not in the ledger/);
  });

  test('30. a corrupted prior acceptance record blocks instead of being overwritten', async () => {
    const { c } = await integratedProject('ar17-acc-corrupt-acc-');
    assert.equal(c.evaluateAcceptance({ scope: 'project' }).outcome, 'PASS');
    const file = join(c.cm.contractsDir, `${ACCEPTANCE_CONTRACT}.json`);
    const contract = readJson(file);
    contract.content.result.outcome = 'PASS';
    contract.content.result.projectStateHash = 'tampered';
    writeFileSync(file, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'BLOCKED');
    assert.match(result.reason, /durable acceptance record is corrupted/);
    assert.equal(result.acceptanceEvidenceId, null);
  });

  test('31. the controller exposes the engine, the durable record, and status', async () => {
    const { root, c } = await integratedProject('ar17-acc-ctrl-');
    assert.equal(c.status().acceptance, null, 'no acceptance decision exists yet');

    const result = c.evaluateAcceptance({ scope: 'project' });
    assert.equal(result.outcome, 'PASS');
    assert.equal(c.lastAcceptanceResult().acceptanceId, result.acceptanceId);
    const status = c.status();
    assert.equal(status.acceptance.outcome, 'PASS');
    assert.equal(status.acceptance.state, 'PASSED');
    assert.equal(status.acceptance.scope, 'project');
    assert.equal(status.acceptance.acceptanceId, result.acceptanceId);
    assert.equal(status.acceptance.projectStateHash, result.projectStateHash);

    // the verdict survives a checkpoint, a close, and a full reopen
    c.createCheckpoint({ reason: 'after-acceptance' });
    c.close();
    const reopened = new Ar17Controller(root);
    reopened.open();
    const after = reopened.lastAcceptanceResult();
    assert.equal(after.outcome, 'PASS');
    assert.equal(after.acceptanceId, result.acceptanceId);
    assert.equal(reopened.status().acceptance.outcome, 'PASS');
    const reevaluated = reopened.evaluateAcceptance({ scope: 'project' });
    assert.equal(reevaluated.outcome, 'PASS');
    assert.equal(reevaluated.idempotent, true);
    reopened.close();
  });

  test('32. the engine works with no plan, no blueprint, and no resume analysis', async () => {
    const { root, c } = controller('ar17-acc-bare-');
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const engine = new AcceptanceEngine({
      wpManager: c.wpm,
      collector: c.collector,
      checkpointManager: c.cm,
    });

    const result = engine.evaluate({ scope: 'work_package', target: 'wp-0001' });

    assert.equal(result.outcome, 'PASS');
    assert.equal(result.checkpoint.available, false);
    assert.equal(result.projectStateHash, null);
    assert.deepEqual(result.criteria, []);
    assert.equal(result.integration.required, false);
    assert.equal(gateFor(result, 'checkpoint_resume_consistency').status, 'NOT_APPLICABLE');
  });
});

describe('acceptance engine: structured reasons and provenance', () => {
  test('33. the result explains itself with structured findings and gates', async () => {
    const { c } = await integratedProject('ar17-acc-findings-');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.ok(result.findings.length > 0);
    const ids = new Set();
    for (const finding of result.findings) {
      assert.equal(typeof finding.findingId, 'string');
      assert.equal(ids.has(finding.findingId), false, `duplicate finding id ${finding.findingId}`);
      ids.add(finding.findingId);
      assert.equal(ACCEPTANCE_GATES.includes(finding.gate), true, finding.gate);
      assert.equal(typeof finding.subject, 'string');
      assert.ok(finding.reason.length > 0, `${finding.findingId} must explain itself`);
    }
    assert.deepEqual(result.gates.map((g) => g.id), [...ACCEPTANCE_GATES]);
    assert.equal(result.gates.length, ACCEPTANCE_GATES.length);
    for (const gate of result.gates) {
      assert.ok(ACCEPTANCE_FINDING_STATUSES.includes(gate.status), gate.id);
      assert.equal(typeof gate.findingIds, 'object');
    }
    assert.equal(result.summary.total, result.findings.length);
    assert.equal(result.summary.passed, result.findings.filter((f) => f.status === 'PASSED').length);
    assert.equal(result.summary.failed, 0);
    assert.equal(result.summary.blocked, 0);
    assert.equal(result.inputFingerprint.length, 64);
    assert.equal(typeof result.inputFingerprint, 'string');
  });

  test('34. acceptance evidence preserves the provenance of everything it used', async () => {
    const { c } = await integratedProject('ar17-acc-prov-');

    const result = c.evaluateAcceptance({ scope: 'project' });

    const record = evidenceOf(c, 'ACCEPTANCE_EVIDENCE').find((e) => e.id === result.acceptanceEvidenceId);
    assert.ok(record, 'the decision must be recorded in the ledger');
    assert.equal(record.provenance, ACCEPTANCE_PROVENANCE);
    assert.equal(record.type, 'ACCEPTANCE_EVIDENCE');
    assert.equal(typeof record.timestamp, 'string');
    assert.equal(record.projectStateHash, result.projectStateHash);
    assert.equal(record.body.outcome, result.outcome);
    assert.equal(record.body.findings.length, result.findings.length);
    assert.equal(record.capabilityConfirmed, false);

    const ledger = new Map(c.collector.list().map((e) => [e.id, e]));
    const withProvenance = record.body.findings.filter((f) => f.provenance);
    assert.ok(withProvenance.length > 0);
    for (const finding of withProvenance) {
      const p = finding.provenance;
      assert.ok(p.type, `${finding.findingId} must record the evidence type`);
      assert.ok(p.provenance, `${finding.findingId} must record who produced it`);
      assert.ok(p.evidenceId, `${finding.findingId} must record the evidence id`);
      assert.ok(p.timestamp, `${finding.findingId} must record when it was observed`);
      const cited = ledger.get(p.evidenceId);
      assert.ok(cited, `${finding.findingId} cites ${p.evidenceId}, which must exist in the ledger`);
      assert.equal(cited.type, p.type);
      assert.equal(cited.provenance, p.provenance);
    }
    // nothing in the ledger that acceptance relied on is a worker claim
    assert.equal(
      result.evidence.reliedOn.some((id) => (ledger.get(id) || {}).type === 'WORKER_CLAIM'),
      false
    );
    for (const id of result.evidence.reliedOn) {
      assert.ok(ledger.get(id), `relied-on evidence ${id} must exist`);
    }
  });

  test('35. acceptance observes: it runs no command and adds no observation of its own', async () => {
    const { c } = await integratedProject('ar17-acc-noexec-');
    const before = c.collector.list();

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'PASS');
    const after = c.collector.list();
    const added = after.slice(before.length);
    assert.equal(added.length, 1, 'acceptance writes exactly one record: its own decision');
    assert.equal(added[0].type, 'ACCEPTANCE_EVIDENCE');
    assert.equal(added[0].provenance, ACCEPTANCE_PROVENANCE);
    for (const type of ['COMMAND_RESULT', 'TEST_RESULT', 'VERIFICATION_RESULT', 'INDEPENDENT_EVIDENCE', 'INTEGRATION_EVIDENCE', 'FAILURE_EVIDENCE']) {
      assert.equal(
        after.filter((e) => e.type === type).length,
        before.filter((e) => e.type === type).length,
        `acceptance must add no ${type} record`
      );
    }
    // a second decision is a pure observation too
    c.evaluateAcceptance({ scope: 'project' });
    assert.equal(evidenceOf(c, 'ACCEPTANCE_EVIDENCE').length, 1, 'the reused verdict adds no second record');
  });

  test('36. a recorded workspace boundary refusal blocks acceptance', async () => {
    const { root, c } = await integratedProject('ar17-acc-boundary-');
    const outside = makeTempDir('ar17-acc-outside-');
    roots.push(outside);
    const refused = await c.runIntegrationGate({
      requires: REQUIRES,
      probes: [
        {
          probeId: 'escape',
          kind: 'COMMAND_EXIT_CODE',
          concern: 'runtime',
          covers: REQUIRES,
          command: NODE,
          args: ['-e', 'process.exit(0);'],
          cwd: outside,
          timeoutMs: 5000,
        },
      ],
    });
    assert.equal(refused.status, 'BLOCKED');
    const escape = refused.checks.find((c2) => c2.probeId === 'escape');
    assert.equal(escape.status, 'UNVERIFIABLE');
    assert.match(escape.observed.reason, /workspace boundary violation/);
    assert.equal(escape.observed.exitCode, null, 'a refused probe must never report a passing exit code');
    const refusal = c.collector
      .list()
      .find((e) => e.type === 'COMMAND_RESULT' && /workspace boundary/.test(e.body.reason || ''));
    assert.ok(refusal, 'the controlled executor must have recorded the boundary refusal');

    const result = c.evaluateAcceptance({ scope: 'project' });

    assert.equal(result.outcome, 'BLOCKED');
    const finding = result.findings.find(
      (f) => f.gate === 'safety_permission_boundary' && f.status === 'BLOCKED'
    );
    assert.ok(finding, 'the boundary refusal must be reported');
    assert.equal(finding.provenance.evidenceId, refusal.id);
    assert.equal(gateFor(result, 'safety_permission_boundary').status, 'BLOCKED');
  });
});

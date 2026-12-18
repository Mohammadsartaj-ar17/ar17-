import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ar17Controller } from '../src/controller.js';
import { makeTempDir, fileExists, readJson, ensureDir } from '../src/util/fsutil.js';
import { sha256File, dumpHash } from '../src/util/hash.js';
import {
  INTEGRATION_STATES,
  INTEGRATION_STATUSES,
  INTEGRATION_PROBE_KINDS,
  classifyWpState,
  validateIntegrationProbe,
  validateIntegrationRequest,
} from '../src/gate/integration-gate.js';

const roots = [];
const NODE = process.execPath;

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

function controller(prefix = 'ar17-gate-') {
  const root = makeTempDir(prefix);
  roots.push(root);
  const c = new Ar17Controller(root);
  c.initProject({ name: 'Gate', kind: 'cli' });
  c.open();
  return { root, c };
}

// ---------------------------------------------------------------------------
// real multi-file fixture: two dependent packages plus a real test tree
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

function writeFixture(root, { api = API_GOOD_SRC, regression = REGRESSION_TEST_SRC, app = APP_SRC } = {}) {
  mkdirSync(join(root, 'pkg'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'pkg', 'store.cjs'), STORE_SRC, 'utf8');
  writeFileSync(join(root, 'pkg', 'api.cjs'), api, 'utf8');
  writeFileSync(join(root, 'app.cjs'), app, 'utf8');
  writeFileSync(join(root, 'test', 'integration.cjs'), INTEGRATION_TEST_SRC, 'utf8');
  writeFileSync(join(root, 'test', 'regression.cjs'), regression, 'utf8');
}

// ---------------------------------------------------------------------------
// real work-package pipeline: worker completion -> real test -> real verification
// ---------------------------------------------------------------------------

async function passWorkPackage(c, root, wpId, { deps = [], mustCreate = [], depsResolved = true } = {}) {
  c.wpm.create({
    id: wpId,
    title: `title-${wpId}`,
    objective: `objective-${wpId}`,
    deps,
    defOfDone: ['independent_tests_pass', 'independent_file_check'],
    scope: { filesIn: ['.'], outDir: '.', mustCreate },
  });
  c.wpm.makeReady(wpId, { depsResolved });
  c.wpm.assign(wpId);
  c.wpm.start(wpId);
  c.wpm.complete(wpId);
  const tr = await c.runControlledTest(wpId, {
    testId: `pkg-test-${wpId}`,
    command: NODE,
    args: ['-e', `require('node:assert/strict').ok(require('node:fs').existsSync(${JSON.stringify(mustCreate[0] || '.')}))`],
    cwd: root,
    timeoutMs: 10000,
  });
  assert.equal(tr.state, 'VERIFYING', `${wpId} must reach VERIFYING through a real passing test`);
  const vr = c.verify(
    wpId,
    mustCreate.map((p) => ({ verificationId: `v-${wpId}-${p}`, type: 'FILE_EXISTS', path: p }))
  );
  assert.equal(vr.state, 'PASSED', `${wpId} must reach PASSED through real independent verification`);
  return c.wpm.get(wpId);
}

async function twoPassedPackages(root, c, opts = {}) {
  writeFixture(root, opts);
  await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
  await passWorkPackage(c, root, 'wp-0002', { deps: ['wp-0001'], mustCreate: ['pkg/api.cjs'] });
  return { requires: ['wp-0001', 'wp-0002'] };
}

function gateProbes(root, { withIntegrationTest = true, withRegressionTest = true } = {}) {
  const probes = [
    {
      probeId: 'imports-load',
      kind: 'COMMAND_EXIT_CODE',
      concern: 'imports',
      covers: ['wp-0001', 'wp-0002'],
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
      args: ['-e', "const a=require('./pkg/api.cjs'); if(typeof a.buildReport!=='function'){process.exit(4);}"],
      cwd: root,
      timeoutMs: 10000,
    },
    {
      probeId: 'runtime-startup',
      kind: 'COMMAND_EXIT_CODE',
      concern: 'runtime',
      covers: ['wp-0001', 'wp-0002'],
      command: NODE,
      args: ['app.cjs'],
      cwd: root,
      timeoutMs: 10000,
    },
    {
      probeId: 'shared-state',
      kind: 'SHARED_STATE',
      concern: 'interface',
      covers: ['wp-0001', 'wp-0002'],
      paths: ['pkg/store.cjs', 'pkg/api.cjs'],
    },
  ];
  if (withIntegrationTest) {
    probes.push({
      probeId: 'integration-suite',
      kind: 'INTEGRATION_TEST',
      concern: 'interaction',
      covers: ['wp-0001', 'wp-0002'],
      command: NODE,
      args: ['test/integration.cjs'],
      cwd: root,
      timeoutMs: 15000,
    });
  }
  if (withRegressionTest) {
    probes.push({
      probeId: 'regression-sweep',
      kind: 'REGRESSION_TEST',
      concern: 'regression',
      covers: ['wp-0001', 'wp-0002'],
      command: NODE,
      args: ['test/regression.cjs'],
      cwd: root,
      timeoutMs: 15000,
    });
  }
  return probes;
}

function evidenceOf(c, type) {
  return c.collector.list().filter((e) => e.type === type);
}

function checkNamed(result, probeId) {
  return result.checks.find((c) => c.probeId === probeId);
}

describe('integration gate contracts', () => {
  test('the gate declares explicit states, results, and probe kinds', () => {
    for (const s of ['READY', 'BLOCKED', 'INTEGRATING', 'VERIFYING', 'INTEGRATED', 'INTEGRATION_FAILED', 'REGRESSION_FAILED']) {
      assert.equal(INTEGRATION_STATES.includes(s), true, s);
    }
    for (const s of ['INTEGRATED', 'INTEGRATION_FAILED', 'REGRESSION_FAILED', 'BLOCKED']) {
      assert.equal(INTEGRATION_STATUSES.includes(s), true, s);
    }
    for (const k of ['COMMAND_EXIT_CODE', 'INTEGRATION_TEST', 'REGRESSION_TEST', 'SHARED_STATE']) {
      assert.equal(INTEGRATION_PROBE_KINDS.includes(k), true, k);
    }
  });

  test('work-package state classification reuses the existing WP state vocabulary', () => {
    assert.equal(classifyWpState('PASSED'), 'COMPLETE');
    assert.equal(classifyWpState('FAILED'), 'FAILED');
    assert.equal(classifyWpState('BLOCKED'), 'HARD_BLOCKED');
    assert.equal(classifyWpState('HUMAN_ACCEPTANCE_REQUIRED'), 'HARD_BLOCKED');
    assert.equal(classifyWpState('VERIFYING'), 'IN_FLIGHT');
    assert.equal(classifyWpState('TESTING'), 'IN_FLIGHT');
    assert.equal(classifyWpState('WORKER_COMPLETED'), 'NOT_VERIFIED');
    assert.equal(classifyWpState('CREATED'), 'NOT_VERIFIED');
    assert.equal(classifyWpState('NOT_A_STATE'), 'UNKNOWN');
    assert.equal(classifyWpState(null), 'UNKNOWN');
  });

  test('probe and request validation rejects malformed integration input', () => {
    assert.deepEqual(validateIntegrationProbe(null), ['integration probe must be an object']);
    assert.equal(validateIntegrationProbe({ probeId: '', kind: 'NOPE' }).length, 2);
    assert.equal(validateIntegrationProbe({ probeId: 'p', kind: 'FILE_EXISTS' })[0], 'path is required for FILE_EXISTS');
    assert.equal(validateIntegrationProbe({ probeId: 'p', kind: 'SHARED_STATE', paths: [] }).length, 1);
    assert.equal(
      validateIntegrationProbe({ probeId: 'p', kind: 'COMMAND_EXIT_CODE', cwd: 'x' }).length > 0,
      true
    );
    assert.deepEqual(validateIntegrationRequest({ requires: [], probes: [] }), [
      'requires must be a non-empty array of work package ids',
    ]);
    assert.deepEqual(validateIntegrationRequest({ requires: ['wp-0001'] }), [
      'probes must be an array of integration probes',
    ]);
    assert.equal(
      validateIntegrationRequest({
        requires: ['wp-0001'],
        probes: [{ probeId: 'd', kind: 'FILE_EXISTS', path: 'a' }, { probeId: 'd', kind: 'FILE_EXISTS', path: 'b' }],
      })[0],
      'duplicate probeId d'
    );
  });

  test('an invalid integration request is rejected as REJECTED, never as a pass', async () => {
    const { root, c } = controller('ar17-gate-reject-');
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    const result = await c.runIntegrationGate({ requires: ['wp-0001'], probes: [{ probeId: 'x', kind: 'NOPE' }] });
    assert.equal(result.status, 'REJECTED');
    assert.equal(result.independentEvidenceId, null);
    assert.match(result.reason, /kind must be one of/);
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED');
  });
});

describe('integration gate: valid multi-package integration', () => {
  test('A. a real two-package integration with real imports, startup, and tests is INTEGRATED', async () => {
    const { root, c } = controller('ar17-gate-valid-');
    const { requires } = await twoPassedPackages(root, c);

    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });

    assert.equal(result.status, 'INTEGRATED');
    assert.equal(result.state, 'INTEGRATED');
    assert.equal(result.reason, null);
    assert.equal(result.failureId, null);
    assert.ok(result.independentEvidenceId, 'integration must produce its own independent evidence');
    assert.equal(result.checks.every((c2) => c2.status === 'PASSED'), true);
    assert.equal(result.evaluated.workPackages.length, 2);
    assert.deepEqual(result.evaluated.workPackages.map((w) => w.state), ['PASSED', 'PASSED']);
    assert.deepEqual(result.evaluated.dependencies, { 'wp-0001': [], 'wp-0002': ['wp-0001'] });
    assert.equal(result.dependencyReadiness.dag.ok, true);
    assert.deepEqual(result.dependencyReadiness.passed, ['wp-0001', 'wp-0002']);
  });

  test('A2. the gate records the real commands, stdout, and exit codes it observed', async () => {
    const { root, c } = controller('ar17-gate-observe-');
    const { requires } = await twoPassedPackages(root, c);
    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });

    const imports = checkNamed(result, 'imports-load');
    assert.equal(imports.observed.exitCode, 0);
    assert.equal(imports.observed.command, NODE);
    assert.deepEqual(imports.observed.cwd, root);
    assert.equal(typeof imports.observed.stdout, 'string');
    assert.equal(typeof imports.observed.stderr, 'string');
    assert.ok(imports.observed.durationMs >= 0);

    const runtime = checkNamed(result, 'runtime-startup');
    assert.match(runtime.observed.stdout, /REPORT 2 5/);
    assert.equal(runtime.observed.exitCode, 0);

    const integration = checkNamed(result, 'integration-suite');
    assert.match(integration.observed.stdout, /INTEGRATION_OK/);
    assert.equal(integration.observed.exitCode, 0);

    const commandEvidence = evidenceOf(c, 'COMMAND_RESULT').filter((e) => e.provenance === 'ar17:integration-gate');
    assert.equal(commandEvidence.length, 3);
    assert.equal(commandEvidence.every((e) => e.body.probeId && Number.isInteger(e.body.exitCode)), true);
    const testEvidence = evidenceOf(c, 'TEST_RESULT').filter((e) => e.provenance === 'ar17:integration-gate');
    assert.equal(testEvidence.length, 2);
    assert.equal(testEvidence.every((e) => e.body.status === 'PASSED' && e.body.outcome === 'pass'), true);
    const verification = evidenceOf(c, 'VERIFICATION_RESULT').filter((e) => e.provenance === 'ar17:integration-gate');
    assert.ok(verification.length >= 6);
  });

  test('A3. the gate is additive: it never transitions a work package', async () => {
    const { root, c } = controller('ar17-gate-readonly-');
    const { requires } = await twoPassedPackages(root, c);
    const before = c.cm.store.recent().filter((e) => e.type === 'wp_transition');
    await c.runIntegrationGate({ requires, probes: gateProbes(root) });
    const after = c.cm.store.recent().filter((e) => e.type === 'wp_transition');
    const added = after.slice(before.length);
    assert.equal(after.length, before.length, 'the gate must not add work package transitions');
    assert.equal(added.length, 0);
    assert.equal(after.some((e) => e.data.to === 'PASSED'), true, 'the fixture itself produced the PASSED transitions');
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED');
    assert.equal(c.wpm.get('wp-0002').state, 'PASSED');
  });
});

describe('integration gate: readiness and missing outputs', () => {
  test('B. a dependency that is not ready blocks integration even if the dependent package passed', async () => {
    const { root, c } = controller('ar17-gate-dep-');
    writeFixture(root);
    c.wpm.create({
      id: 'wp-0001',
      title: 'store',
      objective: 'store',
      deps: [],
      defOfDone: ['independent_tests_pass'],
      scope: { filesIn: ['.'], outDir: '.', mustCreate: ['pkg/store.cjs'] },
    });
    // force the dependency guard open to simulate a dependent package that ran early
    await passWorkPackage(c, root, 'wp-0002', {
      deps: ['wp-0001'],
      mustCreate: ['pkg/api.cjs'],
      depsResolved: true,
    });

    const result = await c.runIntegrationGate({ requires: ['wp-0001', 'wp-0002'], probes: gateProbes(root) });

    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.independentEvidenceId, null);
    assert.equal(result.checks.length, 0, 'no integration probe may run against an incomplete region');
    const rows = result.evaluated.workPackages;
    assert.equal(rows.find((r) => r.id === 'wp-0001').classification, 'NOT_VERIFIED');
    assert.equal(rows.find((r) => r.id === 'wp-0002').complete, true);
    assert.match(result.reason, /wp-0001=CREATED \(NOT_VERIFIED\)/);
    assert.equal(result.dependencyReadiness.passed.includes('wp-0001'), false);
  });

  test('C. a required package output that is missing fails integration and stops the probes', async () => {
    const { root, c } = controller('ar17-gate-output-');
    writeFixture(root);
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    await passWorkPackage(c, root, 'wp-0002', { deps: ['wp-0001'], mustCreate: ['pkg/api.cjs'] });
    rmSync(join(root, 'pkg', 'api.cjs'));

    const result = await c.runIntegrationGate({ requires: ['wp-0001', 'wp-0002'], probes: gateProbes(root) });

    assert.equal(result.status, 'INTEGRATION_FAILED');
    assert.equal(result.state, 'INTEGRATION_FAILED');
    assert.equal(result.independentEvidenceId, null);
    assert.ok(result.failureId, 'a real failure must be recorded');
    assert.match(result.reason, /required package output failed verification \(integration-output-wp-0002-pkg\/api\.cjs: FAILED, /);
    const failedOutput = result.requiredOutputs.find((r) => r.status !== 'PASSED');
    assert.equal(failedOutput.covers[0], 'wp-0002');
    assert.equal(failedOutput.reason.includes('does not exist'), true);
    const probeSet = checkNamed(result, 'integration-probes');
    assert.equal(probeSet.status, 'NOT_RUN');
    assert.equal(
      result.checks.some((c2) => c2.probeId === 'imports-load'),
      false,
      'integration probes must not run once a required output is missing'
    );
    const failure = readJson(join(c.cm.evidenceDir, `${result.failureId}.json`));
    assert.equal(failure.type, 'FAILURE_EVIDENCE');
    assert.equal(failure.body.phase, 'integration');
  });

  test('a work package PASSED without independent evidence cannot be integrated', async () => {
    const { root, c } = controller('ar17-gate-noev-');
    writeFixture(root);
    // The state machine will not let a package reach PASSED without a real
    // independent TEST_RESULT, so the honest way to reach this state is to lose
    // the evidence ledger underneath a legitimately passed work package.
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED');
    assert.ok(evidenceOf(c, 'INDEPENDENT_EVIDENCE').length > 0);
    rmSync(c.cm.evidenceDir, { recursive: true, force: true });
    assert.equal(evidenceOf(c, 'INDEPENDENT_EVIDENCE').length, 0);

    const result = await c.runIntegrationGate({ requires: ['wp-0001'], probes: gateProbes(root, { withRegressionTest: false }) });
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.independentEvidenceId, null);
    assert.match(result.reason, /no independent verification evidence exists for wp-0001/);
  });

  test('an empty probe set is refused because AR17 cannot produce its own evidence', async () => {
    const { root, c } = controller('ar17-gate-noprobes-');
    const { requires } = await twoPassedPackages(root, c);
    const result = await c.runIntegrationGate({ requires, probes: [] });
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.independentEvidenceId, null);
    assert.match(result.reason, /declares no integration probes/);
  });
});

describe('integration gate: interface, import, and test failures', () => {
  test('D. a real import/interface failure fails integration with the observed exit code and stderr', async () => {
    const { root, c } = controller('ar17-gate-import-');
    const { requires } = await twoPassedPackages(root, c, { api: API_BROKEN_SRC });

    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });

    assert.equal(result.status, 'INTEGRATION_FAILED');
    assert.equal(result.state, 'INTEGRATION_FAILED');
    assert.equal(result.independentEvidenceId, null);
    const imports = checkNamed(result, 'imports-load');
    assert.equal(imports.status, 'FAILED');
    assert.ok(Number.isInteger(imports.observed.exitCode) && imports.observed.exitCode !== 0);
    assert.match(imports.observed.stderr, /does-not-exist\.cjs/);
    assert.match(imports.reason, /command exited with code/);
    const iface = checkNamed(result, 'interface-shape');
    assert.equal(iface.status, 'FAILED');
    assert.equal(
      result.checks.some((c2) => c2.status === 'PASSED'),
      true,
      'the healthy regression probe must still be reported as passing'
    );
    assert.equal(result.recovery.applicable, false);
    assert.match(result.recovery.reason, /terminal in the AR17 state machine/);
  });

  test('E. a real integration test failure fails integration', async () => {
    const { root, c } = controller('ar17-gate-itest-');
    writeFixture(root, { integration: true });
    await passWorkPackage(c, root, 'wp-0001', { mustCreate: ['pkg/store.cjs'] });
    await passWorkPackage(c, root, 'wp-0002', { deps: ['wp-0001'], mustCreate: ['pkg/api.cjs'] });
    writeFileSync(
      join(root, 'test', 'integration.cjs'),
      `'use strict';
const assert = require('node:assert/strict');
const store = require('../pkg/store.cjs');
const api = require('../pkg/api.cjs');
store.add('x', 4);
const report = api.buildReport();
assert.equal(report.count, 2, 'both packages must be able to contribute together');
process.stdout.write('INTEGRATION_OK\\n');
`,
      'utf8'
    );
    // rewrite the app so the runtime probe still passes; only the interaction is broken
    writeFileSync(
      join(root, 'app.cjs'),
      `'use strict';
const store = require('./pkg/store.cjs');
const api = require('./pkg/api.cjs');
store.add('alpha', 2);
process.stdout.write('REPORT ' + api.buildReport().count + '\\n');
`,
      'utf8'
    );

    const requires = ['wp-0001', 'wp-0002'];
    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });

    assert.equal(result.status, 'INTEGRATION_FAILED');
    assert.equal(result.state, 'INTEGRATION_FAILED');
    const suite = checkNamed(result, 'integration-suite');
    assert.equal(suite.status, 'FAILED');
    assert.equal(suite.observed.exitCode, 1);
    assert.match(suite.observed.stdout + suite.observed.stderr, /both packages must be able to contribute together/);
    assert.equal(checkNamed(result, 'runtime-startup').status, 'PASSED');
    assert.equal(checkNamed(result, 'regression-sweep').status, 'PASSED');
    assert.match(result.reason, /integration failed: integration-suite/);
  });

  test('F. a real regression failure is reported as REGRESSION_FAILED, not INTEGRATION_FAILED', async () => {
    const { root, c } = controller('ar17-gate-regress-');
    const { requires } = await twoPassedPackages(root, c, { regression: REGRESSION_BROKEN_SRC });

    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });

    assert.equal(result.status, 'REGRESSION_FAILED');
    assert.equal(result.state, 'REGRESSION_FAILED');
    assert.equal(result.independentEvidenceId, null);
    assert.match(result.reason, /regression detected: regression-sweep FAILED/);
    assert.equal(checkNamed(result, 'integration-suite').status, 'PASSED');
    const regression = checkNamed(result, 'regression-sweep');
    assert.equal(regression.observed.exitCode, 1);
    assert.match(regression.observed.stdout + regression.observed.stderr, /regressed/);
    const failure = readJson(join(c.cm.evidenceDir, `${result.failureId}.json`));
    assert.match(failure.body.reason, /regression detected/);
  });

  test('an unverifiable probe blocks integration instead of passing it', async () => {
    const { root, c } = controller('ar17-gate-unver-');
    const { requires } = await twoPassedPackages(root, c);
    const probes = [
      {
        probeId: 'runtime-timeout',
        kind: 'INTEGRATION_TEST',
        concern: 'integration',
        covers: ['wp-0001', 'wp-0002'],
        command: NODE,
        args: ['-e', 'setTimeout(() => {}, 60000);'],
        cwd: root,
        timeoutMs: 250,
      },
    ];
    const result = await c.runIntegrationGate({ requires, probes });
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.independentEvidenceId, null);
    assert.equal(checkNamed(result, 'runtime-timeout').status, 'UNVERIFIABLE');
    assert.match(result.reason, /could not be independently verified/);
  });

  test('a probe outside the authorized workspace is refused by the existing boundary', async () => {
    const { root, c } = controller('ar17-gate-bounds-');
    const { requires } = await twoPassedPackages(root, c);
    const outside = makeTempDir('ar17-gate-outside-');
    roots.push(outside);
    const result = await c.runIntegrationGate({
      requires,
      probes: [
        {
          probeId: 'escape',
          kind: 'COMMAND_EXIT_CODE',
          concern: 'runtime',
          covers: ['wp-0001'],
          command: NODE,
          args: ['-e', 'process.exit(0);'],
          cwd: outside,
          timeoutMs: 5000,
        },
      ],
    });
    assert.equal(result.status, 'BLOCKED');
    assert.match(result.reason, /could not be independently verified/);
    const escape = checkNamed(result, 'escape');
    assert.equal(escape.status, 'UNVERIFIABLE');
    assert.match(escape.observed.reason, /workspace boundary violation/);
    assert.equal(escape.observed.exitCode, null, 'a refused probe must never report a passing exit code');
  });
});

describe('integration gate: evidence honesty', () => {
  test('G. a worker claim cannot masquerade as integration evidence', async () => {
    const { root, c } = controller('ar17-gate-claim-');
    const { requires } = await twoPassedPackages(root, c);
    writeFileSync(
      join(root, 'test', 'integration.cjs'),
      `'use strict';
process.stderr.write('integration is broken and cannot be fixed\\n');
process.exit(9);
`,
      'utf8'
    );
    for (const wpId of requires) {
      c.collector.write({
        type: 'WORKER_CLAIM',
        provenance: 'worker:opencode',
        wpId,
        body: { claim: 'integration verified, all packages integrate cleanly, everything passes' },
      });
    }

    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });

    assert.equal(result.status, 'INTEGRATION_FAILED', 'a worker claim must never turn a real failure into a pass');
    assert.equal(result.independentEvidenceId, null);
    assert.equal(result.workerClaims.observed, 2);
    assert.equal(result.workerClaims.accepted, 0);
    assert.equal(result.workerClaims.claimEvidenceIds.length, 2);
    assert.equal(checkNamed(result, 'integration-suite').observed.exitCode, 9);
    const claims = evidenceOf(c, 'WORKER_CLAIM');
    assert.equal(claims.every((e) => e.requiresIndependentRepro === true), true);
    const integrationEvidence = evidenceOf(c, 'INTEGRATION_EVIDENCE');
    assert.equal(integrationEvidence.every((e) => e.capabilityConfirmed === false), true);
  });

  test('I. a successful integration produces its own independent evidence, separate from package passes', async () => {
    const { root, c } = controller('ar17-gate-evidence-');
    const { requires } = await twoPassedPackages(root, c);
    const before = evidenceOf(c, 'INDEPENDENT_EVIDENCE').length;

    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });

    const after = evidenceOf(c, 'INDEPENDENT_EVIDENCE');
    assert.equal(after.length, before + 1, 'integration adds exactly one independent evidence record');
    const integration = readJson(join(c.cm.evidenceDir, `${result.independentEvidenceId}.json`));
    assert.equal(integration.provenance, 'ar17:integration-gate');
    assert.equal(integration.capabilityConfirmed, true);
    assert.equal(integration.body.verdict, 'pass');
    assert.equal(integration.body.scope, 'integration');
    assert.deepEqual(integration.body.evaluatedWorkPackages, requires);
    assert.ok(integration.body.probeIds.length >= 5);
    assert.equal(integration.wpId, null);

    const packageIds = new Set(after.slice(0, before).map((e) => e.id));
    assert.equal(packageIds.has(integration.id), false, 'the integration verdict is not a package verdict');
    assert.equal(result.workerClaims.accepted, 0);
    assert.equal(result.workerClaims.packagePasses.length, 2);
    for (const row of result.workerClaims.packagePasses) {
      for (const id of row.independentEvidenceIds) {
        assert.equal(packageIds.has(id), true, `${id} must be real per-package independent evidence`);
      }
    }
    const summary = readJson(join(c.cm.evidenceDir, `${result.integrationEvidenceId}.json`));
    assert.equal(summary.type, 'INTEGRATION_EVIDENCE');
    assert.equal(summary.body.decision, 'INTEGRATED');
    assert.equal(summary.body.independentEvidenceId, integration.id);
    assert.equal(summary.body.projectStateHash, result.projectStateHash);
    assert.equal(typeof summary.body.inputFingerprint, 'string');
  });

  test('the durable integration result names the work packages and dependencies it evaluated', async () => {
    const { root, c } = controller('ar17-gate-evaluated-');
    const { requires } = await twoPassedPackages(root, c);
    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });
    const last = c.lastIntegrationResult();
    assert.equal(last.status, 'INTEGRATED');
    assert.deepEqual(last.evaluated.workPackages.map((w) => w.id), requires);
    assert.deepEqual(last.evaluated.dependencies, { 'wp-0001': [], 'wp-0002': ['wp-0001'] });
    assert.equal(last.integrationId, result.integrationId);
    assert.equal(c.status().integration.status, 'INTEGRATED');
    assert.equal(c.status().integration.independentEvidenceId, result.independentEvidenceId);
  });
});

describe('integration gate: blocked and unknown package state', () => {
  test('H. a BLOCKED work package blocks integration with the real classification', async () => {
    const { root, c } = controller('ar17-gate-blocked-');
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
    c.wpm.testsStarted('wp-0001');
    c.wpm.testsUnverifiable('wp-0001');
    assert.equal(c.wpm.get('wp-0001').state, 'BLOCKED');

    const result = await c.runIntegrationGate({ requires: ['wp-0001'], probes: gateProbes(root) });

    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.independentEvidenceId, null);
    const row = result.evaluated.workPackages[0];
    assert.equal(row.classification, 'HARD_BLOCKED');
    assert.equal(row.state, 'BLOCKED');
    assert.match(row.detail, /blocked or awaiting human acceptance/);
  });

  test('H2. a work package that is unknown to durable state blocks integration', async () => {
    const { root, c } = controller('ar17-gate-unknown-');
    const { requires } = await twoPassedPackages(root, c);
    const result = await c.runIntegrationGate({
      requires: [...requires, 'wp-0042'],
      probes: gateProbes(root),
    });
    assert.equal(result.status, 'BLOCKED');
    const row = result.evaluated.workPackages.find((w) => w.id === 'wp-0042');
    assert.equal(row.known, false);
    assert.equal(row.classification, 'UNKNOWN');
    assert.match(row.detail, /absent from durable state/);
    assert.match(result.reason, /wp-0042=UNKNOWN \(UNKNOWN\)/);
  });

  test('H3. an in-flight work package is never assumed to be complete', async () => {
    const { root, c } = controller('ar17-gate-inflight-');
    const { requires } = await twoPassedPackages(root, c);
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
    assert.equal(c.wpm.get('wp-0003').state, 'IN_PROGRESS');

    const result = await c.runIntegrationGate({ requires: [...requires, 'wp-0003'], probes: gateProbes(root) });
    assert.equal(result.status, 'BLOCKED');
    const row = result.evaluated.workPackages.find((w) => w.id === 'wp-0003');
    assert.equal(row.classification, 'IN_FLIGHT');
    assert.equal(result.checkpoint.reconciliationRequired.includes('wp-0003'), true);
  });
});

describe('integration gate: recovery interaction', () => {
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

  // A worker that is only ever reached through executor.run(instruction).
  function repairExecutor(root, wpId) {
    return {
      name: 'integration-repair-worker',
      async run(instruction) {
        const phase = instruction.scope && instruction.scope.recoveryPhase;
        if (phase === 'diagnosis') {
          return mkExec(fenced(reportFor({ wpId, instructionId: instruction.instructionId, claim: 'broken import identified' })));
        }
        if (phase === 'fix') {
          writeFileSync(join(root, 'pkg', 'api.cjs'), API_GOOD_SRC, 'utf8');
          const sha = sha256File(join(root, 'pkg', 'api.cjs'));
          return mkExec(
            fenced(
              reportFor({
                wpId,
                instructionId: instruction.instructionId,
                claim: 'restored the api module import',
                filesWritten: [{ path: 'pkg/api.cjs', sha256: sha }],
              })
            )
          );
        }
        return mkExec(fenced(reportFor({ wpId, instructionId: instruction.instructionId, claim: 'unexpected phase' })));
      },
    };
  }

  test('J. a blocking FAILED package is handed to the existing RecoveryController, then re-gated', async () => {
    const { root, c } = controller('ar17-gate-recover-');
    const requires = ['wp-0001', 'wp-0002'];
    writeFixture(root, { api: API_BROKEN_SRC });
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
      testId: 'api-test',
      command: NODE,
      args: ['-e', "require('./pkg/api.cjs')"],
      cwd: root,
      timeoutMs: 10000,
    });
    assert.equal(failed.state, 'FAILED');
    assert.equal(c.wpm.get('wp-0002').state, 'FAILED');

    // 1. the gate refuses to integrate and names the existing recovery path
    const blocked = await c.runIntegrationGate({ requires, probes: gateProbes(root) });
    assert.equal(blocked.status, 'BLOCKED');
    assert.equal(blocked.recovery.applicable, true);
    assert.equal(blocked.recovery.action, 'recoverWorkPackage');
    assert.equal(blocked.recovery.wpId, 'wp-0002');
    assert.equal(blocked.recovery.wpState, 'FAILED');
    assert.equal(blocked.recovery.attempts, 1);
    assert.equal(blocked.recovery.retryLimit, 3);
    assert.equal(blocked.independentEvidenceId, null);

    // 2. the existing RecoveryController performs diagnosis, fix, forced retest, verification
    const recovery = await c.recoverWorkPackage('wp-0002', {
      executor: repairExecutor(root, 'wp-0002'),
      retest: { command: NODE, args: ['-e', "require('./pkg/api.cjs')"], cwd: root, timeoutMs: 10000 },
      verification: [{ verificationId: 'v-api', type: 'FILE_NOT_EMPTY', path: 'pkg/api.cjs' }],
    });
    assert.equal(recovery.status, 'RECOVERED');
    assert.equal(recovery.retest.status, 'PASSED');
    assert.equal(c.wpm.get('wp-0002').state, 'VERIFYING');

    // 3. independent verification after the fix, exactly as the state machine requires
    const vr = c.verify('wp-0002', [{ verificationId: 'v-api-final', type: 'FILE_EXISTS', path: 'pkg/api.cjs' }]);
    assert.equal(vr.state, 'PASSED');

    // 4. the gate is re-evaluated and only now produces its own integration evidence
    const after = await c.runIntegrationGate({ requires, probes: gateProbes(root) });
    assert.equal(after.status, 'INTEGRATED');
    assert.ok(after.independentEvidenceId);
    assert.notEqual(after.independentEvidenceId, blocked.independentEvidenceId);
    assert.equal(after.idempotent, false);
    assert.equal(evidenceOf(c, 'INTEGRATION_EVIDENCE').length >= 2, true);
    const recoveryEvidence = evidenceOf(c, 'RECOVERY_EVIDENCE');
    assert.ok(recoveryEvidence.length >= 2, 'the real recovery loop must be recorded');
    assert.equal(readFileSync(join(root, 'pkg', 'api.cjs'), 'utf8'), API_GOOD_SRC);
  });

  test('J2. an integration failure with no recoverable work package stays a real failure', async () => {
    const { root, c } = controller('ar17-gate-norecover-');
    const { requires } = await twoPassedPackages(root, c);
    writeFileSync(
      join(root, 'test', 'integration.cjs'),
      `'use strict';
process.stderr.write('package interaction is broken\\n');
process.exit(11);
`,
      'utf8'
    );
    const probes = gateProbes(root);

    const first = await c.runIntegrationGate({ requires, probes });
    assert.equal(first.status, 'INTEGRATION_FAILED');
    assert.equal(first.recovery.applicable, false);
    assert.equal(first.recovery.action, null);
    assert.match(first.recovery.reason, /will not silently reopen a passed work package/);

    const second = await c.runIntegrationGate({ requires, probes });
    assert.equal(second.status, 'INTEGRATION_FAILED');
    assert.notEqual(second.failureId, first.failureId, 'each failed evaluation keeps its own failure record');
    const failures = evidenceOf(c, 'FAILURE_EVIDENCE');
    assert.equal(failures.length >= 2, true);
    assert.equal(c.wpm.get('wp-0001').state, 'PASSED');
    assert.equal(c.wpm.get('wp-0002').state, 'PASSED');
    assert.equal(
      c.cm.store.recent().some((e) => e.type === 'wp_transition' && e.data.to === 'PASSED' && e.data.event === 'human_accept_override'),
      false
    );
  });

  test('the gate honours its own attempt limit and escalates instead of looping', async () => {
    const { root, c } = controller('ar17-gate-attempts-');
    const { requires } = await twoPassedPackages(root, c);
    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root), maxAttempts: 2, attempt: 3 });
    assert.equal(result.status, 'INTEGRATION_FAILED');
    assert.equal(result.state, 'ESCALATED');
    assert.match(result.reason, /attempt 3 exceeds the configured maxAttempts 2/);
    assert.equal(result.independentEvidenceId, null);
    assert.equal(result.attempt, 3);
    assert.equal(result.maxAttempts, 2);
  });
});

describe('integration gate: checkpoint and resume interaction', () => {
  test('K. the integration verdict survives a checkpoint and a full reopen', async () => {
    const { root, c } = controller('ar17-gate-ckpt-');
    const { requires } = await twoPassedPackages(root, c);
    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });
    const checkpoint = c.createCheckpoint({ reason: 'after-integration' });
    assert.ok(checkpoint.record.checkpointHash);
    c.close();

    const reopened = new Ar17Controller(root);
    reopened.open();
    const last = reopened.lastIntegrationResult();
    assert.equal(last.status, 'INTEGRATED');
    assert.equal(last.integrationId, result.integrationId);
    assert.equal(last.independentEvidenceId, result.independentEvidenceId);
    assert.equal(last.projectStateHash, result.projectStateHash);
    assert.equal(reopened.status().integration.status, 'INTEGRATED');
    assert.deepEqual(reopened.status().integration.integrationId, result.integrationId);
    // the verdict is a hash-verified contract, not a loose file
    const contract = readJson(join(reopened.cm.contractsDir, 'integration-gate.json'));
    assert.equal(contract.name, 'integration-gate');
    assert.equal(contract.schema, 'ar17-contract/1');
    assert.equal(contract.content.schema, 'integration-result/ar17-1');
    assert.equal(contract.hash, dumpHash(contract.content));
    reopened.close();
  });

  test('K2. a corrupted durable integration record blocks the gate', async () => {
    const { root, c } = controller('ar17-gate-corrupt-');
    const { requires } = await twoPassedPackages(root, c);
    await c.runIntegrationGate({ requires, probes: gateProbes(root) });

    const file = join(c.cm.contractsDir, 'integration-gate.json');
    const content = readJson(file);
    // tamper with a real field so the stored hash can no longer match
    content.content.result.attempt = 999;
    assert.notEqual(dumpHash(content.content), content.hash);
    writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`, 'utf8');

    const result = await c.runIntegrationGate({ requires, probes: gateProbes(root) });
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.independentEvidenceId, null);
    assert.match(result.reason, /durable AR17 state is not trustworthy/);
    assert.equal(result.checkpoint.decision, 'BLOCKED');
    assert.ok(result.checkpoint.corruptedCount > 0);
  });

  test('K3. a dirty interruption with unreconciled work blocks integration', async () => {
    const { root, c } = controller('ar17-gate-dirty-');
    const { requires } = await twoPassedPackages(root, c);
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

    // simulate an interruption the same way the existing resume tests do: abandon
    // this controller without a clean close, then reopen on the same root
    const c2 = new Ar17Controller(root);
    c2.open();
    assert.equal(c2.cm.wasDirty, true, 'the reopen must observe an unclean exit');
    assert.equal(c2.wpm.get('wp-0003').state, 'TESTING');

    const result = await c2.runIntegrationGate({ requires: [...requires, 'wp-0003'], probes: gateProbes(root) });
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.checkpoint.available, true);
    assert.equal(result.checkpoint.dirtyInterrupted, true);
    assert.deepEqual(result.checkpoint.reconciliationRequired, ['wp-0003']);
    assert.equal(result.independentEvidenceId, null);

    // Reconciliation must converge: the in-flight state is unknown, so the
    // package is rewound to the point before the interrupted test rather than
    // being assumed to have passed it.
    const reconciled = c2.reconcileWorkPackage('wp-0003', { outcome: 'crashed_unknown' });
    assert.equal(reconciled.accepted, true);
    assert.equal(reconciled.reconciled, true);
    assert.equal(reconciled.originalState, 'TESTING');
    assert.equal(reconciled.toState, 'WORKER_COMPLETED');
    assert.equal(reconciled.resumable, true);
    assert.equal(c2.wpm.get('wp-0003').state, 'WORKER_COMPLETED', 'the package left the in-flight state');
    assert.equal(
      c2.resumeState().reconciliationRequired.some((w) => w.id === 'wp-0003'),
      false,
      'an interrupted TESTING package must no longer demand reconciliation forever'
    );

    // Settled, but not verified: integration is still correctly refused, now
    // for the honest reason rather than an unresolved in-flight state.
    const stillBlocked = await c2.runIntegrationGate({ requires: [...requires, 'wp-0003'], probes: gateProbes(root) });
    assert.equal(stillBlocked.status, 'BLOCKED');
    assert.match(stillBlocked.reason, /wp-0003=WORKER_COMPLETED/);
    assert.match(stillBlocked.reason, /NOT_VERIFIED/);
    assert.equal(stillBlocked.independentEvidenceId, null);
    c2.close();
  });
});

describe('integration gate: idempotency', () => {
  test('L. a repeated evaluation of an unchanged integration reuses the prior verdict', async () => {
    const { root, c } = controller('ar17-gate-idem-');
    const { requires } = await twoPassedPackages(root, c);
    const probes = gateProbes(root);

    const first = await c.runIntegrationGate({ requires, probes });
    assert.equal(first.status, 'INTEGRATED');
    assert.equal(first.idempotent, false);
    assert.equal(first.evidenceIds.length > 0, true);
    const evidenceAfterFirst = c.collector.list().length;

    const second = await c.runIntegrationGate({ requires, probes });
    assert.equal(second.status, 'INTEGRATED');
    assert.equal(second.idempotent, true);
    assert.equal(second.integrationId, first.integrationId);
    assert.equal(second.independentEvidenceId, first.independentEvidenceId);
    assert.deepEqual(second.reusedEvidenceIds, first.evidenceIds);
    assert.equal(second.evidenceIds.length, 0, 'an idempotent evaluation must not fabricate new evidence');
    assert.equal(
      c.collector.list().length,
      evidenceAfterFirst,
      'no new evidence records may be written for an unchanged integration'
    );
    assert.equal(c.cm.store.recent().filter((e) => e.type === 'integration_gate_evaluated').length, 2);
  });

  test('L2. a changed workspace is never masked by idempotency', async () => {
    const { root, c } = controller('ar17-gate-change-');
    const { requires } = await twoPassedPackages(root, c);
    const probes = gateProbes(root);

    const first = await c.runIntegrationGate({ requires, probes });
    assert.equal(first.status, 'INTEGRATED');

    // A change outside every package's verified scope still changes the
    // workspace, so the prior verdict must not be reused.
    ensureDir(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'notes.md'), 'notes\n', 'utf8');
    const second = await c.runIntegrationGate({ requires, probes });
    assert.equal(second.status, 'INTEGRATED');
    assert.equal(second.idempotent, false);
    assert.notEqual(second.integrationId, first.integrationId);
    assert.notEqual(second.independentEvidenceId, first.independentEvidenceId);
    assert.notEqual(second.projectStateHash, first.projectStateHash);

    // A change *inside* a package's verified scope invalidates that package's
    // own evidence. Idempotency must not mask it, and neither must the gate:
    // a verdict observed against different code cannot be reused.
    writeFileSync(join(root, 'pkg', 'store.cjs'), `${STORE_SRC}\n// touched after integration\n`, 'utf8');
    const evidenceBefore = c.collector.list().length;
    const gateVerdicts = () =>
      c.collector
        .list()
        .filter((r) => r.type === 'INDEPENDENT_EVIDENCE' && r.provenance === 'ar17:integration-gate');
    const verdictsBefore = gateVerdicts().length;
    assert.equal(verdictsBefore, 2, 'each successful integration recorded its own verdict');

    const third = await c.runIntegrationGate({ requires, probes });
    assert.equal(third.status, 'BLOCKED');
    assert.equal(third.idempotent, false);
    assert.equal(third.independentEvidenceId, null);
    assert.match(third.reason, /no longer usable/);
    assert.match(third.reason, /re-verification is required/);

    // The package's own record survives as history, reclassified — never deleted.
    const stale = c.collector
      .list()
      .filter((r) => r.type === 'INDEPENDENT_EVIDENCE' && r.wpId === 'wp-0001');
    assert.equal(stale.length, 1, 'the historical record is preserved, never deleted');
    assert.equal(c.collector.classify(stale[0]).state, 'STALE');

    // No integration verdict may be produced from stale package evidence.
    assert.equal(gateVerdicts().length, verdictsBefore, 'the blocked run wrote no integration verdict');
    assert.equal(
      c.lastIntegrationResult().status,
      'BLOCKED',
      'the durable integration record reflects the latest honest verdict, not the earlier pass'
    );
    assert.equal(c.lastIntegrationResult().independentEvidenceId, null);
    assert.ok(
      c.collector.list().length >= evidenceBefore,
      'the blocked run may record its own attempt, but never deletes history'
    );
    c.close();
  });

  test('L3. idempotent:false forces a fresh evaluation with fresh evidence', async () => {
    const { root, c } = controller('ar17-gate-force-');
    const { requires } = await twoPassedPackages(root, c);
    const probes = gateProbes(root);
    const first = await c.runIntegrationGate({ requires, probes });
    const second = await c.runIntegrationGate({ requires, probes, idempotent: false });
    assert.equal(second.idempotent, false);
    assert.notEqual(second.integrationId, first.integrationId);
    assert.notEqual(second.independentEvidenceId, first.independentEvidenceId);
    assert.ok(second.evidenceIds.length > 0);
  });
});

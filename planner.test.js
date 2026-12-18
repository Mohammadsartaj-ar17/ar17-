import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseBlueprint } from '../src/planner/blueprint-loader.js';
import { buildMasterPlan } from '../src/planner/master-plan.js';
import { validateDag, topoOrder, readiness } from '../src/planner/dependency-manager.js';

const GOOD_JSON = {
  specId: 'taskledger-1',
  version: '1',
  project: { name: 'TaskLedger', kind: 'cli', targetDir: '.' },
  evidenceRequirements: ['tests', 'build'],
  workPackages: [
    { id: 'wp-0001', title: 'Config', objective: 'Config loader', deps: [] },
    { id: 'wp-0002', title: 'Store', objective: 'Persistent store', deps: ['wp-0001'] },
    { id: 'wp-0003', title: 'Cli', objective: 'CLI frontend', deps: ['wp-0002'] },
  ],
};

const MD_BLUEPRINT = `# AR17_PROJECT TaskLedger
project.kind: cli
project.target: .
evidence: tests, build
constraint: no external network

## workpackages
- wp-0001 | ConfigLoader | Load and validate config file | deps: | create: src/config.js, src/config.test.js
- wp-0002 | TaskStore | Persist tasks to disk | deps: wp-0001 | create: src/store.js, src/store.test.js
- wp-0003 | Cli | Wire commands together | deps: wp-0001, wp-0002 | create: bin/task.js

## acceptance
- acc-1 | all_work_packages_pass | tests, build
`;

describe('blueprint loader', () => {
  test('parses a JSON blueprint and normalizes it', () => {
    const bp = parseBlueprint(GOOD_JSON);
    assert.equal(bp.schema, 'blueprint/1');
    assert.equal(bp.project.name, 'TaskLedger');
    assert.equal(bp.workPackages.length, 3);
    assert.equal(bp.workPackages[0].id, 'wp-0001');
    assert.equal(bp.contentHash.length, 64);
  });

  test('assigns generated ids when blueprint omits them', () => {
    const input = {
      project: { name: 'X' },
      workPackages: [
        { title: 'Alpha', objective: 'a' },
        { title: 'Beta', objective: 'b', deps: ['wp-0001'] },
      ],
    };
    const bp = parseBlueprint(input);
    assert.equal(bp.workPackages[0].id, 'wp-0001');
    assert.equal(bp.workPackages[1].id, 'wp-0002');
  });

  test('parses the documented markdown grammar', () => {
    const bp = parseBlueprint(MD_BLUEPRINT);
    assert.equal(bp.project.name, 'TaskLedger');
    assert.equal(bp.project.kind, 'cli');
    assert.deepEqual(bp.evidenceRequirements, ['tests', 'build']);
    assert.equal(bp.constraints.length, 1);
    assert.equal(bp.workPackages.length, 3);
    const store = bp.workPackages[1];
    assert.deepEqual(store.deps, ['wp-0001']);
    assert.deepEqual(store.scope.mustCreate, ['src/store.js', 'src/store.test.js']);
    assert.equal(bp.acceptanceCriteria[0].requiresEvidence.length, 2);
  });

  test('rejects malformed blueprints', () => {
    assert.throws(() => parseBlueprint(''), /empty/);
    assert.throws(() => parseBlueprint('   \n  '), /empty/);
    assert.throws(() => parseBlueprint('this is not json {'), /invalid/);
    assert.throws(() => parseBlueprint({ project: { name: 'x' } }), /workPackages/);
    assert.throws(
      () => parseBlueprint({ workPackages: [{ title: 'a', objective: 'b' }] }),
      /project.name/
    );
    assert.throws(() => parseBlueprint({ project: { name: 'X' }, workPackages: [] }), /workPackages/);
  });
});

describe('master plan', () => {
  test('buildMasterPlan produces wp records, deps map and gate', () => {
    const bp = parseBlueprint(GOOD_JSON);
    const plan = buildMasterPlan(bp);
    assert.equal(plan.schema, 'master-plan/1');
    assert.equal(plan.workPackages.length, 3);
    assert.deepEqual(plan.deps['wp-0002'], ['wp-0001']);
    assert.deepEqual(plan.integrationGate.requires, ['wp-0001', 'wp-0002', 'wp-0003']);
    assert.equal(plan.workPackages[0].state, 'CREATED');
  });

  test('rejects duplicate work package ids', () => {
    const dup = {
      project: { name: 'D' },
      workPackages: [
        { id: 'wp-0001', title: 'a', objective: 'b' },
        { id: 'wp-0001', title: 'c', objective: 'd' },
      ],
    };
    assert.throws(() => parseBlueprint(dup), /duplicate work package id wp-0001/);
    assert.throws(() => buildMasterPlan(dup), /duplicate/);
  });
});

describe('dependency manager', () => {
  const ids = ['wp-0001', 'wp-0002', 'wp-0003', 'wp-0004'];
  const edges = {
    'wp-0001': [],
    'wp-0002': ['wp-0001'],
    'wp-0003': ['wp-0002'],
    'wp-0004': ['wp-0001', 'wp-0003'],
  };

  test('valid DAG produces stable topological order', () => {
    const dag = validateDag(ids, edges);
    assert.equal(dag.ok, true);
    assert.deepEqual(dag.order, ['wp-0001', 'wp-0002', 'wp-0003', 'wp-0004']);
    assert.deepEqual(topoOrder(ids, edges), ['wp-0001', 'wp-0002', 'wp-0003', 'wp-0004']);
  });

  test('readiness exposes ready vs blocked packages', () => {
    let r = readiness(ids, edges, []);
    assert.deepEqual(r.ready, ['wp-0001']);
    assert.deepEqual(r.blocked, ['wp-0002', 'wp-0003', 'wp-0004']);
    r = readiness(ids, edges, ['wp-0001']);
    assert.deepEqual(r.ready, ['wp-0002']);
    r = readiness(ids, edges, ['wp-0001', 'wp-0002', 'wp-0003', 'wp-0004']);
    assert.deepEqual(r.ready, []);
    assert.deepEqual(r.blocked, []);
  });

  test('cycle detection flags overlapping dependencies', () => {
    const cyclic = {
      'wp-0001': ['wp-0002'],
      'wp-0002': ['wp-0001'],
    };
    const dag = validateDag(['wp-0001', 'wp-0002'], cyclic);
    assert.equal(dag.ok, false);
    assert.equal(dag.inCycle.length, 2);
  });

  test('unknown and self dependencies are rejected', () => {
    const bad = validateDag(['wp-0001'], { 'wp-0001': ['wp-9999', 'wp-0001'] });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.includes('unknown')));
    assert.ok(bad.errors.some((e) => e.includes('itself')));
  });
});
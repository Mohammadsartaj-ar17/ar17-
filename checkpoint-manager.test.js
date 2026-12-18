import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CheckpointManager } from '../src/state/checkpoint-manager.js';
import { makeTempDir } from '../src/util/fsutil.js';
import { readText } from '../src/util/fsutil.js';

const roots = [];

function freshRoot() {
  const root = makeTempDir('ar17-checkpoint-');
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function wp(overrides = {}) {
  return {
    id: 'wp-0001',
    title: 'Config',
    objective: 'Implement config loading',
    defOfDone: ['independent_tests_pass'],
    deps: [],
    ...overrides,
  };
}

describe('checkpoint manager', () => {
  test('init + addWorkPackage creates CREATED work package and durable files', () => {
    const cm = new CheckpointManager(freshRoot());
    cm.init();
    const created = cm.addWorkPackage(wp());
    assert.equal(created.state, 'CREATED');
    assert.equal(cm.getWp('wp-0001').state, 'CREATED');
    const ev = cm.store.recent().find((e) => e.type === 'wp_created');
    assert.ok(ev, 'wp_created event must exist in the log');
    assert.equal(cm.isDirty(), true, 'an open session with writes is dirty');
    cm.close();
    assert.equal(cm.isDirty(), false, 'a clean close clears the dirty marker');
  });

  test('close then open preserves state and is not dirty', () => {
    const root = freshRoot();
    const cm = new CheckpointManager(root);
    cm.init();
    cm.addWorkPackage(wp());
    cm.transition('wp-0001', 'wp_made_ready', { depsResolved: true });
    cm.close();

    const cm2 = new CheckpointManager(root);
    cm2.open();
    assert.equal(cm2.wasDirty, false);
    assert.equal(cm2.getWp('wp-0001').state, 'READY');
    cm2.close();
  });

  test('dirty shutdown detected on next open', () => {
    const root = freshRoot();
    const cm = new CheckpointManager(root);
    cm.init();
    cm.addWorkPackage(wp());
    // do NOT call close(); simulate crash
    const cm2 = new CheckpointManager(root);
    cm2.open();
    assert.equal(cm2.wasDirty, true);
    assert.equal(cm2.store.recent().length >= 1, true);
    cm2.close();
  });

  test('truncated trailing log line is detected and ignored', () => {
    const root = freshRoot();
    const cm = new CheckpointManager(root);
    cm.init();
    cm.addWorkPackage(wp());
    cm.transition('wp-0001', 'wp_made_ready', { depsResolved: true });
    cm.transition('wp-0001', 'wp_assigned');
    cm.close();

    const eventsFile = join(root, '.ar17', 'state', 'events', 'events.jsonl');
    appendFileSync(eventsFile, '{"id":"e000099","seq":99,"ts":"x","type":"wp_transition","data":{');

    const cm2 = new CheckpointManager(root);
    cm2.open();
    assert.equal(cm2.store.truncated, true);
    const seqs = cm2.store.recent().map((e) => e.seq);
    assert.equal(seqs.includes(99), false);
    cm2.close();
  });

  test('tampered work package file is rebuilt from the authoritative log', () => {
    const root = freshRoot();
    const cm = new CheckpointManager(root);
    cm.init();
    cm.addWorkPackage(wp());
    cm.transition('wp-0001', 'wp_made_ready', { depsResolved: true });
    cm.close();

    const wpFile = join(root, '.ar17', 'state', 'workpackages', 'wp-0001.json');
    const tampered = readText(wpFile).replace('"state": "READY"', '"state": "PASSED"');
    writeFileSync(wpFile, tampered);

    const cm2 = new CheckpointManager(root);
    cm2.open();
    assert.equal(cm2.getWp('wp-0001').state, 'READY');
    cm2.close();
  });

  test('writeContract/readContract roundtrip with a loaded blueprint', () => {
    const cm = new CheckpointManager(freshRoot());
    cm.init();
    cm.writeContract('blueprint', { blueprint: { name: 'x' } }, { eventType: 'blueprint_loaded' });
    const content = cm.readContract('blueprint');
    assert.deepEqual(content.blueprint, { name: 'x' });
    cm.close();
  });

  test('corrupted contract fails hash verification', () => {
    const root = freshRoot();
    const cm = new CheckpointManager(root);
    cm.init();
    cm.writeContract('blueprint', { blueprint: { name: 'x' } });
    cm.close();

    const file = join(root, '.ar17', 'state', 'contracts', 'blueprint.json');
    const text = readText(file).replace('"name": "x"', '"name": "y"');
    writeFileSync(file, text);

    const cm2 = new CheckpointManager(root);
    cm2.open();
    assert.throws(() => cm2.readContract('blueprint'), /corrupted/);
    cm2.close();
  });

  test('snapshot is recorded as durable artifact', () => {
    const root = freshRoot();
    const cm = new CheckpointManager(root);
    cm.init();
    cm.addWorkPackage(wp());
    const snap = cm.snapshot();
    assert.equal(snap.wps.length, 1);
    assert.equal(snap.fingerprint.length, 64);
    assert.ok(cm.store.recent().some((e) => e.type === 'snapshot_taken'));
    cm.close();
  });
});
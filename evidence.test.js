import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CheckpointManager } from '../src/state/checkpoint-manager.js';
import { EvidenceCollector } from '../src/evidence/evidence-collector.js';
import { makeTempDir } from '../src/util/fsutil.js';
import { projectFilesHash } from '../src/util/hash.js';

const roots = [];

function rig() {
  const root = makeTempDir('ar17-ev-');
  roots.push(root);
  const cm = new CheckpointManager(root);
  cm.init();
  const collector = new EvidenceCollector({
    evidenceDir: cm.evidenceDir,
    onEvent: (type, data) => cm.appendEvent(type, data),
    projectHashFn: () => projectFilesHash(root, ['.']),
  });
  return { root, cm, collector };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('evidence collector', () => {
  test('accepts all defined evidence types and records provenance', () => {
    const { collector, cm } = rig();
    const claim = collector.write({
      type: 'WORKER_CLAIM',
      provenance: 'worker:opencode',
      wpId: 'wp-0001',
      body: { claim: 'done', status: 'done' },
    });
    assert.equal(claim.requiresIndependentRepro, true);
    const ind = collector.write({
      type: 'INDEPENDENT_EVIDENCE',
      provenance: 'ar17:file-verifier',
      wpId: 'wp-0001',
      capabilityConfirmed: true,
      body: { verdict: 'pass' },
    });
    assert.equal(ind.capabilityConfirmed, true);
    assert.match(claim.id, /^ev\d{6}$/);
    assert.ok(cm.store.recent().some((e) => e.type === 'evidence_recorded'));
  });

  test('rejects unknown evidence types', () => {
    const { collector } = rig();
    assert.throws(
      () => collector.write({ type: 'MADE_UP', provenance: 'ar17:x' }),
      /unknown evidence type/
    );
  });

  test('list() surfaces records and detects tampering', () => {
    const { root, collector } = rig();
    const rec = collector.write({
      type: 'WORKER_CLAIM',
      provenance: 'worker:stub',
      wpId: 'wp-0001',
      body: {},
    });
    assert.equal(collector.list().length, 1);
    assert.deepEqual(collector.list()[0].id, rec.id);

    const file = join(root, '.ar17', 'state', 'evidence', `${rec.id}.json`);
    const text = readFileSync(file, 'utf8').replace('W', 'X');
    writeFileSync(file, text);
    assert.throws(() => collector.list(), /corrupted/);
  });

  test('worker claims are always marked untrusted; independent evidence requires capability', () => {
    const { collector } = rig();
    collector.write({
      type: 'WORKER_CLAIM',
      provenance: 'worker:stub',
      wpId: 'wp-0001',
      body: { claim: 'tests passed', selfReportedTests: [{ command: 'x', exitCode: 0 }] },
    });
    const list = collector.list();
    assert.equal(list.every((r) => r.requiresIndependentRepro === true), true);
    assert.equal(list.every((r) => r.provenance.startsWith('worker:')), true);
  });
});
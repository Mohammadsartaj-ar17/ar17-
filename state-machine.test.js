import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  TABLE,
  canTransition,
  nextState,
} from '../src/wpm/state-machine.js';
import { HAR } from '../src/constants.js';

const WP = { wpId: 'wp-0001', attempt: { count: 0, retryLimit: 3 } };

function ctx(extra = {}, attempt = WP.attempt) {
  return { ...WP, attempt, ...extra };
}

function testPassEvidence() {
  return [
    {
      type: 'TEST_RESULT',
      wpId: 'wp-0001',
      body: { outcome: 'pass' },
    },
  ];
}

function independentPassEvidence() {
  return [
    ...testPassEvidence(),
    {
      type: 'INDEPENDENT_EVIDENCE',
      wpId: 'wp-0001',
      capabilityConfirmed: true,
      body: { verdict: 'pass' },
    },
  ];
}

describe('state machine transition table', () => {
  test('every from-state has a legal row for its allowed events', () => {
    const baseCtx = ctx({
      depsResolved: true,
      evidence: [
        { type: 'TEST_RESULT', wpId: 'wp-0001', body: { outcome: 'pass' } },
        { type: 'INDEPENDENT_EVIDENCE', wpId: 'wp-0001', capabilityConfirmed: true, body: { verdict: 'pass' } },
      ],
    });
    for (const [from, row] of Object.entries(TABLE)) {
      for (const event of Object.keys(row)) {
        let ectx = baseCtx;
        if (event === 'recovery_retry') ectx = ctx({ depsResolved: true }, { count: 2, retryLimit: 3 });
        if (event === 'recovery_escalate') ectx = ctx({ depsResolved: true }, { count: 3, retryLimit: 3 });
        if (event === 'human_intervention') ectx = { ...baseCtx, target: 'READY' };
        const r = canTransition({ from, event, ctx: ectx });
        assert.equal(r.ok, true, `${from}--(${event}) should be legal`);
      }
    }
  });

  test('core happy path advances states deterministically', () => {
    const steps = [
      [null, 'wp_made_ready'],
      ['CREATED', 'wp_made_ready', 'READY'],
      ['READY', 'wp_assigned', 'ASSIGNED'],
      ['ASSIGNED', 'worker_started', 'IN_PROGRESS'],
      ['IN_PROGRESS', 'worker_completed', 'WORKER_COMPLETED'],
      ['WORKER_COMPLETED', 'tests_started', 'TESTING'],
    ];
    // simulate via canTransition on consecutive states
    let from = 'CREATED';
    for (const ev of ['wp_made_ready', 'wp_assigned', 'worker_started', 'worker_completed', 'tests_started']) {
      from = nextState({ from, event: ev, ctx: ctx({ depsResolved: true }) });
    }
    assert.equal(from, 'TESTING');
    assert.ok(steps.length > 0);
  });

  test('no direct WORKER_COMPLETED -> PASSED shortcut exists', () => {
    const r = canTransition({ from: 'WORKER_COMPLETED', event: 'all_verifiers_pass', ctx: ctx() });
    assert.equal(r.ok, false);
    const r2 = canTransition({ from: 'WORKER_COMPLETED', event: 'worker_completed', ctx: ctx() });
    assert.equal(r2.ok, false);
  });

  test('terminal states reject ordinary events', () => {
    for (const state of ['PASSED', 'BLOCKED', HAR]) {
      const r = canTransition({ from: state, event: 'wp_assigned', ctx: ctx() });
      assert.equal(r.ok, false);
    }
  });

  test('human_hold is allowed from anywhere including PASSED', () => {
    const r = canTransition({ from: 'PASSED', event: 'human_hold', ctx: ctx() });
    assert.equal(r.ok, true);
    assert.equal(r.to, HAR);
  });

  test('human_intervention enforces source and target allowlists', () => {
    const good = canTransition({ from: 'FAILED', event: 'human_intervention', ctx: ctx({ target: 'READY' }) });
    assert.equal(good.ok, true);
    const badFrom = canTransition({ from: 'CREATED', event: 'human_intervention', ctx: ctx({ target: 'READY' }) });
    assert.equal(badFrom.ok, false);
    const badTo = canTransition({ from: 'BLOCKED', event: 'human_intervention', ctx: ctx({ target: 'PASSED' }) });
    assert.equal(badTo.ok, false);
  });

  test('retry guard: recovery_retry blocked at limit, recovery_escalate required', () => {
    const exhausted = ctx({}, { count: 3, retryLimit: 3 });
    assert.equal(canTransition({ from: 'FAILED', event: 'recovery_retry', ctx: exhausted }).ok, false);
    assert.equal(canTransition({ from: 'FAILED', event: 'recovery_escalate', ctx: exhausted }).ok, true);
  });

  test('recovery_escalate blocked before retries exhausted', () => {
    const fresh = ctx({}, { count: 1, retryLimit: 3 });
    assert.equal(canTransition({ from: 'FAILED', event: 'recovery_escalate', ctx: fresh }).ok, false);
    assert.equal(canTransition({ from: 'FAILED', event: 'recovery_retry', ctx: fresh }).ok, true);
  });

  test('wp_made_ready requires resolved dependencies', () => {
    const r = canTransition({ from: 'CREATED', event: 'wp_made_ready', ctx: ctx({ depsResolved: false }) });
    assert.equal(r.ok, false);
    const r2 = canTransition({ from: 'CREATED', event: 'wp_made_ready', ctx: ctx({ depsResolved: true }) });
    assert.equal(r2.ok, true);
  });

  test('to VERIFYING requires an independent passing TEST_RESULT', () => {
    assert.equal(canTransition({ from: 'TESTING', event: 'tests_pass_independent', ctx: ctx() }).ok, false);
    const ok = canTransition({ from: 'TESTING', event: 'tests_pass_independent', ctx: ctx({ evidence: testPassEvidence() }) });
    assert.equal(ok.ok, true);
  });

  test('to PASSED requires independent TEST_RESULT plus independent verification', () => {
    const noEv = canTransition({ from: 'VERIFYING', event: 'all_verifiers_pass', ctx: ctx() });
    assert.equal(noEv.ok, false);
    const onlyTest = canTransition({ from: 'VERIFYING', event: 'all_verifiers_pass', ctx: ctx({ evidence: testPassEvidence() }) });
    assert.equal(onlyTest.ok, false);
    const full = canTransition({ from: 'VERIFYING', event: 'all_verifiers_pass', ctx: ctx({ evidence: independentPassEvidence() }) });
    assert.equal(full.ok, true);
  });

  test('worker claim evidence alone can never reach PASSED', () => {
    const claimOnly = [
      {
        type: 'WORKER_CLAIM',
        wpId: 'wp-0001',
        requiresIndependentRepro: true,
        body: { claim: 'tests passed', status: 'done' },
      },
    ];
    const r = canTransition({ from: 'VERIFYING', event: 'all_verifiers_pass', ctx: ctx({ evidence: claimOnly }) });
    assert.equal(r.ok, false);
  });

  test('human_accept_override from HAR requires independent evidence', () => {
    const noEv = canTransition({ from: HAR, event: 'human_accept_override', ctx: ctx() });
    assert.equal(noEv.ok, false);
    const full = canTransition({ from: HAR, event: 'human_accept_override', ctx: ctx({ evidence: independentPassEvidence() }) });
    assert.equal(full.ok, true);
  });
});
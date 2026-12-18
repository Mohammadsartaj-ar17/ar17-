import { join } from 'node:path';
import { ensureDir, fileExists, atomicWriteJson, readJson } from './util/fsutil.js';
import { projectFilesHash } from './util/hash.js';
import { CheckpointManager } from './state/checkpoint-manager.js';
import { ResumeManager } from './state/resume-manager.js';
import { EvidenceCollector } from './evidence/evidence-collector.js';
import { WorkPackageManager } from './wpm/work-package-manager.js';
import { parseBlueprint } from './planner/blueprint-loader.js';
import { buildMasterPlan } from './planner/master-plan.js';
import { validateDag, topoOrder } from './planner/dependency-manager.js';
import { buildInstruction, dispatchWorkPackage } from './worker/opencode-adapter.js';
import { runTest, testStatusToOutcome } from './exec/controlled-test-runner.js';
import { verifyRequest } from './exec/verification-engine.js';
import { RecoveryController } from './recovery/recovery-controller.js';
import { IntegrationGate } from './gate/integration-gate.js';
import { AcceptanceEngine } from './acceptance/acceptance-engine.js';
import { PROJECT_SCHEMA, AR17_ENGINE_VERSION } from './constants.js';

export class Ar17Controller {
  constructor(root) {
    this.root = root;
    this.ar17Dir = join(root, '.ar17');
    this.cm = new CheckpointManager(root);
    this.collector = null;
    this.wpm = null;
    this.resumeManager = null;
    this.opened = false;
  }

  initProject({ name, kind = 'general' } = {}) {
    const projectFile = join(this.ar17Dir, 'project.json');
    if (fileExists(projectFile)) {
      throw new Error(`AR17 project already initialized at ${this.root}`);
    }
    ensureDir(this.root);
    allowWriteGuard(this.root);
    ensureDir(this.ar17Dir);
    this.cm.init();
    ensureDir(this.cm.evidenceDir);
    atomicWriteJson(projectFile, {
      schema: PROJECT_SCHEMA,
      name,
      kind,
      root: this.root,
      engineVersion: AR17_ENGINE_VERSION,
      createdAt: new Date().toISOString(),
    });
    this.wire();
    this.cm.appendEvent('project_initialized', { name, kind });
    this.cm.close();
    this.opened = false;
    return projectFile;
  }

  wire() {
    this.projectHashFn = () => projectFilesHash(this.root, ['.']);
    this.collector = new EvidenceCollector({
      evidenceDir: this.cm.evidenceDir,
      onEvent: (type, data) => this.cm.appendEvent(type, data),
      projectHashFn: this.projectHashFn,
      workspaceRoot: this.root,
      // The declared scope of a work package is what its evidence is a
      // statement about. Resolving it here keeps the collector independent of
      // how the plan happens to be stored.
      scopeResolver: (wpId) => {
        const wp = this.wpm ? this.wpm.get(wpId) : null;
        if (wp && wp.scope) return wp.scope;
        const plan = this.getPlan();
        const declared = plan && plan.masterPlan
          ? (plan.masterPlan.workPackages || []).find((w) => w.id === wpId)
          : null;
        return declared ? declared.scope : null;
      },
    });
    this.cm.setEvidenceProvider(() => this.collector.list());
    this.cm.setFreshnessProvider(() => this.collector.freshnessReport());
    this.wpm = new WorkPackageManager(this.cm);
    this.resumeManager = new ResumeManager({ checkpointManager: this.cm });
    this.opened = true;
  }

  open() {
    if (!fileExists(join(this.ar17Dir, 'project.json'))) {
      throw new Error(`no AR17 project at ${this.root} (run "ar17 init")`);
    }
    this.cm.open();
    if (!fileExists(this.cm.evidenceDir)) ensureDir(this.cm.evidenceDir);
    this.wire();
    return this;
  }

  getProject() {
    const projectFile = join(this.ar17Dir, 'project.json');
    if (!fileExists(projectFile)) return null;
    return readJson(projectFile);
  }

  importBlueprint(source, { sourceName = 'spec' } = {}) {
    const blueprint = parseBlueprint(source, { sourceName });
    this.cm.writeContract('blueprint', { blueprint }, { eventType: 'blueprint_loaded' });
    return blueprint;
  }

  getBlueprint() {
    return this.cm.readContract('blueprint')?.blueprint || null;
  }

  buildPlan() {
    const blueprint = this.getBlueprint();
    if (!blueprint) throw new Error('no blueprint loaded');
    const plan = buildMasterPlan(blueprint);
    const ids = plan.workPackages.map((w) => w.id);
    const dag = validateDag(ids, plan.deps);
    if (!dag.ok) throw new Error(`master plan invalid: ${dag.errors.join('; ')}`);
    const order = topoOrder(ids, plan.deps);
    this.cm.writeContract('master-plan', { masterPlan: plan, order }, { eventType: 'master_plan_loaded' });
    return { plan, dag, order };
  }

  getPlan() {
    return this.cm.readContract('master-plan') || null;
  }

  createWorkPackages() {
    const plan = this.getPlan();
    if (!plan) throw new Error('no master plan loaded');
    const created = [];
    for (const wp of plan.masterPlan.workPackages) {
      const existing = this.wpm.get(wp.id);
      if (existing) {
        created.push(existing);
        continue;
      }
      created.push(this.wpm.create(wp));
    }
    return created;
  }

  async dispatchWorkPackage(wpId, executor, { instructionId, deadlineUnixMs } = {}) {
    const wp = this.wpm.get(wpId);
    if (!wp) throw new Error(`unknown work package ${wpId}`);
    const built = buildInstruction(wp, {
      instructionId: instructionId || `instr-${wpId}-${Date.now()}`,
      deadlineUnixMs,
    });
    if (!built.ok) throw new Error(`cannot build instruction: ${built.errors.join('; ')}`);
    const allowedDirs = [wp.scope && wp.scope.outDir ? wp.scope.outDir : '.'];
    return dispatchWorkPackage({
      workPackage: wp,
      instruction: built.instruction,
      executor,
      collector: this.collector,
      wpManager: this.wpm,
      workspaceRoot: this.root,
      allowedDirs,
    });
  }

  async runControlledTest(wpId, testRequest) {
    const wp = this.wpm.get(wpId);
    if (!wp) throw new Error(`unknown work package ${wpId}`);
    const allowedDirs = [wp.scope && wp.scope.outDir ? wp.scope.outDir : '.'];
    const request = {
      ...testRequest,
      testId: (testRequest && testRequest.testId) || `test-${wpId}-${Date.now()}`,
      workspaceRoot: this.root,
      allowedDirs,
    };
    const test = await runTest(request);
    const evidence = this.collector.write({
      type: 'TEST_RESULT',
      provenance: 'ar17:test-runner',
      wpId,
      body: {
        testId: test.testId || null,
        status: test.status,
        outcome: testStatusToOutcome(test.status),
        command: test.command,
        args: test.args,
        cwd: test.cwd,
        workspaceRoot: test.workspaceRoot,
        startedAtUnixMs: test.startedAtUnixMs,
        endedAtUnixMs: test.endedAtUnixMs,
        durationMs: test.durationMs,
        exitCode: test.exitCode,
        timedOut: test.timedOut,
        timeoutMs: test.timeoutMs,
        stdout: test.stdout,
        stderr: test.stderr,
        reason: test.reason,
      },
    });
    const state = this.wpm.get(wpId).state;
    if (state === 'WORKER_COMPLETED') {
      this.wpm.testsStarted(wpId);
    } else if (!['TESTING', 'RETESTING'].includes(state)) {
      throw new Error(`cannot run tests for ${wpId} from state ${state}`);
    }
    if (test.status === 'PASSED') {
      return { test, evidenceId: evidence.id, state: this.wpm.testsPass(wpId).state };
    }
    if (test.status === 'FAILED' || test.status === 'TIMED_OUT') {
      return { test, evidenceId: evidence.id, state: this.wpm.testsFail(wpId, { failureId: evidence.id }).state };
    }
    return { test, evidenceId: evidence.id, state: this.wpm.testsUnverifiable(wpId, { failureId: evidence.id }).state };
  }

  verify(wpId, verificationRequests) {
    const wp = this.wpm.get(wpId);
    if (!wp) throw new Error(`unknown work package ${wpId}`);
    if (this.wpm.get(wpId).state !== 'VERIFYING') {
      throw new Error(`cannot verify ${wpId} from state ${this.wpm.get(wpId).state}`);
    }
    if (!Array.isArray(verificationRequests) || verificationRequests.length === 0) {
      throw new Error('verify requires at least one verification request');
    }
    const requests = verificationRequests.map((r) => ({ ...r, workspaceRoot: this.root }));
    const results = requests.map((r) => verifyRequest(r));
    const evidenceIds = results.map((res) =>
      this.collector.write({
        type: 'VERIFICATION_RESULT',
        provenance: 'ar17:verification-engine',
        wpId,
        body: {
          verificationId: res.verificationId || null,
          type: res.type,
          status: res.status,
          passed: res.passed,
          reason: res.reason,
          checkedAtUnixMs: res.checkedAtUnixMs,
          evidence: res.evidence,
        },
      }).id
    );
    const failed = results.filter((r) => r.status === 'FAILED');
    const unverifiable = results.filter((r) => r.status === 'UNVERIFIABLE');
    if (failed.length === 0 && unverifiable.length === 0) {
      const independent = this.collector.write({
        type: 'INDEPENDENT_EVIDENCE',
        provenance: 'ar17:verification-engine',
        wpId,
        capabilityConfirmed: true,
        body: { verdict: 'pass', verificationIds: results.map((r) => r.verificationId) },
      });
      return {
        results,
        evidenceIds,
        independentEvidenceId: independent.id,
        state: this.wpm.verifiersPass(wpId).state,
      };
    }
    const failureId = evidenceIds[0] || null;
    if (failed.length > 0) {
      return { results, evidenceIds, state: this.wpm.verificationFail(wpId, { failureId }).state };
    }
    return { results, evidenceIds, state: this.wpm.verificationBlocked(wpId, { failureId }).state };
  }

  // The classification of every record in the ledger. Read-only: this observes,
  // it never reclassifies or rewrites anything.
  evidenceFreshness(wpId = null) {
    if (!this.collector) throw new Error('controller is not open');
    return this.collector.freshnessReport(wpId);
  }

  // Explicit re-verification of an already-PASSED package.
  //
  // PASSED is terminal, so there is no ordinary path that can refresh a passed
  // package once its scope moves. This is that path, and it deliberately owns
  // the same restrictions the ordinary path has: a real Controlled Executor
  // test, the real Verification Engine, and no way for a worker claim to stand
  // in for either. It observes; it never moves the package out of PASSED,
  // because re-observation is not new work.
  async reverifyWorkPackage(wpId, { test: testRequest, verification: verificationRequests } = {}) {
    const wp = this.wpm.get(wpId);
    if (!wp) throw new Error(`unknown work package ${wpId}`);
    if (wp.state !== 'PASSED') {
      throw new Error(
        `re-verification is the path for a PASSED package; ${wpId} is ${wp.state} and must use the ordinary flow`
      );
    }
    if (!testRequest || typeof testRequest !== 'object') {
      throw new Error('re-verification requires a controlled test request');
    }
    if (!Array.isArray(verificationRequests) || verificationRequests.length === 0) {
      throw new Error('re-verification requires at least one verification request');
    }

    const before = this.collector.freshnessReport(wpId);
    const allowedDirs = [wp.scope && wp.scope.outDir ? wp.scope.outDir : '.'];
    const request = {
      ...testRequest,
      testId: testRequest.testId || `reverify-${wpId}-${wp.attempt}-${wp.attempt + 1}`,
      workspaceRoot: this.root,
      allowedDirs,
    };
    const test = await runTest(request);
    const testEvidence = this.collector.write({
      type: 'TEST_RESULT',
      provenance: 'ar17:reverification',
      wpId,
      body: {
        testId: test.testId || null,
        status: test.status,
        outcome: testStatusToOutcome(test.status),
        reverification: true,
        command: test.command,
        args: test.args,
        cwd: test.cwd,
        workspaceRoot: test.workspaceRoot,
        startedAtUnixMs: test.startedAtUnixMs,
        endedAtUnixMs: test.endedAtUnixMs,
        durationMs: test.durationMs,
        exitCode: test.exitCode,
        timedOut: test.timedOut,
        timeoutMs: test.timeoutMs,
        stdout: test.stdout,
        stderr: test.stderr,
        reason: test.reason,
      },
    });

    const results = verificationRequests.map((r) => verifyRequest({ ...r, workspaceRoot: this.root }));
    const verificationEvidenceIds = results.map((res) =>
      this.collector.write({
        type: 'VERIFICATION_RESULT',
        provenance: 'ar17:reverification',
        wpId,
        body: {
          verificationId: res.verificationId || null,
          type: res.type,
          status: res.status,
          passed: res.passed,
          reason: res.reason,
          reverification: true,
          checkedAtUnixMs: res.checkedAtUnixMs,
          evidence: res.evidence,
        },
      }).id
    );

    const failed = results.filter((r) => r.status !== 'PASSED');
    if (test.status !== 'PASSED' || failed.length > 0) {
      // The scope no longer supports the recorded verdict. Record the
      // regression as history and leave the stale verdict stale: nothing may
      // silently keep a PASSED package looking verified.
      const failure = this.collector.write({
        type: 'FAILURE_EVIDENCE',
        provenance: 'ar17:reverification',
        wpId,
        body: {
          kind: 'reverification_regression',
          wpId,
          reverification: true,
          testStatus: test.status,
          failedVerifications: failed.map((r) => r.verificationId || null),
          reason: test.reason || (failed[0] && failed[0].reason) || 're-verification did not pass',
        },
      });
      return {
        outcome: 'REGRESSION_DETECTED',
        wpId,
        state: wp.state,
        test,
        results,
        testEvidenceId: testEvidence.id,
        verificationEvidenceIds,
        failureEvidenceId: failure.id,
        independentEvidenceId: null,
        before,
        after: this.collector.freshnessReport(wpId),
      };
    }

    // Idempotence: if independent evidence already stands at the current scope
    // fingerprint, do not manufacture a second copy of the same observation.
    // Only a CURRENT record counts — a merely usable HISTORICAL one has already
    // been superseded, so the package has no live verdict to reuse.
    const alreadyCurrent = this.collector
      .currentRecords(wpId, ['INDEPENDENT_EVIDENCE'])
      .find((r) => r.body && r.body.verdict === 'pass' && this.collector.classify(r).state === 'CURRENT');
    if (alreadyCurrent) {
      return {
        outcome: 'ALREADY_CURRENT',
        wpId,
        state: wp.state,
        test,
        results,
        testEvidenceId: testEvidence.id,
        verificationEvidenceIds,
        failureEvidenceId: null,
        independentEvidenceId: alreadyCurrent.id,
        before,
        after: this.collector.freshnessReport(wpId),
      };
    }

    const independent = this.collector.write({
      type: 'INDEPENDENT_EVIDENCE',
      provenance: 'ar17:reverification',
      wpId,
      capabilityConfirmed: true,
      body: {
        verdict: 'pass',
        reverification: true,
        verificationIds: results.map((r) => r.verificationId),
        testEvidenceId: testEvidence.id,
      },
    });
    return {
      outcome: 'REFRESHED',
      wpId,
      state: wp.state,
      test,
      results,
      testEvidenceId: testEvidence.id,
      verificationEvidenceIds,
      failureEvidenceId: null,
      independentEvidenceId: independent.id,
      before,
      after: this.collector.freshnessReport(wpId),
    };
  }

  async recoverWorkPackage(wpId, options = {}) {
    const wp = this.wpm.get(wpId);
    if (!wp) throw new Error(`unknown work package ${wpId}`);
    const allowedDirs = [wp.scope && wp.scope.outDir ? wp.scope.outDir : '.'];
    const recovery = new RecoveryController({
      wpManager: this.wpm,
      collector: this.collector,
      workspaceRoot: this.root,
      allowedDirs,
      executor: options.executor,
      retest: options.retest,
      verification: options.verification,
      failure: options.failure,
      maxAttempts: options.maxAttempts,
      onPhase: (phase, data) => this._applyRecoveryPhase(wpId, phase, data),
    });
    return recovery.recover(wpId);
  }

  _applyRecoveryPhase(wpId, phase, data = {}) {
    this.cm.appendEvent('recovery_phase', { wpId, phase, ...data });
    return null;
  }

  integrationGate(options = {}) {
    if (!this.opened) throw new Error('controller is not open');
    return new IntegrationGate({
      wpManager: this.wpm,
      collector: this.collector,
      checkpointManager: this.cm,
      workspaceRoot: this.root,
      allowedDirs: ['.'],
      projectHashFn: this.projectHashFn,
      resumeStateFn: () => this.resumeManager.analyze(),
      planFn: () => this.getPlan(),
      freshnessFn: (record) => this.collector.classify(record),
      onPhase: (phase, data) => this.cm.appendEvent('integration_gate_phase', { phase, ...data }),
      maxAttempts: options.maxAttempts,
    });
  }

  async runIntegrationGate(options = {}) {
    return this.integrationGate(options).evaluate(options);
  }

  lastIntegrationResult() {
    if (!this.opened) throw new Error('controller is not open');
    return this.integrationGate().lastResult();
  }

  acceptanceEngine() {
    if (!this.opened) throw new Error('controller is not open');
    return new AcceptanceEngine({
      wpManager: this.wpm,
      collector: this.collector,
      checkpointManager: this.cm,
      projectHashFn: this.projectHashFn,
      resumeStateFn: () => this.resumeManager.analyze(),
      planFn: () => this.getPlan(),
      blueprintFn: () => this.getBlueprint(),
      transitionLogFn: () => this.cm.store.recent().filter((e) => e.type === 'wp_transition'),
      freshnessFn: (record) => this.collector.classify(record),
      onPhase: (phase, data) => this.cm.appendEvent('acceptance_phase', { phase, ...data }),
    });
  }

  // Synchronous and deterministic: acceptance observes, it never executes.
  evaluateAcceptance(request = {}) {
    return this.acceptanceEngine().evaluate(request);
  }

  lastAcceptanceResult() {
    if (!this.opened) throw new Error('controller is not open');
    return this.acceptanceEngine().lastResult();
  }

  createCheckpoint({ reason = 'explicit' } = {}) {
    if (!this.opened || !this.resumeManager) throw new Error('controller is not open');
    const record = this.cm.checkpoint({ reason });
    const evidence = this.collector.write({
      type: 'CHECKPOINT_EVIDENCE',
      provenance: 'ar17:checkpoint-manager',
      wpId: null,
      capabilityConfirmed: false,
      body: {
        reason,
        seq: record.seq,
        checkpointHash: record.checkpointHash,
        snapshotFingerprint: record.snapshotFingerprint,
        workPackageCount: record.workPackages.length,
        evidenceCount: record.evidence.count,
        engineVersion: record.engineVersion,
        timestamp: Date.now(),
      },
    });
    return { record, evidenceId: evidence.id };
  }

  resumeState() {
    if (!this.resumeManager) throw new Error('controller is not open');
    return this.resumeManager.analyze();
  }

  resume({ reconcileInFlight = false } = {}) {
    if (!this.resumeManager) throw new Error('controller is not open');
    return this.resumeManager.resume({ collector: this.collector, reconcileInFlight });
  }

  reconcileWorkPackage(wpId, { outcome = 'crashed_unknown' } = {}) {
    if (!this.resumeManager) throw new Error('controller is not open');
    return this.resumeManager.reconcile(wpId, { collector: this.collector, outcome });
  }

  status() {
    const project = this.getProject();
    const wps = this.cm.listWps();
    const evidence = this.collector ? this.collector.list() : [];
    const byType = {};
    for (const e of evidence) {
      byType[e.type] = (byType[e.type] || 0) + 1;
    }
    let integration = null;
    try {
      const last = this.opened ? this.integrationGate().lastResult() : null;
      integration = last
        ? {
            integrationId: last.integrationId,
            status: last.status,
            attempt: last.attempt,
            maxAttempts: last.maxAttempts,
            projectStateHash: last.projectStateHash,
            integrationEvidenceId: last.integrationEvidenceId,
            independentEvidenceId: last.independentEvidenceId,
            failureId: last.failureId,
          }
        : null;
    } catch {
      integration = { status: 'BLOCKED', reason: 'the durable integration record is corrupted' };
    }
    let acceptance = null;
    try {
      const last = this.opened ? this.acceptanceEngine().lastResult() : null;
      acceptance = last
        ? {
            acceptanceId: last.acceptanceId,
            scope: last.scope,
            target: last.target,
            outcome: last.outcome,
            state: last.state,
            reason: last.reason,
            acceptanceEvidenceId: last.acceptanceEvidenceId,
            projectStateHash: last.projectStateHash,
          }
        : null;
    } catch {
      acceptance = { outcome: 'BLOCKED', reason: 'the durable acceptance record is corrupted' };
    }
    return {
      root: this.root,
      project,
      dirtyShutdownDetected: this.cm.wasDirty,
      lastEventSeq: this.cm.store ? this.cm.store.seq : 0,
      workPackages: wps.map((w) => ({ id: w.id, title: w.title, state: w.state, attempt: w.attempt })),
      evidenceCount: evidence.length,
      evidenceByType: byType,
      integration,
      acceptance,
    };
  }

  close() {
    if (this.cm && this.opened) {
      this.cm.close();
      this.opened = false;
    }
  }
}

function allowWriteGuard(root) {
  const segments = root
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.replace(/:$/, '').toLowerCase())
    .filter((part) => part.length > 0);
  const forbidden = ['jarvis', 'game', 'plan', 'ai_assistant'];
  for (const marker of forbidden) {
    const hit = segments.find((segment) => segment === marker || segment.startsWith(marker));
    if (hit) {
      throw new Error(`refusing to initialize inside a sibling/protected project (${marker})`);
    }
  }
}
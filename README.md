# AR17

Project-independent engineering controller/orchestrator. AR17 plans, dispatches,
and verifies work packages executed by a coding worker. It is **not** an AI model:
it owns durable state, guards transitions, and requires independent evidence
before a work package may pass.

Zero-dependency Node ESM. Node `>=20`.

## AR17's purpose

AR17 exists to make "the worker said it is done" insufficient. A worker can write
files, claim success, and report a green test run; none of that is proof. AR17
re-derives every verdict from observations it made itself, binds each observation
to the exact code it was made against, and refuses to pass a work package whose
evidence no longer describes the current workspace.

The design rule throughout: **AR17 may not sign its own homework.** Worker output
is always untrusted input. Only AR17's own controlled executions, test runs, and
verification engine produce evidence a gate may rely on.

## The user workflow

This is the whole path from "I have an idea" to "AR17 verified it":

```
USER  ->  PROJECT SPECIFICATION  ->  BLUEPRINT  ->  MASTER PLAN  ->  WORK PACKAGES  ->  AR17 EXECUTION
             project.spec.md          ar17 spec      ar17 plan      durable state       ar17 run
```

Each command is a thin entry point over the existing components. Nothing in the
CLI re-implements planning, execution, or evidence rules.

```
node bin/ar17.js init   <dir> <name>     # create the workspace and a starter specification
node bin/ar17.js spec   <dir>            # load project.spec.md through the Blueprint Loader
node bin/ar17.js plan   <dir>            # build the master plan and the work packages
node bin/ar17.js run    <dir>            # execute ready work packages through the real worker
node bin/ar17.js status <dir>            # durable project and work package status
```

Every command takes `--json` for machine-readable output, and `--spec <file>` to
use a specification other than `project.spec.md`. `ar17` with no arguments
prints usage.

### 1. Create a project

```
node bin/ar17.js init ../my-project MyProject
```

This creates the AR17 envelope in `<dir>/.ar17` and writes a commented starter
`project.spec.md`. Editing the specification is the normal way to state what you
want built.

### 2. Describe the project

Edit `<dir>/project.spec.md`. `ar17 init` writes a fully commented template; the
canonical fields it accepts are documented in the file itself. The important ones:

```
# AR17_PROJECT MyProject
// objective: what this project must achieve
// requirements/scope: what is in scope
// technology/environment: what it runs on
// non-goals: what is deliberately out of scope

project.kind: library
evidence: tests
constraint: no external dependencies

## workpackages
- wp-0001 | Adder | create src/add.js exporting add(a, b) | deps: | create: src/add.js

## probes
- integration | COMMAND_EXIT_CODE | node | --test | test/add.test.js | covers: wp-0001

## acceptance
- acc-1 | all_work_packages_pass | TEST_RESULT
```

Lines beginning with `//` are ignored by the loader, so the objective,
requirements, technology and non-goals are recorded for the human without
inventing fields the canonical representation does not have.

Check the specification before planning it:

```
node bin/ar17.js spec ../my-project
```

### 3. Plan

```
node bin/ar17.js plan ../my-project
```

Loads the specification, builds the master plan, validates the dependency DAG and
creates the work packages in durable state. Re-running is safe and never
duplicates a package.

### 4. Execute

```
node bin/ar17.js run ../my-project
```

For each ready work package, in dependency order, `run`:

1. dispatches the real OpenCode worker through the existing controller,
2. runs a **controlled test** of the project through the Controlled Test Runner,
3. **verifies** the artifacts the work package declared, through the Verification
   Engine,
4. **recovers** from a failing test via the Recovery Controller,
5. then the Integration Gate and Acceptance Engine decide, last.

Useful options: `--max <n>`, `--only <id,id>`, `--test-command <cmd>` with
`--test-arg` (repeatable; `--testArg` is accepted as an alias),
`--opencode-command <cmd>`, `--model <name>`, `--timeout <ms>`, `--no-recover`.

The test command is taken from the project's `package.json` `scripts.test` unless
`--test-command` is given. If no test command can be determined, AR17 does not
invent one: the package is left `BLOCKED` with the reason. `--test-arg` is only
valid together with `--test-command`; either mistake is reported rather than
ignored.

An argument that begins with `--` cannot follow a space, because the parser reads
every token starting with `--` as an option. Attach it to the option instead:
`--test-arg=--test`, which takes everything after the first `=`. Both spellings
may be repeated and mixed, and the order is kept.

```
node bin/ar17.js run ../my-project --test-command node --test-arg=--test --test-arg test/add.test.js
```

### 5. Status

```
node bin/ar17.js status ../my-project
```

Reports the project, the loaded blueprint and plan, each work package's state,
evidence counts, evidence freshness, and what the integration gate and acceptance
engine last decided.

## Blueprint grammar

Text specifications accepted by `parseBlueprint` (also plain JSON with the same
fields):

```
# AR17_PROJECT <name>
project.kind: cli
project.target: .
evidence: tests
constraint: no external dependencies

## workpackages
- <id> | <title> | <objective> | deps: <id>,<id> | create: path1,path2
- <title> | <objective>            # ids auto-generated wp-0001..N

## probes
- <probe-id> | <KIND> | <command> | <arg>... | covers: <id>,<id>

## acceptance
- <acc-id> | <predicate> | <EVIDENCE_TYPE>,<EVIDENCE_TYPE>
```

`requiresEvidence` names real evidence types AR17 records, such as
`TEST_RESULT`, `VERIFICATION_RESULT` or `INDEPENDENT_EVIDENCE`.

Integration probes are the instruments the Integration Gate uses to check the
project as a whole. AR17 never invents them: a project that declares none cannot
be integrated, because AR17 cannot produce independent evidence about a project
it has no instrument for.

## Architecture

Every component below is implemented and covered by the automated suite. Each one
is a single authority; none duplicates another's decision.

| Component | File | Responsibility |
| --- | --- | --- |
| Controller | `src/controller.js` | Wires the authorities together and exposes them; owns `dispatchWorkPackage`, `runControlledTest`, `verify`, `reverifyWorkPackage`, `recoverWorkPackage`, `runIntegrationGate`, `evaluateAcceptance`, `createCheckpoint`, `resumeState`, `resume`, `reconcileWorkPackage`, `evidenceFreshness`, `status`. |
| CLI entry layer | `src/cli/onboarding.js` | The user-facing `init`/`spec`/`plan`/`run`/`status` flow. Contains no planning, state, evidence or process logic of its own; every step delegates to a component above. |
| Work-package state machine | `src/wpm/state-machine.js` | Guard-gated transitions. To `VERIFYING` requires an independent passing `TEST_RESULT`; to `PASSED` requires that plus an independent passing `INDEPENDENT_EVIDENCE` with `capabilityConfirmed: true`. |
| Work-package manager | `src/wpm/work-package-manager.js` | Durable work-package records and attempts. |
| Planner | `src/planner/*` | Blueprint parsing, master plan, dependency DAG/topo/readiness. |
| Evidence collector | `src/evidence/evidence-collector.js` | Append-only ledger. **The single authority on evidence freshness.** |
| Controlled executor | `src/exec/controlled-executor.js` | The only place AR17 spawns a process. Workspace boundary, timeout, captured output. |
| Controlled test runner | `src/exec/controlled-test-runner.js` | Runs tests through the controlled executor; classifies `PASSED` / `FAILED` / `TIMED_OUT` / `UNVERIFIABLE`. |
| Verification engine | `src/exec/verification-engine.js` | Evaluates `COMMAND_EXIT_CODE`, `FILE_EXISTS`, `FILE_NOT_EMPTY`, `DIRECTORY_EXISTS`, `TEST_RESULT` against AR17-observed evidence. |
| Worker interface | `src/worker/worker-interface.js` | Instruction/report contracts and their validation. |
| OpenCode adapter | `src/worker/opencode-adapter.js` | Renders an instruction into a prompt, parses and certifies the worker's report against the instruction, reconciles file attestations, maps outcomes to states. |
| OpenCode executor | `src/worker/opencode-executor.js` | A real OpenCode CLI runner behind the executor contract. |
| Recovery controller | `src/recovery/recovery-controller.js` | Diagnose/fix/retest/verify orchestration for a failed package. |
| Checkpoint manager | `src/state/checkpoint-manager.js` | Hash-verified contracts, snapshots, event log, dirty-shutdown detection. |
| Resume manager | `src/state/resume-manager.js` | Decides whether durable state is trustworthy and what must be reconciled. |
| Integration gate | `src/gate/integration-gate.js` | Project-level verdict across already-`PASSED` packages. |
| Acceptance engine | `src/acceptance/acceptance-engine.js` | Evidence-only decision on whether a package or project may be accepted. |

### Worker interface and the OpenCode adapter

A worker is anything satisfying `async run(instruction) -> executionResult`
(`src/worker/command-executor.js` holds that shape and its result schema).
AR17 ships a real implementation: `src/worker/opencode-executor.js` resolves the
OpenCode CLI (explicit command, then `OPENCODE_COMMAND`, then a known install,
then PATH), renders the instruction into a prompt, and runs the CLI through the
controlled executor. Its result is a command observation and nothing else:
`capabilityConfirmed: false`, always.

The adapter (`src/worker/opencode-adapter.js`) is the only place worker output
becomes a `WORKER_CLAIM`. It certifies the report against the instruction, checks
each `filesWritten[].sha256` against the actual workspace, and rejects
`worker_fault` / `worker_timed_out` with `FAILURE_EVIDENCE`. A claim can never
pass a gate and can never refresh evidence.

### Controlled execution

`runControlledCommand` is the single process boundary. It refuses a `cwd` outside
the workspace root or outside `allowedDirs`, applies a timeout, and captures
stdout/stderr/exit code into evidence. Nothing else in AR17 calls
`child_process`.

### Independent testing and verification

The test runner and the verification engine are separate authorities on purpose:
a passing test run does not by itself satisfy verification, and verification does
not re-run tests. Both refuse to accept a `WORKER_CLAIM` or any textual claim.

### Recovery

`recoverWorkPackage` drives a failed package through `FAILURE_DETECTED`,
`DIAGNOSING`, `FIX_REQUESTED`, `FIX_CLAIMED`, `RETESTING`, `VERIFYING` to
`RECOVERED`, with `EXHAUSTED` and `BLOCKED` as the exits. Every worker step still
goes through `executor.run(instruction)`. The retest is forced by the controller,
not chosen by the worker. Recovery never auto-passes a work package.

### Checkpoint and resume

Checkpoints carry hash-verified contracts, a snapshot fingerprint, and a
freshness tally. A dirty shutdown leaves a flag on disk, so an unclean exit is
detectable on the next open.

On resume, in-flight work is never assumed successful. `RECONCILIATION_EVENTS`
converges in one step:

| In-flight state | Event | Lands in |
| --- | --- | --- |
| `TESTING`, `VERIFYING` | `reconciliation_retest_required` | `WORKER_COMPLETED` |
| `RETESTING` | `reconciliation_retest_required` | `FAILED` |
| `DIAGNOSING`, `FIXING` | `reconciliation_recovery_required` | `FAILED` |

Reconciliation consumes no retry attempt. A rewound package re-runs the
interrupted step instead of inheriting an unknown outcome.

### Evidence provenance and freshness

Every evidence record is written with the deterministic fingerprint of the scope
it was observed against — the files its work package declares it creates for a
package verdict, or the whole workspace for a project verdict — plus the
workspace `projectStateHash` and an integrity hash over the record's own fields.

`EvidenceCollector.classify()` is the only thing that decides freshness, into
exactly four states:

- `CURRENT` — matches the scope it was observed against and is not superseded.
- `HISTORICAL` — still true for its scope, but a later record supersedes it.
- `STALE` — the scope changed after it was recorded. Not usable.
- `INVALID` — a worker claim, claim-shaped body, missing provenance, or no
  fingerprint to tie it to the workspace. Not usable, and never refreshable.

The ledger is append-only. A record whose scope later moved stays `STALE`
permanently: that is the history, not a defect. What gates require is a *usable*
verdict, which is what `currentRecords()` returns. `list()` hash-verifies every
record and throws on corruption, so a tampered ledger blocks rather than being
partly trusted.

Because `PASSED` is terminal, a passed package needs an explicit re-observation
path. `reverifyWorkPackage()` is it, and it is restricted to `PASSED` packages. It
runs a fresh controlled test and fresh verification, writes new evidence, and
leaves the state at `PASSED` because re-observation is not new work. Re-running it
on an unchanged scope returns `ALREADY_CURRENT` with the same evidence id rather
than piling up duplicate verdicts. A `REGRESSION_DETECTED` outcome is recorded
without moving the package.

The Integration Gate, the Acceptance Engine, and checkpoints all consume this one
classification; none re-derives staleness for itself.

### Integration Gate

A project-level gate that only evaluates work packages the existing authorities
already drove to `PASSED`. It never transitions a work package and never reuses
per-package passes as its own proof.

- States: `IDLE`, `READY`, `BLOCKED`, `INTEGRATING`, `VERIFYING`, `INTEGRATED`,
  `INTEGRATION_FAILED`, `REGRESSION_FAILED`, `ESCALATED`.
- Results: `INTEGRATED`, `INTEGRATION_FAILED`, `REGRESSION_FAILED`, `BLOCKED`,
  `REJECTED`.
- Probe kinds: `COMMAND_EXIT_CODE`, `INTEGRATION_TEST`, `REGRESSION_TEST`,
  `SHARED_STATE`, `FILE_EXISTS`, `FILE_NOT_EMPTY`, `DIRECTORY_EXISTS`.
- Refuses to run at all on an empty probe set, because it must observe the
  integration with real controlled execution.
- Requires every required package output to still verify before any probe runs,
  refuses a package whose independent evidence is missing or unusable, counts
  `WORKER_CLAIM`s without ever accepting one, and classifies unknown, in-flight,
  blocked, and unreconciled packages instead of assuming they are complete.
- Emits its own `INTEGRATION_EVIDENCE` plus a gate-level `INDEPENDENT_EVIDENCE`
  (`provenance: ar17:integration-gate`, `capabilityConfirmed: true`) on success,
  and `FAILURE_EVIDENCE` on failure.
- Unverifiable observations (faults, timeouts, refused probes) block instead of
  passing; an exhausted attempt limit escalates to `ESCALATED` rather than
  looping.
- Durable hash-verified contract `integration-gate`
  (`integration-result/ar17-1`) plus an `integration_gate_evaluated` event, so a
  verdict survives a checkpoint and a full reopen.
- Idempotent on `inputFingerprint` + `projectStateHash` (the project hash
  excludes `.ar17`), so re-running an unchanged integration reuses the prior
  verdict while a changed workspace always forces a fresh evaluation.

### Acceptance Engine

The authoritative, evidence-only decision layer for whether a work package or the
project as a whole may be accepted.

- It observes and never executes: no controlled executor, test runner,
  verification engine, recovery controller, `child_process`, or network. A `PASS`
  is always traceable to an existing record.
- Outcomes `PASS`, `FAIL`, `BLOCKED`, `HUMAN_ACCEPTANCE_REQUIRED`, `REJECTED`
  (an invalid request is not a verdict). Precedence is
  `FAIL` > `BLOCKED` > `HUMAN_ACCEPTANCE_REQUIRED` > `PASS`.
- Thirteen gates: `implementation_completeness`, `work_package_state`,
  `dependency_readiness`, `test_results`, `independent_verification`,
  `recovery_status`, `checkpoint_resume_consistency`, `integration_result`,
  `regression_result`, `safety_permission_boundary`,
  `evidence_completeness_provenance`, `acceptance_criteria`, `human_acceptance`.
- Work-package scope decides only its target but still judges the target's
  transitive dependency closure; project scope always covers every durable work
  package, so a request can never shrink the set it is judged against.
- Reuses the existing authorities rather than duplicating them: work-package
  truth and readiness from `wpm/*` and `planner/dependency-manager`, the durable
  integration verdict from `gate/integration-gate` (read, never recomputed),
  ledger integrity and freshness from `evidence/evidence-collector`,
  hash-verified contracts and the event log from `state/checkpoint-manager`, and
  trustworthiness from `state/resume-manager`.
- `WORKER_CLAIM` is counted and reported but never accepted and never listed in
  `evidence.reliedOn`.
- Ordered evidence is judged latest-wins, so a later failing retest or
  verification is never overwritten by an earlier pass.
- Human acceptance is never fabricated: it is discharged only by a real
  `human_accept_override` transition to `PASSED` in the durable event log, and a
  project-level requirement covers every required package.
- Every finding carries the provenance of the record it was decided from, and the
  result is persisted as `ACCEPTANCE_EVIDENCE` plus a hash-verified `acceptance`
  contract. Acceptance is additive: it never transitions a work package.

## Real E2E proof

`proof/e2e/` contains an executed proof against a real OpenCode CLI, not a
simulation. `run-proof.mjs` creates a disposable project in a temp directory and
runs three separate OS processes:

1. **stage 1** — a real worker builds two work packages, then the process exits
   `97` on purpose while the second is mid-test, leaving the dirty flag on disk.
2. **stage 2** — a new process opens that workspace, detects the dirty shutdown,
   requires reconciliation, rewinds the interrupted package, re-runs its test,
   injects a disclosed regression, recovers it with a real worker, retests, and
   builds a third package.
3. **stage 3** — integrates, re-runs the integration and regression suites
   independently, touches one package's own file to prove its verdict goes stale,
   confirms the gate refuses to integrate on it, re-verifies explicitly, confirms
   the re-verification is idempotent, integrates again, and reaches acceptance.

Then the adversarial audit runs against a copy of that workspace, so the evidence
is never mutated by the audit itself.

Run it with:

```
node proof/e2e/run-proof.mjs --report proof/e2e/final-report.json
```

Results land in `proof/e2e/final-report.json`,
`proof/e2e/adversarial-audit-report.json`, and the retained proof workspace.
`proof/e2e/verify-proof-from-evidence.mjs <workspace>` re-derives the whole chain
from the durable evidence records alone, without reading the report.

## Adversarial audit

`proof/e2e/adversarial-audit.mjs` tries to make AR17 accept something it must
refuse. It runs on a throwaway copy of a completed proof workspace. Each check
passes when the attempt is refused:

- a tampered evidence body is caught by the record integrity hash;
- a re-hashed forgery still cannot become independent evidence, because
  provenance decides;
- deleting the newest verdict cannot invent a pass;
- a worker claim is never readable as independent evidence;
- editing a verified file makes that verdict stale and unusable;
- editing one package's file does not stale an unrelated package;
- the Integration Gate refuses stale evidence even when every probe would pass;
- acceptance refuses stale evidence;
- re-verification is refused for a package that is not `PASSED`;
- a completed proof does not report itself dirty;
- replaying an old integration verdict does not launder stale evidence.

## Test

```
npm test      # node --test "test/*.test.js"
```

Current status: **350 tests, 350 passing, 0 failing, 0 skipped, 0 todo** across 20
files. No test is skipped or marked todo. The real E2E proof and the adversarial
audit are separate from this suite and are not simulated by it.

## Known limitations

These are real and deliberate, not oversights:

- **The evidence integrity hash is unkeyed.** Anyone holding a record can
  recompute it, so it detects corruption and casual edits, not a determined forger
  with filesystem write access. What actually blocks forgery is provenance: a
  `worker:*` record is `INVALID` no matter how valid its hash is. Tamper
  resistance against a privileged local attacker would need signatures or an
  append-only store outside the workspace.
- **`IntegrationGate` defaults to trusting freshness when used standalone.**
  `freshnessFn` is injected by the controller, which is the only production
  wiring, but a directly constructed gate with no provider falls back to treating
  evidence as current. The Acceptance Engine's standalone fallback is stricter: it
  compares `projectStateHash` and blocks on a mismatch or a missing hash.
- **Controlled execution bounds the working directory, not the child process.** A
  command AR17 is told to run can do anything that command can do. AR17 never
  builds a command from worker output — the OpenCode CLI path comes from
  configuration, and the prompt is passed as a single argv element — but AR17 is
  a sandbox around process *invocation*, not an OS-level jail.
- **On Windows the `.cmd` shim runs through a shell**, because that is how npm
  shims are invoked. The command is configuration-derived rather than
  worker-derived, so this is not an injection path from worker output.
- **Recovery heuristics do not bleed fixes between work packages.** A fix belongs
  to the package that needed it.
- **There is no concurrency.** Work packages are dispatched one at a time.

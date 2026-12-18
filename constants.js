export const AR17_ENGINE_VERSION = 'ar17/0.1.0';
export const AR17_SCHEMA_VERSION = 'ar17/1';

export const PROJECT_SCHEMA = 'project/1';
export const BLUEPRINT_SCHEMA = 'blueprint/1';
export const MASTER_PLAN_SCHEMA = 'master-plan/1';
export const EVIDENCE_SCHEMA = 'evidence/1';

export const WP_STATES = Object.freeze([
  'CREATED',
  'READY',
  'ASSIGNED',
  'IN_PROGRESS',
  'WORKER_COMPLETED',
  'TESTING',
  'FAILED',
  'DIAGNOSING',
  'FIXING',
  'RETESTING',
  'VERIFYING',
  'PASSED',
  'BLOCKED',
  'HUMAN_ACCEPTANCE_REQUIRED',
]);

export const HAR = 'HUMAN_ACCEPTANCE_REQUIRED';

export const EVIDENCE_TYPES = Object.freeze([
  'WORKER_CLAIM',
  'INDEPENDENT_EVIDENCE',
  'TEST_RESULT',
  'COMMAND_RESULT',
  'VERIFICATION_RESULT',
  'FAILURE_EVIDENCE',
  'RECOVERY_EVIDENCE',
  'INTEGRATION_EVIDENCE',
  'ACCEPTANCE_EVIDENCE',
  'CHECKPOINT_EVIDENCE',
  'RESUME_DECISION',
  'RECONCILIATION_EVIDENCE',
]);

export const FAILURE_EVENTS = new Set([
  'worker_timed_out',
  'worker_crashed',
  'worker_fault',
  'tests_fail',
  'verification_fail',
  'retest_fail',
]);

export const WP_ID_RE = /^wp-\d{4}$/;
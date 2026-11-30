#!/usr/bin/env node
import { createV3PublicationState, publicationTrackingEnabled, v3PublicationOperation } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { createPruneOriginalOperation } from "../operations/lib/uk_aq_prune_original_operation.mjs";
import { migrationConcurrencyLimits, validateMigrationConcurrency, inspectEmptyV3Target, validateCleanStartEvidence, GCP_CLEAN_POLICY } from './lib/observation_history_migration_gcp.mjs';
import { persistShardedMigrationPlan, readShardedMigrationPlan, sha256StableMigrationJson } from './lib/observation_history_migration_plan_store.mjs';
import { r2GetMigrationObjectBounded } from './lib/observation_history_migration_bounded_r2.mjs';
import { exactPublicationEvidence, settledMigrationBatches, migrationFailure, migrationFailureEvidence } from './lib/observation_history_migration_concurrency.mjs';
import { runOperatorCommand, createOperatorProgress, withOperatorPhase, superviseOperatorInvocation, finishOperatorProgress } from "../index_v3_migration/operator_execution.mjs";
import { createEvidenceRelocation } from "../index_v3_migration/evidence_relocation.mjs";

import fs from "node:fs";
import crypto from "node:crypto";
import { validateDurableRuntimeEvidence, readRuntimePackage, runtimeDescriptor, runtimeJson, assertRuntimeRecordPin } from "../index_v3_migration/v2_runtime_artifact.mjs";
import { cloudflareCaptureCredentials } from "../index_v3_migration/index_v3_capture_operator_evidence.mjs";
import { verifyCurrentRuntimeEvidence } from "../index_v3_migration/capture_v2_runtime_authority.mjs";
import { inspectArtifactRecovery, uploadPinnedRuntime, verifyArtifactRuntime, workerRuntimeRequest, assertArtifactDeploymentReady } from "../index_v3_migration/v2_runtime_recovery.mjs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  finalizeObservationHistoryIndexV3Publication,
} from "../../workers/shared/uk_aq_observation_history_index_v3.mjs";
import {
  putAndVerifyR2ObjectWithSha256,
} from "../../workers/shared/uk_aq_r2_checksum_publication.mjs";
import {
  assertAcceptedObservationHistoryWriterLimitsV3,
} from "../../workers/shared/uk_aq_observation_history_writer_limits_v3.mjs";
import { getObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import {
  hasRequiredR2Config,
  r2GetObject,
  r2HeadObject,
  r2ListObjectsV2,
  r2PutObject,
  sha256Hex,
  isRetryableR2Status,
} from "../../workers/shared/r2_sigv4.mjs";
import {
  buildR2HistoryV2ObservationsTimeseriesLatestKey,
  r2PutObjectIfChanged,
  resolveR2HistoryIndexConfig,
} from "../../workers/shared/uk_aq_r2_history_index.mjs";
import {
  observationsGlobalOperationLockContext,
  requireObservationsGlobalOperationLockContext,
} from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import {
  runCommandWithObservationsGlobalOperationLock,
} from "../operations/uk_aq_with_observations_global_operation_lock.mjs";
import {
  readAndValidateRecoveryJournal,
  inspectRecoveryJournalForInterruptedAppend,
  isAuthenticatedRecoveryJournal,
} from "../index_v3_migration/recovery_journal_authority.mjs";
import {
  appendExceptionalRecoveryEpoch,
  exceptionalRecoveryCodeSha256,
  getExceptionalRecoveryCodeIdentity,
  getExceptionalRecoveryJournalFrontier,
  isExceptionalRecoveryAuthorization,
  validateExceptionalRecoveryAdmission,
  verifyOriginalRecoveryImplementation,
} from "../index_v3_migration/exceptional_recovery_authority.mjs";
import {
  validateIndexV3OperatorEvidence,
} from "../index_v3_migration/index_v3_operator_evidence.mjs";
import { runHistoryIndexBuild } from "./uk_aq_build_r2_history_index.mjs";
import {
  SIDE_BY_SIDE_TOPOLOGY,
  assertSideBySideMigrationPlan,
  buildObservationHistorySideBySideMigrationPlan,
  guardSideBySideMigrationAdapters,
  verifySideBySideSourceRoot,
  buildObservationHistoryV2RestorePlan,
  buildObservationHistoryV3MigrationAuditReport,
  buildObservationHistoryV3MigrationPlan,
  buildObservationHistoryV3MigrationPlanFromCheckpoint,
  buildObservationHistoryV3RecoveryReplayStateSha256,
  validateObservationHistoryV3RecoveryAppend,
  createMigrationProgressReporter,
  buildObservationHistoryV3RerunVerificationPlan,
  LEGACY_HASH_DERIVATION_LIMITS,
  DEFAULT_OBSERVATIONS_PREFIX,
  DEFAULT_V3_INDEX_ROOT,
  DEFAULT_V3_LATEST_KEY,
  executeObservationHistoryV2Rollback,
  executeObservationHistoryV3MigrationPlan,
  reportObservationHistoryV3Memory,
  inventoryAuthoritativeCanonicalObservationHistory,
  stableMigrationJson,
  validateObservationHistoryV3MigrationEnvironment,
  verifyObservationHistoryDropboxCheckpoint,
  verifyObservationHistoryV2IndexCompleteness,
  verifyObservationHistoryV3CurrentDependencies,
} from "./lib/observation_history_migration_v3.mjs";
const MODES = new Set([
  "runtime-recoverability",
  "plan",
  "locked-clean-build",
  "migrate",
  "verify",
  "rollback-plan",
  "rollback",
]);

const MIGRATION_VERIFY_MAX_ROUNDS = 5;
const MIGRATION_VERIFY_RETRY_BASE_MS = 750;
const MIGRATION_VERIFY_RETRY_MAX_MS = 12_000;
const MIGRATION_TRANSIENT_NETWORK_CODES = new Set([
  "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "EHOSTUNREACH",
  "ENETUNREACH", "EPIPE", "ETIMEDOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET",
]);

function isRetryableMigrationVerificationError(error) {
  if (isRetryableR2Status(Number(error?.status))) return true;
  const seen = new Set();
  let current = error;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (MIGRATION_TRANSIENT_NETWORK_CODES.has(String(current.code || "").toUpperCase())) return true;
    current = current.cause;
  }
  return false;
}

async function verifyMigrationPostPut({ r2, key, expectedBody, expectedByteSize }) {
  const expectedSha256 = sha256Hex(expectedBody);
  let lastError;
  for (let round = 1; round <= MIGRATION_VERIFY_MAX_ROUNDS; round += 1) {
    try {
      const current = await r2GetObject({ r2, key });
      const bytes = Buffer.from(current.body);
      if (current.bytes !== expectedByteSize || bytes.byteLength !== expectedByteSize ||
          sha256Hex(bytes) !== expectedSha256 || !bytes.equals(expectedBody)) {
        const error = new Error(`Migration post-PUT exact identity mismatch for key=${key}`);
        error.code = "R2_IDENTITY_MISMATCH";
        throw error;
      }
      return current;
    } catch (error) {
      if (!isRetryableMigrationVerificationError(error) || round === MIGRATION_VERIFY_MAX_ROUNDS) {
        throw error;
      }
      lastError = error;
      const ceiling = Math.min(MIGRATION_VERIFY_RETRY_MAX_MS,
        MIGRATION_VERIFY_RETRY_BASE_MS * (2 ** (round - 1)));
      const delayMs = Math.floor(ceiling * (0.5 + Math.random() * 0.5));
      process.stderr.write(`V3 migration: transient post-PUT GET retry ${round + 1}/${MIGRATION_VERIFY_MAX_ROUNDS} key=${key} status=${error.status || "network"} delay_ms=${delayMs}\n`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError || new Error(`Migration post-PUT GET verification exhausted for key=${key}`);
}

function usage() {
  return [
    "Usage:",
    "  node scripts/backup_r2/uk_aq_observation_history_migration_v3.mjs [options]",
    "",
    "Active side-by-side v2-to-v3 (plan, migrate, verify, locked-clean-build):",
    "  Acquires the existing global observations lock before reading canonical v2.",
    "  Uses direct R2 v2 source and independent v3 targets; no Dropbox/runtime rollback record.",
    "  Required: environment, expected-bucket, migration-run-id, target-writer-git-sha,",
    "            writer-limits-json, report-out; migrate/verify also require expected-plan-sha256.",
    "  migrate requires apply, writers-frozen and checkpoint-out; resume also checkpoint-in.",
    "  plan is a separately locked preview. migrate reacquires, rebuilds and checks its exact plan hash.",
    "  GCP locked-clean-build holds one lock for plan, post-plan approval, migration and verify.",
    "  It requires --apply --writers-frozen --checkpoint-out and --post-plan-approval-file.",
    "  This command builds/verifies only; it never switches readers or releases writers onto v3.",
    "",
    "Historical recovery / v3-rebuild interfaces (not the active side-by-side build):",
    "  --mode plan             Build non-mutating pinned inventory/rollback authority (default)",
    "  --mode migrate          Execute the offline rewrite and complete v3 publication",
    "  --mode verify           Rerun complete verification without mutation",
    "  --mode rollback-plan    Build the transition-specific exact restore plan",
    "  --mode runtime-recoverability  Read-only pinned runtime route check; requires environment, transition, runtime record and report-out only",
    "  --mode rollback         Restore canonical v2, rebuild/verify index_v2, then restore/verify v2 runtime authority",
    "",
    "Historical interface arguments (Dropbox arguments are rejected by active side-by-side modes):",
    "  --environment TEST|LIVE",
    "  --transition v2-to-v3|v3-rebuild",
    "  --expected-bucket <exact environment bucket>",
    "  --migration-run-id <stable operator identity>",
    "  --target-writer-git-sha <exact reviewed migration writer code identity>",
    "  --writer-limits-json <Phase 1 writer limits JSON>",
    "  --dropbox-root <local directory or rclone remote:path>",
    "  --expected-inventory-root-sha256 <hex>",
    "  --expected-state-root-sha256 <hex>",
    "  --report-out <audit JSON path>",
    "  --expected-plan-sha256 <hex>  Required except for plan",
    "",
    "Mutation requirements (runtime rollback/operator authority files are historical-only):",
    "  --apply                  Explicitly permit the selected external mutation",
    "  --writers-frozen         Confirm every planner-listed writer is paused",
    "  --checkpoint-out <path>  Required for migrate; immutable base plus authenticated append-only journal",
    "  --v2-runtime-rollback-record <path>  Required for fresh migration and rollback; pinned by new authority",
    "  --operator-authority-file <path>    Required for migrate/resume and all schema-2 runtime evidence use",
    "",
    "  --partition-concurrency <1..4>  Persistent CPU workers (local default: 1)",
    "  --publication-concurrency <1..16>  Concurrent independent publications/reads (local default: 1)",
    "  --inventory-concurrency <1..4>  Concurrent source inventory reads (local default: 1)",
    "  --post-plan-approval-file <path>  Operator-created approval for GCP locked-clean-build",
    "",
    "Resume/verify:",
    "  --checkpoint-in <path>   Prior checkpoint; required for verify/rollback and migrate resume",
    "",
    "Migration modes never change configuration, scheduler state, deployments, or reader generation.",
    "Rollback changes only the pinned v2 Worker deployments and persistent index authority after canonical/index verification.",
  ].join("\n");
}

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

export function parsePublicationConcurrency(value, runnerPermit = null) {
  if (!/^[1-9][0-9]*$/.test(String(value))) throw new Error('--publication-concurrency requires a positive integer');
  validateMigrationConcurrency({ publicationConcurrency: Number(value), runnerPermit });
  return Number(value);
}

export function parseObservationHistoryMigrationArgs(argv, runnerPermit = null, { allowRecoveryPreflight = false } = {}) {
  const limits = migrationConcurrencyLimits(runnerPermit);
  const args = {
    mode: "plan",
    transition: null,
    apply: false,
    writersFrozen: false,
    environment: null,
    expectedBucket: null,
    migrationRunId: null,
    targetWriterGitSha: null,
    writerLimitsPath: null,
    dropboxRoot: null,
    expectedInventoryRootSha256: null,
    expectedStateRootSha256: null,
    v2RuntimeRollbackRecord: null,
    operatorAuthorityFile: null,
    reportOut: null,
    checkpointIn: null,
    checkpointOut: null,
    expectedPlanSha256: null,
    postPlanApprovalFile: null,
    publicationConcurrency: limits.publicationDefault,
    partitionConcurrency: limits.partitionDefault,
    inventoryConcurrency: limits.inventoryDefault,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") args.help = true;
    else if (flag === "--apply") args.apply = true;
    else if (flag === "--writers-frozen") args.writersFrozen = true;
    else if (flag === "--mode") args.mode = requireValue(argv, index++, flag);
    else if (flag === "--transition") args.transition = requireValue(argv, index++, flag);
    else if (flag === "--environment") args.environment = requireValue(argv, index++, flag);
    else if (flag === "--expected-bucket") args.expectedBucket = requireValue(argv, index++, flag);
    else if (flag === "--migration-run-id") args.migrationRunId = requireValue(argv, index++, flag);
    else if (flag === "--target-writer-git-sha") args.targetWriterGitSha = requireValue(argv, index++, flag);
    else if (flag === "--writer-limits-json") args.writerLimitsPath = requireValue(argv, index++, flag);
    else if (flag === "--dropbox-root") args.dropboxRoot = requireValue(argv, index++, flag);
    else if (flag === "--expected-inventory-root-sha256") {
      args.expectedInventoryRootSha256 = requireValue(argv, index++, flag);
    } else if (flag === "--expected-state-root-sha256") {
      args.expectedStateRootSha256 = requireValue(argv, index++, flag);
    } else if (flag === "--report-out") args.reportOut = requireValue(argv, index++, flag);
    else if (flag === "--operator-authority-file") args.operatorAuthorityFile = requireValue(argv, index++, flag);
    else if (flag === "--v2-runtime-rollback-record") {
      args.v2RuntimeRollbackRecord = requireValue(argv, index++, flag);
    }
    else if (flag === "--publication-concurrency") {
      args.publicationConcurrency = parsePublicationConcurrency(requireValue(argv, index++, flag), runnerPermit);
    }
    else if (flag === "--partition-concurrency") {
      const value = requireValue(argv, index++, flag);
      if (!/^[1-9][0-9]*$/.test(value)) throw new Error("--partition-concurrency requires a positive integer");
      args.partitionConcurrency = Number(value);
    }
    else if (flag === "--inventory-concurrency") {
      const value = requireValue(argv, index++, flag);
      if (!/^[1-9][0-9]*$/.test(value)) throw new Error("--inventory-concurrency requires a positive integer");
      args.inventoryConcurrency = Number(value);
    }
    else if (flag === "--post-plan-approval-file") args.postPlanApprovalFile = requireValue(argv, index++, flag);
    else if (flag === "--checkpoint-in") args.checkpointIn = requireValue(argv, index++, flag);
    else if (flag === "--checkpoint-out") args.checkpointOut = requireValue(argv, index++, flag);
    else if (flag === "--expected-plan-sha256") {
      args.expectedPlanSha256 = requireValue(argv, index++, flag);
    }
    else throw new Error(`Unknown argument: ${flag}`);
  }
  validateMigrationConcurrency({ ...args, runnerPermit });
  if (!MODES.has(args.mode) && !(allowRecoveryPreflight && args.mode === "recovery-preflight")) {
    throw new Error(`Unsupported --mode: ${args.mode}`);
  }
  if (
    !args.help &&
    !new Set(["v2-to-v3", "v3-rebuild"]).has(String(args.transition || ""))
  ) {
    throw new Error("--transition must be explicitly set to v2-to-v3 or v3-rebuild");
  }
  if (args.apply && !new Set(["migrate", "rollback", "locked-clean-build"]).has(args.mode)) {
    throw new Error("--apply is valid only with a mutation mode");
  }
  if (new Set(["migrate", "rollback", "locked-clean-build"]).has(args.mode) && !args.apply) {
    throw new Error(`${args.mode} mode requires --apply`);
  }
  if (args.apply && !args.writersFrozen) {
    throw new Error("Mutation requires --writers-frozen");
  }
  if (new Set(["migrate", "locked-clean-build"]).has(args.mode) && !args.checkpointOut) {
    throw new Error(`${args.mode} mode requires --checkpoint-out`);
  }
  if (args.mode === "locked-clean-build" && (!runnerPermit || !args.postPlanApprovalFile || args.checkpointIn || args.expectedPlanSha256)) {
    throw new Error("locked-clean-build requires GCP admission and a post-plan approval file, with no checkpoint-in or pre-plan SHA");
  }
  if (args.mode === "locked-clean-build" && args.transition !== "v2-to-v3") {
    throw new Error("locked-clean-build requires the side-by-side v2-to-v3 transition");
  }
  if (args.postPlanApprovalFile && args.mode !== "locked-clean-build") throw new Error("--post-plan-approval-file is only valid for locked-clean-build");
  if (
    args.mode === "migrate" &&
    args.checkpointIn &&
    path.resolve(args.checkpointIn) !== path.resolve(args.checkpointOut)
  ) {
    throw new Error("migrate resume requires --checkpoint-in and --checkpoint-out to be the same path");
  }
  if (args.mode === "verify" && !args.checkpointIn) {
    throw new Error("verify mode requires --checkpoint-in");
  }
  if (new Set(["rollback-plan", "rollback"]).has(args.mode) && !args.checkpointIn) {
    throw new Error(`${args.mode} mode requires --checkpoint-in`);
  }
  if (args.mode === "rollback" && !args.v2RuntimeRollbackRecord) {
    throw new Error("rollback mode requires --v2-runtime-rollback-record");
  }
  if (!new Set(["plan", "runtime-recoverability", "locked-clean-build"]).has(args.mode) && !String(args.expectedPlanSha256 || "").trim()) {
    throw new Error(`${args.mode} mode requires --expected-plan-sha256`);
  }
  return Object.freeze(args);
}

export function createObservationHistoryMigrationExecutionContext(parsedArgs, exceptionalRecoveryApproval = null) {
  if (!Object.isFrozen(parsedArgs)) throw new Error("Migration execution requires immutable parsed arguments");
  if (exceptionalRecoveryApproval &&
      (!Object.isFrozen(exceptionalRecoveryApproval) ||
       !Object.isFrozen(exceptionalRecoveryApproval.approval_context))) {
    throw new Error("Exceptional recovery approval context must be immutable");
  }
  return Object.freeze({ args: parsedArgs, exceptionalRecoveryApproval });
}

function readJsonFile(filePath, label) {
  if (!filePath) throw new Error(`${label} path is required`);
  try {
    return JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8"));
  } catch (error) {
    throw new Error(`${label} is unreadable or invalid JSON: ${filePath}`, {
      cause: error,
    });
  }
}

function readMigrationCheckpoint(filePath) {
  const checkpoint = readJsonFile(filePath, 'migration checkpoint');
  if (checkpoint?.authority_format === 'uk_aq_migration_plan_shards_v1') {
    if (Object.hasOwn(checkpoint, 'authority') || !checkpoint.authority_ref) {
      throw new Error('Sharded migration checkpoint has contradictory inline authority');
    }
    const { plan } = readShardedMigrationPlan(checkpoint.authority_ref);
    if (checkpoint.authority_sha256 !== checkpoint.authority_ref.full_plan_sha256 ||
        checkpoint.plan_sha256 !== plan.plan_sha256 ||
        checkpoint.migration_run_id !== plan.migration_run_id) {
      throw new Error('Migration checkpoint contradicts its sharded immutable authority');
    }
    return { ...checkpoint, authority: plan };
  }
  if (checkpoint?.authority_format !== undefined || checkpoint?.authority_ref !== undefined ||
      !checkpoint?.authority) throw new Error('Unsupported migration checkpoint authority format');
  // Historical inline authority remains an explicitly distinct format.
  return checkpoint;
}

function ensureDurableDirectory(directory, mode = 0o700) {
  const missing = [];
  let current = path.resolve(directory);
  while (!fs.existsSync(current)) { missing.push(current); current = path.dirname(current); }
  for (const target of missing.reverse()) {
    fs.mkdirSync(target, { mode });
    const parent = fs.openSync(path.dirname(target), 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  }
}

function requireExistingRecoveryArtifact(target, label, kind) {
  let stat;
  try { stat = fs.lstatSync(target); }
  catch (error) {
    if (error.code === "ENOENT") throw new Error(`${label} is missing: ${target}`, { cause: error });
    throw error;
  }
  if (stat.isSymbolicLink() || (kind === "directory" ? !stat.isDirectory() : !stat.isFile())) {
    throw new Error(`${label} must be an existing regular ${kind}: ${target}`);
  }
}

function atomicWriteJson(filePath, value, temporaryRoot = null) {
  const target = path.resolve(filePath);
  ensureDurableDirectory(path.dirname(target));
  // Journal scratch bytes never enter the exact numbered-entry namespace.
  // Unique files also tolerate PID reuse after a VM restart. Interrupted scratch
  // files are retained; only renamed numbered entries can acquire authority.
  const scratch = temporaryRoot || path.dirname(target);
  ensureDurableDirectory(scratch);
  const temporary = path.join(scratch, `${path.basename(target)}.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, stableMigrationJson(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, target);
    const directory = fs.openSync(path.dirname(target), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    if (scratch !== path.dirname(target)) {
      const scratchDirectory = fs.openSync(scratch, 'r');
      try { fs.fsyncSync(scratchDirectory); } finally { fs.closeSync(scratchDirectory); }
    }
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

const RECOVERY_PROGRESS_SCHEMA_VERSION = 1;
const RECOVERY_IMPLEMENTATION_PATHS = Object.freeze([
  "scripts/backup_r2/uk_aq_observation_history_migration_v3.mjs",
  "scripts/backup_r2/lib/observation_history_migration_v3.mjs",
  "scripts/backup_r2/lib/observation_history_migration_plan_store.mjs",
  "scripts/index_v3_migration/index_v3_migration.sh",
  "scripts/index_v3_migration/recovery_journal_authority.mjs",
  "scripts/backup_r2/lib/observation_history_migration_worker_pool.mjs",
  "scripts/backup_r2/lib/observation_history_migration_worker.mjs",
  "scripts/backup_r2/lib/observation_history_migration_concurrency.mjs",
  "scripts/backup_r2/lib/observation_history_migration_gcp.mjs",
  "scripts/backup_r2/lib/observation_history_generation_bindings.mjs",
]);

function recoveryProgressPaths(checkpointPath) {
  const root = `${path.resolve(checkpointPath)}.recovery`;
  return Object.freeze({
    root,
    manifest: path.join(root, "manifest.json"),
    head: path.join(root, "head.json"),
    entries: path.join(root, "entries"),
    pending: path.join(root, "pending"),
  });
}

function recoveryEnvelope(kind, payload) {
  return {
    schema_version: RECOVERY_PROGRESS_SCHEMA_VERSION,
    kind,
    payload,
    payload_sha256: sha256Hex(stableMigrationJson(payload)),
  };
}

function readRecoveryEnvelope(filePath, expectedKind) {
  const envelope = readJsonFile(filePath, expectedKind);
  if (
    envelope?.schema_version !== RECOVERY_PROGRESS_SCHEMA_VERSION ||
    envelope?.kind !== expectedKind ||
    !envelope.payload ||
    envelope.payload_sha256 !== sha256Hex(stableMigrationJson(envelope.payload))
  ) {
    throw new Error(`Recovery evidence is invalid: ${filePath}`);
  }
  return envelope;
}

function recoveryImplementationIdentity(repositoryRoot, runner = null, environment = null) {
  const root = path.resolve(repositoryRoot);
  const repositoryHead = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  });
  if (repositoryHead.status !== 0 || !String(repositoryHead.stdout || "").trim()) {
    throw new Error("Current recovery repository HEAD is unavailable");
  }
  const paths = [...RECOVERY_IMPLEMENTATION_PATHS];
  // The retired in-place shell executor is historical recovery authority only.
  // New authenticated-journal v2-to-v3 runs do not execute or depend on it.
  if (runner) {
    const legacyPath = 'scripts/index_v3_migration/index_v3_migration.sh';
    paths.splice(paths.indexOf(legacyPath), 1);
  }
  if (runner?.runner_kind === 'gcp') {
    paths.push('scripts/backup_r2/lib/observation_history_migration_bounded_r2.mjs');
  }
  if (!runner || runner.runner_kind === 'gcp') paths.push(environment === 'LIVE'
    ? 'scripts/backup_r2/uk_aq_observation_history_migration_v3_live_gcp.mjs'
    : 'scripts/backup_r2/uk_aq_observation_history_migration_v3_gcp.mjs');
  const files = paths.map((relativePath) => {
    const absolutePath = path.join(root, relativePath);
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
      throw new Error(`Recovery implementation file is missing: ${relativePath}`);
    }
    const body = fs.readFileSync(absolutePath);
    return {
      path: relativePath,
      byte_size: body.byteLength,
      sha256: sha256Hex(body),
    };
  });
  return Object.freeze({
    ...(runner ? { runner } : {}),
    repository_head: String(repositoryHead.stdout).trim(),
    files: Object.freeze(files),
  });
}

function checkpointFileIdentity(checkpointPath) {
  const absolutePath = path.resolve(checkpointPath);
  const body = fs.readFileSync(absolutePath);
  return Object.freeze({
    path: absolutePath,
    byte_size: body.byteLength,
    sha256: sha256Hex(body),
  });
}

function recoveryRunnerIdentity(plan) {
  const policy = plan.plan_identity?.runner_policy;
  if (policy?.runner_kind === 'gcp') {
    if (stableMigrationJson(policy) !== stableMigrationJson(GCP_CLEAN_POLICY) ||
        plan.runner?.runner_kind !== 'gcp' || plan.runner?.runner_profile !== GCP_CLEAN_POLICY.runner_profile) {
      throw new Error('Recovery runner contradicts pinned GCP policy');
    }
    return { runner_kind: 'gcp', runner_profile: GCP_CLEAN_POLICY.runner_profile };
  }
  if (policy || (plan.runner && (plan.runner.runner_kind !== 'local' || plan.runner.runner_profile !== 'local-conservative'))) {
    throw new Error('Recovery runner contradicts local policy');
  }
  return { runner_kind: 'local', runner_profile: 'local-conservative' };
}

function recoveryManifestPayload({
  checkpointPath,
  checkpoint,
  repositoryRoot,
  recoveryImplementation = null,
  historicalCheckpointPath = null,
}) {
  buildObservationHistoryV3MigrationPlanFromCheckpoint({ checkpoint, validateOnly: true });
  const plan = checkpoint.authority;
  return Object.freeze({
    original_checkpoint: {
      ...checkpointFileIdentity(checkpointPath),
      ...(historicalCheckpointPath ? { path: historicalCheckpointPath } : {}),
    },
    immutable_authority_sha256: checkpoint.authority_sha256,
    migration_run_id: plan.migration_run_id,
    transition: plan.transition,
    plan_sha256: plan.plan_sha256,
    target_writer_git_sha: plan.target_writer_git_sha,
    recovery_implementation:
      recoveryImplementation || recoveryImplementationIdentity(repositoryRoot,
        checkpoint.progress_format === 'authenticated-journal-v1'
          ? recoveryRunnerIdentity(plan) : null,
        plan.environment?.environment || null),
  });
}

export function validateRecoveryUpdateStructure(updates) {
  const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
  const fields = (value, allowed, required = allowed) => {
    if (!object(value) || Object.keys(value).some((key) => !allowed.includes(key)) ||
        required.some((key) => !Object.hasOwn(value, key))) throw new Error('Recovery update fields are invalid');
  };
  fields(updates, ['clean_target_admission', 'prepared_records', 'prepared_state_updates',
    'completed_objects', 'preparation_order_append', 'final_state', 'publication_evidence'], []);
  if (!Object.keys(updates).length) throw new Error('Recovery append has no updates');
  for (const key of ['prepared_records', 'prepared_state_updates', 'completed_objects', 'preparation_order_append', 'publication_evidence']) {
    if (Object.hasOwn(updates, key) && (!Array.isArray(updates[key]) || !updates[key].length)) throw new Error(`Invalid recovery update array: ${key}`);
  }
  for (const entry of updates.prepared_records || []) fields(entry, ['unit_id', 'record']);
  for (const entry of updates.completed_objects || []) fields(entry, ['key', 'evidence']);
  const publications = updates.publication_evidence || [];
  if (publications.length > 16 || publications.some((entry, index) =>
    !object(entry) || !Number.isSafeInteger(entry.position) || entry.position < 0 ||
    (index > 0 && entry.position <= publications[index - 1].position))) throw new Error('Recovery publication batch order is invalid');
  const stateUnits = new Set();
  for (const entry of updates.prepared_state_updates || []) {
    fields(entry, ['unit_id', 'files_published', 'remove_staging_refs'], ['unit_id']);
    if (stateUnits.has(entry.unit_id) || Object.keys(entry).length === 1 ||
        ['files_published', 'remove_staging_refs'].some((key) => Object.hasOwn(entry, key) && entry[key] !== true)) throw new Error('Recovery state transition is invalid');
    stateUnits.add(entry.unit_id);
  }
  if (Object.hasOwn(updates, 'clean_target_admission') && !object(updates.clean_target_admission)) throw new Error('Invalid clean-start update');
  if (Object.hasOwn(updates, 'final_state')) {
    fields(updates.final_state, ['full_verification_complete', 'cutover_ready']);
    if (Object.values(updates.final_state).some((value) => typeof value !== 'boolean') ||
        (updates.final_state.cutover_ready && !updates.final_state.full_verification_complete)) throw new Error('Recovery final state is invalid');
  }
}

function applyRecoveryUpdates(checkpoint, updates, { isolatePreparedStateUpdates = false } = {}) {
  if (updates.clean_target_admission) {
    if (checkpoint.progress_format !== 'authenticated-journal-v1' || checkpoint.clean_target_admission) throw new Error('Clean-start journal evidence redefined or incompatible');
    validateCleanStartEvidence(updates.clean_target_admission, checkpoint.authority);
    checkpoint.clean_target_admission = updates.clean_target_admission;
  }
  for (const entry of updates.prepared_records || []) {
    if (!entry?.unit_id || !entry.record || entry.record.unit_id !== entry.unit_id) {
      throw new Error("Recovery prepared-record update is invalid");
    }
    if (checkpoint.prepared_units[entry.unit_id]) {
      throw new Error(`Recovery journal redefines prepared unit: ${entry.unit_id}`);
    }
    checkpoint.prepared_units[entry.unit_id] = entry.record;
  }
  for (const entry of updates.prepared_state_updates || []) {
    let record = checkpoint.prepared_units[entry?.unit_id];
    if (!record) throw new Error(`Recovery state references unknown unit: ${entry?.unit_id}`);
    if (isolatePreparedStateUpdates) {
      // In a read-only replay, prepared records may still belong to the
      // authenticated journal. Copy only the updated record so validation
      // never changes the source evidence or clones every prepared payload.
      record = { ...record };
      checkpoint.prepared_units[entry.unit_id] = record;
    }
    if (entry.files_published === true) record.files_published = true;
    if (entry.remove_staging_refs === true) {
      record.target_file_intents = record.target_file_intents.map(
        ({ staging_ref: _stagingRef, ...intent }) => intent,
      );
    }
  }
  for (const entry of updates.completed_objects || []) {
    if (!entry?.key || !entry.evidence) {
      throw new Error("Recovery completed-object update is invalid");
    }
    const previous = checkpoint.completed_objects[entry.key];
    if (previous) {
      if (stableMigrationJson(previous) !== stableMigrationJson(entry.evidence)) {
        throw new Error(
          `Completed-object evidence changed for ${entry.key}; old=${JSON.stringify(previous)} new=${JSON.stringify(entry.evidence)}`,
        );
      }
      continue;
    }
    checkpoint.completed_objects[entry.key] = entry.evidence;
  }
  for (const unitId of updates.preparation_order_append || []) {
    if (!checkpoint.prepared_units[unitId] || checkpoint.preparation_order.includes(unitId)) {
      throw new Error(`Recovery preparation-order update is invalid: ${unitId}`);
    }
    checkpoint.preparation_order.push(unitId);
  }
  if (updates.final_state) {
    if (typeof updates.final_state.full_verification_complete === "boolean") {
      checkpoint.full_verification_complete = updates.final_state.full_verification_complete;
    }
    if (typeof updates.final_state.cutover_ready === "boolean") {
      checkpoint.cutover_ready = updates.final_state.cutover_ready;
    }
  }
}

export function readOnlyJournalView(journal) {
  const cache = new WeakMap();
  const mutation = () => { throw new Error("Authenticated read-only journal view cannot be mutated"); };
  const mutatingArrayMethods = new Set(["copyWithin", "fill", "pop", "push", "reverse", "shift", "sort", "splice", "unshift"]);
  const callbackArrayMethods = new Set(["every", "filter", "find", "findIndex", "flatMap", "forEach", "map", "reduce", "reduceRight", "some"]);
  const frozenView = (value) => {
    const target = Array.isArray(value) ? new Array(value.length) : Object.create(Object.getPrototypeOf(value));
    cache.set(value, target);
    for (const property of Reflect.ownKeys(value)) {
      if (Array.isArray(value) && property === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, property);
      if ("value" in descriptor) {
        Object.defineProperty(target, property, {
          enumerable: descriptor.enumerable,
          configurable: false,
          get: () => view(descriptor.value),
        });
      } else {
        Object.defineProperty(target, property, {
          enumerable: descriptor.enumerable,
          configurable: false,
          get: descriptor.get ? () => view(descriptor.get.call(value)) : undefined,
          set: undefined,
        });
      }
    }
    return Object.freeze(target);
  };
  const requiresStructuralFacade = (value) => Reflect.ownKeys(value).some((property) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, property);
    return descriptor && !descriptor.configurable;
  });
  const view = (value) => {
    if (!value || typeof value !== "object") return value;
    if (cache.has(value)) return cache.get(value);
    if (value instanceof Map) {
      const mapView = Object.freeze({
        get: (key) => view(value.get(key)),
        has: (key) => value.has(key),
        values: function* values() { for (const item of value.values()) yield view(item); },
        [Symbol.iterator]: function* iterator() { for (const item of value) yield [view(item[0]), view(item[1])]; },
      });
      cache.set(value, mapView);
      return mapView;
    }
    if (Object.isFrozen(value) || requiresStructuralFacade(value)) return frozenView(value);
    const proxy = new Proxy(value, {
      get(target, property) {
        if (property === "__defineGetter__" || property === "__defineSetter__") return mutation;
        const result = Reflect.get(target, property, target);
        if (typeof result !== "function") return view(result);
        if (Array.isArray(target) && mutatingArrayMethods.has(property)) return mutation;
        return (...args) => {
          const callArgs = [...args];
          if (Array.isArray(target) && callbackArrayMethods.has(property) && typeof callArgs[0] === "function") {
            const callback = callArgs[0];
            const callbackIndex = property === "reduce" || property === "reduceRight" ? 2 : 1;
            callArgs[0] = (...callbackArgs) => callback(...callbackArgs.map((item, index) =>
              index === callbackIndex && typeof item === "number" ? item : view(item)));
          }
          return view(Reflect.apply(result, target, callArgs));
        };
      },
      getOwnPropertyDescriptor(target, property) {
        const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
        if (!descriptor) return undefined;
        if ("value" in descriptor) {
          return { ...descriptor, value: view(descriptor.value) };
        }
        return {
          ...descriptor,
          get: descriptor.get ? () => view(descriptor.get.call(target)) : undefined,
          set: undefined,
        };
      },
      set: mutation,
      defineProperty: mutation,
      deleteProperty: mutation,
      setPrototypeOf: mutation,
      preventExtensions: mutation,
    });
    cache.set(value, proxy);
    return proxy;
  };
  return Object.freeze({
    manifest: view(journal.manifest),
    head: view(journal.head),
    entries: view(journal.entries),
    completed_objects: view(journal.completed_objects),
    last_sequence: journal.last_sequence,
    last_entry_sha256: journal.last_entry_sha256,
    interrupted_append: view(journal.interrupted_append),
  });
}

function replayRecoveryJournal({ paths, checkpoint, manifest, repairHead = false,
  allowInterruptedTail = false, onAuthenticatedReplay = null, diagnostics = false,
  readOnly = false, authenticatedJournal = null }) {
  if (authenticatedJournal && !readOnly) {
    throw new Error("Authenticated recovery journal reuse is restricted to read-only inspection");
  }
  if (authenticatedJournal && !isAuthenticatedRecoveryJournal(authenticatedJournal)) {
    throw new Error("Supplied recovery journal has not passed cryptographic authentication");
  }
  if (authenticatedJournal) {
    const authenticatedManifest = authenticatedJournal.manifest?.payload;
    const expectedManifest = manifest?.payload;
    const currentHead = fs.existsSync(paths.head)
      ? readRecoveryEnvelope(paths.head, "uk_aq_observation_history_v3_recovery_head")
      : null;
    if (path.resolve(authenticatedJournal.root || "") !== path.resolve(paths.root) ||
        !authenticatedManifest || !expectedManifest ||
        stableMigrationJson(authenticatedManifest) !== stableMigrationJson(expectedManifest) ||
        !currentHead ||
        stableMigrationJson(authenticatedJournal.head?.payload) !== stableMigrationJson(currentHead.payload) ||
        authenticatedJournal.head?.payload?.last_sequence !== authenticatedJournal.last_sequence ||
        authenticatedJournal.head?.payload?.last_entry_sha256 !== authenticatedJournal.last_entry_sha256) {
      throw new Error("Supplied authenticated recovery journal is not bound to this recovery evidence");
    }
  }
  if (readOnly) {
    requireExistingRecoveryArtifact(paths.root, "Recovery state directory", "directory");
    requireExistingRecoveryArtifact(paths.manifest, "Recovery manifest", "file");
    requireExistingRecoveryArtifact(paths.head, "Recovery journal head", "file");
    requireExistingRecoveryArtifact(paths.entries, "Recovery journal entries directory", "directory");
  } else {
    ensureDurableDirectory(paths.entries);
  }
  const names = fs.readdirSync(paths.entries)
    .sort();
  if (!fs.existsSync(paths.head) && repairHead && names.length === 0) {
    atomicWriteJson(paths.head, recoveryEnvelope(
      "uk_aq_observation_history_v3_recovery_head",
      {
        original_checkpoint_sha256: manifest.payload.original_checkpoint.sha256,
        immutable_authority_sha256: manifest.payload.immutable_authority_sha256,
        last_sequence: 0,
        last_entry_sha256: null,
      },
    ));
  }
  const authenticationStartedAt = Date.now();
  // Operator progress can create run directories and phase-marker files.
  // Strict read-only inspection uses stream diagnostics only.
  const authenticationProgress = createOperatorProgress({ label: "V3 recovery: authenticating historical journal",
    enabled: !readOnly && (diagnostics || Boolean(process.env.UK_AQ_OPERATOR_RUN_DIR)) });
  if (diagnostics) process.stderr.write(`V3 recovery: authenticating ${names.length} journal entries start=${new Date(authenticationStartedAt).toISOString()}\n`);
  const journalOptions = {
    recoveryRoot: paths.root,
    expectedCheckpointSha256: manifest.payload.original_checkpoint.sha256,
    expectedCheckpointByteSize: manifest.payload.original_checkpoint.byte_size,
    expectedAuthoritySha256: manifest.payload.immutable_authority_sha256,
    expectedMigrationRunId: manifest.payload.migration_run_id,
    expectedPlanSha256: manifest.payload.plan_sha256,
    expectedTargetWriterGitSha: manifest.payload.target_writer_git_sha,
    allowEmpty: true,
  };
  const replay = authenticatedJournal || (repairHead || allowInterruptedTail
    ? inspectRecoveryJournalForInterruptedAppend(journalOptions)
    : readAndValidateRecoveryJournal(journalOptions));
  authenticationProgress.finish();
  if (diagnostics) process.stderr.write(`V3 recovery: authentication complete entries=${replay.entries.length} elapsed_ms=${Date.now() - authenticationStartedAt}\n`);
  const replayProgress = createMigrationProgressReporter({
    label: "V3 recovery: applying authenticated journal", total: replay.entries.length, enabled: !readOnly && diagnostics,
  });
  replayProgress.report(0, { force: true });
  const publicationEvidence = [];
  let interruptedPreparedPlan = null;
  for (const [index, entry] of replay.entries.entries()) {
    const payload = entry.payload;
    if (entry === replay.interrupted_append) {
      // Validate against the committed replay before any head mutation. This
      // includes exact target identities and immutable schedule/DAG evidence.
      validateRecoveryUpdateStructure(payload.updates);
      interruptedPreparedPlan = validateObservationHistoryV3RecoveryAppend({ checkpoint, updates: payload.updates });
    }
    applyRecoveryUpdates(checkpoint, payload.updates || {}, {
      isolatePreparedStateUpdates: readOnly,
    });
    publicationEvidence.push(...(payload.updates?.publication_evidence || []));
    replayProgress.report(index + 1);
  }
  if (replay.interrupted_append) {
    buildObservationHistoryV3MigrationPlanFromCheckpoint({ checkpoint, validateOnly: true });
    if (publicationEvidence.length || interruptedPreparedPlan?.v3_publication_plan) {
      const prepared = interruptedPreparedPlan || buildObservationHistoryV3MigrationPlanFromCheckpoint({ checkpoint, requirePrepared: true });
      const recovered = new Set(validateRecoveredPublicationEvidence(prepared.v3_publication_plan, publicationEvidence).map((entry) => entry.key));
      for (const entry of prepared.v3_publication_plan.entries) {
        if (checkpoint.completed_objects[entry.key] && !recovered.has(entry.key)) throw new Error(`Recovery v3 completion lacks publication journal authority: ${entry.key}`);
      }
    }
    if (repairHead) {
      const tail = replay.interrupted_append;
      // Flush a renamed candidate before the exceptional epoch can durably
      // bind to it, then commit it to the ordinary journal head.
      const entryFd = fs.openSync(path.join(paths.entries, `${String(tail.sequence).padStart(10, '0')}.json`), 'r');
      try { fs.fsyncSync(entryFd); } finally { fs.closeSync(entryFd); }
      const entriesFd = fs.openSync(paths.entries, 'r');
      try { fs.fsyncSync(entriesFd); } finally { fs.closeSync(entriesFd); }
    }
    if (onAuthenticatedReplay) onAuthenticatedReplay({ sequence: replay.interrupted_append.sequence,
      entry_sha256: replay.interrupted_append.payload_sha256, interrupted_append: true,
      journal: readOnly ? readOnlyJournalView(replay) : replay });
    if (repairHead) {
      const tail = replay.interrupted_append;
      atomicWriteJson(paths.head, recoveryEnvelope('uk_aq_observation_history_v3_recovery_head', {
        ...replay.head.payload, last_sequence: tail.sequence, last_entry_sha256: tail.payload_sha256,
      }), paths.pending);
      // Re-enter the unchanged exact reader after durable promotion.
      readAndValidateRecoveryJournal(journalOptions);
    }
  } else if (onAuthenticatedReplay) {
    buildObservationHistoryV3MigrationPlanFromCheckpoint({ checkpoint, validateOnly: true });
    onAuthenticatedReplay({ sequence: replay.last_sequence,
      entry_sha256: replay.last_entry_sha256, interrupted_append: false,
      journal: readOnly ? readOnlyJournalView(replay) : replay });
  }
  if (diagnostics) process.stderr.write(`V3 recovery: replay complete entries=${replay.entries.length} elapsed_ms=${Date.now() - authenticationStartedAt}\n`);
  return {
    sequence: replay.interrupted_append?.sequence ?? replay.last_sequence,
    entrySha256: replay.interrupted_append?.payload_sha256 ?? replay.last_entry_sha256,
    publicationEvidence,
  };
}

function preparedProgressState(checkpoint) {
  return new Map(Object.entries(checkpoint.prepared_units || {}).map(([unitId, record]) => [
    unitId,
    {
      prepared_plan_sha256: record.prepared_plan_sha256,
      files_published: record.files_published === true,
      staging_ref_count: (record.target_file_intents || []).filter(
        (intent) => Boolean(intent.staging_ref),
      ).length,
    },
  ]));
}

function appendRecoveryJournalEntry(context, updates) {
  if (context.poisoned) throw new Error("Recovery journal persistence previously failed; no further appends allowed");
  context.poisoned = true;
  const sequence = context.sequence + 1;
  if (!Number.isSafeInteger(sequence) || sequence > 9999999999) throw new Error("Recovery sequence exceeds numbered journal format");
  const payload = {
    sequence,
    previous_entry_sha256: context.entrySha256,
    original_checkpoint_sha256: context.manifest.payload.original_checkpoint.sha256,
    immutable_authority_sha256: context.manifest.payload.immutable_authority_sha256,
    updates,
  };
  const envelope = recoveryEnvelope(
    "uk_aq_observation_history_v3_recovery_entry",
    payload,
  );
  const target = path.join(context.paths.entries, `${String(sequence).padStart(10, "0")}.json`);
  if (fs.existsSync(target)) throw new Error(`Recovery journal entry already exists: ${target}`);
  atomicWriteJson(target, envelope, context.paths.pending);
  const headPayload = {
    original_checkpoint_sha256: context.manifest.payload.original_checkpoint.sha256,
    immutable_authority_sha256: context.manifest.payload.immutable_authority_sha256,
    last_sequence: sequence,
    last_entry_sha256: envelope.payload_sha256,
  };
  atomicWriteJson(context.paths.head, recoveryEnvelope(
    "uk_aq_observation_history_v3_recovery_head",
    headPayload,
  ), context.paths.pending);
  context.sequence = sequence;
  context.entrySha256 = envelope.payload_sha256;
  context.poisoned = false;
}

export function buildObservationHistoryV3RecoveryProgressContext({
  checkpointPath,
  checkpoint,
  repositoryRoot,
  create = false,
  repairHead = false,
  requireCurrentImplementation = true,
  exceptionalRecoveryAuthorization = null,
  allowInterruptedTail = false,
  onAuthenticatedReplay = null,
  diagnostics = false,
  readOnly = false,
  evidenceRoot = null,
  authenticatedJournal = null,
}) {
  if (authenticatedJournal && !readOnly) {
    throw new Error("Authenticated recovery journal reuse is restricted to read-only inspection");
  }
  if (diagnostics) process.stderr.write("V3 recovery: authenticating original checkpoint and recovery manifest\n");
  const paths = recoveryProgressPaths(checkpointPath);
  if (readOnly) {
    if (create || repairHead) {
      throw new Error("Read-only recovery inspection cannot create, repair or append recovery state");
    }
    requireExistingRecoveryArtifact(path.resolve(checkpointPath), "Migration checkpoint", "file");
    requireExistingRecoveryArtifact(paths.root, "Recovery state directory", "directory");
    requireExistingRecoveryArtifact(paths.manifest, "Recovery manifest", "file");
    requireExistingRecoveryArtifact(paths.head, "Recovery journal head", "file");
    requireExistingRecoveryArtifact(paths.entries, "Recovery journal entries directory", "directory");
  }
  let createdManifest = false;
  if (!fs.existsSync(paths.manifest)) {
    if (!create) throw new Error("Recovery progress manifest is missing; run resume preflight first");
    ensureDurableDirectory(paths.root);
    atomicWriteJson(paths.manifest, recoveryEnvelope(
      "uk_aq_observation_history_v3_recovery_manifest",
      recoveryManifestPayload({ checkpointPath, checkpoint, repositoryRoot }),
    ));
    createdManifest = true;
  }
  const manifest = readRecoveryEnvelope(
    paths.manifest,
    "uk_aq_observation_history_v3_recovery_manifest",
  );
  const evidenceRelocation = readOnly
    ? createEvidenceRelocation({
      historicalCheckpointPath: manifest.payload.original_checkpoint.path,
      localCheckpointPath: checkpointPath,
      evidenceRoot,
    })
    : null;
  if (exceptionalRecoveryAuthorization &&
      (!isExceptionalRecoveryAuthorization(exceptionalRecoveryAuthorization) ||
       exceptionalRecoveryAuthorization.checkpoint_path !== path.resolve(checkpointPath) ||
       exceptionalRecoveryAuthorization.auth.checkpointSha256 !== manifest.payload.original_checkpoint.sha256 ||
       exceptionalRecoveryAuthorization.auth.journal.manifest.payload.immutable_authority_sha256 !== manifest.payload.immutable_authority_sha256 ||
       exceptionalRecoveryAuthorization.auth.journal.manifest.payload.migration_run_id !== manifest.payload.migration_run_id ||
       exceptionalRecoveryAuthorization.auth.journal.manifest.payload.plan_sha256 !== manifest.payload.plan_sha256 ||
       !requireCurrentImplementation)) {
    throw new Error("Exceptional recovery authority does not authenticate this immutable checkpoint or preserve the normal implementation gate");
  }
  if (manifest.payload.recovery_implementation.runner !== undefined &&
      stableMigrationJson(manifest.payload.recovery_implementation.runner) !== stableMigrationJson(recoveryRunnerIdentity(checkpoint.authority))) {
    throw new Error('Recovery implementation profile differs from immutable checkpoint runner');
  }
  const expectedManifestPayload = recoveryManifestPayload({
    checkpointPath,
    checkpoint,
    repositoryRoot,
    historicalCheckpointPath: evidenceRelocation?.historical_checkpoint_path || null,
    // The original manifest stays immutable. Only the branded exact-run
    // exceptional authority permits replay under its separately approved
    // current implementation; ordinary recovery keeps the exact-head gate.
    recoveryImplementation: requireCurrentImplementation && !exceptionalRecoveryAuthorization
      ? (manifest.payload.recovery_implementation.runner === undefined
        ? recoveryImplementationIdentity(repositoryRoot) : null)
      : manifest.payload.recovery_implementation,
  });
  if (stableMigrationJson(manifest.payload) !== stableMigrationJson(expectedManifestPayload)) {
    throw new Error("Recovery manifest does not match the original checkpoint or current recovery code");
  }
  // A newly created empty journal has no state to replay into a separate
  // checkpoint. Reuse the fresh checkpoint rather than deep-cloning its large
  // immutable plan; interrupted/resumed journals keep an independent copy.
  const emptyRecord = (value) => value && typeof value === 'object' &&
    !Array.isArray(value) && Object.keys(value).length === 0;
  const freshCheckpoint = checkpoint?.kind === 'uk_aq_observation_history_v3_migration_checkpoint' &&
    checkpoint.progress_format === 'authenticated-journal-v1' &&
    checkpoint.clean_target_admission === null &&
    checkpoint.full_verification_complete === false && checkpoint.cutover_ready === false &&
    emptyRecord(checkpoint.prepared_units) && emptyRecord(checkpoint.completed_objects) &&
    Array.isArray(checkpoint.preparation_order) && checkpoint.preparation_order.length === 0;
  const freshEmptyJournal = createdManifest && freshCheckpoint && !fs.existsSync(paths.head) &&
    (!fs.existsSync(paths.entries) || fs.readdirSync(paths.entries).length === 0);
  // Read-only inspection needs an independent replay *progress* state, not a
  // second in-memory copy of the immutable, potentially very large plan.
  // Copy mutable progress fields only; authority is validated and never
  // modified by the read-only verifier. Normal writer/resume cloning stays
  // unchanged. Prepared journal records detach on their first state update.
  const recoveredCheckpoint = freshEmptyJournal
    ? checkpoint
    : readOnly
      ? {
          ...checkpoint,
          prepared_units: structuredClone(checkpoint.prepared_units),
          completed_objects: structuredClone(checkpoint.completed_objects),
          preparation_order: structuredClone(checkpoint.preparation_order),
        }
      : structuredClone(checkpoint);
  const replay = replayRecoveryJournal({
    paths,
    checkpoint: recoveredCheckpoint,
    manifest,
    repairHead: repairHead || createdManifest,
    allowInterruptedTail,
    onAuthenticatedReplay,
    diagnostics,
    readOnly,
    authenticatedJournal,
  });
  const authenticatedJournalFrontier = exceptionalRecoveryAuthorization
    ? getExceptionalRecoveryJournalFrontier(exceptionalRecoveryAuthorization.auth.journal) : null;
  if (exceptionalRecoveryAuthorization &&
      (authenticatedJournalFrontier.sequence !== replay.sequence ||
       authenticatedJournalFrontier.entry_sha256 !== replay.entrySha256)) {
    throw new Error("Exceptional recovery journal frontier changed before semantic replay");
  }
  if (diagnostics) {
    process.stderr.write(`V3 recovery: authenticated entries=${replay.sequence} prepared_units=${
      Object.keys(recoveredCheckpoint.prepared_units || {}).length
    } completed_objects=${Object.keys(recoveredCheckpoint.completed_objects || {}).length} v3_publication_evidence=${
      replay.publicationEvidence.length
    }\n`);
  }
  buildObservationHistoryV3MigrationPlanFromCheckpoint({ checkpoint: recoveredCheckpoint, validateOnly: true });
  const context = {
    paths,
    manifest,
    checkpoint: recoveredCheckpoint,
    sequence: replay.sequence,
    entrySha256: replay.entrySha256,
    publicationEvidence: replay.publicationEvidence,
    preparedState: preparedProgressState(recoveredCheckpoint),
    completedEvidence: new Map(
      Object.entries(recoveredCheckpoint.completed_objects || {}).map(
        ([key, evidence]) => [key, Object.freeze(evidence)],
      ),
    ),
    preparationOrder: [...(recoveredCheckpoint.preparation_order || [])],
    fullVerificationComplete: recoveredCheckpoint.full_verification_complete === true,
    cutoverReady: recoveredCheckpoint.cutover_ready === true,
    evidenceRelocation,
    authenticatedRecoveryAuthority: Object.freeze({
      authenticated: true,
      original_checkpoint_sha256: manifest.payload.original_checkpoint.sha256,
      immutable_authority_sha256: manifest.payload.immutable_authority_sha256,
      migration_run_id: manifest.payload.migration_run_id,
      plan_sha256: manifest.payload.plan_sha256,
      last_sequence: replay.sequence,
      last_entry_sha256: replay.entrySha256,
      replayed_checkpoint_sha256:
        buildObservationHistoryV3RecoveryReplayStateSha256(recoveredCheckpoint),
      ...(exceptionalRecoveryAuthorization ? { exceptional_recovery: Object.freeze({
        kind: exceptionalRecoveryAuthorization.kind,
        recovery_epoch_sequence: exceptionalRecoveryAuthorization.approval.approval_context.next_epoch_sequence,
        previous_epoch_sha256: exceptionalRecoveryAuthorization.approval.approval_context.previous_epoch_sha256,
        approval_file_sha256: exceptionalRecoveryAuthorization.approval.approval_file_sha256,
        recovery_implementation_sha256: exceptionalRecoveryAuthorization.approval.approval_context.recovery_implementation_sha256,
      }) } : {}),
    }),
  };
  context.cleanStart = recoveredCheckpoint.clean_target_admission || null;
  if (readOnly) {
    const rejectMutation = () => { throw new Error("Read-only recovery context cannot persist or append evidence"); };
    context.persistCheckpointDelta = rejectMutation;
    context.persistCheckpoint = rejectMutation;
    context.recordPublicationEvidenceBatch = rejectMutation;
    context.recordPublicationEvidence = rejectMutation;
    return context;
  }
  // Active side-by-side writers name only the changed records. This path never
  // scans/serializes/clones all previous completions on each progress update.
  context.persistCheckpointDelta = async (current, { preparedUnitIds = [], completedKeys = [], finalState = false, cleanStart = false }) => {
    if (current.authority_sha256 !== context.manifest.payload.immutable_authority_sha256 ||
        current.plan_sha256 !== context.manifest.payload.plan_sha256 || current.migration_run_id !== context.manifest.payload.migration_run_id) throw new Error('Checkpoint delta contradicts immutable journal authority');
    const updates = {};
    const preparedNext = new Map();
    const newOrder = [];
    for (const unitId of preparedUnitIds) {
      const record = current.prepared_units[unitId];
      if (!record) throw new Error(`Missing prepared delta: ${unitId}`);
      const previous = context.preparedState.get(unitId);
      const next = preparedProgressState({ prepared_units: { [unitId]: record } }).get(unitId);
      if (!previous) {
        const position = context.preparationOrder.length + newOrder.length;
        if (current.authority.units[position]?.unit_id !== unitId || current.preparation_order[position] !== unitId) throw new Error('Preparation delta is not in immutable plan order');
        (updates.prepared_records ||= []).push({ unit_id: unitId, record });
        newOrder.push(unitId);
      } else {
        if (previous.prepared_plan_sha256 !== next.prepared_plan_sha256 || (previous.files_published && !next.files_published)) throw new Error(`Prepared delta identity changed: ${unitId}`);
        const change = { unit_id: unitId };
        if (!previous.files_published && next.files_published) change.files_published = true;
        if (previous.staging_ref_count > 0 && next.staging_ref_count === 0) change.remove_staging_refs = true;
        else if (previous.staging_ref_count !== next.staging_ref_count) throw new Error(`Prepared staging delta changed: ${unitId}`);
        if (Object.keys(change).length > 1) (updates.prepared_state_updates ||= []).push(change);
      }
      preparedNext.set(unitId, next);
    }
    if (newOrder.length) updates.preparation_order_append = newOrder;
    const completedNext = new Map();
    for (const key of completedKeys) {
      const evidence = current.completed_objects[key];
      const previous = context.completedEvidence.get(key);
      if (!evidence || evidence.verified !== true || evidence.durable !== true) throw new Error(`Invalid completed delta: ${key}`);
      if (previous && stableMigrationJson(previous) !== stableMigrationJson(evidence)) throw new Error(`Completed-object evidence changed for ${key}`);
      if (!previous) { (updates.completed_objects ||= []).push({ key, evidence }); completedNext.set(key, Object.freeze(evidence)); }
    }
    for (const unitId of preparedUnitIds) {
      const record = current.prepared_units[unitId];
      if (!record.files_published) continue;
      for (const intent of record.target_file_intents) {
        const evidence = completedNext.get(intent.key) || context.completedEvidence.get(intent.key);
        if (evidence?.verified !== true || evidence?.durable !== true || evidence?.stored_sha256_verified !== true ||
            evidence.byte_size !== intent.byte_size || evidence.sha256 !== intent.sha256) throw new Error(`Prepared publication lacks exact durable file: ${intent.key}`);
      }
    }
    if (cleanStart) {
      validateCleanStartEvidence(current.clean_target_admission, current.authority);
      if (context.cleanStart) throw new Error('Clean-start evidence is immutable');
      updates.clean_target_admission = current.clean_target_admission;
    }
    if (finalState) updates.final_state = { full_verification_complete: current.full_verification_complete === true, cutover_ready: current.cutover_ready === true };
    if (!Object.keys(updates).length) return;
    appendRecoveryJournalEntry(context, updates);
    for (const [id, next] of preparedNext) context.preparedState.set(id, next);
    for (const [key, next] of completedNext) context.completedEvidence.set(key, next);
    context.preparationOrder.push(...newOrder);
    if (cleanStart) context.cleanStart = structuredClone(current.clean_target_admission);
    if (finalState) { context.fullVerificationComplete = current.full_verification_complete === true; context.cutoverReady = current.cutover_ready === true; }
  };
  context.persistCheckpoint = async (current, delta = null) => {
    if (delta) return context.persistCheckpointDelta(current, delta);
    const updates = {};
    const preparedRecords = [];
    const preparedStateUpdates = [];
    for (const [unitId, record] of Object.entries(current.prepared_units || {})) {
      const previous = context.preparedState.get(unitId);
      const next = preparedProgressState({ prepared_units: { [unitId]: record } }).get(unitId);
      if (!previous) {
        preparedRecords.push({ unit_id: unitId, record });
      } else {
        if (previous.prepared_plan_sha256 !== next.prepared_plan_sha256) {
          throw new Error(`Prepared recovery identity changed: ${unitId}`);
        }
        const stateUpdate = { unit_id: unitId };
        let changed = false;
        if (!previous.files_published && next.files_published) {
          stateUpdate.files_published = true;
          changed = true;
        } else if (previous.files_published !== next.files_published) {
          throw new Error(`Prepared publication state regressed: ${unitId}`);
        }
        if (previous.staging_ref_count > 0 && next.staging_ref_count === 0) {
          stateUpdate.remove_staging_refs = true;
          changed = true;
        } else if (previous.staging_ref_count !== next.staging_ref_count) {
          throw new Error(`Prepared staging state changed unexpectedly: ${unitId}`);
        }
        if (changed) preparedStateUpdates.push(stateUpdate);
      }
    }
    if (preparedRecords.length) updates.prepared_records = preparedRecords;
    if (preparedStateUpdates.length) updates.prepared_state_updates = preparedStateUpdates;
    const completedObjects = [];
    for (const [key, evidence] of Object.entries(current.completed_objects || {})) {
      const previous = context.completedEvidence.get(key);
      if (!previous) {
        completedObjects.push({ key, evidence });
      } else if (stableMigrationJson(previous) !== stableMigrationJson(evidence)) {
        throw new Error(
          `Completed-object evidence changed for ${key}; old=${JSON.stringify(previous)} new=${JSON.stringify(evidence)}`,
        );
      }
    }
    for (const key of context.completedEvidence.keys()) {
      if (!Object.hasOwn(current.completed_objects || {}, key)) {
        throw new Error(`Completed-object evidence was removed: ${key}`);
      }
    }
    if (completedObjects.length) updates.completed_objects = completedObjects;
    const currentOrder = current.preparation_order || [];
    if (
      context.preparationOrder.some((unitId, index) => currentOrder[index] !== unitId) ||
      currentOrder.length < context.preparationOrder.length
    ) {
      throw new Error("Recovery preparation order changed or regressed");
    }
    const orderAppend = currentOrder.slice(context.preparationOrder.length);
    if (orderAppend.length) updates.preparation_order_append = orderAppend;
    if (
      context.fullVerificationComplete !== (current.full_verification_complete === true) ||
      context.cutoverReady !== (current.cutover_ready === true)
    ) {
      updates.final_state = {
        full_verification_complete: current.full_verification_complete === true,
        cutover_ready: current.cutover_ready === true,
      };
    }
    if (!Object.keys(updates).length) return;
    appendRecoveryJournalEntry(context, updates);
    context.preparedState = preparedProgressState(current);
    context.completedEvidence = new Map(
      Object.entries(current.completed_objects || {}).map(
        ([key, evidence]) => [key, Object.freeze(evidence)],
      ),
    );
    context.preparationOrder = [...currentOrder];
    context.fullVerificationComplete = current.full_verification_complete === true;
    context.cutoverReady = current.cutover_ready === true;
  };
  context.recordPublicationEvidenceBatch = async (entries) => {
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > 16) {
      throw new Error("Recovery publication evidence batch must contain 1..16 entries");
    }
    const ordered = entries.map((entry) => ({ ...entry }));
    if (ordered.some((entry, index) => index > 0 && entry.position <= ordered[index - 1].position)) {
      throw new Error("Recovery publication evidence batch is not in publication-plan order");
    }
    appendRecoveryJournalEntry(context, { publication_evidence: ordered });
    context.publicationEvidence.push(...ordered);
    return { durable: true };
  };
  context.recordPublicationEvidence = (entry) => context.recordPublicationEvidenceBatch([entry]);
  return context;
}

export function initializeObservationHistoryV3RecoveryProgress({
  checkpointPath,
  repositoryRoot,
  retainedStagingRoot = `${path.resolve(checkpointPath)}.staging`,
} = {}) {
  const checkpoint = readMigrationCheckpoint(checkpointPath);
  const context = buildObservationHistoryV3RecoveryProgressContext({
    checkpointPath,
    checkpoint,
    repositoryRoot,
    create: true,
    repairHead: true,
  });
  const stagingRoot = path.resolve(retainedStagingRoot);
  let retainedStagingFiles = 0;
  for (const record of Object.values(context.checkpoint.prepared_units || {})) {
    for (const intent of record.target_file_intents || []) {
      if (!intent.staging_ref) continue;
      const stagingRef = path.resolve(intent.staging_ref);
      if (stagingRef !== stagingRoot && !stagingRef.startsWith(`${stagingRoot}${path.sep}`)) {
        throw new Error(`Retained staging reference escapes the recovery root: ${intent.key}`);
      }
      if (record.files_published !== true) {
        const body = fs.readFileSync(stagingRef);
        if (body.byteLength !== intent.byte_size || sha256Hex(body) !== intent.sha256) {
          throw new Error(`Retained staging identity is invalid: ${intent.key}`);
        }
      }
      retainedStagingFiles += 1;
    }
  }
  return Object.freeze({
    recovery_root: context.paths.root,
    original_checkpoint: context.manifest.payload.original_checkpoint,
    immutable_authority_sha256: context.manifest.payload.immutable_authority_sha256,
    migration_run_id: context.manifest.payload.migration_run_id,
    plan_sha256: context.manifest.payload.plan_sha256,
    target_writer_git_sha: context.manifest.payload.target_writer_git_sha,
    recovery_implementation: context.manifest.payload.recovery_implementation,
    journal_entries: context.sequence,
    prepared_units: Object.keys(context.checkpoint.prepared_units || {}).length,
    completed_objects: Object.keys(context.checkpoint.completed_objects || {}).length,
    retained_staging_files: retainedStagingFiles,
  });
}

function isRcloneRemote(value) {
  return /^[A-Za-z0-9_.-]+:/.test(String(value || ""));
}

export function buildDropboxBackupReader(dropboxRoot) {
  const root = String(dropboxRoot || "").trim().replace(/\/+$/, "");
  if (!root) throw new Error("--dropbox-root is required");
  if (isRcloneRemote(root)) {
    return async ({ key }) => {
      const target = `${root}/${String(key).replace(/^\/+/, "")}`;
      const result = spawnSync("rclone", ["cat", target], {
        encoding: null,
        maxBuffer: 2_147_483_647,
      });
      if (result.status !== 0) {
        throw new Error(
          `Dropbox rclone read failed: ${key}: ${Buffer.from(result.stderr || "").toString("utf8").trim()}`,
        );
      }
      return { exists: true, body: Buffer.from(result.stdout) };
    };
  }
  const localRoot = path.resolve(root);
  return async ({ key }) => {
    const target = path.resolve(localRoot, String(key).replace(/^\/+/, ""));
    if (target !== localRoot && !target.startsWith(`${localRoot}${path.sep}`)) {
      throw new Error(`Dropbox backup key escapes the selected root: ${key}`);
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return { exists: false, body: null };
    }
    return { exists: true, body: fs.readFileSync(target) };
  };
}

function requireCommonArgs(args) {
  const missing = [
    ["--transition", args.transition],
    ["--environment", args.environment],
    ["--expected-bucket", args.expectedBucket],
    ["--migration-run-id", args.migrationRunId],
    ["--target-writer-git-sha", args.targetWriterGitSha],
    ["--writer-limits-json", args.writerLimitsPath],
    ["--dropbox-root", args.dropboxRoot],
    ["--expected-inventory-root-sha256", args.expectedInventoryRootSha256],
    ["--expected-state-root-sha256", args.expectedStateRootSha256],
    ["--report-out", args.reportOut],
  ].filter(([, value]) => !String(value || "").trim());
  if (missing.length) throw new Error(`Missing required arguments: ${missing.map(([flag]) => flag).join(", ")}`);
}

function environmentEvidence(args, env, config) {
  return {
    transition: args.transition,
    environment: args.environment,
    configuredEnvironment: env.UK_AQ_ENV_NAME || env.ENVIRONMENT || "",
    bucket: config.r2.bucket,
    expectedBucket: args.expectedBucket,
    historyVersion: env.UK_AQ_R2_HISTORY_VERSION || "",
    indexVersion: env.UK_AQ_R2_HISTORY_INDEX_VERSION || "",
    integrityVersion: env.UK_AQ_R2_HISTORY_INTEGRITY_VERSION || "",
  };
}

function summaryForPlan(plan) {
  const identity = (entry) => entry
    ? {
        key: entry.key,
        byte_size: entry.byte_size,
        sha256: entry.sha256,
      }
    : null;
  return {
    schema_version: plan.schema_version,
    kind: "uk_aq_observation_history_v3_migration_plan_summary",
    migration_run_id: plan.migration_run_id,
    transition: plan.transition,
    plan_sha256: plan.plan_sha256,
    environment: plan.environment,
    target: plan.target,
    source_root: {
      ...identity(plan.inventory.root_manifest),
      content_hash: plan.inventory.root_manifest.payload.content_hash,
    },
    backup_gate: plan.backup_gate
      ? {
          verified: plan.backup_gate.verified,
          inventory_root: identity(plan.backup_gate.inventory_root),
          state_root: identity(plan.backup_gate.state_root),
        }
      : null,
    estimated: plan.estimated,
    source_observation_content_hash_provenance_counts:
      plan.source_observation_content_hash_provenance_counts,
    source_manifest_reference_provenance_counts:
      plan.source_manifest_reference_provenance_counts,
    empty_source_connector_count: plan.empty_source_connector_count,
    empty_source_connectors: plan.empty_source_connectors.map((entry) => ({
      scope: entry.scope,
      source_manifest_key: entry.source_manifest_key,
      source_manifest_identity: entry.source_manifest_identity,
      source_manifest_hash: entry.source_manifest_hash,
      classification: entry.classification,
      contract_version: entry.contract_version,
    })),
    writer_freeze_plan: plan.writer_freeze_plan,
    partitions: plan.units.map((unit) => ({
      unit_id: unit.unit_id,
      scope: unit.scope,
      source_manifest_identity: unit.source_manifest_identity,
      source_files: unit.source_files,
      source_row_count: unit.source_row_count,
      source_observation_content_hash: unit.source_observation_content_hash,
      source_observation_content_hash_provenance:
        unit.source_observation_content_hash_provenance,
      source_manifest_reference_provenance:
        unit.source_manifest_reference.provenance,
      source_current_child_genuine_legacy_hashless:
        unit.source_manifest_reference.current_child_genuine_legacy_hashless,
      source_parent_referenced_child_manifest_hash:
        unit.source_manifest_reference.referenced_child_manifest_hash,
      source_current_child_manifest_hash:
        unit.source_manifest_reference.current_child_manifest_hash,
      source_manifest_reference_compatibility_contract_version:
        unit.source_manifest_reference.compatibility_contract_version,
      source_manifest_reference_summary_identity_all_match:
        unit.source_manifest_reference.summary_identity_all_match,
      source_manifest_reference_summary_identity_fields:
        unit.source_manifest_reference.compatibility_summary_identity_fields,
      source_verification_status_counts: unit.source_verification_status_counts,
      target_file_count: unit.target_file_count,
      target_row_group_count: unit.target_row_group_count,
    })),
    rollback_inputs: plan.backup_gate
      ? {
          inventory_root: plan.backup_gate.inventory_root.key,
          state_root: plan.backup_gate.state_root.key,
          month_inventory_shards: plan.backup_gate.month_inventory_shards.map((entry) => entry.key),
          month_state_shards: plan.backup_gate.month_state_shards.map((entry) => entry.key),
        }
      : null,
    rollback_preflight: plan.rollback_preflight,
    blockers: plan.blockers,
    mutation_allowed: plan.mutation_allowed,
  };
}

function compactSideBySidePlanSummary(plan) {
  const blockers = boundedReportList((plan.blockers || []).map(compactReportString));
  return {
    schema_version: plan.schema_version,
    kind: 'uk_aq_observation_history_v3_migration_plan_summary',
    migration_run_id: plan.migration_run_id,
    transition: plan.transition,
    plan_sha256: plan.plan_sha256,
    environment: plan.environment,
    target: plan.target,
    source_root: { key: plan.inventory.root_manifest.key,
      byte_size: plan.inventory.root_manifest.byte_size,
      sha256: plan.inventory.root_manifest.sha256,
      content_hash: plan.inventory.root_manifest.payload.content_hash },
    estimated: plan.estimated,
    source_observation_content_hash_provenance_counts: plan.source_observation_content_hash_provenance_counts,
    source_manifest_reference_provenance_counts: plan.source_manifest_reference_provenance_counts,
    empty_source_connector_count: plan.empty_source_connector_count,
    writer_freeze_plan: plan.writer_freeze_plan,
    blockers: blockers.entries,
    blocker_count: blockers.total_count,
    blockers_omitted: blockers.omitted_count,
    complete_plan_details_excluded: true,
  };
}

const POST_PLAN_APPROVAL_WAIT_MS = 60 * 60 * 1000;
function postPlanApprovalPhrase(plan) {
  if (!/^[A-Za-z0-9._-]+$/.test(plan.migration_run_id)) throw new Error("Combined run ID must contain only letters, digits, dots, underscores or hyphens");
  return `APPROVE ${plan.environment.environment} ${plan.migration_run_id} ${plan.plan_sha256} ${plan.target_writer_git_sha} APPLY WRITERS_FROZEN\n`;
}

async function waitForPostPlanApproval({ plan, approvalPath, planPublishedAt, deadline, assertLockHeld }) {
  const expected = postPlanApprovalPhrase(plan);
  process.stderr.write(`V3 locked clean build: plan_sha256=${plan.plan_sha256} run_id=${plan.migration_run_id}\n`);
  process.stderr.write(`Operator approval expires at ${new Date(deadline).toISOString()}. Create mode-0600 ${approvalPath} containing exactly:\n${expected}`);
  for (;;) {
    assertLockHeld();
    if (Date.now() >= deadline) throw new Error("Post-plan approval expired while the global lock was held");
    if (fs.existsSync(approvalPath)) {
      const stat = fs.lstatSync(approvalPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
          stat.size > 512 || stat.mtimeMs < planPublishedAt || stat.mtimeMs >= deadline) {
        throw new Error("Post-plan approval file is stale, unsafe or ambiguous");
      }
      const bytes = fs.readFileSync(approvalPath);
      if (bytes.toString('utf8') !== expected) throw new Error("Post-plan approval contradicts exact environment, run, plan, writer SHA or apply/frozen-writer intent");
      assertLockHeld();
      if (Date.now() >= deadline) throw new Error("Post-plan approval expired while the global lock was held");
      return Object.freeze({ kind: "uk_aq_observation_history_v3_post_plan_approval_v1",
        environment: plan.environment.environment, migration_run_id: plan.migration_run_id,
        plan_sha256: plan.plan_sha256, target_writer_git_sha: plan.target_writer_git_sha,
        apply: true, writers_frozen: true, approval_file_sha256: sha256Hex(bytes),
        approval_file_byte_size: bytes.byteLength, approved_at_utc: new Date(stat.mtimeMs).toISOString() });
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const REPORT_LIST_LIMIT = 100;
const REPORT_STRING_LIMIT = 2_000;

function compactReportString(value) {
  const text = String(value);
  if (text.length <= REPORT_STRING_LIMIT) return text;
  return `${text.slice(0, REPORT_STRING_LIMIT)}...[truncated]`;
}

function boundedReportList(values) {
  const entries = Array.isArray(values) ? values : [];
  return {
    entries: entries.slice(0, REPORT_LIST_LIMIT),
    total_count: entries.length,
    omitted_count: Math.max(0, entries.length - REPORT_LIST_LIMIT),
  };
}

function compactVerificationReport(verification) {
  if (!verification) return null;
  const blockers = boundedReportList(
    (verification.blockers || []).map(compactReportString),
  );
  return {
    ok: verification.ok,
    cutover_ready: verification.cutover_ready,
    blockers: blockers.entries,
    blocker_count: blockers.total_count,
    blockers_omitted: blockers.omitted_count,
    partition_count: verification.partition_count,
    v3_child_count: verification.v3_child_count,
    v3_scoped_root_count: verification.v3_scoped_root_count,
    v3_latest_count: verification.v3_latest_count,
    r2_stored_sha_verification: verification.r2_stored_sha_verification,
    scoped_root_child_verification:
      verification.scoped_root_child_verification,
    failure_category: verification.failure_category || null,
    failure_evidence: verification.failure_evidence || null,
    recovery_reconciliation: verification.recovery_reconciliation
      ? {
          mode: verification.recovery_reconciliation.mode,
          counts: verification.recovery_reconciliation.counts,
        }
      : null,
  };
}

function migrationVerificationFailureCategory(message) {
  for (const category of [
    "recovery_evidence_invalid",
    "reconstructed_target_mismatch",
    "r2_exact_mismatch",
    "legacy_reconciliation_failed",
  ]) {
    if (String(message).includes(category)) return category;
  }
  return "verification_failed_before_r2_comparison";
}

function sumReportField(entries, field) {
  return entries.reduce((total, entry) => {
    const value = entry?.[field];
    return Number.isSafeInteger(value) && value >= 0 ? total + value : total;
  }, 0);
}

function partitionResultSummary(partitions) {
  const entries = Array.isArray(partitions) ? partitions : [];
  const verificationStatusCounts = {};
  for (const entry of entries) {
    for (const [status, count] of Object.entries(
      entry?.verification_status_counts || {},
    )) {
      if (Number.isSafeInteger(count) && count >= 0) {
        verificationStatusCounts[status] =
          (verificationStatusCounts[status] || 0) + count;
      }
    }
  }
  return {
    partition_count: entries.length,
    row_count_match_count: entries.filter(
      (entry) => entry.old_row_count === entry.new_row_count,
    ).length,
    observation_content_hash_match_count: entries.filter(
      (entry) =>
        entry.old_observation_content_hash === entry.new_observation_content_hash,
    ).length,
    old_row_count_total: sumReportField(entries, "old_row_count"),
    new_row_count_total: sumReportField(entries, "new_row_count"),
    old_file_count_total: sumReportField(entries, "old_file_count"),
    new_file_count_total: sumReportField(entries, "new_file_count"),
    new_row_group_count_total: sumReportField(entries, "new_row_group_count"),
    verification_status_counts: verificationStatusCounts,
    partition_details_excluded: true,
  };
}

function completedObjectCounts(checkpoint) {
  const counts = {
    parquet: 0,
    canonical_manifest: 0,
    v3_child_shard: 0,
    v3_scoped_manifest: 0,
    v3_latest_global: 0,
    other: 0,
  };
  const completed = Object.entries(checkpoint?.completed_objects || {});
  const canonicalManifestPrefix = `${DEFAULT_OBSERVATIONS_PREFIX}/`;
  const v3ScopedPrefix = `${DEFAULT_V3_INDEX_ROOT}/`;
  for (const [key] of completed) {
    if (key.endsWith(".parquet")) counts.parquet += 1;
    else if (key === DEFAULT_V3_LATEST_KEY) counts.v3_latest_global += 1;
    else if (
      key.startsWith(v3ScopedPrefix) &&
      /\/range=\d+-\d+\.json$/.test(key)
    ) counts.v3_child_shard += 1;
    else if (
      key.startsWith(v3ScopedPrefix) &&
      key.endsWith("/manifest.json")
    ) counts.v3_scoped_manifest += 1;
    else if (
      key.startsWith(canonicalManifestPrefix) &&
      key.endsWith("/manifest.json")
    ) counts.canonical_manifest += 1;
    else counts.other += 1;
  }
  return {
    total: completed.length,
    ...counts,
  };
}

function parquetEvidenceSummary(parquetEvidence) {
  const entries = Array.isArray(parquetEvidence) ? parquetEvidence : [];
  return {
    object_count: entries.length,
    total_bytes: sumReportField(entries, "byte_size"),
    stored_sha256_verified_count: entries.filter(
      (entry) => entry.stored_sha256_verified === true,
    ).length,
    reused_count: entries.filter((entry) => entry.reused === true).length,
    published_count: entries.filter((entry) => entry.reused !== true).length,
    object_details_excluded: true,
  };
}

function v3PublicationSummary(publication) {
  if (!publication) return null;
  const objects = Array.isArray(publication.objects) ? publication.objects : [];
  const publicationStageCounts = {};
  for (const entry of objects) {
    const stage = String(entry?.publication_stage || "unknown");
    publicationStageCounts[stage] = (publicationStageCounts[stage] || 0) + 1;
  }
  return {
    ok: publication.ok,
    status: publication.status,
    schedule_sha256: publication.schedule_sha256,
    published_object_count: publication.published_object_count,
    publication_stage_counts: publicationStageCounts,
    verified_object_count: objects.filter((entry) => entry.verified === true).length,
    durable_object_count: objects.filter((entry) => entry.durable === true).length,
    object_details_excluded: true,
  };
}

function checkpointSummary(checkpoint) {
  if (!checkpoint) return null;
  return {
    migration_run_id: checkpoint.migration_run_id,
    authority_sha256: checkpoint.authority_sha256,
    plan_sha256: checkpoint.plan_sha256,
    full_verification_complete: checkpoint.full_verification_complete === true,
    cutover_ready: checkpoint.cutover_ready === true,
    prepared_unit_count: Object.keys(checkpoint.prepared_units || {}).length,
    completed_object_count: Object.keys(checkpoint.completed_objects || {}).length,
    completed_object_counts: completedObjectCounts(checkpoint),
    checkpoint_details_excluded: true,
  };
}

function compactMigrationResult(result, mode, checkpoint) {
  if (mode === "verify") {
    return {
      ...compactVerificationReport(result),
      checkpoint_summary: checkpointSummary(checkpoint),
    };
  }
  if (result?.ok === false) {
    return {
      ok: false,
      status: result.status,
      error: compactReportString(result.error || "operation failed"),
      failure_evidence: result.failure_evidence || null,
      runtime_recoverability: result.runtime_recoverability || null,
      runtime_recovery: result.runtime_recovery || null,
      verification: compactVerificationReport(result.verification),
      checkpoint_summary: checkpointSummary(checkpoint),
    };
  }
  if (mode === "migrate" || mode === "locked-clean-build") {
    return {
      ok: result?.ok,
      status: result?.status,
      dry_run: result?.dry_run,
      checkpoint_summary: checkpointSummary(result?.checkpoint || checkpoint),
      parquet_evidence_summary: result?.parquet_evidence_summary || parquetEvidenceSummary(result?.parquet_evidence),
      v3_publication: v3PublicationSummary(result?.v3_publication),
      verification: compactVerificationReport(result?.verification),
    };
  }
  return result;
}

function compactMigrationAudit(audit) {
  const {
    partition_results: partitionResults = [],
    empty_source_connectors: emptySourceConnectors = [],
    blockers: rawBlockers = [],
    ...compact
  } = audit;
  const emptyConnectors = boundedReportList(emptySourceConnectors);
  const blockers = boundedReportList(rawBlockers.map(compactReportString));
  return {
    ...compact,
    empty_source_connectors: emptyConnectors.entries,
    empty_source_connectors_omitted: emptyConnectors.omitted_count,
    partition_result_summary: partitionResultSummary(partitionResults),
    blockers: blockers.entries,
    blocker_count: blockers.total_count,
    blockers_omitted: blockers.omitted_count,
  };
}

export function buildObservationHistoryV3ReportOutput({
  result,
  audit,
  mode,
  checkpoint = null,
}) {
  return {
    result: compactMigrationResult(result, mode, checkpoint),
    audit: compactMigrationAudit(audit),
  };
}

async function runRollbackCommand(command, args, options) {
  const result = await runOperatorCommand(command, args, options);
  return Object.freeze({ ok: true, label: options.label, ...result });
}

function rollbackComponent(payload, role) {
  const matches = (payload?.components || []).filter((entry) => entry?.role === role);
  if (matches.length !== 1) throw new Error(`Pinned v2 runtime component is invalid: ${role}`);
  return matches[0];
}

async function cloudflareWorkerApiGet({ accountId, apiToken, workerName, suffix, allowMissingVersion = false }) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}` +
      `/workers/scripts/${encodeURIComponent(workerName)}/${suffix}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${apiToken}`, Accept: "application/json" },
    },
  );
  const document = await response.json().catch(() => null);
  if (allowMissingVersion && response.status === 404 &&
      document?.errors?.some(error => Number(error.code) === 100146)) return null;
  if (!response.ok || document?.success !== true) {
    throw new Error(
      `Read-only Cloudflare Worker verification failed for ${workerName} with HTTP ${response.status}`,
    );
  }
  return document.result;
}

function currentFullDeploymentForVersion(result, versionId, label) {
  const deployments = Array.isArray(result) ? result : result?.deployments;
  if (!Array.isArray(deployments) || deployments.length === 0) {
    throw new Error(`${label} deployment history is missing`);
  }
  const ordered = deployments.map((deployment) => {
    const createdAt = Date.parse(String(deployment?.created_on || ""));
    if (!Number.isFinite(createdAt)) {
      throw new Error(`${label} deployment timestamp is invalid`);
    }
    return { deployment, createdAt };
  }).sort((left, right) => right.createdAt - left.createdAt);
  if (ordered.length > 1 && ordered[0].createdAt === ordered[1].createdAt) {
    throw new Error(`${label} current deployment chronology is ambiguous`);
  }
  const current = ordered[0].deployment;
  const versions = Array.isArray(current?.versions) ? current.versions : [];
  if (
    versions.length !== 1 ||
    versions[0]?.version_id !== versionId ||
    Number(versions[0]?.percentage) !== 100
  ) {
    throw new Error(`${label} current deployment is not the pinned v2 version at 100%`);
  }
  return current;
}

function serviceBindingTarget(versionDetail, bindingName, label) {
  const bindings = (versionDetail?.resources?.bindings || []).filter((binding) =>
    binding?.type === "service" && binding?.name === bindingName
  );
  if (bindings.length !== 1 || typeof bindings[0]?.service !== "string") {
    throw new Error(`${label} does not contain one ${bindingName} Service Binding`);
  }
  return bindings[0].service;
}

export function v2RuntimeAuthorityAdapters({ rollbackEvidence, repositoryRoot, runtimeEvidencePath, env, apiGet = cloudflareWorkerApiGet, command = runRollbackCommand, apiRequest = workerRuntimeRequest }) {
  const durable = rollbackEvidence.schema_version === 2;
  if (durable) validateDurableRuntimeEvidence(rollbackEvidence, repositoryRoot, runtimeEvidencePath);
  const payload = rollbackEvidence.payload;
  const observations = rollbackComponent(payload, "stable_observations_worker");
  const station = rollbackComponent(payload, "stable_station_worker");
  const cache = rollbackComponent(payload, "cache_worker");
  const cacheVersionId = durable ? cache.deployment.version_id : payload.cache_provenance.pre_cutover_v2_cache_runtime.version_id;
  const durableCredentials = durable ? cloudflareCaptureCredentials(env) : null;
  const accountId = durable ? durableCredentials.domain.accountId : String(env.UK_AQ_DOMAIN_CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = durable ? durableCredentials.domain.apiToken : String(env.UK_AQ_DOMAIN_CLOUDFLARE_API_TOKEN || "").trim();
  if (!accountId || !apiToken) {
    throw new Error(
      "Rollback requires UK_AQ_DOMAIN_CLOUDFLARE_ACCOUNT_ID and UK_AQ_DOMAIN_CLOUDFLARE_API_TOKEN before canonical restoration",
    );
  }
  const childEnvironment = { ...process.env, ...env };
  childEnvironment.CLOUDFLARE_ACCOUNT_ID = accountId;
  childEnvironment.CLOUDFLARE_API_TOKEN = apiToken;
  const components = [observations, station, cache];
  let admission = null;
  let dispositions = null;
  const auth = component => {
    const selectedAccount = durable && component.role === "stable_observations_worker" ? durableCredentials.observations.accountId : accountId;
    const selectedToken = durable && component.role === "stable_observations_worker" ? durableCredentials.observations.apiToken : apiToken;
    if (!selectedAccount || !selectedToken || (durable && selectedAccount !== component.account_id)) throw new Error("Pinned runtime Cloudflare account/credentials mismatch");
    return {accountId:selectedAccount, apiToken:selectedToken, workerName:component.worker_name};
  };
  const get = (component, suffix, options = {}) => apiGet({ ...auth(component), suffix, ...options });
  const request = (component, suffix, options) => apiRequest({...auth(component),suffix,...options});
  const inspect = async () => {
    const recoverability = [];
    for (const component of components) {
      const versionId = component.deployment.version_id;
      const deployments = await get(component, "deployments");
      // A timestamp orders deployment records only; it never establishes code equivalence.
      let currentExact = false;
      try { currentFullDeploymentForVersion(deployments, versionId, component.role); currentExact = true; }
      catch { /* A non-exact current deployment must use an independently available pinned version. */ }
      const detail = await get(component, `versions/${encodeURIComponent(versionId)}`, { allowMissingVersion: true });
      if (detail !== null && detail?.id !== versionId) throw new Error(`Pinned runtime version response identity mismatch: ${component.role}`);
      if (component.role === "cache_worker" && detail &&
          serviceBindingTarget(detail, "STATION_HISTORY", "Pinned cache runtime") !== station.worker_name) {
        throw new Error("Pinned cache runtime does not select the stable station-history Worker");
      }
      // The legacy observations/station record has no resolved runtime/bundle
      // descriptor. Git templates + dates cannot authorize another UUID or a
      // rebuild using today's substitutions/secrets/toolchain. Cache descriptor
      // equality also cannot prove opaque secret-value identity across versions.
      if (durable && detail && runtimeJson(runtimeDescriptor(detail)) !== runtimeJson(readRuntimePackage(component, repositoryRoot, runtimeEvidencePath).descriptor)) throw new Error("Pinned runtime descriptor differs from durable authority");
      let artifactAvailable = false;
      let artifactRecovery = null;
      let artifactFailure = null;
      if (durable && !detail) {
        try { artifactRecovery = await inspectArtifactRecovery({component, repositoryRoot, runtimeEvidencePath, get}); artifactAvailable = true; }
        catch (error) { artifactFailure = error.message; }
      }
      const viable = !durable && (component.role !== "cache_worker" || detail !== null) || detail !== null;
      const state = currentExact && viable ? "already_exact_pinned_version"
        : detail ? "pinned_version_available_for_deploy" : artifactAvailable ? "deterministic_pinned_runtime_redeploy_available" : "unrecoverable";
      recoverability.push(Object.freeze({
        role: component.role, worker_name: component.worker_name,
        pinned_git_commit_sha: component.git_commit_sha,
        historical_version_id: versionId,
        selected_version_id: state === "unrecoverable" || artifactAvailable ? null : versionId,
        state,
        ...(artifactRecovery ? {
          secret_inheritance_source_version_id: artifactRecovery.secret_inheritance_source_version_id,
          secret_inheritance_source_deployment_id: artifactRecovery.secret_inheritance_source_deployment_id,
        } : {}),
        reason: state === "unrecoverable"
          ? artifactFailure || "Pinned Cloudflare version unavailable; no durable exact deployed bundle, resolved configuration/binding/secret identity and reproducible build provenance authorizes a replacement runtime. Stable name, timestamps and nearby workflow runs are insufficient."
          : artifactAvailable ? "Pinned physical module bytes and resolved configuration; explicit current-required-secret-binding policy" : "Exact immutable Cloudflare version identity",
      }));
    }
    return Object.freeze({ ok: recoverability.every(entry => entry.state !== "unrecoverable"), components: Object.freeze(recoverability), evidence_payload_sha256: rollbackEvidence.payload_sha256 });
  };
  const checkV2RuntimeRecoverability = async () => withOperatorPhase("Rollback: runtime recoverability admission", async () => {
    admission = null; // A failed re-check must never retain a prior admission.
    admission = await inspect();
    for (const entry of admission.components) {
      try { process.stderr.write(`Runtime recovery: ${entry.role} ${entry.state} version=${entry.historical_version_id}\n`); } catch { /* diagnostic only */ }
    }
    if (!admission.ok) {
      const error = new Error(`Rollback runtime unrecoverable before canonical mutation: ${admission.components.filter(entry => entry.state === "unrecoverable").map(entry => `${entry.worker_name}: ${entry.reason}`).join("; ")}`);
      error.runtimeRecoverability = admission;
      throw error;
    }
    return admission;
  });
  return Object.freeze({
    checkV2RuntimeRecoverability,
    getV2RuntimeRecoveryEvidence: () => ({
      admission,
      components: (admission?.components || []).map(selected =>
        dispositions?.find(entry => entry.role === selected.role) ||
        { ...selected, disposition: "not_restored" }),
    }),
    restoreV2RuntimeAuthority: async () => {
      if (!admission?.ok) throw new Error("Runtime restoration requires successful pre-mutation recoverability admission");
      dispositions = [];
      const restore = async component => {
        let selected = admission.components.find(entry => entry.role === component.role);
        const artifactRoute = selected.state === "deterministic_pinned_runtime_redeploy_available";
        if (artifactRoute) {
          const version = await uploadPinnedRuntime({component, repositoryRoot, runtimeEvidencePath, source:selected, get, request});
          selected = {...selected, selected_version_id:version};
        }
        // Re-check before retaining a version; admission is not a stale-state shortcut.
        const current = await get(component, "deployments");
        let exact = false;
        try { currentFullDeploymentForVersion(current, selected.selected_version_id, component.role); exact = true; } catch { /* deploy only selected authority */ }
        if (artifactRoute) await assertArtifactDeploymentReady({component,versionId:selected.selected_version_id,source:selected,get});
        if (!exact && durable) await request(component, "deployments", {method:"POST",body:JSON.stringify({strategy:"percentage",versions:[{version_id:selected.selected_version_id,percentage:100}]})});
        if (!exact && !durable) await command("npx", ["wrangler", "versions", "deploy", `${selected.selected_version_id}@100%`, "--name", component.worker_name, "-y"], {
          cwd: repositoryRoot, env: childEnvironment, label: `Restore pinned ${component.role}`,
        });
        dispositions.push(Object.freeze({ ...selected, disposition: exact ? "confirmed_existing_pinned_runtime" : artifactRoute ? "deployed_pinned_runtime_artifact" : "deployed_pinned_historical_version", deployed: !exact }));
      };
      await restore(observations);
      await restore(station);
      await command("gh", ["variable", "set", "UK_AQ_R2_HISTORY_INDEX_VERSION", "--repo", payload.repository, "--body", "v2"], {
        cwd: repositoryRoot, env: childEnvironment, label: "Restore persistent observation-history index authority to v2",
      });
      await restore(cache);
      return Object.freeze({ ok: true, target_index_generation: "v2", evidence_payload_sha256: rollbackEvidence.payload_sha256, components: Object.freeze(dispositions) });
    },
    verifyV2RuntimeAuthority: async () => {
      if (!dispositions || dispositions.length !== components.length) throw new Error("Selected runtime restoration evidence is incomplete");
      const repositoryResult = await command("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], {
        cwd: repositoryRoot, env: childEnvironment, label: "Verify rollback repository identity", emit: false,
      });
      if (String(repositoryResult.stdout || "").trim() !== payload.repository) throw new Error("Post-rollback GitHub repository identity does not match v2 runtime evidence");
      const authorityResult = await command("gh", ["variable", "get", "UK_AQ_R2_HISTORY_INDEX_VERSION", "--repo", payload.repository], {
        cwd: repositoryRoot, env: childEnvironment, label: "Verify persistent v2 authority", emit: false,
      });
      if (String(authorityResult.stdout || "").trim() !== "v2") throw new Error("Post-rollback persistent observation-history authority is not v2");
      const resolver = await command("bash", ["workers/uk_aq_cache_proxy/resolve_station_history_service.sh", station.worker_name, "v2", ""], {
        cwd: repositoryRoot, env: childEnvironment, label: "Verify local v2 binding resolver", emit: false,
      });
      if (String(resolver.stdout || "").trim() !== station.worker_name) throw new Error("Post-rollback local authority resolver does not select stable station history");
      const deploymentChecks = [];
      for (const selected of dispositions) {
        const component = components.find(entry => entry.role === selected.role);
        const deployment = currentFullDeploymentForVersion(await get(component, "deployments"), selected.selected_version_id, selected.role);
        deploymentChecks.push(Object.freeze({ ...selected, version_id: selected.selected_version_id, deployment_id: deployment.id, percentage: 100 }));
      }
      if (durable) for (const selected of dispositions) await verifyArtifactRuntime({component:components.find(c=>c.role===selected.role),versionId:selected.selected_version_id,repositoryRoot,runtimeEvidencePath,get,request});
      const selectedCacheVersionId = durable ? dispositions.find(c=>c.role === "cache_worker").selected_version_id : cacheVersionId;
      const cacheVersion = await get(cache, `versions/${encodeURIComponent(selectedCacheVersionId)}`);
      if (cacheVersion?.id !== selectedCacheVersionId || serviceBindingTarget(cacheVersion, "STATION_HISTORY", "Post-rollback cache version") !== station.worker_name) throw new Error("Post-rollback cache binding/version does not match selected pinned v2 authority");
      return Object.freeze({ ok: true, complete: true, index_generation: "v2", observations_reader_generation: "v2", station_reader_generation: "v2", cache_station_binding_generation: "v2", deployments: Object.freeze(deploymentChecks) });
    },
  });
}

// Keep the pinned finaliser's private schedule validator as the authority. Its
// first adapter call is after validation; stop there without performing any I/O.
// This avoids duplicating its hash encoding or rebuilding/replacing the plan.
async function validateMigrationPublicationSchedule(plan) {
  const validated = new Error("V3 publication schedule validated");
  process.stderr.write("V3 migration: schedule validation start\n");
  try {
    await finalizeObservationHistoryIndexV3Publication({
      plan,
      putIfChanged: async () => { throw validated; },
      getObject: async () => { throw new Error("Unexpected validation GET"); },
      recordDurableEvidence: async () => { throw new Error("Unexpected validation evidence"); },
    });
  } catch (error) {
    if (error === validated) {
      process.stderr.write("V3 migration: schedule validation complete\n");
      return;
    }
    process.stderr.write("V3 migration: schedule validation failed\n");
    throw error;
  }
  throw new Error("V3 publication validation did not reach the publication boundary");
}

function validateRecoveredPublicationEvidence(plan, entries) {
  if (!Array.isArray(entries)) throw new Error('Recovered publication evidence must be an array');
  const byKey = new Map(plan.entries.map((entry) => [entry.key, entry]));
  const recovered = new Map();
  for (const entry of entries) {
    const expected = byKey.get(entry?.key);
    if (!expected || entry.byte_size !== expected.byte_size || entry.sha256 !== expected.sha256 ||
        entry.position !== expected.position || entry.schedule_sha256 !== plan.schedule_sha256 ||
        entry.post_put_get_verified !== true ||
        (entry.publication_stage !== undefined && entry.publication_stage !== expected.publication_stage) ||
        (entry.verified !== undefined && entry.verified !== true) || (entry.durable !== undefined && entry.durable !== true)) {
      throw new Error(`Recovered publication contradicts immutable schedule: ${entry?.key}`);
    }
    // Historical equivalent duplicate records are redundant, never replacement
    // authority. Every occurrence independently passes the full identity gate.
    recovered.set(entry.key, expected);
  }
  for (const entry of recovered.values()) {
    for (const reference of [...entry.dependencies, ...entry.publication_prerequisites]) {
      if (byKey.has(reference.key) && !recovered.has(reference.key)) {
        throw new Error(`Recovered parent lacks durable changed child: ${reference.key} -> ${entry.key}`);
      }
    }
  }
  return plan.entries.filter((entry) => recovered.has(entry.key));
}

export async function finalizeMigrationV3Publication({
  plan,
  putIfChanged,
  getObject,
  recordDurableEvidence,
  recordDurableEvidenceBatch,
  publicationConcurrency = 1,
  runnerPermit = null,
  recoveredPublicationEvidence = [],
  onRecoveredPublication = null,
}) {
  const concurrency = parsePublicationConcurrency(publicationConcurrency, runnerPermit);
  await validateMigrationPublicationSchedule(plan);
  const recovered = validateRecoveredPublicationEvidence(plan, recoveredPublicationEvidence);
  const completed = new Set();
  const evidence = [];
  // Historical completion alone cannot satisfy a dependency. Strong current
  // GET identity is established for all recovered entries before any new PUT.
  for await (const batch of settledMigrationBatches(recovered, concurrency, async (entry) => {
    const current = await getObject({ key: entry.key });
    if (!current || current.exists === false || current.ok === false || current.body == null) throw new Error(`Recovered v3 object is missing: ${entry.key}`);
    const body = Buffer.from(current.body);
    if (body.byteLength !== entry.byte_size || sha256Hex(body) !== entry.sha256 || !body.equals(Buffer.from(entry.body))) {
      throw new Error(`Recovered v3 current exact identity changed: ${entry.key}`);
    }
    return entry;
  })) {
    const currentlyVerified = [];
    for (const { result } of batch) if (result.status === 'fulfilled') {
      const entry = result.value;
      completed.add(entry.key);
      currentlyVerified.push(entry);
      evidence.push(Object.freeze({ key: entry.key, byte_size: entry.byte_size, sha256: entry.sha256,
        publication_stage: entry.publication_stage, verified: true, durable: true, put_status: 'recovered' }));
    }
    onRecoveredPublication?.(currentlyVerified);
  }
  if (concurrency === 1) {
    // Retain the contracted original serial finaliser and its dependency gates.
    // Already reverified objects use exact lower-adapter evidence and no append.
    return finalizeObservationHistoryIndexV3Publication({
      plan,
      putIfChanged: (entry) => completed.has(entry.key)
        ? { ...entry, ok: true, verified: true, post_put_get_verified: true, status: 'recovered' }
        : putIfChanged(entry),
      getObject,
      recordDurableEvidence: (entry) => completed.has(entry.key) ? { durable: true } : recordDurableEvidence(entry),
    });
  }
  if (typeof recordDurableEvidenceBatch !== "function") {
    throw new Error("Concurrent publication requires a durable batch adapter");
  }
  const positions = new Map(plan.entries.map((entry) => [entry.key, entry.position]));
  const changedKeys = new Set(plan.entries.map((entry) => entry.key));
  const externalByKey = new Map(plan.external_references.map((entry) => [entry.key, entry]));
  let next = 0;
  while (next < plan.entries.length) {
    const batch = [];
    // Take only an eligible prefix of the immutable topological order. Stopping
    // at a barrier preserves global journal position order, even across batches.
    while (next < plan.entries.length && batch.length < concurrency) {
      const entry = plan.entries[next];
      if (completed.has(entry.key)) { next += 1; continue; }
      const blocked = [...entry.dependencies, ...entry.publication_prerequisites].find(
        (reference) => changedKeys.has(reference.key)
          ? !completed.has(reference.key)
          : externalByKey.get(reference.key)?.verified !== true ||
            externalByKey.get(reference.key)?.durable !== true,
      );
      if (blocked) {
        if (batch.length) break;
        throw new Error(`V3 dependent publication blocked: ${blocked.key} -> ${entry.key}`);
      }
      batch.push(entry);
      next += 1;
    }
    // No new batch starts until every started sibling settles and all successful
    // results have passed the single serial durability path below.
    const results = await Promise.allSettled(batch.map(async (entry) => {
      const putResult = await putIfChanged({
        key: entry.key,
        body: Buffer.from(entry.body),
        byte_size: entry.byte_size,
        sha256: entry.sha256,
        content_type: entry.content_type,
        publication_stage: entry.publication_stage,
      });
      if (!putResult || putResult.ok === false) {
        throw new Error(`V3 publication PUT failed: ${entry.key}`);
      }
      if (!exactPublicationEvidence(putResult, entry, 'post_put_get_verified')) {
        const fetched = await getObject({ key: entry.key });
        const fetchedBody = Buffer.from(fetched?.body ?? '');
        if (fetchedBody.byteLength !== entry.byte_size || sha256Hex(fetchedBody) !== entry.sha256) throw new Error(`V3 post-PUT GET verification failed: ${entry.key}`);
      }
      return {
        key: entry.key,
        byte_size: entry.byte_size,
        sha256: entry.sha256,
        publication_stage: entry.publication_stage,
        put_status: String(putResult.status || "succeeded"),
        post_put_get_verified: true,
        schedule_sha256: plan.schedule_sha256,
        position: entry.position,
      };
    }));
    const failures = results.flatMap((result, index) => result.status === "rejected"
      ? [new Error(`V3 publication failed: ${batch[index].key}: ${
          result.reason instanceof Error ? result.reason.message : String(result.reason)
        }`, { cause: result.reason })]
      : []);
    const successes = results.filter((result) => result.status === "fulfilled").map((result) => result.value);
    if (successes.length) {
      try {
        // Promise.allSettled preserves input order, hence immutable plan position.
        const durableResult = await recordDurableEvidenceBatch(successes);
        if (durableResult?.durable !== true) {
          throw new Error("Durability adapter did not confirm batch persistence");
        }
      } catch (error) {
        // A failed append may leave an entry beyond its head. No further append
        // or parent publication may use that uncertain sequence/head state.
        throw migrationFailure([...failures, new Error(`V3 durable publication batch failed: ${error.message}`, { cause: error })]);
      }
      for (const entry of successes) {
        completed.add(entry.key);
        evidence.push(Object.freeze({
          key: entry.key,
          byte_size: entry.byte_size,
          sha256: entry.sha256,
          publication_stage: entry.publication_stage,
          put_status: entry.put_status,
          verified: true,
          durable: true,
        }));
      }
    }
    if (failures.length) {
      throw migrationFailure(failures);
    }
  }
  return Object.freeze({
    ok: true,
    status: "succeeded",
    schedule_sha256: plan.schedule_sha256,
    published_object_count: evidence.length,
    objects: Object.freeze(evidence.sort((a, b) => positions.get(a.key) - positions.get(b.key))),
  });
}

function fenceTrackedMigrationAdapters(adapters, { args, env, r2, context }) {
  if (args.mode !== "migrate" && args.mode !== "locked-clean-build" || !publicationTrackingEnabled(env)) return adapters;
  if (!context.valid) throw new Error("Tracked migration requires the original operation");
  const original = createPruneOriginalOperation({ runId: context.run_id, nonce: context.nonce });
  const state = createV3PublicationState({ r2, assertOwned: () => original.assertHeld("publication"), assertMutationOwnership: true,
    log: fields => process.stderr.write(`${JSON.stringify({ event: "v3_publication_state", ...fields })}\n`),
  });
  let invalidated;
  const openFence = async () => {
    const prior = await state.inspect();
    if (prior?.value.state === "dirty") throw new Error("Resolve outstanding v3 publication before migration");
    if (prior?.value.state === "invalidated" && prior.value.pending.operation.run_id !== context.run_id) {
      throw new Error("Resolve prior v3 authority invalidation before migration");
    }
    await state.invalidate(prior, v3PublicationOperation({ owner: context.owner, runId: context.run_id,
      nonce: context.nonce, writerGitSha: args.targetWriterGitSha }),
    { kind: "generation" }, "Selected v3 migration or rebuild requires a new strict baseline");
  };
  const target = getObservationHistoryGeneration("v3");
  const guarded = { ...adapters, closePublicationFence: () => original.close() };
  for (const name of ["putChecksumObject", "putJsonObject", "putIfChanged"]) {
    guarded[name] = async object => {
      invalidated ??= openFence();
      await invalidated;
      if (object.key.startsWith(`${target.timeseries_binding_index_prefix}/`)) return await adapters[name](object);
      return await state.mutate([object.key], () => adapters[name](object), { generationInvalidated: true });
    };
  }
  return guarded;
}

function buildR2Adapters({
  config,
  checkpointOut,
  env,
  getBackupObject,
  recoveryProgress = null,
  runtimeAuthorityAdapters = null,
  publicationConcurrency = 1,
  runnerPermit = null, freshJournal = false, repositoryRoot = null,
}) {
  const r2 = config.r2;
  const requireHealthyJournal = () => {
    if (recoveryProgress?.poisoned) throw new Error('Recovery journal persistence failed; publication is forbidden until authenticated restart');
  };
  // The authenticated journal owns recovery publication evidence. Keep a
  // separate array only for the legacy non-journal evidence file.
  const durableEvidence = [];
  const evidencePath = checkpointOut && !recoveryProgress
    ? `${path.resolve(checkpointOut)}.publication.json`
    : null;
  const stagingRoot = checkpointOut
    ? `${path.resolve(checkpointOut)}.staging`
    : null;
  const requireStagingPath = (candidate) => {
    if (!stagingRoot) throw new Error("Migration staging requires --checkpoint-out");
    const resolved = path.resolve(candidate);
    if (resolved !== stagingRoot && !resolved.startsWith(`${stagingRoot}${path.sep}`)) {
      throw new Error("Migration staging reference escapes the checkpoint staging root");
    }
    return resolved;
  };
  const recordDurableEvidenceBatch = async (entries) => {
    if (recoveryProgress) {
      for (let offset = 0; offset < entries.length; offset += 16) {
        const chunk = entries.slice(offset, offset + 16);
        const result = await recoveryProgress.recordPublicationEvidenceBatch(chunk);
        if (result?.durable !== true) throw new Error('Journal did not prove publication durability');
      }
      return { durable: true };
    }
    if (freshJournal) throw new Error("Fresh journal authority must exist before publication");
    if (!evidencePath) throw new Error("Durable v3 publication evidence requires --checkpoint-out");
    const nextEvidence = [...durableEvidence, ...entries.map((entry) => ({ ...entry }))];
    atomicWriteJson(evidencePath, {
      kind: "uk_aq_observation_history_v3_publication_evidence", objects: nextEvidence,
    });
    durableEvidence.push(...entries.map((entry) => ({ ...entry })));
    return { durable: true };
  };
  return {
    getObject: ({ key }) => r2GetObject({ r2, key }),
    getObjectBounded: ({ key, max_bytes }) => r2GetMigrationObjectBounded({ r2, key, max_bytes }),
    headObject: ({ key }) => r2HeadObject({ r2, key }),
    listObjects: (request) => r2ListObjectsV2({ r2, ...request, require_valid_listing: true }),
    putChecksumObject: (intent) => { requireHealthyJournal(); return putAndVerifyR2ObjectWithSha256({ r2, intent }); },
    putJsonObject: (object) => { requireHealthyJournal(); return r2PutObject({
      r2,
      key: object.key,
      body: object.body,
      content_type: object.content_type,
    }); },
    putIfChanged: (object) => { requireHealthyJournal(); return r2PutObjectIfChanged({
      r2,
      key: object.key,
      body: object.body,
      content_type: object.content_type,
      writeR2: true,
      postPutVerify: verifyMigrationPostPut,
      verifyExisting: verifyMigrationPostPut,
    }); },
    recordDurableEvidence: (entry) => recordDurableEvidenceBatch([entry]),
    recordDurableEvidenceBatch,
    getDurablePublicationEvidence: () => (recoveryProgress?.publicationEvidence || durableEvidence).map((entry) => ({ ...entry })),
    getPublicationEvidenceCount: () => (recoveryProgress?.publicationEvidence || durableEvidence).length,
    writeCheckpoint: async (checkpoint, delta) => {
      if (recoveryProgress) return recoveryProgress.persistCheckpoint(checkpoint, delta);
      if (!freshJournal) return atomicWriteJson(checkpointOut, checkpoint);
      if (fs.existsSync(checkpointOut)) throw new Error('Fresh immutable checkpoint already exists');
      const authorityRef = persistShardedMigrationPlan(`${path.resolve(checkpointOut)}.authority`, checkpoint.authority);
      if (authorityRef.full_plan_sha256 !== checkpoint.authority_sha256) throw new Error('Persisted checkpoint plan identity differs');
      readShardedMigrationPlan(authorityRef);
      atomicWriteJson(checkpointOut, { ...checkpoint, authority: undefined,
        authority_format: authorityRef.format, authority_ref: authorityRef });
      recoveryProgress = buildObservationHistoryV3RecoveryProgressContext({ checkpointPath: checkpointOut, checkpoint, repositoryRoot, create: true });
    },
    stageUnit: async ({ unitId, intents }) => {
      if (!stagingRoot) throw new Error("Migration staging requires --checkpoint-out");
      const unitDirectory = requireStagingPath(path.join(stagingRoot, unitId));
      ensureDurableDirectory(unitDirectory);
      return intents.map((intent, index) => {
        const target = requireStagingPath(
          path.join(unitDirectory, `${String(index).padStart(5, "0")}.parquet`),
        );
        const body = Buffer.from(intent.body);
        if (
          body.byteLength !== intent.byte_size ||
          sha256Hex(body) !== intent.sha256
        ) {
          throw new Error(`Prepared migration body identity is invalid: ${intent.key}`);
        }
        const temporary = `${target}.tmp-${process.pid}`;
        try {
          const fd = fs.openSync(temporary, 'wx', 0o600);
          try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          fs.renameSync(temporary, target);
          const directory = fs.openSync(unitDirectory, 'r');
          try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
        } finally {
          if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
        }
        return {
          key: intent.key,
          byte_size: intent.byte_size,
          sha256: intent.sha256,
          staging_ref: target,
        };
      });
    },
    readStagedBody: async ({ staging_ref: stagingRef, key }) => {
      if (!stagingRef) throw new Error(`Prepared migration body is unavailable: ${key}`);
      const target = requireStagingPath(stagingRef);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        throw new Error(`Prepared migration body is unavailable: ${key}`);
      }
      return fs.readFileSync(target);
    },
    releaseStagedUnit: async ({ intents }) => {
      const directories = new Set();
      for (const intent of intents) {
        if (!intent.staging_ref) continue;
        const target = requireStagingPath(intent.staging_ref);
        directories.add(path.dirname(target));
        if (fs.existsSync(target)) fs.unlinkSync(target);
      }
      for (const directory of directories) {
        if (fs.existsSync(directory) && fs.readdirSync(directory).length === 0) {
          fs.rmdirSync(directory);
        }
      }
      if (stagingRoot && fs.existsSync(stagingRoot) && fs.readdirSync(stagingRoot).length === 0) {
        fs.rmdirSync(stagingRoot);
      }
    },
    getBackupObject,
    finalizeV3Publication: (options) =>
      finalizeMigrationV3Publication({ ...options, publicationConcurrency, runnerPermit,
        recoveredPublicationEvidence: recoveryProgress ? recoveryProgress.publicationEvidence : [] }),
    rebuildV2Indexes: () => runHistoryIndexBuild({
      argv: ["--history-version", "v2", "--domain", "observations", "--write-r2"],
      env,
    }),
    verifyV2IndexCompleteness: ({ restorePlan }) => {
      const expectedCanonicalRootIdentity = restorePlan.objects.find(
        (entry) => entry.stage === "root_manifest",
      );
      if (!expectedCanonicalRootIdentity) {
        throw new Error("Rollback restore plan lacks canonical root identity");
      }
      return verifyObservationHistoryV2IndexCompleteness({
        getR2Object: ({ key }) => r2GetObject({ r2: config.r2, key }),
        bucket: config.r2.bucket,
        observationsPrefix: config.observations_prefix_v2,
        v2IndexRoot: config.observations_timeseries_index_prefix_v2,
        v2LatestKey: buildR2HistoryV2ObservationsTimeseriesLatestKey(
          config.index_prefix_v2,
        ),
        expectedCanonicalRootIdentity,
      });
    },
    ...(runtimeAuthorityAdapters || {}),
  };
}

function buildSideBySideR2Adapters(options) {
  const {
    getBackupObject, rebuildV2Indexes, verifyV2IndexCompleteness,
    ...adapters
  } = buildR2Adapters({ ...options, freshJournal: true });
  return adapters;
}

export const SIDE_BY_SIDE_LOCK_OWNER = "observation_history_migration_v2_to_v3";

function lockAuditIdentity(context) {
  return { owner: context.owner, run_id: context.run_id,
    logical_identity: context.logical_identity, class_id: context.class_id,
    object_id: context.object_id, lock_session_nonce_sha256: sha256Hex(context.nonce) };
}

function meterSideBySideR2Adapters(adapters, counts) {
  const wrapped = { ...adapters };
  for (const [name, direction] of [
    ["getObject", "reads"], ["getObjectBounded", "reads"], ["headObject", "reads"],
    ["listObjects", "reads"], ["putChecksumObject", "writes"],
    ["putJsonObject", "writes"], ["putIfChanged", "writes"],
  ]) {
    if (typeof adapters[name] !== "function") continue;
    wrapped[name] = async (...args) => {
      const counter = counts[direction];
      counter.attempted += 1;
      try {
        const result = await adapters[name](...args);
        counter.completed += 1;
        if (direction === "reads" && result?.body) counter.body_bytes += Buffer.byteLength(result.body);
        if (direction === "writes" && args[0]?.body) counter.body_bytes += Buffer.byteLength(args[0].body);
        return result;
      } catch (error) {
        counter.failed += 1;
        throw error;
      }
    };
  }
  return wrapped;
}

// A LIVE GCP operator is distinct from the existing TEST entry point. Admission
// still requires an in-process GCE metadata permit (validated by concurrency
// limits), and the LIVE wrapper separately pins the GitHub repository, GCE
// project/zone, R2 account/bucket and the clean main-branch implementation.
const LIVE_GCP_ENTRYPOINT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "uk_aq_observation_history_migration_v3_live_gcp.mjs",
);

function isReviewedLiveGcpInvocation({ args, runnerPermit, entrypoint }) {
  return args.environment === "LIVE" &&
    args.transition === "v2-to-v3" &&
    new Set(["plan", "migrate", "verify", "locked-clean-build"]).has(args.mode) &&
    runnerPermit?.runner_kind === "gcp" &&
    runnerPermit?.runner_profile === GCP_CLEAN_POLICY.runner_profile &&
    path.resolve(entrypoint) === LIVE_GCP_ENTRYPOINT;
}

export function createSideBySideLockAssertion({ env, migrationRunId }) {
  const options = { env, expectedOwner: SIDE_BY_SIDE_LOCK_OWNER, expectedRunId: migrationRunId };
  const pinned = requireObservationsGlobalOperationLockContext(options);
  // Session health and process-group termination belong to the existing parent
  // coordinator/child supervisor. Never reinterpret an env flag as a new lock.
  return () => {
    const current = requireObservationsGlobalOperationLockContext(options);
    if (current.nonce !== pinned.nonce) throw new Error("Supervised migration lock session changed");
    return current;
  };
}

async function runSideBySideMigrationOperator({
  args, argv, reentryArgv = argv, env, now, runLockedCommand, adapterFactory,
  runnerPermit = null, entrypoint = fileURLToPath(import.meta.url), exceptionalRecoveryApproval = null,
}) {
  const missing = [
    ["--environment", args.environment], ["--expected-bucket", args.expectedBucket],
    ["--migration-run-id", args.migrationRunId], ["--target-writer-git-sha", args.targetWriterGitSha],
    ["--writer-limits-json", args.writerLimitsPath], ["--report-out", args.reportOut],
  ].filter(([, value]) => !String(value || "").trim());
  if (missing.length) throw new Error(`Missing side-by-side arguments: ${missing.map(([flag]) => flag).join(", ")}`);
  if (args.environment !== "TEST" &&
      !isReviewedLiveGcpInvocation({ args, runnerPermit, entrypoint })) {
    throw new Error("LIVE side-by-side execution requires the distinct metadata-admitted LIVE GCP operator");
  }
  if ([args.dropboxRoot, args.expectedInventoryRootSha256, args.expectedStateRootSha256,
    args.v2RuntimeRollbackRecord, args.operatorAuthorityFile].some(Boolean)) {
    throw new Error("Side-by-side migration does not accept historical Dropbox/runtime rollback authority arguments");
  }
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8' });
  const dirty = spawnSync('git', ['status', '--porcelain=v1', '--untracked-files=normal'], { cwd: repositoryRoot, encoding: 'utf8' });
  let approvedRecoveryCode = null;
  if (exceptionalRecoveryApproval) {
    approvedRecoveryCode = getExceptionalRecoveryCodeIdentity(repositoryRoot);
    const approvedContext = exceptionalRecoveryApproval.approval_context;
    const branch = spawnSync('git', ['branch', '--show-current'], { cwd: repositoryRoot, encoding: 'utf8' });
    if (approvedContext?.recovery_implementation?.repository_head !== approvedRecoveryCode.repository_head ||
        approvedContext.recovery_implementation_sha256 !== exceptionalRecoveryCodeSha256(approvedRecoveryCode) ||
        head.stdout.trim() !== approvedRecoveryCode.repository_head || branch.status !== 0 ||
        branch.stdout.trim() !== 'main' || args.targetWriterGitSha !== 'e84f52a6b0ddb6212fc6f321b875bb15244c4090') {
      throw new Error('Exceptional recovery current implementation or original writer identity differs from operator approval');
    }
  }
  if (head.status !== 0 || dirty.status !== 0 ||
      (!exceptionalRecoveryApproval && head.stdout.trim() !== args.targetWriterGitSha) || dirty.stdout.trim()) {
    throw new Error('Side-by-side execution requires clean reviewed code at the exact target writer Git SHA');
  }
  const config = resolveR2HistoryIndexConfig(env);
  if (!hasRequiredR2Config(config.r2)) throw new Error("Complete configured R2 credentials and bucket are required");
  const evidence = {
    ...environmentEvidence(args, env, config),
    configuredEnvironment: env.UK_AQ_ENV_NAME || env.ENVIRONMENT || "",
    indexVersion: env.UK_AQ_R2_HISTORY_VERSION,
  };
  validateObservationHistoryV3MigrationEnvironment({ ...evidence, apply: true });
  const writerLimits = assertAcceptedObservationHistoryWriterLimitsV3(
    readJsonFile(args.writerLimitsPath, "writer limits"), "side-by-side writer limits",
  );
  const checkpointPath = args.checkpointOut || args.checkpointIn;
  const checkpointArtifacts = checkpointPath ? ["", ".authority", ".staging", ".recovery", ".publication.json", ".exceptional-recovery-epochs"]
    .map((suffix) => `${path.resolve(checkpointPath)}${suffix}`) : [];
  const reportPath = path.resolve(args.reportOut);
  if (reportPath === path.resolve(args.writerLimitsPath) ||
      (exceptionalRecoveryApproval && reportPath === exceptionalRecoveryApproval.approval_file_path) || checkpointArtifacts.some((entry) =>
    reportPath === entry || reportPath.startsWith(`${entry}${path.sep}`))) {
    throw new Error("Report path must be separate from writer limits and checkpoint/recovery artifacts");
  }
  if (new Set(["migrate", "locked-clean-build"]).has(args.mode) && !args.checkpointIn && checkpointArtifacts.some((entry) => fs.existsSync(entry))) {
    throw new Error("Fresh migration cannot overwrite checkpoint artifacts; use --checkpoint-in to resume");
  }
  const completePlanPath = args.mode === "locked-clean-build" ? `${reportPath}.complete-plan` : null;
  const resultEvidencePath = completePlanPath ? `${reportPath}.result-evidence.json` : null;
  const approvalPath = args.postPlanApprovalFile ? path.resolve(args.postPlanApprovalFile) : null;
  if (completePlanPath && (fs.existsSync(completePlanPath) || fs.existsSync(resultEvidencePath) ||
      fs.existsSync(reportPath) || fs.existsSync(approvalPath) ||
      [reportPath, completePlanPath, resultEvidencePath, args.writerLimitsPath, ...checkpointArtifacts].some((entry) =>
        approvalPath === path.resolve(entry) || approvalPath.startsWith(`${path.resolve(entry)}${path.sep}`)) ||
      checkpointArtifacts.some((entry) => [completePlanPath, resultEvidencePath].some((artifact) =>
        artifact === entry || artifact.startsWith(`${entry}${path.sep}`))))) {
    throw new Error("Combined run requires unused, separate report, complete-plan, checkpoint and approval paths");
  }
  const lockOptions = { env, expectedOwner: SIDE_BY_SIDE_LOCK_OWNER, expectedRunId: args.migrationRunId };
  const context = observationsGlobalOperationLockContext(lockOptions);
  if (context.held && !context.valid) throw new Error("Invalid side-by-side supervised global lock context");
  if (!context.valid) {
    const diagnostics = [];
    try {
      const exitCode = await runLockedCommand({
        databaseUrl: env.SUPABASE_DB_URL || env.DATABASE_URL,
        owner: SIDE_BY_SIDE_LOCK_OWNER, runId: args.migrationRunId,
        command: process.execPath,
        commandArgs: [...process.execArgv, entrypoint, ...reentryArgv],
        env, diagnostics,
      });
      return { delegated: true, exitCode };
    } finally {
      for (const entry of diagnostics) process.stderr.write(`${JSON.stringify(entry)}\n`);
    }
  }
  const assertLockHeld = createSideBySideLockAssertion({ env, migrationRunId: args.migrationRunId });
  const startedAt = now();
  let plan = null;
  let checkpoint = null;
  let recoveryProgress = null;
  let lockedSourceRoot = null;
  let exceptionalRecoveryAuthorization = null;
  let exceptionalRecoveryEpoch = null;
  let planningAdmission = null;
  let initialSourceRoot = null;
  let postPlanApproval = null;
  let completePlanReference = null;
  let guardedAdapters;
  const phaseDurations = {};
  reportObservationHistoryV3Memory({ phase: "planning_start" });
  const r2AdapterCalls = { reads: { attempted: 0, completed: 0, failed: 0, body_bytes: 0 },
    writes: { attempted: 0, completed: 0, failed: 0, body_bytes: 0 } };
  // Construct only R2/local adapters. No Dropbox reader or deployment adapter.
  const baseAdapters = meterSideBySideR2Adapters(adapterFactory({
    config, checkpointOut: args.checkpointOut || args.checkpointIn, env,
    publicationConcurrency: args.publicationConcurrency, runnerPermit, repositoryRoot, assertLockHeld,
  }), r2AdapterCalls);
  if (runnerPermit && typeof baseAdapters.getObjectBounded !== 'function') {
    throw new Error('GCP source inventory requires a bounded R2 GET adapter');
  }
  const getObject = async (request) => {
    assertLockHeld();
    const result = await baseAdapters.getObject(request);
    assertLockHeld();
    return result;
  };
  const getObjectBounded = runnerPermit ? async (request) => {
    assertLockHeld();
    const result = await baseAdapters.getObjectBounded(request);
    assertLockHeld();
    return result;
  } : null;
  try {
    if (args.mode === "locked-clean-build") {
      const key = getObservationHistoryGeneration('v2').observations_root_key;
      const source = await getObject({ key });
      if (!source?.body) throw new Error('Locked canonical v2 source root is missing');
      const bytes = Buffer.from(source.body);
      initialSourceRoot = { key, byte_size: bytes.byteLength, sha256: sha256Hex(bytes) };
    }
    if (runnerPermit && !args.checkpointIn) planningAdmission = await inspectEmptyV3Target({ listObjects: baseAdapters.listObjects, assertLockHeld, phase: 'plan' });
    if (args.checkpointIn) {
      assertLockHeld();
      checkpoint = readMigrationCheckpoint(args.checkpointIn);
      if (exceptionalRecoveryApproval && (!args.checkpointOut ||
          path.resolve(args.checkpointOut) !== path.resolve(args.checkpointIn))) {
        throw new Error('Exceptional recovery must retain the original checkpoint as both checkpoint-in and checkpoint-out');
      }
      plan = buildObservationHistoryV3MigrationPlanFromCheckpoint({ checkpoint });
      assertSideBySideMigrationPlan(plan);
      if (!runnerPermit && plan.plan_identity.runner_policy?.runner_kind === 'gcp') throw new Error('GCP checkpoint recovery requires the metadata-admitted GCP entrypoint');
      // Check pinned source BEFORE recovery journal initialization or target work.
      lockedSourceRoot = await verifySideBySideSourceRoot({ plan, getObject });
    } else {
      plan = await buildObservationHistorySideBySideMigrationPlan({
        getR2Object: getObject, getR2ObjectBounded: getObjectBounded,
        assertLockHeld, repositoryRoot,
        environmentEvidence: evidence, migrationRunId: args.migrationRunId,
        targetWriterGitSha: args.targetWriterGitSha,
        publicationConcurrency: args.publicationConcurrency, inventoryConcurrency: args.inventoryConcurrency,
        runnerPermit, runnerPolicy: runnerPermit ? GCP_CLEAN_POLICY : null,
      });
    }
    if (plan.migration_run_id !== args.migrationRunId ||
        plan.target_writer_git_sha !== args.targetWriterGitSha ||
        plan.environment.environment !== evidence.environment || plan.environment.bucket !== evidence.bucket ||
        stableMigrationJson(plan.target.writer_limits) !== stableMigrationJson(writerLimits) ||
        (args.expectedPlanSha256 && args.expectedPlanSha256 !== plan.plan_sha256)) {
      throw new Error("Side-by-side pinned run, writer, limits, environment or plan hash differs");
    }
    if (initialSourceRoot && (plan.inventory.root_manifest.key !== initialSourceRoot.key ||
        plan.inventory.root_manifest.byte_size !== initialSourceRoot.byte_size ||
        plan.inventory.root_manifest.sha256 !== initialSourceRoot.sha256)) {
      throw new Error('Canonical v2 root changed between initial lock-held capture and completed plan');
    }
    if (runnerPermit && stableMigrationJson(plan.plan_identity.runner_policy) !== stableMigrationJson(GCP_CLEAN_POLICY)) throw new Error('GCP runner requires its own complete clean-build plan; local/historical checkpoint is incompatible');
    if (exceptionalRecoveryApproval) {
      const recordedRunner = plan.runner;
      if (!recordedRunner || recordedRunner.runner_kind !== 'gcp' || recordedRunner.runner_profile !== 'gcp-c4a-32' ||
          recordedRunner.inventory_concurrency !== 48 || recordedRunner.partition_concurrency !== 16 ||
          recordedRunner.publication_concurrency !== 80 || args.inventoryConcurrency !== recordedRunner.inventory_concurrency ||
          args.partitionConcurrency !== recordedRunner.partition_concurrency ||
          args.publicationConcurrency !== recordedRunner.publication_concurrency) {
        throw new Error('Exceptional recovery concurrency must exactly match the immutable checkpoint runner settings (inventory 48, partition 16, publication 80)');
      }
      if (!lockedSourceRoot) throw new Error('Exceptional recovery lacks lock-held source-root verification');
      exceptionalRecoveryAuthorization = validateExceptionalRecoveryAdmission({
        checkpointPath: args.checkpointIn, repositoryRoot, approval: exceptionalRecoveryApproval,
        sourceRoot: lockedSourceRoot, runner: runnerPermit,
      });
    }
    if (!checkpoint) plan = Object.freeze({ ...plan,
      runner: { ...(runnerPermit || { runner_kind: 'local', runner_profile: 'local-conservative' }),
        partition_concurrency: args.partitionConcurrency, publication_concurrency: args.publicationConcurrency,
        inventory_concurrency: args.inventoryConcurrency,
        legacy_hash_concurrency: runnerPermit ? 4 : 1,
        legacy_hash_limits: LEGACY_HASH_DERIVATION_LIMITS,
        source_in_flight_bytes: migrationConcurrencyLimits(runnerPermit).sourceInFlightBytes,
        publication_in_flight_bytes: migrationConcurrencyLimits(runnerPermit).publicationInFlightBytes },
      planning_clean_target_admission: planningAdmission });
    reportObservationHistoryV3Memory({ phase: "planning_complete", checkpoint,
      publicationEvidenceCount: recoveryProgress?.publicationEvidence.length || 0 });
    process.stderr.write(`V3 migration: runner=${runnerPermit?.runner_profile || 'local-conservative'} inventory_concurrency=${args.inventoryConcurrency} legacy_hash_concurrency=${runnerPermit ? 4 : 1} partition_concurrency=${args.partitionConcurrency} publication_concurrency=${args.publicationConcurrency}\n`);
    if (checkpoint) {
      const hasJournal = fs.existsSync(recoveryProgressPaths(args.checkpointIn).manifest);
      if (!hasJournal && checkpoint.progress_format === "authenticated-journal-v1") throw new Error("Authenticated fresh-run journal is missing");
      if (hasJournal || args.mode === "migrate") {
        recoveryProgress = buildObservationHistoryV3RecoveryProgressContext({
          checkpointPath: args.checkpointIn, checkpoint, repositoryRoot,
          create: args.mode === "migrate", repairHead: args.mode === "migrate", requireCurrentImplementation: true,
          exceptionalRecoveryAuthorization,
          onAuthenticatedReplay: exceptionalRecoveryAuthorization ? (frontier) => {
            const approvedFrontier = getExceptionalRecoveryJournalFrontier(exceptionalRecoveryAuthorization.auth.journal);
            if (frontier.sequence !== approvedFrontier.sequence || frontier.entry_sha256 !== approvedFrontier.entry_sha256) {
              throw new Error('Exceptional recovery journal frontier changed before epoch admission');
            }
            assertLockHeld();
            exceptionalRecoveryEpoch = appendExceptionalRecoveryEpoch({
              admission: exceptionalRecoveryAuthorization, assertLockHeld,
            });
          } : null,
        });
        checkpoint = recoveryProgress.checkpoint;
        plan = buildObservationHistoryV3MigrationPlanFromCheckpoint({ checkpoint });
        assertSideBySideMigrationPlan(plan);
      }
    }
    guardedAdapters = fenceTrackedMigrationAdapters(recoveryProgress ? meterSideBySideR2Adapters(adapterFactory({
        config, checkpointOut: args.checkpointOut || args.checkpointIn, env,
        recoveryProgress, publicationConcurrency: args.publicationConcurrency, runnerPermit, repositoryRoot, assertLockHeld,
      }), r2AdapterCalls) : baseAdapters, { args, env, r2: config.r2, context });
    const adapters = guardSideBySideMigrationAdapters(plan, {
      ...guardedAdapters,
      assertLockHeld,
    });
    await verifySideBySideSourceRoot({ plan, getObject: adapters.getObject });
    let result;
    let reportPlan = plan;
    if (args.mode === "plan") {
      result = { ...compactSideBySidePlanSummary(plan), ok: true, status: "planned", dry_run: true, mutation_calls: 0 };
    } else if (args.mode === "locked-clean-build") {
      phaseDurations.planning_ms = Date.now() - Date.parse(startedAt);
      assertLockHeld();
      completePlanReference = persistShardedMigrationPlan(completePlanPath, plan);
      readShardedMigrationPlan(completePlanReference);
      reportObservationHistoryV3Memory({ phase: "plan_persisted" });
      if (plan.mutation_allowed !== true || !Array.isArray(plan.blockers) || plan.blockers.length) {
        throw new Error("Combined plan has blockers or lacks mutation authority");
      }
      const planPublishedAt = fs.statSync(completePlanReference.master_path).mtimeMs;
      const approvalWaitStarted = Date.now();
      const approvalDeadline = approvalWaitStarted + POST_PLAN_APPROVAL_WAIT_MS;
      atomicWriteJson(args.reportOut, { result: { ...compactSideBySidePlanSummary(plan), ok: true,
        status: "awaiting_post_plan_approval", dry_run: true, mutation_calls: 0 },
        audit: { runner: plan.runner, planning_clean_target_admission: plan.planning_clean_target_admission,
          global_lock: lockAuditIdentity(assertLockHeld()),
          complete_plan_path: completePlanReference.master_path, complete_plan_sha256: completePlanReference.full_plan_sha256,
          approval_path: approvalPath, approval_expires_at_utc: new Date(approvalDeadline).toISOString() } });
      postPlanApproval = await waitForPostPlanApproval({ plan, approvalPath, planPublishedAt, deadline: approvalDeadline, assertLockHeld });
      phaseDurations.approval_wait_ms = Date.now() - approvalWaitStarted;
      const approvalStat = fs.lstatSync(approvalPath);
      if (!approvalStat.isFile() || approvalStat.isSymbolicLink() ||
          sha256Hex(fs.readFileSync(approvalPath)) !== postPlanApproval.approval_file_sha256 ||
          args.apply !== true || args.writersFrozen !== true) {
        throw new Error("Post-plan approval or frozen-writer/apply intent changed before mutation");
      }
      if (readShardedMigrationPlan(completePlanReference).full_plan_sha256 !== sha256StableMigrationJson(plan)) {
        throw new Error('Persisted complete plan changed before approved migration');
      }
      reportObservationHistoryV3Memory({ phase: "approved_plan_authenticated" });
      await verifySideBySideSourceRoot({ plan, getObject: adapters.getObject });
      assertLockHeld();
      const migrationStarted = Date.now();
      result = await executeObservationHistoryV3MigrationPlan({
        plan: Object.freeze({ ...plan, post_plan_approval: postPlanApproval }),
        apply: args.apply, writersFrozen: args.writersFrozen, environmentEvidence: evidence,
        checkpoint, publicationConcurrency: args.publicationConcurrency,
        partitionConcurrency: args.partitionConcurrency, runnerPermit,
        onReconstructedPlan: (value) => { reportPlan = value; }, adapters,
      });
      phaseDurations.migration_and_independent_verification_ms = Date.now() - migrationStarted;
      checkpoint = result.checkpoint;
    } else if (args.mode === "migrate") {
      result = await executeObservationHistoryV3MigrationPlan({
        plan, apply: true, writersFrozen: args.writersFrozen,
        environmentEvidence: evidence, checkpoint,
        recoveryAuthority: recoveryProgress?.authenticatedRecoveryAuthority || null,
        publicationConcurrency: args.publicationConcurrency, partitionConcurrency: args.partitionConcurrency, runnerPermit,
        onReconstructedPlan: (value) => { reportPlan = value; }, adapters,
      });
      checkpoint = result.checkpoint;
    } else {
      reportPlan = buildObservationHistoryV3RerunVerificationPlan({
        checkpoint, allowLegacyRecoveryOrdering: false,
        recoveryAuthority: recoveryProgress?.authenticatedRecoveryAuthority || null,
      });
      assertSideBySideMigrationPlan(reportPlan);
      result = await verifyObservationHistoryV3CurrentDependencies({
        plan: reportPlan, checkpoint, getObject: adapters.getObject, headObject: adapters.headObject,
        publicationResult: { ok: true, checkpoint_evidence: true },
        publicationConcurrency: args.publicationConcurrency, partitionConcurrency: args.partitionConcurrency, runnerPermit,
      });
    }
    if (completePlanReference) {
      if (sha256StableMigrationJson(plan) !== completePlanReference.full_plan_sha256 ||
          readShardedMigrationPlan(completePlanReference).full_plan_sha256 !== completePlanReference.full_plan_sha256) {
        throw new Error('Approved complete plan authority changed during migration');
      }
      const durableCheckpoint = readMigrationCheckpoint(args.checkpointOut);
      const { post_plan_approval: checkpointApproval, ...checkpointPlan } = durableCheckpoint.authority;
      if (sha256StableMigrationJson(checkpointPlan) !== completePlanReference.full_plan_sha256 ||
          stableMigrationJson(checkpointApproval) !== stableMigrationJson(postPlanApproval) ||
          durableCheckpoint.plan_sha256 !== plan.plan_sha256) {
        throw new Error('Immutable checkpoint authority differs from the approved complete plan');
      }
    }
    const finalRootStarted = Date.now();
    const sourceRoot = await verifySideBySideSourceRoot({ plan, getObject: adapters.getObject });
    if (completePlanPath) phaseDurations.final_source_root_ms = Date.now() - finalRootStarted;
    assertLockHeld();
    const output = buildObservationHistoryV3ReportOutput({
      result, mode: args.mode, checkpoint,
      audit: buildObservationHistoryV3MigrationAuditReport({
        plan: reportPlan, mode: args.mode, startedAt, completedAt: now(),
        execution: new Set(["migrate", "locked-clean-build"]).has(args.mode) ? result : args.mode === "verify"
          ? { verification: result, v3_publication: { ok: true } } : null,
      }),
    });
    output.audit.runner = { ...(runnerPermit || { runner_kind: 'local', runner_profile: 'local-conservative' }),
      inventory_concurrency: args.inventoryConcurrency, partition_concurrency: args.partitionConcurrency,
      publication_concurrency: args.publicationConcurrency,
      legacy_hash_concurrency: runnerPermit ? 4 : 1,
      legacy_hash_limits: LEGACY_HASH_DERIVATION_LIMITS,
      source_in_flight_bytes: migrationConcurrencyLimits(runnerPermit).sourceInFlightBytes,
      publication_in_flight_bytes: migrationConcurrencyLimits(runnerPermit).publicationInFlightBytes };
    output.audit.global_lock = lockAuditIdentity(assertLockHeld());
  if (exceptionalRecoveryApproval) {
    output.audit.exceptional_recovery_approval = {
      kind: exceptionalRecoveryApproval.kind,
      approval_file_sha256: exceptionalRecoveryApproval.approval_file_sha256,
      approval_phrase_sha256: exceptionalRecoveryApproval.approval_phrase_sha256,
      original_journal_anchor: exceptionalRecoveryApproval.approval_context.original_journal_anchor,
      approved_journal_frontier: exceptionalRecoveryApproval.approval_context.journal_frontier,
      recovery_implementation_sha256: exceptionalRecoveryApproval.approval_context.recovery_implementation_sha256,
      recovery_epoch_sequence: exceptionalRecoveryEpoch?.sequence || exceptionalRecoveryApproval.approval_context.next_epoch_sequence,
      recovery_epoch_sha256: exceptionalRecoveryEpoch?.payload_sha256 || null,
      recovery_epoch_append_confirmed: Boolean(exceptionalRecoveryEpoch),
    };
  }
    output.audit.clean_target_admission = checkpoint?.clean_target_admission || planningAdmission;
    output.audit.initial_runner = plan.runner;
    output.audit.planning_clean_target_admission = plan.planning_clean_target_admission;
    if (completePlanPath) {
      output.audit.complete_plan_path = completePlanReference.master_path;
      output.audit.complete_plan_master_sha256 = completePlanReference.master_sha256;
      output.audit.complete_plan_sha256 = sha256StableMigrationJson(plan);
      output.audit.reviewed_writer_git_sha = plan.target_writer_git_sha;
      output.audit.post_plan_approval = postPlanApproval;
      output.audit.phase_durations_ms = { ...phaseDurations, ...(result.phase_durations_ms || {}) };
      const activeMs = phaseDurations.planning_ms + phaseDurations.migration_and_independent_verification_ms;
      output.audit.r2_adapter_calls = structuredClone(r2AdapterCalls);
      output.audit.throughput = { active_processing_ms: activeMs,
        completed_r2_reads_per_second: activeMs > 0 ? r2AdapterCalls.reads.completed * 1000 / activeMs : null,
        completed_r2_writes_per_second: activeMs > 0 ? r2AdapterCalls.writes.completed * 1000 / activeMs : null,
        source_rows_per_second: activeMs > 0 ? plan.estimated.source_rows * 1000 / activeMs : null };
      const head = readRecoveryEnvelope(recoveryProgressPaths(args.checkpointOut).head,
        "uk_aq_observation_history_v3_recovery_head");
      output.audit.authenticated_recovery_head_sha256 = head.payload_sha256;
    }
    output.result.plan_sha256 = plan.plan_sha256;
    output.result.generation_topology = SIDE_BY_SIDE_TOPOLOGY;
    output.result.source_root = sourceRoot;
    output.result.runtime_switch_performed = false;
    if (result.ok && args.mode !== "plan") output.result.status = "side_by_side_build_verified";
    output.audit.generation_topology = SIDE_BY_SIDE_TOPOLOGY;
    output.audit.source_root_unchanged = sourceRoot;
    if (initialSourceRoot) output.audit.initial_source_root = initialSourceRoot;
    output.audit.rollback_ready = false;
    output.audit.rollback_model = "intact_v2_selection_requires_separate_controlled_acceptance";
    if (resultEvidencePath) {
      assertLockHeld();
      const finalEvidence = recoveryEnvelope("uk_aq_observation_history_v3_locked_build_result", output);
      atomicWriteJson(resultEvidencePath, finalEvidence);
      readRecoveryEnvelope(resultEvidencePath, finalEvidence.kind);
      output.result_evidence_path = resultEvidencePath;
      output.result_evidence_sha256 = finalEvidence.payload_sha256;
    }
    atomicWriteJson(args.reportOut, output);
    assertLockHeld();
    return output;
  } catch (error) {
    atomicWriteJson(args.reportOut, {
      result: { ok: false, status: "failed", generation_topology: SIDE_BY_SIDE_TOPOLOGY,
        plan_sha256: plan?.plan_sha256 || null, blockers: plan?.blockers || [],
        error: error.message, failure_evidence: migrationFailureEvidence(error), runtime_switch_performed: false },
      audit: { runner: runnerPermit, post_plan_approval: postPlanApproval,
        ...(exceptionalRecoveryApproval ? { exceptional_recovery_approval: {
          kind: exceptionalRecoveryApproval.kind,
          approval_file_sha256: exceptionalRecoveryApproval.approval_file_sha256,
          approval_phrase_sha256: exceptionalRecoveryApproval.approval_phrase_sha256,
          original_journal_anchor: exceptionalRecoveryApproval.approval_context.original_journal_anchor,
          approved_journal_frontier: exceptionalRecoveryApproval.approval_context.journal_frontier,
          recovery_implementation_sha256: exceptionalRecoveryApproval.approval_context.recovery_implementation_sha256,
          recovery_epoch_sequence: exceptionalRecoveryEpoch?.sequence || exceptionalRecoveryApproval.approval_context.next_epoch_sequence,
          recovery_epoch_sha256: exceptionalRecoveryEpoch?.payload_sha256 || null,
          recovery_epoch_append_confirmed: Boolean(exceptionalRecoveryEpoch),
        } } : {}),
        complete_plan_path: completePlanPath ? path.join(completePlanPath, 'master.json') : null, phase_durations_ms: phaseDurations,
        r2_adapter_calls: r2AdapterCalls,
        clean_target_admission: error.clean_target_admission || checkpoint?.clean_target_admission || null },
    });
    throw error;
  } finally {
    guardedAdapters?.closePublicationFence?.();
  }
}

export async function runObservationHistoryMigrationV3({
  argv = process.argv.slice(2),
  env = process.env,
  now = () => new Date().toISOString(),
  runLockedCommand = runCommandWithObservationsGlobalOperationLock,
  sideBySideAdapterFactory = buildSideBySideR2Adapters,
  runnerPermit = null, entrypoint = fileURLToPath(import.meta.url),
  reentryArgv = argv,
  exceptionalRecoveryApproval = null,
} = {}) {
  const parsedArgs = parseObservationHistoryMigrationArgs(argv, runnerPermit);
  const executionContext = createObservationHistoryMigrationExecutionContext(parsedArgs, exceptionalRecoveryApproval);
  const args = executionContext.args;
  const recoveryApproval = executionContext.exceptionalRecoveryApproval;
  if (recoveryApproval) {
    const approvalContext = recoveryApproval.approval_context;
    if (runnerPermit?.runner_kind !== "gcp" || args.mode !== "migrate" || args.environment !== "LIVE" ||
        args.transition !== "v2-to-v3" || args.migrationRunId !== "live-v3-20261015T114250Z-e84f52a" ||
        args.expectedPlanSha256 !== "1e960674e53cd2ddb3c5d08a3318fcce1abc72ebe7a2dc92e11e9ce9a4d79600" ||
        args.targetWriterGitSha !== "e84f52a6b0ddb6212fc6f321b875bb15244c4090" ||
        recoveryApproval.kind !== "uk_aq_observation_history_v3_exceptional_resume_approval_v1" ||
        !/^[0-9a-f]{64}$/.test(String(recoveryApproval.approval_file_sha256 || "")) ||
        approvalContext?.migration_run_id !== args.migrationRunId ||
        approvalContext?.plan_sha256 !== args.expectedPlanSha256 ||
        approvalContext?.immutable_authority_sha256 !== "80ac1e8b1c975d66036a170cd78bce2680c256b36131f3505530789b6c3599b6" ||
        !/^[0-9a-f]{64}$/.test(String(approvalContext?.recovery_implementation_sha256 || "")) ||
        !Object.isFrozen(approvalContext)) {
      throw new Error("Exceptional recovery approval object is invalid for this invocation");
    }
  }
  if (args.help) return { help: true, text: usage() };
  if (runnerPermit && ((args.environment !== "TEST" &&
      !isReviewedLiveGcpInvocation({ args, runnerPermit, entrypoint })) ||
      args.transition !== "v2-to-v3" || !["plan", "migrate", "verify", "locked-clean-build"].includes(args.mode))) {
    throw new Error("GCP clean-build runner requires TEST or the reviewed LIVE GCP entry point, v2-to-v3 plan/migrate/verify/locked-clean-build");
  }
  if (args.transition === "v2-to-v3" && ["plan", "migrate", "verify", "locked-clean-build"].includes(args.mode)) {
    return runSideBySideMigrationOperator({
      args, argv, reentryArgv, env, now, runLockedCommand,
      adapterFactory: sideBySideAdapterFactory, runnerPermit, entrypoint,
      exceptionalRecoveryApproval: recoveryApproval,
    });
  }
  if (args.checkpointIn && ["rollback", "rollback-plan"].includes(args.mode) &&
      readMigrationCheckpoint(args.checkpointIn)?.authority?.generation_topology === SIDE_BY_SIDE_TOPOLOGY) {
    throw new Error("Side-by-side rollback selects intact v2; Dropbox restore and historical runtime deployment are not permitted for this checkpoint");
  }
  if (args.mode === "migrate" && !args.checkpointIn && (!args.operatorAuthorityFile || !args.v2RuntimeRollbackRecord)) throw new Error("Fresh migration requires --operator-authority-file and --v2-runtime-rollback-record");
  if (args.mode === "migrate" && args.checkpointIn && !args.operatorAuthorityFile) throw new Error("Resume requires --operator-authority-file to distinguish immutable runtime pin from historical compatibility");
  if (args.mode !== "runtime-recoverability" && args.v2RuntimeRollbackRecord && !args.operatorAuthorityFile && readJsonFile(args.v2RuntimeRollbackRecord, "runtime evidence").schema_version === 2) throw new Error("Durable runtime evidence requires --operator-authority-file");
  if (args.mode === "runtime-recoverability") {
    // Diagnostic only. This does not replace formal rollback preflight or grant
    // mutation authority; no lock, R2/Dropbox transport or deployment is entered.
    const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    if (!args.reportOut) throw new Error("runtime-recoverability requires --report-out");
    const rollbackEvidence = readJsonFile(args.v2RuntimeRollbackRecord, "v2 runtime rollback record");
    const validated = validateIndexV3OperatorEvidence({ evidence: rollbackEvidence, repositoryRoot, runtimeEvidencePath: path.resolve(args.v2RuntimeRollbackRecord) });
    if (validated.kind !== "uk_aq_index_v3_v2_runtime_rollback_record" ||
        validated.environment.toUpperCase() !== String(args.environment || "").toUpperCase() ||
        validated.environment.toUpperCase() !== String(env.UK_AQ_ENV_NAME || "").toUpperCase()) {
      throw new Error("Runtime recovery diagnostic environment or evidence kind mismatch");
    }
    const identity = await runOperatorCommand("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], {
      cwd: repositoryRoot, env, label: "Runtime recovery: verifying repository", emit: false,
    });
    if (identity.stdout.trim() !== validated.repository) throw new Error("Runtime recovery diagnostic repository mismatch");
    let result;
    try {
      result = await v2RuntimeAuthorityAdapters({ rollbackEvidence, repositoryRoot, runtimeEvidencePath: path.resolve(args.v2RuntimeRollbackRecord), env }).checkV2RuntimeRecoverability();
    } catch (error) {
      if (!error.runtimeRecoverability) throw error;
      result = { ...error.runtimeRecoverability, status: "unrecoverable", error: error.message };
    }
    const output = { result: { ...result, status: result.ok ? "runtime_recoverable" : "unrecoverable", diagnostic_only: true, mutation_calls: 0 } };
    atomicWriteJson(args.reportOut, output);
    return output;
  }
  if (args.operatorAuthorityFile) {
    const authority = readJsonFile(args.operatorAuthorityFile, "operator authority");
    const bytes = args.v2RuntimeRollbackRecord ? fs.readFileSync(args.v2RuntimeRollbackRecord) : null;
    const compatibility = assertRuntimeRecordPin(authority, bytes, {allowLegacy: args.mode !== "migrate" || Boolean(args.checkpointIn)});
    const identities = {environment:args.environment, transition:args.transition, migration_run_id:args.migrationRunId, target_writer_git_sha:args.targetWriterGitSha, plan_sha256:args.expectedPlanSha256, inventory_root_sha256:args.expectedInventoryRootSha256, state_root_sha256:args.expectedStateRootSha256};
    for (const [key,value] of Object.entries(identities)) if (authority[key] !== value) throw new Error(`Runtime operator authority ${key} differs from historical migration identity`);
    if (!compatibility.legacy) {
      const record = JSON.parse(bytes);
      validateIndexV3OperatorEvidence({evidence:record,runtimeEvidencePath:path.resolve(args.v2RuntimeRollbackRecord),repositoryRoot:path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")});
      if (args.mode === "migrate" && args.transition === "v2-to-v3") await verifyCurrentRuntimeEvidence(record, args.environment, env, authority, path.resolve(args.v2RuntimeRollbackRecord));
    }
  }
  if (args.mode === "migrate" && args.checkpointIn) {
    process.on("SIGHUP", () => {
      process.stderr.write(
        "Recovery migration ignored SIGHUP; SIGINT/SIGTERM remain available for controlled stop.\n",
      );
    });
  }
  requireCommonArgs(args);
  const config = resolveR2HistoryIndexConfig(env);
  if (!hasRequiredR2Config(config.r2)) {
    throw new Error("Complete configured R2 endpoint, bucket, region and credentials are required");
  }
  const evidence = environmentEvidence(args, env, config);
  const writerLimits = assertAcceptedObservationHistoryWriterLimitsV3(
    readJsonFile(args.writerLimitsPath, "writer limits"),
    "migration --writer-limits-json",
  );
  if (new Set(["migrate", "rollback"]).has(args.mode)) {
    const lockOwner = args.mode === "rollback"
      ? `observation_history_rollback_${args.transition.replaceAll("-", "_")}`
      : `observation_history_migration_${args.transition.replaceAll("-", "_")}`;
    const lockContext = observationsGlobalOperationLockContext({
      env,
      expectedOwner: lockOwner,
      expectedRunId: args.migrationRunId,
    });
    if (lockContext.held && !lockContext.valid) {
      throw new Error(
        `${args.mode} --apply received an invalid observations global operation lock context`,
      );
    }
    if (!lockContext.valid) {
      const diagnostics = [];
      let exitCode;
      try {
        exitCode = await runLockedCommand({
          databaseUrl: env.SUPABASE_DB_URL || env.DATABASE_URL,
          owner: lockOwner,
          runId: args.migrationRunId,
          command: process.execPath,
          commandArgs: [
            ...(args.checkpointIn ? process.execArgv : []),
            fileURLToPath(import.meta.url),
            ...argv,
          ],
          env,
          diagnostics,
        });
      } finally {
        for (const diagnostic of diagnostics) {
          process.stderr.write(`${JSON.stringify(diagnostic)}\n`);
        }
      }
      return { delegated: true, exitCode };
    }
  }
  const getBackupObject = buildDropboxBackupReader(args.dropboxRoot);
  const getR2Object = ({ key }) => r2GetObject({ r2: config.r2, key });
  const startedAt = now();
  const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
  const repositoryRoot = path.resolve(scriptDirectory, "../..");
  let v2RuntimeRollbackEvidence = null;
  if (args.mode === "rollback" && publicationTrackingEnabled(env)) {
    throw new Error("Deactivate and invalidate tracked v3 authority under the observations lock before legacy rollback");
  }
  if (args.mode === "rollback") {
    v2RuntimeRollbackEvidence = readJsonFile(
      args.v2RuntimeRollbackRecord,
      "v2 runtime rollback record",
    );
    const validation = validateIndexV3OperatorEvidence({
      evidence: v2RuntimeRollbackEvidence,
      repositoryRoot,
      runtimeEvidencePath: path.resolve(args.v2RuntimeRollbackRecord),
    });
    if (
      validation.environment.toUpperCase() !== args.environment.toUpperCase() ||
      validation.kind !== "uk_aq_index_v3_v2_runtime_rollback_record"
    ) {
      throw new Error("v2 runtime rollback record does not match the requested environment");
    }
    const currentBranch = spawnSync("git", ["branch", "--show-current"], {
      cwd: repositoryRoot,
      encoding: "utf8",
    });
    const currentRepository = spawnSync("gh", [
      "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner",
    ], { cwd: repositoryRoot, encoding: "utf8" });
    if (
      currentBranch.status !== 0 ||
      String(currentBranch.stdout || "").trim() !== v2RuntimeRollbackEvidence.payload.branch ||
      currentRepository.status !== 0 ||
      String(currentRepository.stdout || "").trim() !== v2RuntimeRollbackEvidence.payload.repository
    ) {
      throw new Error("v2 runtime rollback record does not match the current repository/branch");
    }
  }
  let checkpoint = args.checkpointIn
    ? readMigrationCheckpoint(args.checkpointIn)
    : null;
  let recoveryProgress = null;
  if (checkpoint && args.mode === "migrate") {
    recoveryProgress = buildObservationHistoryV3RecoveryProgressContext({
      checkpointPath: args.checkpointIn,
      checkpoint,
      repositoryRoot,
      // The original manifest remains historical authority. Enforce the narrow
      // committed-executor drift gate separately, before any migration R2 work.
      requireCurrentImplementation: false,
      diagnostics: true,
    });
    if (recoveryApproval) {
      verifyOriginalRecoveryImplementation({
        manifest: recoveryProgress.manifest,
        repositoryRoot,
      });
    } else {
      const recoveryExecutorCheck = spawnSync("bash", [
        "scripts/index_v3_migration/index_v3_migration.sh",
        "--resume-implementation-authority",
        path.resolve(args.checkpointIn),
        args.targetWriterGitSha,
      ], { cwd: repositoryRoot, encoding: "utf8" });
      if (recoveryExecutorCheck.status !== 0) {
        throw new Error(`Resume recovery executor is not authorized: ${
          recoveryExecutorCheck.stderr || recoveryExecutorCheck.error?.message || "local authority check failed"
        }`);
      }
    }
    checkpoint = recoveryProgress.checkpoint;
  } else if (checkpoint && new Set(["rollback-plan", "rollback"]).has(args.mode)) {
    // Rollback never falls back to an unauthenticated checkpoint or requires
    // the current recovery executor to impersonate the historical writer.
    // Load this rollback-only helper lazily so resume/verify retain their
    // existing dependency trust models.
    const { authenticateRollbackExecutor } = await import(
      "../index_v3_migration/rollback_executor_authority.mjs"
    );
    recoveryProgress = await authenticateRollbackExecutor({
      repositoryRoot,
      checkpointPath: args.checkpointIn,
      migrationRunId: args.migrationRunId,
      planSha256: args.expectedPlanSha256,
      targetWriterGitSha: args.targetWriterGitSha,
      transition: args.transition,
      inventoryRootSha256: args.expectedInventoryRootSha256,
      stateRootSha256: args.expectedStateRootSha256,
    });
    checkpoint = recoveryProgress.checkpoint;
  } else if (
    checkpoint &&
    fs.existsSync(recoveryProgressPaths(args.checkpointIn).manifest)
  ) {
    recoveryProgress = buildObservationHistoryV3RecoveryProgressContext({
      checkpointPath: args.checkpointIn,
      checkpoint,
      repositoryRoot,
      requireCurrentImplementation: args.mode !== "verify",
      readOnly: args.mode === "verify",
    });
    checkpoint = recoveryProgress.checkpoint;
  }
  const plan = checkpoint
    ? await withOperatorPhase("Migration: reconstructing checkpoint plan", () => buildObservationHistoryV3MigrationPlanFromCheckpoint({ checkpoint }))
    : await withOperatorPhase("Migration: constructing plan", () => buildObservationHistoryV3MigrationPlan({
        getR2Object,
        getBackupObject,
        repositoryRoot,
        environmentEvidence: evidence,
        migrationRunId: args.migrationRunId,
        writerLimits,
        targetWriterGitSha: args.targetWriterGitSha,
        expectedInventoryRootSha256: args.expectedInventoryRootSha256,
        expectedStateRootSha256: args.expectedStateRootSha256,
      }));
  if (
    args.expectedPlanSha256 &&
    plan.plan_sha256 !== String(args.expectedPlanSha256).trim().toLowerCase()
  ) {
    throw new Error("Migration plan identity does not match --expected-plan-sha256");
  }
  if (
    checkpoint &&
    (
      plan.migration_run_id !== args.migrationRunId ||
      plan.transition.kind !== args.transition ||
      plan.target_writer_git_sha !== args.targetWriterGitSha ||
      stableMigrationJson(plan.target.writer_limits) !== stableMigrationJson(writerLimits) ||
      plan.backup_gate?.inventory_root?.sha256 !==
        String(args.expectedInventoryRootSha256).toLowerCase() ||
      plan.backup_gate?.state_root?.sha256 !==
        String(args.expectedStateRootSha256).toLowerCase()
    )
  ) {
    throw new Error(
      "Checkpoint identity does not match the requested run, writer, limits or backup generation",
    );
  }
  const adapters = fenceTrackedMigrationAdapters(buildR2Adapters({
    config,
    checkpointOut: args.checkpointOut || args.checkpointIn,
    env,
    getBackupObject,
    recoveryProgress,
    publicationConcurrency: args.publicationConcurrency,
    runtimeAuthorityAdapters: v2RuntimeRollbackEvidence
      ? v2RuntimeAuthorityAdapters({
          rollbackEvidence: v2RuntimeRollbackEvidence,
          repositoryRoot,
          runtimeEvidencePath: path.resolve(args.v2RuntimeRollbackRecord),
          env,
        })
      : null,
  }), { args, env, r2: config.r2, context: observationsGlobalOperationLockContext({ env }) });
  let result;
  let rollback = null;
  let reportPlan = plan;
  try {
    if (args.mode === "plan") {
      result = summaryForPlan(plan);
    } else if (args.mode === "migrate") {
      process.stderr.write(`V3 migration: concurrency=${args.publicationConcurrency} for resumed Parquet/canonical verification and v3 publication\n`);
      result = await withOperatorPhase("Migration: publishing and verifying v3", () => executeObservationHistoryV3MigrationPlan({
        plan,
        apply: true,
        writersFrozen: args.writersFrozen,
        environmentEvidence: evidence,
        checkpoint,
        recoveryAuthority: recoveryProgress?.authenticatedRecoveryAuthority || null,
        publicationConcurrency: args.publicationConcurrency,
        onReconstructedPlan: (completedPlan) => { reportPlan = completedPlan; },
        adapters,
      }));
    } else if (args.mode === "verify") {
      const currentEnvironment = validateObservationHistoryV3MigrationEnvironment({
        ...evidence,
        operation: "verification",
      });
      if (
        currentEnvironment.ok !== true ||
        currentEnvironment.environment !== plan.environment.environment ||
        currentEnvironment.bucket !== plan.environment.bucket ||
        currentEnvironment.history_version !== plan.environment.history_version ||
        currentEnvironment.integrity_version !== plan.environment.integrity_version
      ) {
        throw new Error(
          `Current verification environment differs from pinned migration authority: ${currentEnvironment.blockers.join(",")}`,
        );
      }
      reportPlan = buildObservationHistoryV3RerunVerificationPlan({
        checkpoint,
        allowLegacyRecoveryOrdering: args.environment === "TEST",
        recoveryAuthority: recoveryProgress?.authenticatedRecoveryAuthority || null,
        progressEnabled: true,
      });
      result = await withOperatorPhase("Migration: final independent verification", () => verifyObservationHistoryV3CurrentDependencies({
        plan: reportPlan,
        checkpoint,
        getObject: adapters.getObject,
        headObject: adapters.headObject,
        publicationResult: { ok: true, checkpoint_evidence: true },
      }));
    } else {
      const restorePlan = await withOperatorPhase("Rollback: reconstructing restore plan", () => buildObservationHistoryV2RestorePlan({
        checkpoint,
        getBackupObject,
      }));
      if (args.mode === "rollback-plan") {
        result = {
          kind: restorePlan.kind,
          migration_run_id: restorePlan.migration_run_id,
          object_count: restorePlan.objects.length,
          objects: restorePlan.objects.map(({ body: _body, ...object }) => object),
          backup_checkpoint: {
            inventory_root: {
              key: restorePlan.backup_checkpoint.inventory_root.key,
              byte_size: restorePlan.backup_checkpoint.inventory_root.byte_size,
              sha256: restorePlan.backup_checkpoint.inventory_root.sha256,
            },
            state_root: {
              key: restorePlan.backup_checkpoint.state_root.key,
              byte_size: restorePlan.backup_checkpoint.state_root.byte_size,
              sha256: restorePlan.backup_checkpoint.state_root.sha256,
            },
          },
          v2_index_strategy: restorePlan.v2_index_strategy,
          v3_index_strategy: restorePlan.v3_index_strategy,
          ready: restorePlan.ready,
          dry_run: true,
          mutation_calls: 0,
        };
      } else {
        rollback = await executeObservationHistoryV2Rollback({
          restorePlan,
          apply: true,
          writersFrozen: args.writersFrozen,
          environmentEvidence: evidence,
          adapters,
        });
        result = rollback;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failureCategory = args.mode === "verify"
      ? migrationVerificationFailureCategory(message)
      : null;
    const failure = {
      ok: false,
      status: "failed",
      error: message,
      failure_evidence: migrationFailureEvidence(error),
      runtime_recoverability: error.runtimeRecoverability || null,
      runtime_recovery: adapters.getV2RuntimeRecoveryEvidence?.() || null,
      failure_category: failureCategory,
      verification: {
        blockers: error.blockers || (error.errors || [error]).map((failure) => `operation_failed:${failure.message}`),
        failure_evidence: migrationFailureEvidence(error),
        failure_category: failureCategory,
      },
    };
    const failedAudit = buildObservationHistoryV3MigrationAuditReport({
      plan: reportPlan,
      mode: args.mode,
      startedAt,
      completedAt: now(),
      execution: failure,
      rollback: args.mode === "rollback"
        ? { required: true, status: "failed" }
        : null,
    });
    atomicWriteJson(args.reportOut, buildObservationHistoryV3ReportOutput({
      result: failure,
      audit: failedAudit,
      mode: args.mode,
      checkpoint,
    }));
    throw error;
  } finally {
    adapters.closePublicationFence?.();
  }
  const completedAt = now();
  const audit = buildObservationHistoryV3MigrationAuditReport({
    plan: reportPlan,
    mode: args.mode,
    startedAt,
    completedAt,
    execution: args.mode === "migrate"
      ? result
      : args.mode === "verify"
        ? { verification: result, v3_publication: { ok: true } }
        : null,
    rollback,
  });
  const output = buildObservationHistoryV3ReportOutput({
    result,
    audit,
    mode: args.mode,
    checkpoint,
  });
  atomicWriteJson(args.reportOut, output);
  return output;
}

export async function main(options = {}) {
  const output = await runObservationHistoryMigrationV3(options);
  if (output.delegated) return output.exitCode;
  if (output.help) {
    process.stdout.write(`${output.text}\n`);
    return 0;
  }
  process.stdout.write(`${stableMigrationJson(output)}`);
  return output.result?.ok === false || output.audit?.blockers?.length ? 1 : 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const execution = process.env.UK_AQ_OPERATOR_SUPERVISED === "1" || process.argv.includes("--help")
    ? main() : superviseOperatorInvocation(process.argv[1], process.argv.slice(2));
  execution.then((code) => {
    finishOperatorProgress(code ? "failed" : "complete");
    process.exitCode = code;
  }).catch((error) => {
    finishOperatorProgress("failed");
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = error.exitCode || 1;
  });
}

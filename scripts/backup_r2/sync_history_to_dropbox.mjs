#!/usr/bin/env node

import { installProviderRequestCounting } from "./lib/provider_request_log.mjs";
import { resolveObservationHistoryGeneration, assertObservationHistoryGenerationPrefixes, assertObservationHistoryGenerationKey } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { assertHistoryBackupSource, assertHistoryBackupDestination, assertHistoryBackupRemotes, resolveHistoryBackupR2 } from "./lib/history_backup_targets.mjs";
import fs from "node:fs";
import { readMirrorJournal, readMirrorCleanupReceipt, verifyMirrorJournalChain, verifyMirrorBeforeBackup, approvedProviderSuccessor, canonicalEvidenceFile, assertDistinctEvidenceFiles,
  authenticateCombinedPlan, readCombinedJournal, appendCombinedJournal, mirrorCheckpointKey, persistCombinedPayload,
  admittedCheckpointShards, combinedCheckpointAuditPeriods, combinedAllowedCheckpointChildKeys, collectCheckpointStatePointers,
  authenticateCombinedEvidenceBundle, assertCombinedJournalExecutionContext,
  combinedCodeIdentity } from "../operations/lib/uk_aq_retirement_mirror.mjs";
import { appendCombinedJournalSync } from "../operations/lib/uk_aq_retirement_mirror.mjs";
import { createPruneOriginalOperation } from "../operations/lib/uk_aq_prune_original_operation.mjs";
import { readMirrorContinuationReceipt, verifyObservedSchedule, applyUnifiedCleanup } from "../operations/lib/uk_aq_retirement_mirror_continuation.mjs";
import { dropboxTransport } from "../operations/lib/uk_aq_inactive_history_transport.mjs";
import { createOrigin } from "../operations/uk_aq_retire_connector_observation_history.mjs";
import { assertAuthorityCurrent } from "../operations/lib/uk_aq_connector_history_retirement.mjs";
import { publicationTrackingEnabled } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { isDeepStrictEqual as equal } from "node:util";
import { requireThat } from "../operations/lib/uk_aq_inactive_history_scope.mjs";
import { validateRetiredCheckpointAdmission, finishRetiredCheckpoint, readRetirementCheckpointEvidence, writeRetirementCheckpointEvidence, protectedCheckpoint, protectedCheckpointOfPublished } from "./lib/retired_observation_checkpoint.mjs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  isRcloneNotFoundMessage,
  joinTargetPath,
  rcloneCat,
  rcloneCatMaybe,
  rcloneLsjsonFile,
  rcloneLsjsonRecursive,
  runRclone,
  runRcloneWithRetry,
  uploadFromTempFile,
} from "./lib/rclone.mjs";
import {
  buildObservationRunManifestStateShard,
  completeObservationMonthState,
  computeVerificationSourceRootHash,
  emptyHierarchicalStateRoot,
  markLatestTimeseriesProcessed,
  markObservationDayCopied,
  monthStateIsComplete,
  observationMonthStateShardKey,
  planObservationMonthCopies,
  setStateRootProcessedHash,
  setStateYearProcessedHash,
  sha256Hex,
  stableJson,
  stateMonthEntry,
  stateYearEntry,
  upsertStateMonthSummary,
  validateHierarchicalInventoryRoot,
  assertSelectedBackupInventory,
  assertSelectedBackupState,
  assertSelectedObservationInventoryShard,
  validateHierarchicalStateRoot,
  validateLatestTimeseriesState,
  validateObservationMonthInventoryShard,
  validateObservationMonthState,
  validateObservationRunManifestInventoryShard,
  validateObservationRunManifestStateShard,
  validateVerificationInventory,
  validateVerificationState,
  verificationStateIsComplete,
} from "./lib/hierarchical_backup_v2.mjs";
import {
  syncTimeseriesBindingsToDropbox,
} from "./lib/hierarchical_timeseries_binding_sync_v2.mjs";
import {
  syncCoreToDropbox,
} from "./lib/hierarchical_core_backup_v2.mjs";
import {
  syncTimeseriesBindingPacksToDropbox,
} from "./lib/hierarchical_timeseries_binding_pack_sync_v1.mjs";
import {
  assertExperimentalPackOnlyDestination,
  normalizeTimeseriesBindingBackupMode,
} from "./lib/timeseries_binding_pack_inventory_v1.mjs";
import {
  pruneStaleParquetForUnit,
} from "./lib/stale_parquet_prune.mjs";
import {
  observationPruneAuditMonthShardKey,
  recordObservationPruneAuditOutcome,
  selectObservationPruneAuditBatch,
  validateObservationPruneAuditMonthState,
} from "./lib/observation_prune_audit.mjs";
import {
  DEFAULT_OBSERVATION_PARQUET_COPY_MODE,
  authenticateObservationDayParquetFiles,
  authenticatePrecedingObservationDayState,
  buildObservationParquetExcludePatterns,
  normalizeObservationParquetCopyMode,
  planObservationParquetReuse,
  snapshotPrecedingObservationMonthState,
} from "./lib/observation_parquet_reuse.mjs";
import {
  requireLockedHistoryBackupMutation,
} from "./uk_aq_run_locked_history_backup.mjs";
import {
  validateObservationVerificationLatest,
} from "../../workers/shared/uk_aq_observation_verification_overlay.mjs";

const DEFAULT_RCLONE_BIN =
  String(process.env.UK_AQ_R2_HISTORY_BACKUP_RCLONE_BIN || "").trim() || "rclone";
const DEFAULT_INVENTORY_ROOT_PREFIX = String(
  process.env.UK_AQ_R2_HISTORY_HIERARCHICAL_INVENTORY_PREFIX
  || "history/_index_v2/backup_inventory_v2",
).trim().replace(/^\/+|\/+$/g, "");
const DEFAULT_STATE_ROOT_PREFIX = String(
  process.env.UK_AQ_R2_HISTORY_HIERARCHICAL_STATE_PREFIX
  || "_ops/checkpoints/r2_history_backup_state_v2/observation_generation=v2",
).trim().replace(/^\/+|\/+$/g, "");
const DEFAULT_REPORT_OUT = String(
  process.env.UK_AQ_R2_HISTORY_HIERARCHICAL_SYNC_REPORT_OUT || "",
).trim();
const DEFAULT_TIMESERIES_BINDING_BACKUP_MODE = "individual";
const DEFAULT_MAX_DAYS = parseNonNegativeInt(
  process.env.UK_AQ_R2_HISTORY_BACKUP_MAX_DAYS_PER_RUN,
  0,
);
const DEFAULT_CHECKPOINT_BATCH_UNITS = parsePositiveInt(
  process.env.UK_AQ_R2_HISTORY_CHECKPOINT_BATCH_UNITS,
  10,
);
const DEFAULT_CHECKPOINT_FLUSH_SECONDS = parsePositiveInt(
  process.env.UK_AQ_R2_HISTORY_CHECKPOINT_FLUSH_SECONDS,
  60,
);
const DEFAULT_FORCE_PRUNE_MAX_DAYS = parseConfiguredPositiveInt(
  process.env.UK_AQ_R2_HISTORY_FORCE_PRUNE_MAX_DAYS_PER_RUN,
  50,
  "UK_AQ_R2_HISTORY_FORCE_PRUNE_MAX_DAYS_PER_RUN",
);

const DROPBOX_WRITE_RETRY = {
  max_attempts: 7,
  initial_delay_ms: 5_000,
  max_delay_ms: 60_000,
  backoff_multiplier: 2,
  should_retry: (error) => /too_many_write_operations|too many requests|429/i.test(
    error instanceof Error ? error.message : String(error),
  ),
};

const DROPBOX_READ_RETRY = {
  max_attempts: 5,
  initial_delay_ms: 10_000,
  max_delay_ms: 60_000,
  backoff_multiplier: 2,
  should_retry: (error) => (
    /too_many_requests|rate(?:[ _-]?limit|_limited)|too many requests|timeout|timed out|connection reset|connection refused|temporary failure|temporarily unavailable|server error|internal_error|unexpected error occurred|\b5\d\d\b|\b429\b/i
  ).test(error instanceof Error ? error.message : String(error)),
};

function parseNonNegativeInt(raw, fallback) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  const integer = Math.trunc(value);
  return integer >= 0 ? integer : fallback;
}

function parsePositiveInt(raw, fallback) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  const integer = Math.trunc(value);
  return integer > 0 ? integer : fallback;
}

function parseConfiguredPositiveInt(raw, fallback, name) {
  const text = String(raw ?? "").trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function usage() {
  console.log([
    "Usage:",
    "  node scripts/backup_r2/sync_history_to_dropbox.mjs \\",
    "    --source-root <rclone-source-root> \\",
    "    --dest-root <rclone-destination-root> [options]",
    "",
    "Required:",
    "  --source-root <root>          Exact: uk_aq_r2:<configured R2 bucket>",
    "  --dest-root <root>            Exact configured Dropbox backup root",
    "",
    "Options:",
    `  --inventory-root-prefix <p>  Default: ${DEFAULT_INVENTORY_ROOT_PREFIX}`,
    `  --state-root-prefix <p>      Default: ${DEFAULT_STATE_ROOT_PREFIX}`,
    `  --timeseries-binding-backup-mode <individual|dual|pack> Default: ${DEFAULT_TIMESERIES_BINDING_BACKUP_MODE}`,
    `  --observation-parquet-copy-mode <full|reuse_matching> Default: ${DEFAULT_OBSERVATION_PARQUET_COPY_MODE}`,
    "  --allow-experimental-pack-only Required for pack mode; configured destination only",
    "  --timeseries-binding-packs-only Proving path: sync no other backup domain",
    `  --max-days-per-run <N>       Default: ${DEFAULT_MAX_DAYS}; 0 = unlimited`,
    `  --checkpoint-batch-units <N> Default: ${DEFAULT_CHECKPOINT_BATCH_UNITS}`,
    `  --checkpoint-flush-seconds <N> Default: ${DEFAULT_CHECKPOINT_FLUSH_SECONDS}`,
    `  --force-prune-max-days-per-run <N> Default: ${DEFAULT_FORCE_PRUNE_MAX_DAYS}`,
    `  --rclone-bin <name>          Default: ${DEFAULT_RCLONE_BIN}`,
    "  --no-prune-stale-parquet     Disable post-copy stale observation Parquet pruning",
    "  --retirement-mirror-journal <path> --retirement-mirror-sha256 <sha> --retirement-mirror-journal-sha256 <sha>",
    "  --retirement-continuation-receipt <path> --retirement-continuation-sha256 <sha>",
    "  --retirement-cleanup-receipt <path> --retirement-cleanup-sha256 <sha>",
    "  --retirement-checkpoint-evidence-out <new path>",
    "  --retirement-preparation-evidence <path> --retirement-preparation-sha256 <sha>",
    "  --retirement-final-resume-evidence <path> --retirement-final-resume-sha256 <sha>",
    "  --force-prune-recheck        Audit a bounded rolling batch of current observation days",
    "  --dry-run                    Plan/copy/prune dry-run only",
    "  --report-out <file>          Write JSON report",
    "  -h, --help",
  ].join("\n"));
}

export function parseDropboxSyncArgs(argv, env = process.env) {
  const args = {
    source_root: "",
    dest_root: "",
    inventory_root_prefix: DEFAULT_INVENTORY_ROOT_PREFIX,
    state_root_prefix: DEFAULT_STATE_ROOT_PREFIX,
    timeseries_binding_backup_mode: DEFAULT_TIMESERIES_BINDING_BACKUP_MODE,
    observation_parquet_copy_mode: DEFAULT_OBSERVATION_PARQUET_COPY_MODE,
    observation_parquet_copy_mode_explicit: false,
    allow_experimental_pack_only: false,
    timeseries_binding_packs_only: false,
    max_days_per_run: DEFAULT_MAX_DAYS,
    checkpoint_batch_units: DEFAULT_CHECKPOINT_BATCH_UNITS,
    checkpoint_flush_seconds: DEFAULT_CHECKPOINT_FLUSH_SECONDS,
    force_prune_max_days_per_run: DEFAULT_FORCE_PRUNE_MAX_DAYS,
    rclone_bin: DEFAULT_RCLONE_BIN,
    prune_stale_parquet: true,
    force_prune_recheck: false,
    dry_run: false,
    report_out: DEFAULT_REPORT_OUT,
    retirement_combined_plan: null,
    retirement_combined_sha256: null,
    retirement_combined_journal: null,
    retirement_execution_approval: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--source-root") {
      args.source_root = String(argv[index + 1] || "").trim();
      index += 1;
      continue;
    }
    if (arg === "--dest-root") {
      args.dest_root = String(argv[index + 1] || "").trim();
      index += 1;
      continue;
    }
    if (arg === "--inventory-root-prefix") {
      args.inventory_root_prefix = String(argv[index + 1] || "")
        .trim().replace(/^\/+|\/+$/g, "");
      index += 1;
      continue;
    }
    if (["--retirement-mirror-journal", "--retirement-mirror-sha256", "--retirement-mirror-journal-sha256",
      "--retirement-continuation-receipt", "--retirement-continuation-sha256",
      "--retirement-cleanup-receipt", "--retirement-cleanup-sha256", "--retirement-checkpoint-evidence-out",
      "--retirement-preparation-evidence", "--retirement-preparation-sha256",
      "--retirement-final-resume-evidence", "--retirement-final-resume-sha256",
      "--retirement-combined-plan", "--retirement-combined-sha256", "--retirement-combined-journal",
      "--retirement-execution-approval"].includes(arg)) {
      const value = argv[index + 1];
      if (!value?.trim() || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      const field = arg.slice(2).replaceAll("-", "_");
      args[field] = value.trim();
      index += 1;
      continue;
    }
    if (arg === "--state-root-prefix") {
      args.state_root_prefix = String(argv[index + 1] || "")
        .trim().replace(/^\/+|\/+$/g, "");
      index += 1;
      continue;
    }
    if (arg === "--timeseries-binding-backup-mode") {
      args.timeseries_binding_backup_mode = normalizeTimeseriesBindingBackupMode(
        argv[index + 1],
      );
      index += 1;
      continue;
    }
    if (arg === "--observation-parquet-copy-mode") {
      if (!argv[index + 1] || String(argv[index + 1]).startsWith("--")) {
        throw new Error("--observation-parquet-copy-mode requires a value");
      }
      args.observation_parquet_copy_mode = normalizeObservationParquetCopyMode(
        argv[index + 1],
      );
      args.observation_parquet_copy_mode_explicit = true;
      index += 1;
      continue;
    }
    if (arg === "--allow-experimental-pack-only") {
      args.allow_experimental_pack_only = true;
      continue;
    }
    if (arg === "--timeseries-binding-packs-only") {
      args.timeseries_binding_packs_only = true;
      continue;
    }
    if (arg === "--max-days-per-run") {
      const value = parseNonNegativeInt(argv[index + 1], Number.NaN);
      if (!Number.isFinite(value)) {
        throw new Error("--max-days-per-run must be a non-negative integer");
      }
      args.max_days_per_run = value;
      index += 1;
      continue;
    }
    if (arg === "--checkpoint-batch-units") {
      const value = parsePositiveInt(argv[index + 1], Number.NaN);
      if (!Number.isFinite(value)) {
        throw new Error("--checkpoint-batch-units must be a positive integer");
      }
      args.checkpoint_batch_units = value;
      index += 1;
      continue;
    }
    if (arg === "--checkpoint-flush-seconds") {
      const value = parsePositiveInt(argv[index + 1], Number.NaN);
      if (!Number.isFinite(value)) {
        throw new Error("--checkpoint-flush-seconds must be a positive integer");
      }
      args.checkpoint_flush_seconds = value;
      index += 1;
      continue;
    }
    if (arg === "--force-prune-max-days-per-run") {
      const value = parseConfiguredPositiveInt(
        argv[index + 1],
        Number.NaN,
        "--force-prune-max-days-per-run",
      );
      if (!Number.isSafeInteger(value)) {
        throw new Error(
          "--force-prune-max-days-per-run must be a positive integer",
        );
      }
      args.force_prune_max_days_per_run = value;
      index += 1;
      continue;
    }
    if (arg === "--rclone-bin") {
      args.rclone_bin = String(argv[index + 1] || "").trim() || DEFAULT_RCLONE_BIN;
      index += 1;
      continue;
    }
    if (arg === "--no-prune-stale-parquet") {
      args.prune_stale_parquet = false;
      continue;
    }
    if (arg === "--force-prune-recheck") {
      args.force_prune_recheck = true;
      continue;
    }
    if (arg === "--dry-run") {
      args.dry_run = true;
      continue;
    }
    if (arg === "--report-out") {
      args.report_out = String(argv[index + 1] || "").trim();
      index += 1;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  const generation = resolveObservationHistoryGeneration(env);
  if (!argv.includes("--inventory-root-prefix")) args.inventory_root_prefix = env.UK_AQ_R2_HISTORY_HIERARCHICAL_INVENTORY_PREFIX || generation.backup_inventory_prefix;
  if (!argv.includes("--state-root-prefix")) args.state_root_prefix = env.UK_AQ_R2_HISTORY_HIERARCHICAL_STATE_PREFIX || generation.backup_state_prefix;
  assertObservationHistoryGenerationPrefixes(generation, { inventoryPrefix: args.inventory_root_prefix, statePrefix: args.state_root_prefix });
  if (!args.source_root) throw new Error("--source-root is required");
  if (!args.dest_root) throw new Error("--dest-root is required");
  if (!args.inventory_root_prefix) {
    throw new Error("--inventory-root-prefix is required");
  }
  if (!args.state_root_prefix) throw new Error("--state-root-prefix is required");
  if (args.retirement_mirror_journal || args.retirement_mirror_sha256 || args.retirement_mirror_journal_sha256 ||
    args.retirement_continuation_receipt || args.retirement_continuation_sha256) {
    if (!args.retirement_mirror_journal || !/^[a-f0-9]{64}$/.test(args.retirement_mirror_sha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(args.retirement_mirror_journal_sha256 ?? "") ||
      args.dry_run || args.force_prune_recheck || args.timeseries_binding_packs_only || args.max_days_per_run !== 0 ||
      ((args.retirement_continuation_receipt || args.retirement_continuation_sha256) &&
        (!args.retirement_continuation_receipt || !/^[a-f0-9]{64}$/.test(args.retirement_continuation_sha256 ?? "")))) {
      throw new Error("Retirement checkpoint convergence requires the completed journal and a full normal backup");
    }
    if (generation.version !== "v3") throw new Error("Retirement checkpoint convergence requires generation v3");
  }
  if (args.retirement_continuation_receipt && !args.retirement_mirror_journal) {
    throw new Error("Retirement continuation receipts require the original completed mirror journal");
  }
  if (args.retirement_continuation_receipt && !args.prune_stale_parquet) {
    throw new Error("Final continuation backup convergence requires the standard normal backup profile");
  }
  for (const [receipt, sha] of [[args.retirement_cleanup_receipt, args.retirement_cleanup_sha256],
    [args.retirement_preparation_evidence, args.retirement_preparation_sha256],
    [args.retirement_final_resume_evidence, args.retirement_final_resume_sha256]]) {
    if ((receipt || sha) && (!args.retirement_mirror_journal || !receipt || !/^[a-f0-9]{64}$/.test(sha ?? ""))) {
      throw new Error("Retirement evidence requires paired path and SHA-256 and the mirror journal");
    }
  }
  if (args.retirement_mirror_journal && (!args.retirement_checkpoint_evidence_out ||
    (args.prune_stale_parquet && Boolean(args.retirement_cleanup_receipt) === Boolean(args.retirement_continuation_receipt)) ||
    (!args.prune_stale_parquet && (args.retirement_cleanup_receipt || args.retirement_final_resume_evidence)) ||
    (args.prune_stale_parquet && args.retirement_preparation_evidence))) {
    throw new Error("Retirement requires a new checkpoint evidence output and the applicable independent cleanup receipt");
  }
  if (args.retirement_checkpoint_evidence_out && !args.retirement_mirror_journal) throw new Error("Checkpoint evidence requires retirement authority");
  const combined = Boolean(args.retirement_combined_plan || args.retirement_combined_sha256 || args.retirement_combined_journal ||
    args.retirement_execution_approval);
  if (combined && (!args.retirement_combined_plan || !/^[a-f0-9]{64}$/.test(args.retirement_combined_sha256 ?? "") ||
      !args.retirement_combined_journal || !args.retirement_execution_approval?.trim() || args.dry_run || args.force_prune_recheck ||
      args.timeseries_binding_packs_only || args.max_days_per_run !== 0 || args.retirement_mirror_journal ||
      args.retirement_continuation_receipt || args.retirement_cleanup_receipt || args.retirement_preparation_evidence ||
      args.retirement_final_resume_evidence || resolveObservationHistoryGeneration(env).version !== "v3")) {
    throw new Error("Combined retirement requires a full selected v3 backup and cannot use legacy retirement receipts");
  }
  if (args.force_prune_recheck && !args.prune_stale_parquet) {
    throw new Error("--force-prune-recheck cannot be combined with --no-prune-stale-parquet");
  }
  assertExperimentalPackOnlyDestination({
    mode: args.timeseries_binding_backup_mode,
    destRoot: args.dest_root,
    allowExperimentalPackOnly: args.allow_experimental_pack_only,
    env,
  });
  if (
    args.timeseries_binding_packs_only
    && args.timeseries_binding_backup_mode !== "pack"
  ) {
    throw new Error("--timeseries-binding-packs-only requires pack backup mode");
  }
  return args;
}

function writeReport(reportOut, payload) {
  if (!reportOut) return;
  const output = path.resolve(reportOut);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function readJsonRequired(
  rcloneBin,
  root,
  relativePath,
  retryOptions = null,
) {
  const text = rcloneCat(
    rcloneBin,
    joinTargetPath(root, relativePath),
    retryOptions,
  );
  try {
    return { text, parsed: JSON.parse(text) };
  } catch (error) {
    throw new Error(
      `Invalid JSON at ${relativePath}: ${error?.message || error}`,
    );
  }
}

let combinedCheckpointBuffer = null;

function combinedRelativePath(relativePath) {
  return String(relativePath || "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
}

function readJsonMaybe(
  rcloneBin,
  root,
  relativePath,
  retryOptions = null,
) {
  const normalizedPath = combinedRelativePath(relativePath);
  if (combinedCheckpointBuffer?.has(normalizedPath)) {
    const buffered = combinedCheckpointBuffer.get(normalizedPath);
    return { text: buffered.text, parsed: JSON.parse(buffered.text) };
  }
  const parentRelativePath = path.posix.dirname(normalizedPath);
  const fileName = path.posix.basename(normalizedPath);
  const parentPath = joinTargetPath(
    root,
    parentRelativePath === "." ? "" : parentRelativePath,
  );
  const entry = rcloneLsjsonFile(
    rcloneBin,
    parentPath,
    fileName,
    { retryOptions },
  );
  if (!entry) return null;
  return readJsonRequired(
    rcloneBin,
    root,
    normalizedPath,
    retryOptions,
  );
}

function remoteFileExists(
  rcloneBin,
  root,
  relativePath,
  retryOptions = null,
) {
  const normalizedPath = String(relativePath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  const parentRelativePath = path.posix.dirname(normalizedPath);
  return Boolean(rcloneLsjsonFile(
    rcloneBin,
    joinTargetPath(
      root,
      parentRelativePath === "." ? "" : parentRelativePath,
    ),
    path.posix.basename(normalizedPath),
    { retryOptions },
  ));
}

function uploadJson({
  rcloneBin,
  root,
  relativePath,
  payload,
  dryRun,
}) {
  const text = stableJson(payload);
  const hash = sha256Hex(text);
  const targetPath = joinTargetPath(root, relativePath);
  if (combinedCheckpointBuffer && !dryRun) {
    const key = combinedRelativePath(relativePath);
    const previous = combinedCheckpointBuffer.get(key);
    const existing = previous
      ? { found: previous.existingFound, text: previous.existingText }
      : rcloneCatMaybe(rcloneBin, targetPath, DROPBOX_READ_RETRY);
    const changed = !existing.found || existing.text !== text;
    combinedCheckpointBuffer.set(key, {
      text,
      hash,
      size: Buffer.byteLength(text, "utf8"),
      existingFound: existing.found,
      existingText: existing.text,
      changed: !existing.found || existing.text !== text,
    });
    return { text, hash, size: Buffer.byteLength(text, "utf8"), changed, written: false };
  }
  const existing = rcloneCatMaybe(
    rcloneBin,
    targetPath,
    DROPBOX_READ_RETRY,
  );
  const changed = !existing.found || existing.text !== text;
  if (changed && !dryRun) {
    uploadFromTempFile(
      rcloneBin,
      targetPath,
      text,
      "uk_aq_hierarchical_state_",
      DROPBOX_WRITE_RETRY,
    );
  }
  return {
    text,
    hash,
    size: Buffer.byteLength(text, "utf8"),
    changed,
    written: changed && !dryRun,
  };
}

function copyWithRetry(rcloneBin, args, dryRun) {
  const fullArgs = [...args];
  if (dryRun) fullArgs.push("--dry-run");
  if (dryRun) return runRclone(rcloneBin, fullArgs);
  return runRcloneWithRetry(rcloneBin, fullArgs, DROPBOX_WRITE_RETRY);
}

function copyAndVerifyJsonFile({
  rcloneBin,
  sourceRoot,
  destRoot,
  relativePath,
  dryRun,
}) {
  const sourceText = rcloneCat(
    rcloneBin,
    joinTargetPath(sourceRoot, relativePath),
  );
  copyWithRetry(
    rcloneBin,
    [
      "copyto",
      joinTargetPath(sourceRoot, relativePath),
      joinTargetPath(destRoot, relativePath),
      "--check-first",
    ],
    dryRun,
  );
  if (dryRun) {
    return {
      relative_path: relativePath,
      source_hash: sha256Hex(sourceText),
      source_size: Buffer.byteLength(sourceText, "utf8"),
      verified: false,
      dry_run: true,
    };
  }
  const destText = rcloneCat(
    rcloneBin,
    joinTargetPath(destRoot, relativePath),
    DROPBOX_READ_RETRY,
  );
  const sourceHash = sha256Hex(sourceText);
  const destHash = sha256Hex(destText);
  if (sourceHash !== destHash) {
    throw new Error(
      `Copied JSON verification failed for ${relativePath}: `
      + `source=${sourceHash} destination=${destHash}`,
    );
  }
  return {
    relative_path: relativePath,
    source_hash: sourceHash,
    source_size: Buffer.byteLength(sourceText, "utf8"),
    verified: true,
    dry_run: false,
  };
}

function syncVerificationDomain({ args, inventoryRoot, stateRoot }) {
  const inventory = validateVerificationInventory(inventoryRoot.verification);
  const previousState = validateVerificationState(stateRoot.verification);
  const report = {
    active: Boolean(inventory),
    source_root_hash: inventory?.source_root_hash || null,
    processed_source_root_hash: previousState?.processed_source_root_hash || null,
    connector_manifests_inventoried: inventory?.connector_manifests.length || 0,
    connector_manifests_copied: 0,
    connector_manifests_reused: 0,
    connector_manifest_bytes_copied: 0,
    changed_connector_ids: [],
    latest_key: inventory?.latest.relative_path || null,
    latest_copied: false,
    latest_reused: false,
    complete: !inventory,
    error: null,
  };
  if (!inventory) {
    if (previousState) {
      throw new Error(
        "Verification backup state exists but current inventory omits verification authority",
      );
    }
    return { report, state_root_dirty: false };
  }

  const latestSource = readJsonRequired(
    args.rclone_bin,
    args.source_root,
    inventory.latest.relative_path,
  );
  const latest = validateObservationVerificationLatest(latestSource.parsed);
  const expectedVerificationRoot = computeVerificationSourceRootHash({
    latest: inventory.latest,
    connectorManifests: inventory.connector_manifests,
  });
  if (
    expectedVerificationRoot !== inventory.source_root_hash ||
    sha256Hex(latestSource.text) !== inventory.latest.sha256 ||
    Buffer.byteLength(latestSource.text, "utf8") !== inventory.latest.byte_size ||
    stableJson(latest.connectors) !== stableJson(
      inventory.connector_manifests.map((entry) => ({
        connector_id: entry.connector_id,
        key: entry.relative_path,
        byte_size: entry.byte_size,
        sha256: entry.sha256,
      })),
    )
  ) {
    throw new Error("Verification inventory does not match current latest authority");
  }

  const previousByConnector = new Map(
    (previousState?.connector_manifests || []).map((entry) => [
      entry.connector_id,
      entry,
    ]),
  );
  const nextConnectorStates = [];
  try {
    // Canonical connector manifests are always planned and verified before
    // the compact latest authority can be copied.
    for (const expected of inventory.connector_manifests) {
      const prior = previousByConnector.get(expected.connector_id);
      const destinationIdentity = readRemoteFileIdentity(
        args.rclone_bin,
        args.dest_root,
        expected.relative_path,
      );
      if (
        prior?.verified === true && destinationIdentity.verified === true &&
        prior.relative_path === expected.relative_path &&
        prior.sha256 === expected.sha256 &&
        prior.byte_size === expected.byte_size &&
        destinationIdentity.sha256 === expected.sha256 &&
        destinationIdentity.size === expected.byte_size
      ) {
        nextConnectorStates.push({ ...prior });
        report.connector_manifests_reused += 1;
        continue;
      }
      const copy = copyAndVerifyJsonFile({
        rcloneBin: args.rclone_bin,
        sourceRoot: args.source_root,
        destRoot: args.dest_root,
        relativePath: expected.relative_path,
        dryRun: args.dry_run,
      });
      if (
        copy.source_hash !== expected.sha256 ||
        copy.source_size !== expected.byte_size
      ) throw new Error(`Verification source identity mismatch: ${expected.relative_path}`);
      if (!args.dry_run && !copy.verified) {
        throw new Error(`Verification destination check failed: ${expected.relative_path}`);
      }
      nextConnectorStates.push({
        ...expected,
        copied_at: args.dry_run ? null : new Date().toISOString(),
        verified: !args.dry_run,
      });
      report.connector_manifests_copied += args.dry_run ? 0 : 1;
      report.connector_manifest_bytes_copied += args.dry_run
        ? 0
        : expected.byte_size;
      report.changed_connector_ids.push(expected.connector_id);
    }

    if (args.dry_run) return { report, state_root_dirty: false };

    const nextState = {
      processed_source_root_hash: null,
      connector_manifests: nextConnectorStates,
      latest: previousState?.latest || null,
    };
    const latestDestinationIdentity = readRemoteFileIdentity(
      args.rclone_bin,
      args.dest_root,
      inventory.latest.relative_path,
    );
    const latestMatches = nextState.latest?.verified === true &&
      latestDestinationIdentity.verified === true &&
      nextState.latest.relative_path === inventory.latest.relative_path &&
      nextState.latest.sha256 === inventory.latest.sha256 &&
      nextState.latest.byte_size === inventory.latest.byte_size &&
      latestDestinationIdentity.sha256 === inventory.latest.sha256 &&
      latestDestinationIdentity.size === inventory.latest.byte_size;
    if (latestMatches) {
      report.latest_reused = true;
    } else {
      const copy = copyAndVerifyJsonFile({
        rcloneBin: args.rclone_bin,
        sourceRoot: args.source_root,
        destRoot: args.dest_root,
        relativePath: inventory.latest.relative_path,
        dryRun: false,
      });
      if (
        copy.source_hash !== inventory.latest.sha256 ||
        copy.source_size !== inventory.latest.byte_size ||
        !copy.verified
      ) throw new Error("Verification latest copy or identity verification failed");
      nextState.latest = {
        ...inventory.latest,
        copied_at: new Date().toISOString(),
        verified: true,
      };
      report.latest_copied = true;
    }
    if (!verificationStateIsComplete(nextState, inventory)) {
      throw new Error("Verification backup state is incomplete after copy");
    }
    nextState.processed_source_root_hash = inventory.source_root_hash;
    stateRoot.verification = nextState;
    report.processed_source_root_hash = nextState.processed_source_root_hash;
    report.complete = true;
    return { report, state_root_dirty: true };
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.complete = false;
    return { report, state_root_dirty: false };
  }
}

function readRemoteFileIdentity(rcloneBin, root, relativePath) {
  const result = rcloneCatMaybe(
    rcloneBin,
    joinTargetPath(root, relativePath),
    DROPBOX_READ_RETRY,
  );
  if (!result.found) {
    return { exists: false, sha256: null, size: null, verified: false };
  }
  return {
    exists: true,
    sha256: sha256Hex(result.text),
    size: Buffer.byteLength(result.text, "utf8"),
    verified: true,
  };
}

function syncTimeseriesBindingPackDomain({ args, inventoryRoot, stateRoot }) {
  return syncTimeseriesBindingPacksToDropbox({
    inventoryRoot,
    stateRoot,
    stateRootPrefix: args.state_root_prefix,
    dryRun: args.dry_run,
    readStateJsonMaybe: (relativePath) => readJsonMaybe(
      args.rclone_bin,
      args.dest_root,
      relativePath,
      DROPBOX_READ_RETRY,
    ),
    writeStateJson: (relativePath, payload) => uploadJson({
      rcloneBin: args.rclone_bin,
      root: args.dest_root,
      relativePath,
      payload,
      dryRun: args.dry_run,
    }),
    copyAndVerifyFile: (relativePath) => copyAndVerifyJsonFile({
      rcloneBin: args.rclone_bin,
      sourceRoot: args.source_root,
      destRoot: args.dest_root,
      relativePath,
      dryRun: args.dry_run,
    }),
    readDestinationFileIdentity: (relativePath) => readRemoteFileIdentity(
      args.rclone_bin,
      args.dest_root,
      relativePath,
    ),
  });
}

function parseDayManifestHash(text, relativePath) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid destination day manifest JSON at ${relativePath}: `
      + `${error?.message || error}`,
    );
  }
  const hash = String(manifest?.manifest_hash || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error(`Destination day manifest has invalid manifest_hash: ${relativePath}`);
  }
  return hash;
}

function readSelectedInventoryJson(args, relativePath, domain) {
  const generation = resolveObservationHistoryGeneration(process.env);
  assertObservationHistoryGenerationKey(generation, relativePath, "backup_inventory");
  const value = readJsonRequired(args.rclone_bin, args.source_root, relativePath).parsed;
  const prefix = domain === "core" ? generation.core_prefix : generation.timeseries_binding_index_prefix;
  if (value.source_prefix !== prefix) throw new Error("Inventory shard source prefix contradicts selected generation");
  return value;
}

function bestEffortObservationParquetFiles(dayManifest, dayRelativePath) {
  const prefix = `${String(dayRelativePath || "").replace(/\/+$/, "")}/`;
  const files = new Map();
  for (const entry of Array.isArray(dayManifest?.files) ? dayManifest.files : []) {
    const key = String(entry?.key || "").trim().replace(/^\/+/, "");
    const byteSize = Number(entry?.bytes);
    if (
      !key.startsWith(prefix)
      || !key.endsWith(".parquet")
      || !Number.isSafeInteger(byteSize)
      || byteSize < 0
      || files.has(key)
    ) continue;
    files.set(key, { key, byte_size: byteSize, sha256: null });
  }
  return Array.from(files.values()).sort((left, right) => left.key.localeCompare(right.key));
}

function destinationObservationFileMap(args, day) {
  const entries = rcloneLsjsonRecursive(
    args.rclone_bin,
    joinTargetPath(args.dest_root, day.relative_path),
    { hash: false, retryOptions: DROPBOX_READ_RETRY },
  );
  const files = new Map();
  for (const entry of entries) {
    const relative = String(entry?.Path || entry?.Name || "")
      .trim().replace(/\\/g, "/").replace(/^\/+/, "");
    const size = Number(entry?.Size);
    if (!relative || !Number.isSafeInteger(size) || size < 0) continue;
    files.set(`${day.relative_path}/${relative}`, { size });
  }
  return files;
}

function planObservationDayParquetReuse({
  args,
  day,
  monthStateResult,
  monthState,
  monthStateRelativePath,
  stateMonthSummary,
}) {
  const planningErrors = [];
  const currentDayResult = readJsonRequired(
    args.rclone_bin,
    args.source_root,
    day.manifest_key,
  );
  let currentFiles;
  try {
    currentFiles = authenticateObservationDayParquetFiles({
      dayUtc: day.day_utc,
      dayManifestKey: day.manifest_key,
      expectedDayManifestHash: day.manifest_hash,
      dayManifest: currentDayResult.parsed,
      readManifest: (key) => readJsonRequired(
        args.rclone_bin,
        args.source_root,
        key,
      ).parsed,
    });
  } catch (error) {
    planningErrors.push(error instanceof Error ? error.message : String(error));
    currentFiles = bestEffortObservationParquetFiles(
      currentDayResult.parsed,
      day.relative_path,
    );
    const fallback = planObservationParquetReuse({
      dayRelativePath: day.relative_path,
      currentFiles,
      previousFiles: [],
      destinationFiles: new Map(),
      baselineFailureReason: "current_manifest_chain_unauthenticated",
    });
    return { ...fallback, planning_errors: planningErrors };
  }

  const authority = authenticatePrecedingObservationDayState({
    monthStateText: monthStateResult?.text || null,
    monthState,
    monthStateRelativePath,
    stateMonthSummary,
    dayUtc: day.day_utc,
  });
  if (!authority.ok) {
    return {
      ...planObservationParquetReuse({
        dayRelativePath: day.relative_path,
        currentFiles,
        previousFiles: [],
        destinationFiles: new Map(),
        baselineFailureReason: authority.reason,
      }),
      planning_errors: planningErrors,
    };
  }

  let previousFiles;
  try {
    const previousDayResult = readJsonRequired(
      args.rclone_bin,
      args.dest_root,
      day.manifest_key,
      DROPBOX_READ_RETRY,
    );
    previousFiles = authenticateObservationDayParquetFiles({
      dayUtc: day.day_utc,
      dayManifestKey: day.manifest_key,
      expectedDayManifestHash: authority.prior_day.manifest_hash,
      dayManifest: previousDayResult.parsed,
      readManifest: (key) => readJsonRequired(
        args.rclone_bin,
        args.dest_root,
        key,
        DROPBOX_READ_RETRY,
      ).parsed,
    });
  } catch (error) {
    planningErrors.push(error instanceof Error ? error.message : String(error));
    return {
      ...planObservationParquetReuse({
        dayRelativePath: day.relative_path,
        currentFiles,
        previousFiles: [],
        destinationFiles: new Map(),
        baselineFailureReason: "preceding_manifest_chain_unauthenticated",
      }),
      planning_errors: planningErrors,
    };
  }

  return {
    ...planObservationParquetReuse({
      dayRelativePath: day.relative_path,
      currentFiles,
      previousFiles,
      destinationFiles: destinationObservationFileMap(args, day),
    }),
    planning_errors: planningErrors,
  };
}

function withObservationParquetExcludeFile(reusableFiles, callback) {
  const patterns = buildObservationParquetExcludePatterns(reusableFiles);
  if (patterns.length === 0) return callback(null);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "uk_aq_observation_reuse_"));
  const excludeFile = path.join(tempDir, "exclude-parquet.txt");
  try {
    fs.writeFileSync(excludeFile, `${patterns.join("\n")}\n`, "utf8");
    return callback(excludeFile);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function copyAndVerifyObservationDay({
  args,
  day,
  monthStateResult,
  monthState,
  monthStateRelativePath,
  stateMonthSummary,
}) {
  const sourceDayPath = joinTargetPath(args.source_root, day.relative_path);
  const destDayPath = joinTargetPath(args.dest_root, day.relative_path);
  const parquet = args.observation_parquet_copy_mode === "reuse_matching"
    ? planObservationDayParquetReuse({
      args,
      day,
      monthStateResult,
      monthState,
      monthStateRelativePath,
      stateMonthSummary,
    })
    : null;
  withObservationParquetExcludeFile(parquet?.reusable || [], (excludeFile) => {
    const copyArgs = [
      "copy",
      sourceDayPath,
      destDayPath,
      "--check-first",
      "--transfers", "8",
      "--checkers", "16",
      "--fast-list",
    ];
    if (excludeFile) copyArgs.push("--exclude-from", excludeFile);
    copyWithRetry(args.rclone_bin, copyArgs, args.dry_run);
  });

  let prune = null;
  const pruneDeferred = Boolean(args.prune_stale_parquet && args.combinedRetirementDeferredPrune);
  if (args.prune_stale_parquet && !pruneDeferred) {
    prune = pruneStaleParquetForUnit({
      rcloneBin: args.rclone_bin,
      manifestRootPath: sourceDayPath,
      destUnitPath: destDayPath,
      unitRelativePath: day.relative_path,
      dryRun: args.dry_run,
      manifestReadListRetryOptions: null,
      destinationReadListRetryOptions: DROPBOX_READ_RETRY,
      deleteRetryOptions: DROPBOX_WRITE_RETRY,
    });
  }

  if (args.dry_run) {
    return { verified: false, dry_run: true, prune, parquet, prune_deferred: pruneDeferred };
  }
  const destinationManifestPath = joinTargetPath(
    args.dest_root,
    day.manifest_key,
  );
  const destinationText = rcloneCat(
    args.rclone_bin,
    destinationManifestPath,
    DROPBOX_READ_RETRY,
  );
  const destinationHash = parseDayManifestHash(
    destinationText,
    day.manifest_key,
  );
  if (destinationHash !== day.manifest_hash) {
    throw new Error(
      `Copied day verification failed for ${day.day_utc}: `
      + `expected=${day.manifest_hash} destination=${destinationHash}`,
    );
  }
  return { verified: true, dry_run: false, prune, parquet, prune_deferred: pruneDeferred };
}

function copyAndVerifyCoreDay({ args, day }) {
  const sourceDayPath = joinTargetPath(args.source_root, day.relative_path);
  const destDayPath = joinTargetPath(args.dest_root, day.relative_path);
  const sourceManifestText = rcloneCat(
    args.rclone_bin,
    joinTargetPath(args.source_root, day.manifest_key),
  );
  const sourceHash = sha256Hex(sourceManifestText);
  copyWithRetry(
    args.rclone_bin,
    [
      "copy",
      sourceDayPath,
      destDayPath,
      "--check-first",
      "--transfers", "8",
      "--checkers", "16",
      "--fast-list",
    ],
    args.dry_run,
  );
  if (args.dry_run) {
    return { source_hash: sourceHash, verified: false, dry_run: true };
  }
  const destinationManifestText = rcloneCat(
    args.rclone_bin,
    joinTargetPath(args.dest_root, day.manifest_key),
    DROPBOX_READ_RETRY,
  );
  const destinationHash = sha256Hex(destinationManifestText);
  if (destinationHash !== sourceHash) {
    throw new Error(
      `Copied core day verification failed for ${day.day_utc}: `
      + `source=${sourceHash} destination=${destinationHash}`,
    );
  }
  return { source_hash: sourceHash, verified: true, dry_run: false };
}

function stateRootKey(args) {
  return `${args.state_root_prefix}/root.json`;
}

function stateMonthKey(args, year, month) {
  return observationMonthStateShardKey(args.state_root_prefix, year, month);
}

function inventoryRootKey(args) {
  return `${args.inventory_root_prefix}/root.json`;
}

function runManifestStateShardKey(args, stateRoot) {
  return stateRoot?.global_units?.observation_run_manifests?.state_shard_key
    || `${args.state_root_prefix}/global/observation_run_manifests.json`;
}

function yearIsComplete(stateRoot, inventoryYear) {
  const stateYear = stateYearEntry(stateRoot, inventoryYear.year);
  if (!stateYear) return false;
  return inventoryYear.months.every((inventoryMonth) => {
    const stateMonth = stateYear.months.find(
      (entry) => entry.month === inventoryMonth.month,
    );
    return stateMonth?.processed_source_month_hash === inventoryMonth.content_hash;
  });
}

function allYearsComplete(stateRoot, inventoryRoot) {
  return inventoryRoot.observations.years.every(
    (year) => stateYearEntry(stateRoot, year.year)
      ?.processed_source_year_hash === year.content_hash,
  );
}

function createObservationPruneAuditStore(args, report) {
  const months = new Map();
  const normalCopyRefreshedDays = new Set();
  let dirtyUnits = 0;
  let lastFlushAt = Date.now();

  const getMonth = (year, month) => {
    const cacheKey = `${year}-${month}`;
    if (months.has(cacheKey)) return months.get(cacheKey);
    const relativePath = observationPruneAuditMonthShardKey(year, month);
    const existing = readJsonMaybe(
      args.rclone_bin,
      args.dest_root,
      relativePath,
      DROPBOX_READ_RETRY,
    );
    const entry = {
      relative_path: relativePath,
      state: validateObservationPruneAuditMonthState(
        existing?.parsed || null,
        year,
        month,
      ),
      dirty: false,
    };
    months.set(cacheKey, entry);
    return entry;
  };

  const recordSuccess = (day, auditedAt, source) => {
    if (args.dry_run) return false;
    const [year, month] = day.day_utc.split("-");
    const entry = getMonth(year, month);
    entry.state = recordObservationPruneAuditOutcome({
      state: entry.state,
      day,
      successful: true,
      dryRun: false,
      auditedAt,
    });
    entry.dirty = true;
    dirtyUnits += 1;
    report.prune.audit_checkpoint_updates_recorded += 1;
    if (source === "normal_copy") {
      report.prune.normal_copy_audit_checkpoints_refreshed += 1;
      normalCopyRefreshedDays.add(day.day_utc);
    }
    return true;
  };

  const flush = ({ force = false } = {}) => {
    const dirtyEntries = Array.from(months.values())
      .filter((entry) => entry.dirty);
    if (dirtyEntries.length === 0 || args.dry_run) return false;
    const elapsedMs = Date.now() - lastFlushAt;
    const due = force
      || dirtyUnits >= args.checkpoint_batch_units
      || elapsedMs >= args.checkpoint_flush_seconds * 1_000;
    if (!due) return false;
    for (const entry of dirtyEntries) {
      const write = uploadJson({
        rcloneBin: args.rclone_bin,
        root: args.dest_root,
        relativePath: entry.relative_path,
        payload: entry.state,
        dryRun: false,
      });
      if (write.written) report.prune.audit_state_shards_written += 1;
      entry.dirty = false;
    }
    report.prune.audit_checkpoint_flush_count += 1;
    dirtyUnits = 0;
    lastFlushAt = Date.now();
    return true;
  };

  return {
    getMonth,
    recordSuccess,
    flush,
    checkpoints: () => Array.from(months.values())
      .flatMap((entry) => entry.state.days),
    normalCopyRefreshedDays: () => Array.from(normalCopyRefreshedDays),
  };
}

function collectObservationPruneAuditPopulation(args, inventoryRoot, store) {
  const inventoryDays = [];
  const acceptedCopyDays = [];
  for (const inventoryYear of inventoryRoot.observations.years) {
    for (const inventoryMonth of inventoryYear.months) {
      const inventoryShard = validateObservationMonthInventoryShard(
        readJsonRequired(
          args.rclone_bin,
          args.source_root,
          inventoryMonth.inventory_shard_key,
        ).parsed,
      );
      assertSelectedObservationInventoryShard(
        resolveObservationHistoryGeneration(process.env),
        inventoryShard,
      );
      if (inventoryShard.source_month_hash !== inventoryMonth.content_hash) {
        throw new Error(
          `Inventory month shard hash mismatch during forced prune recheck: `
          + `${inventoryYear.year}-${inventoryMonth.month}`,
        );
      }
      inventoryDays.push(...inventoryShard.days);

      const monthStateResult = readJsonMaybe(
        args.rclone_bin,
        args.dest_root,
        stateMonthKey(args, inventoryYear.year, inventoryMonth.month),
        DROPBOX_READ_RETRY,
      );
      const monthState = validateObservationMonthState(
        monthStateResult?.parsed || null,
        inventoryYear.year,
        inventoryMonth.month,
      );
      acceptedCopyDays.push(...monthState.days);
      store.getMonth(inventoryYear.year, inventoryMonth.month);
    }
  }
  return { inventoryDays, acceptedCopyDays };
}

export function recordForcedObservationPruneFailure({
  report,
  failures,
  dayUtc,
  error,
}) {
  const message = error instanceof Error ? error.message : String(error);
  if (error?.code === "MANIFEST_BACKED_DESTINATION_DIVERGENCE"
    && error?.plan?.manifest_backed_divergence_count > 0) {
    const divergences = error.plan.manifest_backed_divergences || [];
    report.prune.manifest_backed_divergence_count +=
      error.plan.manifest_backed_divergence_count;
    report.prune.manifest_backed_divergent_days.push(dayUtc);
    failures.push({
      day_utc: dayUtc,
      classification: "manifest_backed_destination_divergence",
      error: message,
      divergence_count: error.plan.manifest_backed_divergence_count,
      connector_ids: [...new Set(divergences
        .map((entry) => entry.connector_id)
        .filter((value) => Number.isSafeInteger(value)))].sort((left, right) => left - right),
      pollutant_codes: [...new Set(divergences
        .map((entry) => entry.pollutant_code)
        .filter(Boolean))].sort(),
      manifest_key_samples: [...new Set(divergences
        .flatMap((entry) => entry.manifest_keys || []))].sort().slice(0, 10),
      parquet_key_samples: divergences
        .map((entry) => entry.parquet_key)
        .filter(Boolean)
        .sort()
        .slice(0, 10),
    });
  } else {
    failures.push({ day_utc: dayUtc, error: message });
  }
  report.prune.forced_failures = failures;
  report.prune.forced_failed_days = failures.length;
}

function runForcedObservationPruneRecheck(
  args,
  inventoryRoot,
  report,
  pruneAuditStore,
) {
  if (!args.force_prune_recheck) return;
  const failures = [];
  const population = collectObservationPruneAuditPopulation(
    args,
    inventoryRoot,
    pruneAuditStore,
  );
  const selection = selectObservationPruneAuditBatch({
    ...population,
    auditCheckpoints: pruneAuditStore.checkpoints(),
    alreadyAuditedThisInvocationDays:
      pruneAuditStore.normalCopyRefreshedDays(),
    maxDays: args.force_prune_max_days_per_run,
  });
  report.prune.current_days_considered = selection.total_current_days_considered;
  report.prune.eligible_days = selection.eligible_days_count;
  report.prune.excluded_current_source_identity_not_accepted =
    selection.excluded_source_identity_not_accepted_count;
  report.prune.never_successfully_audited_eligible_before =
    selection.never_successfully_audited_eligible_count;
  report.prune.oldest_successful_audit_at_before =
    selection.oldest_successful_audit_at;
  report.prune.normal_copy_refreshed_days_excluded_from_forced_selection =
    selection.already_audited_this_invocation_excluded_count;
  report.prune.selected_days = selection.selected_days
    .map((day) => day.day_utc);

  for (const day of selection.selected_days) {
    try {
      const result = pruneStaleParquetForUnit({
        rcloneBin: args.rclone_bin,
        manifestRootPath: joinTargetPath(args.source_root, day.relative_path),
        destUnitPath: joinTargetPath(args.dest_root, day.relative_path),
        unitRelativePath: day.relative_path,
        dryRun: args.dry_run,
        manifestReadListRetryOptions: null,
        destinationReadListRetryOptions: DROPBOX_READ_RETRY,
        deleteRetryOptions: DROPBOX_WRITE_RETRY,
      });
      report.prune.forced_days_audited += 1;
      report.prune.deleted_count += Number(result.prune_deleted_count || 0);
      report.prune.forced_deleted_count += Number(
        result.prune_deleted_count || 0,
      );
      report.prune.dry_run_delete_count += Number(
        result.prune_dry_run_delete_count || 0,
      );
      let checkpointUpdateRecorded = false;
      if (args.dry_run) {
        report.prune.forced_dry_run_days += 1;
      } else {
        checkpointUpdateRecorded = pruneAuditStore.recordSuccess(
          day,
          new Date().toISOString(),
          "forced_recheck",
        );
        report.prune.forced_successfully_audited_days += 1;
        pruneAuditStore.flush();
      }
      report.prune.forced_results.push({
        day_utc: day.day_utc,
        manifest_hash: day.manifest_hash,
        unit_relative_path: day.relative_path,
        dry_run: args.dry_run,
        prune_deleted_count: Number(result.prune_deleted_count || 0),
        prune_dry_run_delete_count: Number(
          result.prune_dry_run_delete_count || 0,
        ),
        audit_checkpoint_update_recorded: checkpointUpdateRecorded,
      });
    } catch (error) {
      recordForcedObservationPruneFailure({
        report,
        failures,
        dayUtc: day.day_utc,
        error,
      });
    }
  }
  pruneAuditStore.flush({ force: true });

  const after = selectObservationPruneAuditBatch({
    ...population,
    auditCheckpoints: pruneAuditStore.checkpoints(),
    alreadyAuditedThisInvocationDays:
      pruneAuditStore.normalCopyRefreshedDays(),
    maxDays: args.force_prune_max_days_per_run,
  });
  report.prune.never_successfully_audited_eligible_after =
    after.never_successfully_audited_eligible_count;
  report.prune.oldest_successful_audit_at_after =
    after.oldest_successful_audit_at;
  report.prune.forced_failures = failures;
  report.prune.forced_failed_days = failures.length;
}

// The coordinator and child supervisor own live PostgreSQL lock enforcement.
// In combined retirement, the supervised sync child has an operation-lifetime
// IPC capability to that original-session owner and must assert it before
// provider reads and mutations. Legacy supervised validation retains its
// frozen signal-only adapter behaviour when explicitly requested.
export function createSupervisedDropboxLockAdapter(signalSource = process
  , { originalOperation = null, requireOriginalOperation = true, ownsOriginalOperation = true } = {}) {
  const controller = new AbortController();
  let failure = null;
  const terminate = reason => {
    if (!failure) failure = reason instanceof Error ? reason : new Error(String(reason));
    controller.abort(failure);
  };
  const onSigterm = () => terminate(`Supervised Dropbox backup stopping on SIGTERM`);
  const onSigint = () => terminate(`Supervised Dropbox backup stopping on SIGINT`);
  signalSource.on("SIGTERM", onSigterm);
  signalSource.on("SIGINT", onSigint);
  const assertRunning = () => {
    if (failure) throw failure;
    controller.signal.throwIfAborted();
  };
  const assertOwnedNow = async () => {
    assertRunning();
    if (!originalOperation) {
      if (requireOriginalOperation) {
        throw Object.assign(new Error("Supervised Dropbox original-session capability is unavailable"),
          { code: "UK_AQ_PRUNE_ORIGINAL_OPERATION_LOST" });
      }
      return;
    }
    try {
      await originalOperation.assertHeld("publication");
    } catch (error) {
      terminate(error);
      throw failure;
    }
    assertRunning();
  };
  // The ownership channel admits one request at a time, so concurrent callers
  // queue here. Every caller still gets its own fresh assertion, and after a real
  // loss assertRunning rejects everything still queued.
  let queue = Promise.resolve();
  const assertOwned = () => {
    const result = queue.then(assertOwnedNow);
    queue = result.catch(() => {});
    return result;
  };
  return {
    signal: controller.signal,
    requireLiveOwnership: Boolean(originalOperation) || requireOriginalOperation,
    assertHeld: assertRunning,
    assertOwned,
    close() {
      signalSource.off("SIGTERM", onSigterm);
      signalSource.off("SIGINT", onSigint);
      if (ownsOriginalOperation) originalOperation?.close?.();
      terminate("Supervised Dropbox validation ended");
    },
  };
}

async function main() {
  installProviderRequestCounting();
  const args = parseDropboxSyncArgs(process.argv.slice(2));
  const configuredR2 = assertHistoryBackupSource(args.source_root);
  assertHistoryBackupDestination(args.dest_root);
  assertHistoryBackupRemotes({ rcloneBin: args.rclone_bin, dropbox: true });
  const backupLock = requireLockedHistoryBackupMutation({
    dryRun: args.dry_run,
    env: process.env,
  });
  const startedAt = new Date().toISOString();
  const inventoryResult = readJsonRequired(
    args.rclone_bin,
    args.source_root,
    inventoryRootKey(args),
  );
  const inventoryRoot = validateHierarchicalInventoryRoot(
    inventoryResult.parsed,
    {
      validateTimeseriesBindingPacks:
        args.timeseries_binding_backup_mode !== "individual",
    },
  );

  const generation = resolveObservationHistoryGeneration(process.env);
  assertSelectedBackupInventory(generation, inventoryRoot);
  const runManifestInventoryPointer =
    inventoryRoot.global_units.observation_run_manifests;
  const runManifestInventoryResult = readJsonRequired(
    args.rclone_bin,
    args.source_root,
    runManifestInventoryPointer.inventory_shard_key,
  );
  const runManifestInventoryShard =
    validateObservationRunManifestInventoryShard(
      runManifestInventoryResult.parsed,
    );
  for (const unit of runManifestInventoryShard.units) assertObservationHistoryGenerationKey(generation, unit.relative_path, "runs");
  const actualRunManifestShardHash = sha256Hex(
    stableJson(runManifestInventoryShard),
  );
  if (actualRunManifestShardHash !== runManifestInventoryPointer.content_hash) {
    throw new Error(
      `Observation run manifest inventory shard hash mismatch: `
      + `root=${runManifestInventoryPointer.content_hash} `
      + `actual=${actualRunManifestShardHash}`,
    );
  }

  const existingStateResult = readJsonMaybe(
    args.rclone_bin,
    args.dest_root,
    stateRootKey(args),
    DROPBOX_READ_RETRY,
  );
  let stateRoot = validateHierarchicalStateRoot(
    existingStateResult?.parsed || emptyHierarchicalStateRoot(args.state_root_prefix, generation),
    args.state_root_prefix,
    generation,
  );

  assertSelectedBackupState(generation, stateRoot);
  stateRoot.observation_generation = generation.version;
  let retirement = null;
  let retirementContinuation = null;
  let checkpointPublication = null;
  let publicationReference = null;
  const retirementPreparation = Boolean(args.retirement_mirror_journal && !args.prune_stale_parquet);
  let combinedRetirement = null;
  let combinedDeferredLatest = null;
  const combinedDeferredPruneDays = [];
  if (args.retirement_combined_plan) {
    const planPath = await canonicalEvidenceFile(args.retirement_combined_plan);
    const combinedEnvelope = JSON.parse(fs.readFileSync(planPath, "utf8"));
    const combinedPlan = authenticateCombinedPlan(combinedEnvelope, args.retirement_combined_sha256);
    requireThat(await combinedCodeIdentity() === combinedPlan.code_sha256,
      "Code changed after the reviewed combined PLAN; make and review a new PLAN");
    const journalPath = await canonicalEvidenceFile(args.retirement_combined_journal);
    if (journalPath !== path.resolve(args.retirement_combined_journal)) {
      throw new Error("Combined retirement journal must be a canonical path");
    }
    const journal = await readCombinedJournal(journalPath, combinedEnvelope, args.retirement_combined_sha256, planPath);
    assertCombinedJournalExecutionContext({ journal, planPath, approvedSha256: args.retirement_combined_sha256,
      executionApproval: args.retirement_execution_approval, lockContext: backupLock });
    await authenticateCombinedEvidenceBundle({ plan: combinedPlan, planPath, journalPath });
    const plan = combinedPlan.mirror;
    if (generation.version !== "v3" || combinedPlan.observation_generation !== generation.version ||
        plan.observation_generation !== generation.version ||
        args.inventory_root_prefix !== generation.backup_inventory_prefix ||
        args.state_root_prefix !== generation.backup_state_prefix ||
        args.timeseries_binding_backup_mode !== combinedPlan.backup_profile.timeseries_binding_backup_mode ||
        args.observation_parquet_copy_mode !== combinedPlan.backup_profile.observation_parquet_copy_mode ||
        combinedPlan.destination !== args.dest_root || plan.destination !== args.dest_root ||
        !equal(plan.target, { endpoint: configuredR2.endpoint, bucket: configuredR2.bucket, region: configuredR2.region }) ||
        !equal(combinedPlan.source, plan.source) || !equal(combinedPlan.target, plan.target) ||
        !existingStateResult || sha256Hex(existingStateResult.text) !== plan.predecessor.checkpoint_sha256 ||
        inventoryRoot.observations.source_root_hash !== plan.source.root_content_hash ||
        inventoryRoot.global_units.observations_timeseries_latest.sha256 !== plan.source.latest_global.sha256 ||
        sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.source_root, generation.observations_root_key))) !== plan.source.canonical_root.sha256 ||
        sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.source_root, generation.observations_timeseries_latest_key))) !== plan.source.latest_global.sha256) {
      throw new Error("Combined retirement plan no longer matches selected R2, Dropbox or checkpoint authority");
    }
    if (!process.connected || typeof process.send !== "function") {
      throw new Error("Combined retirement sync requires the live original-session assertion channel");
    }
    const originalOperation = createPruneOriginalOperation({ runId: backupLock.run_id, nonce: backupLock.nonce });
    const lockAdapter = createSupervisedDropboxLockAdapter(process, { originalOperation });
    try {
      const diagnostics = { dropbox_requests: 0, r2_get_requests: 0, r2_head_requests: 0, r2_get_bytes: 0 };
      const api = dropboxTransport(args.dest_root, process.env, lockAdapter, diagnostics);
      const destinationRootId = (await api.rootIdentity()).folder_id;
      if (destinationRootId !== combinedPlan.destination_root_id ||
          !equal(plan.predecessor_provider_pins, { canonical_root: await api.head(generation.observations_root_key, true),
            latest_global: await api.head(generation.observations_timeseries_latest_key, true),
            checkpoint: await api.head(mirrorCheckpointKey, true) })) {
        throw new Error("Combined retirement Dropbox root or predecessor identities changed after PLAN");
      }
      const origin = createOrigin(resolveHistoryBackupR2(process.env), publicationTrackingEnabled(process.env),
        { endpoint: configuredR2.endpoint, bucket: configuredR2.bucket, region: configuredR2.region }, lockAdapter,
        diagnostics, "verify", null);
      await assertAuthorityCurrent(origin, { canonical_root: plan.source.canonical_root,
        latest_global: plan.source.latest_global, control: plan.source.control },
      "R2 root, latest registry or publication-control authority changed after combined PLAN");
      retirement = await validateRetiredCheckpointAdmission({ plan, inventory: inventoryRoot, stateRoot,
        stateRootPrefix: args.state_root_prefix, observationsPrefix: generation.observations_prefix,
        checkpointSha256: sha256Hex(existingStateResult.text),
        loadCheckpointMonth(key) { return rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, key), DROPBOX_READ_RETRY); },
        loadMonth(month) {
          const shard = validateObservationMonthInventoryShard(readJsonRequired(args.rclone_bin, args.source_root,
            month.inventory_shard_key).parsed);
          assertSelectedObservationInventoryShard(generation, shard);
          return shard;
        },
        loadSourceMonthManifest(month) { return readJsonRequired(args.rclone_bin, args.source_root, month.manifest_key).parsed; },
      });
      combinedCheckpointBuffer = new Map();
      args.combinedRetirementDeferredPrune = true;
      combinedRetirement = { plan: combinedPlan, envelope: combinedEnvelope, planPath, journalPath, api, lockAdapter, diagnostics };
    } catch (error) {
      lockAdapter.close();
      throw error;
    }
  } else if (args.retirement_mirror_journal) {
    const mirrorJournal = await readMirrorJournal(args.retirement_mirror_journal, args.retirement_mirror_sha256);
    if (mirrorJournal.terminal !== "mirror_completed" || mirrorJournal.journal_sha256 !== args.retirement_mirror_journal_sha256) {
      throw new Error("Mirror journal is incomplete or its approved file digest differs");
    }
    const plan = mirrorJournal.plan;
    await verifyMirrorJournalChain(plan);
    if (!equal(plan.target, { endpoint: configuredR2.endpoint, bucket: configuredR2.bucket, region: configuredR2.region })) {
      throw new Error("Retirement source target differs from configured source");
    }
    await assertDistinctEvidenceFiles(mirrorJournal.journal_path, args.retirement_cleanup_receipt,
      args.retirement_continuation_receipt, args.retirement_preparation_evidence, args.retirement_final_resume_evidence, ...plan.chain.map(row => row.path));
    const evidenceOutput = path.resolve(args.retirement_checkpoint_evidence_out);
    const outputExists = fs.lstatSync(evidenceOutput, { throwIfNoEntry: false });
    if (outputExists || (args.report_out && fs.lstatSync(path.resolve(args.report_out), { throwIfNoEntry: false })) ||
      fs.realpathSync(path.dirname(evidenceOutput)) !== path.dirname(evidenceOutput) ||
      evidenceOutput === path.resolve(args.report_out) || evidenceOutput.startsWith(plan.archive.root + path.sep)) {
      throw new Error("Retirement checkpoint evidence output must be a new canonical file outside the archive");
    }
    const lockAdapter = createSupervisedDropboxLockAdapter(process, { requireOriginalOperation: false });
    try {
      const api = dropboxTransport(args.dest_root, process.env, lockAdapter, { dropbox_requests: 0 });
      const destinationRootId = (await api.rootIdentity()).folder_id;
      if (plan.destination_root_id && destinationRootId !== plan.destination_root_id) throw new Error("Mirror provider root changed");
      const mirrorOperation = { journal_path: mirrorJournal.journal_path, journal_sha256: mirrorJournal.journal_sha256,
        approved_sha256: args.retirement_mirror_sha256, plan_sha256: args.retirement_mirror_sha256,
        operation: mirrorJournal.header.original_operation };
      if (plan.deferred.length && !retirementPreparation && !args.retirement_continuation_receipt) {
        throw new Error("Deferred retirement Parquet requires its independent continuation receipt before backup completion");
      }
      if (!plan.deferred.length && (retirementPreparation || args.retirement_continuation_receipt)) throw new Error("No deferred retirement Parquet; independent original cleanup verification is required");
      if (generation.version !== "v3" || args.state_root_prefix !== generation.backup_state_prefix ||
        plan.destination !== args.dest_root || !existingStateResult ||
        sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.source_root, generation.observations_root_key))) !== plan.source.canonical_root.sha256 ||
        sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.source_root, generation.observations_timeseries_latest_key))) !== plan.source.latest_global.sha256) {
        throw new Error("Retirement receipt does not match current backup source or destination");
      }
      const mirrorJournalSha256 = mirrorJournal.journal_sha256;
      if (args.retirement_continuation_receipt) retirementContinuation = await readMirrorContinuationReceipt(
        args.retirement_continuation_receipt, args.retirement_continuation_sha256, {
          mirrorPlan: plan,
          mirrorJournalPath: args.retirement_mirror_journal,
          mirrorJournalSha256,
        });
      const checkedMirror = await verifyMirrorBeforeBackup(plan, {
        continuation: retirementContinuation,
        list(key) {
          const listed = runRclone(args.rclone_bin, ["lsjson", joinTargetPath(args.dest_root, key), "--recursive", "--files-only",
            "--hash", "--hash-type", "dropbox"], { allow_failure: true });
          if (!listed.status) return JSON.parse(listed.stdout);
          if (isRcloneNotFoundMessage(listed.stderr)) return [];
          throw new Error(`Cannot verify retirement mirror listing under ${key}`);
        },
        read: key => rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, key), DROPBOX_READ_RETRY),
      });
      const resumeReference = args.retirement_final_resume_evidence ? {
        path: await canonicalEvidenceFile(args.retirement_final_resume_evidence), sha256: args.retirement_final_resume_sha256 } : null;
      const providerAuthorityMatches = async (key, expected) => {
        const actual = await api.head(key, true);
        return equal(actual, expected) || (resumeReference && actual.id === expected.id && actual.hash !== expected.hash &&
          checkedMirror.authorityStates.get(key) === "successor");
      };
      let cleanup = null;
      let preparationReference = args.retirement_preparation_evidence ? {
        path: await canonicalEvidenceFile(args.retirement_preparation_evidence), sha256: args.retirement_preparation_sha256 } : null;
      const observedCheckpointSha256 = sha256Hex(existingStateResult.text);
      let inputCheckpointSha256 = observedCheckpointSha256;
      if (retirementContinuation) {
        const { report: receipt, plan: continuationPlan, journal } = retirementContinuation;
        if (receipt.destination_root_id !== destinationRootId || (!resumeReference && receipt.checkpoint.sha256 !== inputCheckpointSha256) ||
          !await providerAuthorityMatches(generation.observations_root_key, receipt.current_root_identity) ||
          !await providerAuthorityMatches(generation.observations_timeseries_latest_key, receipt.current_latest_identity)) {
          throw new Error("Continuation cleanup receipt no longer matches current provider or checkpoint identity");
        }
        await verifyObservedSchedule(api, journal, plan, lockAdapter, null, resumeReference ? checkedMirror : null);
        cleanup = { kind: "continuation", path: await canonicalEvidenceFile(args.retirement_continuation_receipt),
          sha256: args.retirement_continuation_sha256 };
        preparationReference = continuationPlan.preparation_evidence;
      } else if (!retirementPreparation) {
        if (plan.deferred.length) throw new Error("Deferred retirement requires continuation verification");
        const receipt = await readMirrorCleanupReceipt(args.retirement_cleanup_receipt, args.retirement_cleanup_sha256, mirrorJournal);
        if (receipt.destination_root_id !== destinationRootId || (!resumeReference && receipt.checkpoint_sha256 !== inputCheckpointSha256) ||
          !await providerAuthorityMatches(generation.observations_root_key, receipt.current_root_identity) ||
          !await providerAuthorityMatches(generation.observations_timeseries_latest_key, receipt.current_latest_identity)) {
          throw new Error("Original cleanup verification no longer matches current provider or checkpoint identity");
        }
        for (const [base, approved] of Object.entries(receipt.inventories)) {
          const actual = await api.inventoryFolder(base);
          const expected = new Map([approved?.root, ...(approved?.entries ?? [])].filter(Boolean).map(row => [row.key, row]));
          for (const row of [actual?.root, ...(actual?.entries ?? [])].filter(Boolean)) {
            if (!equal(row, expected.get(row.key)) && !(resumeReference && approvedProviderSuccessor(row, expected.get(row.key), checkedMirror))) {
              throw new Error(`Independent original cleanup inventory changed: ${base}`);
            }
            expected.delete(row.key);
          }
          if (expected.size) {
            throw new Error(`Independent original cleanup inventory changed: ${base}`);
          }
        }
        cleanup = { kind: "mirror", path: await canonicalEvidenceFile(args.retirement_cleanup_receipt), sha256: args.retirement_cleanup_sha256 };
      }
      let preparation = !resumeReference && preparationReference ? readRetirementCheckpointEvidence(preparationReference, {
        plan, mirrorOperation, destinationRootId, inventory: inventoryResult.parsed, checkpointSha256: inputCheckpointSha256,
        allowPending: retirementPreparation }) : null;
      if (resumeReference) {
        preparation = readRetirementCheckpointEvidence(resumeReference, { plan, mirrorOperation, destinationRootId,
          inventory: inventoryResult.parsed, checkpointSha256: inputCheckpointSha256, phase: "final", cleanup, allowPending: true });
        if (preparation.retirement_converged || !equal(preparation.previous_preparation, preparationReference)) {
          throw new Error("Final resume evidence is converged or has different preparation authority; use independent verification or reviewed settlement");
        }
      }
      if (retirementPreparation && !preparation && plan.predecessor_provider_pins &&
        !equal(plan.predecessor_provider_pins, {
          canonical_root: await api.head(generation.observations_root_key, true),
          latest_global: await api.head(generation.observations_timeseries_latest_key, true),
          checkpoint: await api.head(stateRootKey(args), true),
        })) throw new Error("Original Dropbox provider pins changed before preparation");
      if ((retirementPreparation || resumeReference) && preparation && preparation.checkpoint_sha256 !== observedCheckpointSha256) {
        // The verified owner wrote its intent and all referenced children before
        // an interrupted root publication. Resume through the ordinary owner,
        // using only the exact intended root whose shards are validated below.
        stateRoot = validateHierarchicalStateRoot(preparation.checkpoint_state, args.state_root_prefix, generation);
        assertSelectedBackupState(generation, stateRoot);
        inputCheckpointSha256 = preparation.checkpoint_sha256;
      }
      checkpointPublication = { kind: "retirement_checkpoint_publication", schema_version: 1,
        phase: retirementPreparation ? "preparation" : "final", original_mirror: mirrorOperation,
        r2_retirement_evidence: { input: plan.input, chain: plan.chain }, target: plan.target, destination: plan.destination,
        destination_root_id: destinationRootId, source: plan.source, generation: generation.version,
        operation: { owner: backupLock.owner, run_id: backupLock.run_id, logical_identity: backupLock.logical_identity,
          class_id: backupLock.class_id, object_id: backupLock.object_id, lock_nonce_sha256: sha256Hex(backupLock.nonce), acquired: backupLock.acquired, outcome: backupLock.outcome },
        predecessor_checkpoint_sha256: plan.predecessor.checkpoint_sha256, input_checkpoint_sha256: inputCheckpointSha256, observed_checkpoint_sha256: observedCheckpointSha256,
        previous_preparation: preparationReference, previous_final: resumeReference, cleanup, inventory_sha256: sha256Hex(stableJson(inventoryResult.parsed)) };
      const dirs = new Map();
      for (const entry of plan.deletes) {
        const parent = path.posix.dirname(entry.key);
        if (!dirs.has(parent)) dirs.set(parent, new Set(rcloneLsjsonRecursive(args.rclone_bin,
          joinTargetPath(args.dest_root, parent), { hash: false, maxDepth: 1 }).map(item => item.Path)));
        if (dirs.get(parent).has(path.posix.basename(entry.key))) throw new Error(`Retired mirror object is not absent: ${entry.key}`);
      }
      retirement = await validateRetiredCheckpointAdmission({ plan, inventory: inventoryRoot, stateRoot, preparation,
        stateRootPrefix: args.state_root_prefix, observationsPrefix: generation.observations_prefix,
        loadCheckpointMonth(key) { return rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, key), DROPBOX_READ_RETRY); },
        checkpointSha256: inputCheckpointSha256, loadMonth(month) {
          const shard = validateObservationMonthInventoryShard(readJsonRequired(args.rclone_bin, args.source_root,
            month.inventory_shard_key).parsed);
          assertSelectedObservationInventoryShard(generation, shard);
          return shard;
        }, loadSourceMonthManifest(month) {
          return readJsonRequired(args.rclone_bin, args.source_root, month.manifest_key).parsed;
        } });
      lockAdapter.assertHeld();
    } finally {
      lockAdapter.close();
    }
  }

  const publishStateRoot = (payload, dryRun = args.dry_run, retirementConverged = false) => {
    if (checkpointPublication) {
      const text = stableJson(payload);
      const normalized = validateHierarchicalStateRoot(JSON.parse(text), args.state_root_prefix, generation);
      publicationReference = writeRetirementCheckpointEvidence(args.retirement_checkpoint_evidence_out, {
        ...checkpointPublication, checkpoint_sha256: sha256Hex(text), checkpoint_state: JSON.parse(text), protected_checkpoint_sha256: protectedCheckpoint(normalized),
        retirement_converged: retirementConverged,
      });
    }
    const result = uploadJson({ rcloneBin: args.rclone_bin, root: args.dest_root, relativePath: stateRootKey(args), payload, dryRun });
    if (checkpointPublication && sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, stateRootKey(args)), DROPBOX_READ_RETRY)) !== result.hash) {
      throw new Error("Retirement checkpoint publication did not verify; retain evidence for settlement");
    }
    return result;
  };

  const report = {
    ok: true,
    observation_generation: generation.version,
    started_at: startedAt,
    completed_at: null,
    dry_run: args.dry_run,
    observation_parquet_copy_mode: args.observation_parquet_copy_mode,
    observation_parquet_copy_mode_source:
      args.observation_parquet_copy_mode_explicit ? "explicit" : "defaulted",
    timeseries_binding_backup_mode: args.timeseries_binding_backup_mode,
    timeseries_binding_packs_only: args.timeseries_binding_packs_only,
    source_root: args.source_root,
    dest_root: args.dest_root,
    inventory_root_key: inventoryRootKey(args),
    state_root_key: stateRootKey(args),
    fresh_start: existingStateResult === null,
    max_days_per_run: args.max_days_per_run,
    force_prune_max_days_per_run: args.force_prune_max_days_per_run,
    checkpoint_batch_units: args.checkpoint_batch_units,
    checkpoint_flush_seconds: args.checkpoint_flush_seconds,
    observations: {
      source_root_hash: inventoryRoot.observations.source_root_hash,
      processed_source_root_hash:
        stateRoot.observations.processed_source_root_hash,
      years_skipped: 0,
      months_skipped: 0,
      months_inspected: 0,
      days_candidates: 0,
      days_copied: 0,
      days_dry_run: 0,
      day_list: [],
      changed_days_selected: [],
      hierarchy_files_copied: [],
      state_shards_written: 0,
      checkpoint_flush_count: 0,
      incomplete_months: [],
      incomplete_years: [],
    },
    observation_parquet: {
      mode: args.observation_parquet_copy_mode,
      mode_source:
        args.observation_parquet_copy_mode_explicit ? "explicit" : "defaulted",
      reused_count: 0,
      reused_bytes: 0,
      copy_required_count:
        args.observation_parquet_copy_mode === "reuse_matching" ? 0 : null,
      copy_required_bytes:
        args.observation_parquet_copy_mode === "reuse_matching" ? 0 : null,
      copied_bytes: null,
      copied_bytes_measurement: "not_available_from_complete_prefix_rclone_copy",
      fallback_count:
        args.observation_parquet_copy_mode === "reuse_matching" ? 0 : null,
      fallback_reasons: {},
      planning_errors: [],
    },
    timeseries_binding: null,
    timeseries_binding_packs: null,
    core: null,
    run_manifests: {
      listed: runManifestInventoryShard.units.length,
      candidates: 0,
      copied: 0,
      dry_run: 0,
      complete: false,
    },
    latest_timeseries: {
      source_path:
        inventoryRoot.global_units.observations_timeseries_latest.relative_path,
      sha256: inventoryRoot.global_units.observations_timeseries_latest.sha256,
      byte_size:
        inventoryRoot.global_units.observations_timeseries_latest.byte_size,
      candidate: false,
      skipped: false,
      copied: false,
      dry_run: false,
      destination_missing: false,
      verification_status: "pending",
      processed_source_identity: null,
      incomplete: true,
      error: null,
    },
    verification: {
      active: false,
      source_root_hash: null,
      processed_source_root_hash: null,
      connector_manifests_inventoried: 0,
      connector_manifests_copied: 0,
      connector_manifests_reused: 0,
      connector_manifest_bytes_copied: 0,
      changed_connector_ids: [],
      latest_key: null,
      latest_copied: false,
      latest_reused: false,
      complete: true,
      error: null,
    },
    prune: {
      enabled: args.prune_stale_parquet,
      force_recheck: args.force_prune_recheck,
      force_prune_max_days_per_run: args.force_prune_max_days_per_run,
      current_days_considered: 0,
      eligible_days: 0,
      excluded_current_source_identity_not_accepted: 0,
      never_successfully_audited_eligible_before: 0,
      never_successfully_audited_eligible_after: 0,
      selected_days: [],
      oldest_successful_audit_at_before: null,
      oldest_successful_audit_at_after: null,
      deleted_count: 0,
      forced_deleted_count: 0,
      dry_run_delete_count: 0,
      forced_days_audited: 0,
      forced_successfully_audited_days: 0,
      forced_dry_run_days: 0,
      forced_failed_days: 0,
      forced_failures: [],
      forced_results: [],
      audit_checkpoint_updates_recorded: 0,
      normal_copy_audit_checkpoints_refreshed: 0,
      normal_copy_refreshed_days_excluded_from_forced_selection: 0,
      audit_state_shards_written: 0,
      audit_checkpoint_flush_count: 0,
      dry_run_checkpoint_updates_suppressed: args.dry_run,
      manifest_backed_divergence_count: 0,
      manifest_backed_divergent_days: [],
    },
  };

  const pruneAuditStore = createObservationPruneAuditStore(args, report);
  let copiedDayBudget = args.max_days_per_run;
  let stateRootDirty = existingStateResult === null;

  if (args.timeseries_binding_packs_only) {
    try {
      const packSync = syncTimeseriesBindingPackDomain({
        args,
        inventoryRoot,
        stateRoot,
      });
      report.timeseries_binding = {
        mode: "pack",
        skipped: true,
        reason: "isolated_pack_transport_proof",
      };
      report.timeseries_binding_packs = packSync.report;
      stateRootDirty = stateRootDirty || packSync.state_root_dirty;
    } catch (error) {
      if (!args.dry_run) {
        publishStateRoot(stateRoot, false);
      }
      throw error;
    }
    if (stateRootDirty) {
      publishStateRoot(stateRoot, args.dry_run);
    }
    report.completed_at = new Date().toISOString();
    report.complete = report.timeseries_binding_packs.complete;
    report.ok = true;
    writeReport(args.report_out, report);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  for (const inventoryYear of inventoryRoot.observations.years) {
    const existingStateYear = stateYearEntry(stateRoot, inventoryYear.year);
    if (
      existingStateYear?.processed_source_year_hash
      === inventoryYear.content_hash
    ) {
      report.observations.years_skipped += 1;
      continue;
    }

    for (const inventoryMonth of inventoryYear.months) {
      const existingSummary = stateMonthEntry(
        stateRoot,
        inventoryYear.year,
        inventoryMonth.month,
      );
      if (
        existingSummary?.processed_source_month_hash
        === inventoryMonth.content_hash
      ) {
        report.observations.months_skipped += 1;
        continue;
      }

      report.observations.months_inspected += 1;
      const inventoryShardResult = readJsonRequired(
        args.rclone_bin,
        args.source_root,
        inventoryMonth.inventory_shard_key,
      );
      const inventoryShard = validateObservationMonthInventoryShard(
        inventoryShardResult.parsed,
      );
      assertSelectedObservationInventoryShard(resolveObservationHistoryGeneration(process.env), inventoryShard);
      if (inventoryShard.source_month_hash !== inventoryMonth.content_hash) {
        throw new Error(
          `Inventory month shard hash mismatch for `
          + `${inventoryYear.year}-${inventoryMonth.month}`,
        );
      }

      const monthStateRelativePath = stateMonthKey(
        args,
        inventoryYear.year,
        inventoryMonth.month,
      );
      const monthStateResult = readJsonMaybe(
        args.rclone_bin,
        args.dest_root,
        monthStateRelativePath,
        DROPBOX_READ_RETRY,
      );
      let monthState = monthStateResult
        ? validateObservationMonthState(
          monthStateResult.parsed,
          inventoryYear.year,
          inventoryMonth.month,
        )
        : validateObservationMonthState(
          null,
          inventoryYear.year,
          inventoryMonth.month,
        );
      const precedingMonthState = snapshotPrecedingObservationMonthState(
        monthState,
      );

      let monthStateDirty = monthStateResult === null;
      let dirtyUnits = 0;
      let lastFlushAt = Date.now();

      const flushMonthState = ({ force = false } = {}) => {
        if (!monthStateDirty) return null;
        const elapsedMs = Date.now() - lastFlushAt;
        const due = force
          || dirtyUnits >= args.checkpoint_batch_units
          || elapsedMs >= args.checkpoint_flush_seconds * 1_000;
        if (!due) return null;
        const write = uploadJson({
          rcloneBin: args.rclone_bin,
          root: args.dest_root,
          relativePath: monthStateRelativePath,
          payload: monthState,
          dryRun: args.dry_run,
        });
        report.observations.checkpoint_flush_count += 1;
        if (write.written) report.observations.state_shards_written += 1;
        upsertStateMonthSummary(stateRoot, {
          year: inventoryYear.year,
          month: inventoryMonth.month,
          stateShardKey: monthStateRelativePath,
          processedSourceMonthHash: monthState.processed_source_month_hash,
          stateShardHash: write.hash,
        });
        stateRootDirty = true;
        monthStateDirty = false;
        dirtyUnits = 0;
        lastFlushAt = Date.now();
        return write;
      };

      const candidates = planObservationMonthCopies(monthState, inventoryShard);
      report.observations.days_candidates += candidates.length;
      for (const day of candidates) {
        if (args.max_days_per_run > 0 && copiedDayBudget <= 0) break;
        report.observations.changed_days_selected.push(day.day_utc);
        try {
          if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
          const result = copyAndVerifyObservationDay({
            args,
            day,
            monthStateResult,
            monthState: precedingMonthState,
            monthStateRelativePath,
            stateMonthSummary: existingSummary,
          });
          if (result.parquet) {
            report.observation_parquet.reused_count += result.parquet.reused_count;
            report.observation_parquet.reused_bytes += result.parquet.reused_bytes;
            report.observation_parquet.copy_required_count +=
              result.parquet.copy_required_count;
            report.observation_parquet.copy_required_bytes +=
              result.parquet.copy_required_bytes;
            report.observation_parquet.fallback_count += result.parquet.fallback_count;
            for (const [reason, count] of Object.entries(
              result.parquet.fallback_reasons,
            )) {
              report.observation_parquet.fallback_reasons[reason] =
                (report.observation_parquet.fallback_reasons[reason] || 0) + count;
            }
            report.observation_parquet.planning_errors.push(
              ...result.parquet.planning_errors.map((message) => ({
                day_utc: day.day_utc,
                message,
              })),
            );
          }
          if (result.prune) {
            report.prune.deleted_count += Number(
              result.prune.prune_deleted_count || 0,
            );
            report.prune.dry_run_delete_count += Number(
              result.prune.prune_dry_run_delete_count || 0,
            );
          }
          if (args.dry_run) {
            report.observations.days_dry_run += 1;
          } else {
            if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
            const copiedAt = new Date().toISOString();
            monthState = markObservationDayCopied(
              monthState,
              day,
              copiedAt,
            );
            monthStateDirty = true;
            dirtyUnits += 1;
            report.observations.days_copied += 1;
            if (result.verified && result.prune_deferred && combinedRetirement) {
              combinedDeferredPruneDays.push({ day, copiedAt });
            } else if (result.verified && result.prune && !retirementPreparation) {
              pruneAuditStore.recordSuccess(day, copiedAt, "normal_copy");
            }
          }
          report.observations.day_list.push(day.day_utc);
          if (args.max_days_per_run > 0) copiedDayBudget -= 1;
          flushMonthState();
          pruneAuditStore.flush();
        } catch (error) {
          flushMonthState({ force: true });
          pruneAuditStore.flush({ force: true });
          if (stateRootDirty && !args.dry_run) {
            publishStateRoot(stateRoot, false);
          }
          throw error;
        }
      }

      if (!args.dry_run && monthStateIsComplete(monthState, inventoryShard)) {
        if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
        copyAndVerifyJsonFile({
          rcloneBin: args.rclone_bin,
          sourceRoot: args.source_root,
          destRoot: args.dest_root,
          relativePath: inventoryMonth.manifest_key,
          dryRun: false,
        });
        report.observations.hierarchy_files_copied.push(
          inventoryMonth.manifest_key,
        );
        monthState = completeObservationMonthState(
          monthState,
          inventoryShard,
        );
        monthStateDirty = true;
        dirtyUnits += 1;
      }

      const write = flushMonthState({ force: true });
      if (!write && monthStateResult === null) {
        const migrationWrite = uploadJson({
          rcloneBin: args.rclone_bin,
          root: args.dest_root,
          relativePath: monthStateRelativePath,
          payload: monthState,
          dryRun: args.dry_run,
        });
        report.observations.checkpoint_flush_count += 1;
        if (migrationWrite.written) {
          report.observations.state_shards_written += 1;
        }
        upsertStateMonthSummary(stateRoot, {
          year: inventoryYear.year,
          month: inventoryMonth.month,
          stateShardKey: monthStateRelativePath,
          processedSourceMonthHash: monthState.processed_source_month_hash,
          stateShardHash: migrationWrite.hash,
        });
        stateRootDirty = true;
      }
      pruneAuditStore.flush({ force: true });

      if (
        monthState.processed_source_month_hash
        !== inventoryMonth.content_hash
      ) {
        report.observations.incomplete_months.push(
          `${inventoryYear.year}-${inventoryMonth.month}`,
        );
      }
    }

    if (!args.dry_run && yearIsComplete(stateRoot, inventoryYear)) {
      if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
      copyAndVerifyJsonFile({
        rcloneBin: args.rclone_bin,
        sourceRoot: args.source_root,
        destRoot: args.dest_root,
        relativePath: inventoryYear.manifest_key,
        dryRun: false,
      });
      report.observations.hierarchy_files_copied.push(
        inventoryYear.manifest_key,
      );
      setStateYearProcessedHash(
        stateRoot,
        inventoryYear.year,
        inventoryYear.content_hash,
      );
      stateRootDirty = true;
    } else if (!yearIsComplete(stateRoot, inventoryYear)) {
      report.observations.incomplete_years.push(inventoryYear.year);
    }
  }

  if (args.timeseries_binding_backup_mode !== "pack") {
    try {
      if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
      const bindingSync = syncTimeseriesBindingsToDropbox({
        inventoryRoot,
        stateRoot,
        stateRootPrefix: args.state_root_prefix,
        dryRun: args.dry_run,
        checkpointBatchUnits: args.checkpoint_batch_units,
        checkpointFlushSeconds: args.checkpoint_flush_seconds,
        readInventoryJson: (relativePath) => readSelectedInventoryJson(args, relativePath, "bindings"),
        readStateJsonMaybe: (relativePath) => readJsonMaybe(
          args.rclone_bin,
          args.dest_root,
          relativePath,
          DROPBOX_READ_RETRY,
        ),
        writeStateJson: (relativePath, payload) => uploadJson({
          rcloneBin: args.rclone_bin,
          root: args.dest_root,
          relativePath,
          payload,
          dryRun: args.dry_run,
        }),
        copyAndVerifyFile: (relativePath) => copyAndVerifyJsonFile({
          rcloneBin: args.rclone_bin,
          sourceRoot: args.source_root,
          destRoot: args.dest_root,
          relativePath,
          dryRun: args.dry_run,
        }),
      });
      report.timeseries_binding = bindingSync.report;
      stateRootDirty = stateRootDirty || bindingSync.state_root_dirty;
    } catch (error) {
      if (!args.dry_run) {
        publishStateRoot(stateRoot, false);
      }
      throw error;
    }
  } else {
    report.timeseries_binding = {
      mode: "pack",
      skipped: true,
      reason: "pack_only_mode",
      incomplete_ranges: [],
    };
  }

  if (args.timeseries_binding_backup_mode !== "individual") {
    try {
      if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
      const packSync = syncTimeseriesBindingPackDomain({
        args,
        inventoryRoot,
        stateRoot,
      });
      if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
      report.timeseries_binding_packs = packSync.report;
      stateRootDirty = stateRootDirty || packSync.state_root_dirty;
    } catch (error) {
      if (!args.dry_run) {
        publishStateRoot(stateRoot, false);
      }
      throw error;
    }
  } else {
    report.timeseries_binding_packs = {
      mode: "individual",
      skipped: true,
      required: false,
      complete: true,
    };
  }

  try {
    if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
    const coreSync = syncCoreToDropbox({
      inventoryRoot,
      stateRoot,
      stateRootPrefix: args.state_root_prefix,
      dryRun: args.dry_run,
      checkpointBatchUnits: args.checkpoint_batch_units,
      checkpointFlushSeconds: args.checkpoint_flush_seconds,
      readInventoryJson: (relativePath) => readSelectedInventoryJson(args, relativePath, "core"),
      readStateJsonMaybe: (relativePath) => readJsonMaybe(
        args.rclone_bin,
        args.dest_root,
        relativePath,
        DROPBOX_READ_RETRY,
      ),
      writeStateJson: (relativePath, payload) => uploadJson({
        rcloneBin: args.rclone_bin,
        root: args.dest_root,
        relativePath,
        payload,
        dryRun: args.dry_run,
      }),
      copyAndVerifyDay: (day) => copyAndVerifyCoreDay({ args, day }),
    });
    if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
    report.core = coreSync.report;
    stateRootDirty = stateRootDirty || coreSync.state_root_dirty;
  } catch (error) {
    if (!args.dry_run) {
      publishStateRoot(stateRoot, false);
    }
    throw error;
  }

  const runStateRelativePath = runManifestStateShardKey(args, stateRoot);
  const runStateResult = readJsonMaybe(
    args.rclone_bin,
    args.dest_root,
    runStateRelativePath,
    DROPBOX_READ_RETRY,
  );
  let runStateShard = runStateResult
    ? validateObservationRunManifestStateShard(runStateResult.parsed)
    : buildObservationRunManifestStateShard([]);
  const runStateMap = new Map(
    runStateShard.units.map((entry) => [entry.unit_key, entry]),
  );
  const nextRunStateUnits = [];
  for (const unit of runManifestInventoryShard.units) {
    const prior = runStateMap.get(unit.unit_key);
    if (prior?.hash === unit.hash) {
      nextRunStateUnits.push({ ...prior });
      continue;
    }
    report.run_manifests.candidates += 1;
    const copy = copyAndVerifyJsonFile({
      rcloneBin: args.rclone_bin,
      sourceRoot: args.source_root,
      destRoot: args.dest_root,
      relativePath: unit.relative_path,
      dryRun: args.dry_run,
    });
    nextRunStateUnits.push({
      unit_key: unit.unit_key,
      hash: unit.hash,
      copied_at: args.dry_run ? null : new Date().toISOString(),
    });
    if (args.dry_run) report.run_manifests.dry_run += 1;
    else report.run_manifests.copied += 1;
    if (!copy.verified && !args.dry_run) {
      throw new Error(`Run manifest verification failed: ${unit.relative_path}`);
    }
  }
  runStateShard = buildObservationRunManifestStateShard(nextRunStateUnits);
  const allRunUnitsComplete = runManifestInventoryShard.units.every(
    (unit) => nextRunStateUnits.find(
      (entry) => entry.unit_key === unit.unit_key && entry.hash === unit.hash,
    ),
  );
  if (allRunUnitsComplete) {
    runStateShard.processed_source_hash =
      runManifestInventoryPointer.content_hash;
  }
  report.run_manifests.complete =
    runStateShard.processed_source_hash === runManifestInventoryPointer.content_hash;
  const runStateWrite = uploadJson({
    rcloneBin: args.rclone_bin,
    root: args.dest_root,
    relativePath: runStateRelativePath,
    payload: runStateShard,
    dryRun: args.dry_run,
  });
  stateRoot.global_units.observation_run_manifests = {
    state_shard_key: runStateRelativePath,
    processed_source_hash: runStateShard.processed_source_hash,
    state_shard_hash: runStateWrite.hash,
  };
  stateRootDirty = true;

  const latestInventory =
    inventoryRoot.global_units.observations_timeseries_latest;
  const previousLatestState = validateLatestTimeseriesState(
    stateRoot.global_units.observations_timeseries_latest,
  );
  const latestDestinationExists = remoteFileExists(
    args.rclone_bin,
    args.dest_root,
    latestInventory.relative_path,
    DROPBOX_READ_RETRY,
  );
  const latestIdentityMatches = previousLatestState.verified
    && previousLatestState.source_relative_path === latestInventory.relative_path
    && previousLatestState.processed_source_sha256 === latestInventory.sha256
    && previousLatestState.byte_size === latestInventory.byte_size;
  report.latest_timeseries.destination_missing = !latestDestinationExists;
  report.latest_timeseries.candidate =
    !latestIdentityMatches || !latestDestinationExists;

  if (!report.latest_timeseries.candidate) {
    report.latest_timeseries.skipped = true;
    report.latest_timeseries.verification_status = "previously_verified";
    report.latest_timeseries.incomplete = false;
  } else if (combinedRetirement) {
    // Hold the latest registry at its predecessor until the combined
    // publication plan is durable; it is copied as part of that plan.
    combinedDeferredLatest = { latestInventory };
    report.latest_timeseries.deferred_for_combined = true;
    report.latest_timeseries.verification_status = "deferred_for_combined_publication";
    report.latest_timeseries.incomplete = false;
  } else {
    try {
      const copy = copyAndVerifyJsonFile({
        rcloneBin: args.rclone_bin,
        sourceRoot: args.source_root,
        destRoot: args.dest_root,
        relativePath: latestInventory.relative_path,
        dryRun: args.dry_run,
      });
      if (
        copy.source_hash !== latestInventory.sha256
        || copy.source_size !== latestInventory.byte_size
      ) {
        throw new Error(
          `Latest-timeseries source identity mismatch: `
          + `inventory=${latestInventory.sha256}/${latestInventory.byte_size} `
          + `source=${copy.source_hash}/${copy.source_size}`,
        );
      }
      if (args.dry_run) {
        report.latest_timeseries.dry_run = true;
        report.latest_timeseries.verification_status = "dry_run_not_verified";
      } else if (!copy.verified) {
        throw new Error(
          `Latest-timeseries verification failed: ${latestInventory.relative_path}`,
        );
      } else {
        markLatestTimeseriesProcessed(
          stateRoot,
          latestInventory,
          new Date().toISOString(),
        );
        stateRootDirty = true;
        report.latest_timeseries.copied = true;
        report.latest_timeseries.verification_status = "verified";
        report.latest_timeseries.incomplete = false;
      }
    } catch (error) {
      report.latest_timeseries.verification_status = "failed";
      report.latest_timeseries.error = error instanceof Error
        ? error.message
        : String(error);
    }
  }

  const processedLatestState = validateLatestTimeseriesState(
    stateRoot.global_units.observations_timeseries_latest,
  );
  report.latest_timeseries.processed_source_identity = {
    source_path: processedLatestState.source_relative_path,
    sha256: processedLatestState.processed_source_sha256,
    byte_size: processedLatestState.byte_size,
    copied_at: processedLatestState.copied_at,
    verified: processedLatestState.verified,
  };

  if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
  const verificationSync = syncVerificationDomain({
    args,
    inventoryRoot,
    stateRoot,
  });
  if (combinedRetirement) await combinedRetirement.lockAdapter.assertOwned();
  report.verification = verificationSync.report;
  stateRootDirty = stateRootDirty || verificationSync.state_root_dirty;

  const retirementReady = !retirement || (report.observations.incomplete_months.length === 0 &&
    report.observations.incomplete_years.length === 0 && report.timeseries_binding.incomplete_ranges.length === 0 &&
    report.timeseries_binding_packs.complete && report.core.complete && report.run_manifests.complete &&
    !report.latest_timeseries.incomplete && report.verification.complete);
  if (!args.dry_run && allYearsComplete(stateRoot, inventoryRoot) && retirementReady) {
    const copyRoot = () => {
      copyAndVerifyJsonFile({
        rcloneBin: args.rclone_bin,
        sourceRoot: args.source_root,
        destRoot: args.dest_root,
        relativePath: inventoryRoot.observations.source_root_manifest_key,
        dryRun: false,
      });
      report.observations.hierarchy_files_copied.push(inventoryRoot.observations.source_root_manifest_key);
    };
    if (retirement && !retirementPreparation && combinedRetirement) {
      const combinedPlan = combinedRetirement.plan;
      const plan = combinedPlan.mirror;
      const journalPath = combinedRetirement.journalPath;
      const approvedSha256 = args.retirement_combined_sha256;
      const { api, lockAdapter, diagnostics } = combinedRetirement;
      const allowedAuditPeriods = combinedCheckpointAuditPeriods(combinedPlan);
      for (const { day } of combinedDeferredPruneDays) {
        requireThat(allowedAuditPeriods.has(day.day_utc.slice(0, 7)),
          `Copied day is outside the approved combined retirement checkpoint scope: ${day.day_utc}`);
      }
      await lockAdapter.assertOwned();
      const combinedCleanup = await applyUnifiedCleanup({ plan: combinedPlan, api,
        mirror: null, journalPath, lock: lockAdapter, diagnostics,
        readSourceManifest: key => rcloneCat(args.rclone_bin, joinTargetPath(args.source_root, key)) });
      for (const { day, copiedAt } of combinedDeferredPruneDays) {
        await lockAdapter.assertOwned();
        const prune = pruneStaleParquetForUnit({
          rcloneBin: args.rclone_bin,
          manifestRootPath: joinTargetPath(args.source_root, day.relative_path),
          destUnitPath: joinTargetPath(args.dest_root, day.relative_path),
          unitRelativePath: day.relative_path,
          dryRun: false,
          manifestReadListRetryOptions: null,
          destinationReadListRetryOptions: DROPBOX_READ_RETRY,
          deleteRetryOptions: DROPBOX_WRITE_RETRY,
        });
        await lockAdapter.assertOwned();
        report.prune.deleted_count += Number(prune.prune_deleted_count || 0);
        if (!retirementPreparation) pruneAuditStore.recordSuccess(day, copiedAt, "normal_copy");
      }
      pruneAuditStore.flush({ force: true });
      if (combinedDeferredLatest) {
        markLatestTimeseriesProcessed(stateRoot, combinedDeferredLatest.latestInventory, new Date().toISOString());
        stateRootDirty = true;
      }
      await lockAdapter.assertOwned();
      const checkpointKey = stateRootKey(args);
      const actualCheckpointBefore = rcloneCatMaybe(args.rclone_bin,
        joinTargetPath(args.dest_root, checkpointKey), DROPBOX_READ_RETRY);
      if (!actualCheckpointBefore.found ||
          sha256Hex(actualCheckpointBefore.text) !== plan.predecessor.checkpoint_sha256) {
        throw new Error("Combined retirement checkpoint changed before durable publication planning");
      }
      const simulatedState = structuredClone(stateRoot);
      const simulatedWrites = new Map();
      let simulatedRoot = null;
      finishRetiredCheckpoint({ retirement, stateRoot: simulatedState, stateRootPrefix: args.state_root_prefix,
        sourceHash: inventoryRoot.observations.source_root_hash,
        read: key => readJsonMaybe(args.rclone_bin, args.dest_root, key, DROPBOX_READ_RETRY)?.parsed ?? null,
        write: (key, payload) => {
          const text = stableJson(payload);
          const hash = sha256Hex(text);
          const size = Buffer.byteLength(text, "utf8");
          simulatedWrites.set(key, { text, hash, size });
          return { text, hash, size, changed: true, written: true };
        },
        copyRoot: () => {},
        writeRoot: payload => {
          const text = stableJson(payload);
          simulatedRoot = { text, hash: sha256Hex(text), size: Buffer.byteLength(text, "utf8") };
        } });
      if (!simulatedRoot) throw new Error("Combined retirement checkpoint root payload was not produced");
      const plannedProtectedCheckpointSha256 = protectedCheckpointOfPublished(simulatedRoot.text,
        args.state_root_prefix, generation);
      const pruneAuditPattern = /^_ops\/checkpoints\/r2_history_backup_state_v2\/observation_prune_audit\/year=\d{4}\/month=\d{2}\.json$/;
      const isCheckpointChildKey = key => key !== checkpointKey &&
        (key.startsWith(`${args.state_root_prefix}/`) || pruneAuditPattern.test(key));
      const simulatedPointers = collectCheckpointStatePointers(simulatedState);
      const priorPointers = collectCheckpointStatePointers(JSON.parse(existingStateResult.text));
      const allowedChildKeys = combinedAllowedCheckpointChildKeys(combinedPlan, simulatedState);
      const admittedShards = admittedCheckpointShards(plan);
      const finalChildren = new Map();
      for (const [key, entry] of combinedCheckpointBuffer ? combinedCheckpointBuffer.entries() : []) {
        if (!isCheckpointChildKey(key)) continue;
        requireThat(allowedChildKeys.has(key), `Unexpected buffered checkpoint child outside the simulated publication plan: ${key}`);
        finalChildren.set(key, { text: entry.text, existingFound: entry.existingFound, existingText: entry.existingText });
      }
      for (const [key, entry] of simulatedWrites) {
        if (!isCheckpointChildKey(key)) continue;
        requireThat(allowedChildKeys.has(key), `Unexpected simulated checkpoint child outside the simulated publication plan: ${key}`);
        const prior = finalChildren.get(key);
        let existingFound, existingText;
        if (prior) {
          existingFound = prior.existingFound;
          existingText = prior.existingText;
        } else {
          const existing = rcloneCatMaybe(args.rclone_bin,
            joinTargetPath(args.dest_root, key), DROPBOX_READ_RETRY);
          existingFound = existing.found;
          existingText = existing.text;
        }
        finalChildren.set(key, { text: entry.text, existingFound, existingText });
      }
      for (const [key, hash] of simulatedPointers) {
        const item = finalChildren.get(key);
        if (item) {
          requireThat(sha256Hex(item.text) === hash,
            `Combined checkpoint child differs from its simulated root pointer: ${key}`);
          const priorHash = admittedShards.get(key) ?? priorPointers.get(key) ?? null;
          if (priorHash !== null) {
            requireThat(item.existingFound && sha256Hex(item.existingText) === priorHash,
              `Combined checkpoint child drifted from the authenticated predecessor: ${key}`);
          }
        } else requireThat(priorPointers.get(key) === hash,
          `Combined checkpoint publication plan omits a changed protected child: ${key}`);
      }
      const childPlans = [];
      const childText = new Map();
      for (const key of [...finalChildren.keys()].sort((left, right) => left.localeCompare(right))) {
        const item = finalChildren.get(key);
        const priorHash = simulatedPointers.has(key) ? (priorPointers.get(key) ?? null) : null;
        const pointerChanged = simulatedPointers.has(key) && priorHash !== simulatedPointers.get(key);
        if (!pointerChanged && item.existingFound && item.existingText === item.text) continue;
        const payload = await persistCombinedPayload(journalPath, approvedSha256, item.text);
        childText.set(key, item.text);
        childPlans.push({ key, sha256: payload.sha256, payload_path: payload.payload_path,
          payload_bytes: payload.byte_size,
          previous_sha256: item.existingFound ? sha256Hex(item.existingText) : null });
      }
      const priorState = validateHierarchicalStateRoot(JSON.parse(plan.prior_checkpoint), args.state_root_prefix, generation);
      if (plannedProtectedCheckpointSha256 !== protectedCheckpoint(priorState)) {
        const priorProtectedPointers = collectCheckpointStatePointers(priorState);
        for (const key of priorProtectedPointers.keys()) {
          if (key.startsWith(`${args.state_root_prefix}/observations/`)) continue;
          requireThat(simulatedPointers.has(key), `Unaffected protected checkpoint pointer disappeared: ${key}`);
        }
      }
      const rootPayload = await persistCombinedPayload(journalPath, approvedSha256, simulatedRoot.text);
      const rootPlan = { key: checkpointKey, sha256: rootPayload.sha256,
        payload_path: rootPayload.payload_path, payload_bytes: rootPayload.byte_size,
        previous_sha256: plan.predecessor.checkpoint_sha256 };
      const rootSourcePlan = { key: generation.observations_root_key,
        sha256: plan.source.canonical_root.sha256, byte_size: plan.source.canonical_root.byte_size,
        previous_sha256: plan.predecessor.root_sha256 };
      const latestSourcePlan = { key: generation.observations_timeseries_latest_key,
        sha256: plan.source.latest_global.sha256, byte_size: plan.source.latest_global.byte_size,
        previous_sha256: plan.predecessor.latest_sha256 };
      await lockAdapter.assertOwned();
      await appendCombinedJournal(journalPath, "checkpoint_publication_plan", {
        children: childPlans, root: rootPlan, source_manifests: [rootSourcePlan, latestSourcePlan],
        protected_checkpoint_sha256: plannedProtectedCheckpointSha256,
      });
      combinedCheckpointBuffer = null;
      const copySourceManifest = async entry => {
        await lockAdapter.assertOwned();
        const sourceText = rcloneCat(args.rclone_bin, joinTargetPath(args.source_root, entry.key));
        if (sha256Hex(sourceText) !== entry.sha256 ||
            Buffer.byteLength(sourceText, "utf8") !== entry.byte_size) {
          throw new Error(`Combined source manifest identity differs: ${entry.key}`);
        }
        const destination = rcloneCatMaybe(args.rclone_bin,
          joinTargetPath(args.dest_root, entry.key), DROPBOX_READ_RETRY);
        const destinationHash = destination.found ? sha256Hex(destination.text) : null;
        if (destinationHash !== entry.sha256 && destinationHash !== entry.previous_sha256) {
          throw new Error(`Combined destination source manifest changed unexpectedly: ${entry.key}`);
        }
        if (destinationHash !== entry.sha256) {
          await lockAdapter.assertOwned();
          const copy = copyAndVerifyJsonFile({ rcloneBin: args.rclone_bin, sourceRoot: args.source_root,
            destRoot: args.dest_root, relativePath: entry.key, dryRun: false });
          if (copy.source_hash !== entry.sha256 || copy.source_size !== entry.byte_size || !copy.verified) {
            throw new Error(`Combined source manifest copy did not verify: ${entry.key}`);
          }
          if (sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, entry.key), DROPBOX_READ_RETRY)) !== entry.sha256) {
            throw new Error(`Combined source manifest readback differs: ${entry.key}`);
          }
        }
      };
      await copySourceManifest(rootSourcePlan);
      await copySourceManifest(latestSourcePlan);
      await appendCombinedJournal(journalPath, "checkpoint_source_manifests_verified", {
        root_sha256: rootSourcePlan.sha256, latest_sha256: latestSourcePlan.sha256,
      });
      report.observations.hierarchy_files_copied.push(rootSourcePlan.key);
      if (combinedDeferredLatest) {
        report.latest_timeseries.copied = true;
        report.latest_timeseries.verification_status = "verified";
        report.latest_timeseries.incomplete = false;
      }
      for (const child of childPlans) {
        await lockAdapter.assertOwned();
        appendCombinedJournalSync(journalPath, "checkpoint_write_intent", {
          key: child.key, sha256: child.sha256, payload_path: child.payload_path, payload_bytes: child.payload_bytes,
        });
        uploadFromTempFile(args.rclone_bin, joinTargetPath(args.dest_root, child.key), childText.get(child.key),
          "uk_aq_hierarchical_state_", DROPBOX_WRITE_RETRY);
        if (sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, child.key), DROPBOX_READ_RETRY)) !== child.sha256) {
          throw new Error(`Combined retirement checkpoint child readback differs: ${child.key}`);
        }
        await lockAdapter.assertOwned();
        appendCombinedJournalSync(journalPath, "checkpoint_write_verified", { key: child.key, sha256: child.sha256 });
      }
      await lockAdapter.assertOwned();
      appendCombinedJournalSync(journalPath, "checkpoint_root_intent", {
        key: rootPlan.key, sha256: rootPlan.sha256, payload_path: rootPlan.payload_path, payload_bytes: rootPlan.payload_bytes,
      });
      uploadFromTempFile(args.rclone_bin, joinTargetPath(args.dest_root, rootPlan.key), simulatedRoot.text,
        "uk_aq_hierarchical_state_", DROPBOX_WRITE_RETRY);
      if (sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, rootPlan.key), DROPBOX_READ_RETRY)) !== rootPlan.sha256) {
        throw new Error("Combined retirement checkpoint root readback differs");
      }
      await lockAdapter.assertOwned();
      appendCombinedJournalSync(journalPath, "checkpoint_root_verified", { key: rootPlan.key, sha256: rootPlan.sha256 });
      await appendCombinedJournal(journalPath, "combined_completed", {
        approved_sha256: approvedSha256, checkpoint_sha256: rootPlan.sha256,
      });
      stateRoot = simulatedState;
      const finalLatestState = validateLatestTimeseriesState(stateRoot.global_units.observations_timeseries_latest);
      report.latest_timeseries.processed_source_identity = {
        source_path: finalLatestState.source_relative_path,
        sha256: finalLatestState.processed_source_sha256,
        byte_size: finalLatestState.byte_size,
        copied_at: finalLatestState.copied_at,
        verified: finalLatestState.verified,
      };
      report.retirement_checkpoint = { approved_sha256: approvedSha256,
        combined_journal_path: journalPath, cleanup_inventory_sha256: combinedCleanup.inventory_sha256,
        retired_units: retirement.units };
      stateRootDirty = false;
      lockAdapter.close();
    } else if (retirement && !retirementPreparation) {
      const writeVerified = (key, payload) => {
        const result = uploadJson({ rcloneBin: args.rclone_bin, root: args.dest_root, relativePath: key, payload, dryRun: false });
        if (sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, key), DROPBOX_READ_RETRY)) !== result.hash) {
          throw new Error(`Retirement checkpoint write did not verify: ${key}`);
        }
        return result;
      };
      finishRetiredCheckpoint({ retirement, stateRoot, stateRootPrefix: args.state_root_prefix,
        sourceHash: inventoryRoot.observations.source_root_hash,
        read: key => readJsonMaybe(args.rclone_bin, args.dest_root, key, DROPBOX_READ_RETRY)?.parsed ?? null,
        write: writeVerified, copyRoot, writeRoot: payload => {
          const rootHash = sha256Hex(stableJson(payload));
          publishStateRoot(payload, false, true);
          if (sha256Hex(rcloneCat(args.rclone_bin, joinTargetPath(args.dest_root, stateRootKey(args)), DROPBOX_READ_RETRY)) !== rootHash) {
            throw new Error("Combined retirement checkpoint root readback differs");
          }
        } });
      report.retirement_checkpoint = { approved_sha256: args.retirement_mirror_sha256,
        mirror_journal_sha256: args.retirement_mirror_journal_sha256,
        cleanup_receipt_sha256: checkpointPublication.cleanup.sha256,
        continuation_receipt_sha256: args.retirement_continuation_sha256 ?? null, retired_units: retirement.units };
      stateRootDirty = false;
    } else if (retirementPreparation) {
      copyRoot();
      report.retirement_preparation = { mirror_approved_sha256: args.retirement_mirror_sha256,
        mirror_journal_sha256: args.retirement_mirror_journal_sha256,
        parquet_pruning_suppressed: true, retirement_checkpoint_deferred: true };
    } else {
      copyRoot();
      setStateRootProcessedHash(stateRoot, inventoryRoot.observations.source_root_hash);
      stateRootDirty = true;
    }
  }

  if (stateRootDirty) {
    publishStateRoot(stateRoot, args.dry_run);
  }

  try {
    runForcedObservationPruneRecheck(
      args,
      inventoryRoot,
      report,
      pruneAuditStore,
    );
  } catch (error) {
    const failures = [...report.prune.forced_failures, {
      day_utc: null,
      classification: "forced_prune_checkpoint_or_selection_failure",
      error: error instanceof Error ? error.message : String(error),
    }];
    report.prune.forced_failures = failures;
    report.prune.forced_failed_days = failures.length;
  }

  report.observations.processed_source_root_hash =
    stateRoot.observations.processed_source_root_hash;
  report.completed_at = new Date().toISOString();
  if (publicationReference) report.retirement_checkpoint_evidence = publicationReference;
  const copiedUnitsComplete = report.observations.incomplete_months.length === 0
    && report.observations.incomplete_years.length === 0
    && report.timeseries_binding.incomplete_ranges.length === 0
    && report.timeseries_binding_packs.complete
    && report.core.complete
    && report.run_manifests.complete
    && !report.latest_timeseries.incomplete
    && report.verification.complete;
  report.complete = copiedUnitsComplete && (!retirement || Boolean(report.retirement_checkpoint));
  if (retirementPreparation && report.retirement_preparation) report.retirement_preparation.complete = copiedUnitsComplete;
  report.ok = report.prune.forced_failed_days === 0
    && report.latest_timeseries.error === null
    && report.verification.error === null;
  writeReport(args.report_out, report);
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  } else if (!report.complete && !report.retirement_preparation?.complete && !args.dry_run && args.max_days_per_run === 0) {
    process.exitCode = 1;
  }
}

function isMainModule(moduleUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(moduleUrl);
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    const payload = { ok: false, error: message };
    console.error(JSON.stringify(payload, null, 2));
    process.exit(1);
  });
}

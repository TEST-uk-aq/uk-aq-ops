#!/usr/bin/env node

import { installProviderRequestCounting } from "./lib/provider_request_log.mjs";
import { createV3PublicationState, publicationTrackingEnabled } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { resolveR2HistoryIndexConfig } from "../../workers/shared/uk_aq_r2_history_index.mjs";
import { createPruneOriginalOperation, serveOriginalOperationAssertions } from "../operations/lib/uk_aq_prune_original_operation.mjs";
import { resolveObservationHistoryGeneration, assertObservationHistoryGenerationPrefixes } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { assertHistoryBackupSource, assertHistoryBackupDestination, assertHistoryBackupRemotes } from "./lib/history_backup_targets.mjs";
import { authenticateCombinedPlan, readCombinedJournal, canonicalEvidenceFile, authenticateCombinedEvidenceBundle, assertCombinedJournalExecutionContext } from "../operations/lib/uk_aq_retirement_mirror.mjs";
import { isDeepStrictEqual as equal } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import {
  requireObservationsGlobalOperationLockContext,
} from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import {
  resolveObservationsTimeseriesLatestPath,
} from "./lib/hierarchical_backup_v2.mjs";
import {
  assertExperimentalPackOnlyDestination,
  normalizeTimeseriesBindingBackupMode,
} from "./lib/timeseries_binding_pack_inventory_v1.mjs";
import {
  DEFAULT_TIMESERIES_BINDING_BACKUP_PACK_PREFIX,
} from "./lib/timeseries_binding_backup_pack_v1.mjs";
import {
  DEFAULT_OBSERVATION_PARQUET_COPY_MODE,
  normalizeObservationParquetCopyMode,
} from "./lib/observation_parquet_reuse.mjs";

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function validateForcePruneMaxDays(value) {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
    throw new Error("--force-prune-max-days-per-run / UK_AQ_R2_HISTORY_FORCE_PRUNE_MAX_DAYS_PER_RUN must be a positive integer within the safe integer range");
  }
  return String(value);
}

export function parseLockedHistoryBackupArgs(argv, env = process.env) {
  const args = {
    sourceRoot: null,
    destRoot: null,
    generation: null,
    observationsPrefix: null,
    runsPrefix: null,
    corePrefix: null,
    timeseriesBindingPrefix: null,
    timeseriesBindingBackupMode: "individual",
    observationParquetCopyMode: DEFAULT_OBSERVATION_PARQUET_COPY_MODE,
    observationParquetCopyModeExplicit: false,
    timeseriesBindingPackPrefix: null,
    historyIndexVersion: null,
    inventoryRootPrefix: null,
    stateRootPrefix: null,
    maxDaysPerRun: "0",
    checkpointBatchUnits: "10",
    checkpointFlushSeconds: "60",
    forcePruneMaxDaysPerRun: null,
    inventoryReportOut: null,
    backupReportOut: null,
    dryRun: false,
    forcePruneRecheck: false,
    pruneStaleParquet: true,
    allowExperimentalPackOnly: false,
    timeseriesBindingPacksOnly: false,
    packPublisherReportOut: null,
    retirementMirrorJournal: null,
    retirementMirrorSha256: null,
    retirementMirrorJournalSha256: null,
    retirementContinuationReceipt: null,
    retirementContinuationSha256: null,
    retirementCleanupReceipt: null,
    retirementCleanupSha256: null,
    retirementCheckpointEvidenceOut: null,
    retirementPreparationEvidence: null,
    retirementPreparationSha256: null,
    retirementFinalResumeEvidence: null,
    retirementFinalResumeSha256: null,
    retirementCombinedPlan: null,
    retirementCombinedSha256: null,
    retirementCombinedJournal: null,
    retirementExecutionApproval: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--force-prune-recheck") args.forcePruneRecheck = true;
    else if (flag === "--no-prune-stale-parquet") args.pruneStaleParquet = false;
    else if (flag === "--allow-experimental-pack-only") {
      args.allowExperimentalPackOnly = true;
    } else if (flag === "--timeseries-binding-packs-only") {
      args.timeseriesBindingPacksOnly = true;
    }
    else {
      const value = requireValue(argv, index, flag);
      index += 1;
      if (flag === "--source-root") args.sourceRoot = value;
      else if (flag === "--dest-root") args.destRoot = value;
      else if (flag === "--generation") args.generation = value;
      else if (flag === "--observations-prefix") args.observationsPrefix = value;
      else if (flag === "--runs-prefix") args.runsPrefix = value;
      else if (flag === "--core-prefix") args.corePrefix = value;
      else if (flag === "--timeseries-binding-prefix") args.timeseriesBindingPrefix = value;
      else if (flag === "--timeseries-binding-backup-mode") {
        args.timeseriesBindingBackupMode = normalizeTimeseriesBindingBackupMode(value);
      } else if (flag === "--observation-parquet-copy-mode") {
        args.observationParquetCopyMode = normalizeObservationParquetCopyMode(value);
        args.observationParquetCopyModeExplicit = true;
      } else if (flag === "--timeseries-binding-pack-prefix") {
        args.timeseriesBindingPackPrefix = value;
      }
      else if (flag === "--history-index-version") args.historyIndexVersion = value;
      else if (flag === "--inventory-root-prefix") args.inventoryRootPrefix = value;
      else if (flag === "--state-root-prefix") args.stateRootPrefix = value;
      else if (flag === "--max-days-per-run") args.maxDaysPerRun = value;
      else if (flag === "--checkpoint-batch-units") args.checkpointBatchUnits = value;
      else if (flag === "--checkpoint-flush-seconds") args.checkpointFlushSeconds = value;
      else if (flag === "--force-prune-max-days-per-run") {
        args.forcePruneMaxDaysPerRun = value;
      }
      else if (flag === "--inventory-report-out") args.inventoryReportOut = value;
      else if (flag === "--backup-report-out") args.backupReportOut = value;
      else if (flag === "--retirement-mirror-journal") args.retirementMirrorJournal = value;
      else if (flag === "--retirement-mirror-sha256") args.retirementMirrorSha256 = value;
      else if (flag === "--retirement-mirror-journal-sha256") args.retirementMirrorJournalSha256 = value;
      else if (flag === "--retirement-continuation-receipt") args.retirementContinuationReceipt = value;
      else if (flag === "--retirement-continuation-sha256") args.retirementContinuationSha256 = value;
      else if (flag === "--retirement-cleanup-receipt") args.retirementCleanupReceipt = value;
      else if (flag === "--retirement-cleanup-sha256") args.retirementCleanupSha256 = value;
      else if (flag === "--retirement-checkpoint-evidence-out") args.retirementCheckpointEvidenceOut = value;
      else if (flag === "--retirement-preparation-evidence") args.retirementPreparationEvidence = value;
      else if (flag === "--retirement-preparation-sha256") args.retirementPreparationSha256 = value;
      else if (flag === "--retirement-final-resume-evidence") args.retirementFinalResumeEvidence = value;
      else if (flag === "--retirement-final-resume-sha256") args.retirementFinalResumeSha256 = value;
      else if (flag === "--retirement-combined-plan") args.retirementCombinedPlan = value;
      else if (flag === "--retirement-combined-sha256") args.retirementCombinedSha256 = value;
      else if (flag === "--retirement-combined-journal") args.retirementCombinedJournal = value;
      else if (flag === "--retirement-execution-approval") args.retirementExecutionApproval = value;
      else if (flag === "--pack-publisher-report-out") {
        args.packPublisherReportOut = value;
      }
      else throw new Error(`Unknown argument: ${flag}`);
    }
  }
  for (const [flag, value] of [
    ["--source-root", args.sourceRoot],
    ["--dest-root", args.destRoot],
    ["--inventory-report-out", args.inventoryReportOut],
    ["--backup-report-out", args.backupReportOut],
  ]) {
    if (!value) throw new Error(`${flag} is required`);
  }
  for (const [flag, value] of [
    ["--max-days-per-run", args.maxDaysPerRun],
    ["--checkpoint-batch-units", args.checkpointBatchUnits],
    ["--checkpoint-flush-seconds", args.checkpointFlushSeconds],
  ]) {
    if (!/^\d+$/.test(String(value))) throw new Error(`${flag} must be a non-negative integer`);
  }
  if (args.forcePruneMaxDaysPerRun !== null) {
    validateForcePruneMaxDays(args.forcePruneMaxDaysPerRun);
  }
  if (args.historyIndexVersion !== null) resolveObservationsTimeseriesLatestPath(args.historyIndexVersion);
  if (args.generation !== null && !["v2", "v3"].includes(args.generation)) {
    throw new Error("--generation must be exactly v2 or v3");
  }
  const hasCombinedRetirement = Boolean(args.retirementCombinedPlan || args.retirementCombinedSha256 ||
    args.retirementCombinedJournal || args.retirementExecutionApproval);
  const selectedGeneration = hasCombinedRetirement || args.generation !== null
    ? resolveObservationHistoryGeneration(args.generation == null ? env : {
      ...env, UK_AQ_R2_HISTORY_VERSION: args.generation,
    }) : null;
  const hasMirrorReceipt = !!args.retirementMirrorJournal || !!args.retirementMirrorSha256 || !!args.retirementMirrorJournalSha256;
  const hasContinuationReceipt = !!args.retirementContinuationReceipt || !!args.retirementContinuationSha256;
  if (hasMirrorReceipt || hasContinuationReceipt) {
    if (!args.retirementMirrorJournal || !/^[a-f0-9]{64}$/.test(args.retirementMirrorSha256 ?? "") ||
      !/^[a-f0-9]{64}$/.test(args.retirementMirrorJournalSha256 ?? "") || args.dryRun ||
      args.forcePruneRecheck || args.timeseriesBindingPacksOnly || args.maxDaysPerRun !== "0" ||
      (hasContinuationReceipt && (!args.retirementContinuationReceipt || !/^[a-f0-9]{64}$/.test(args.retirementContinuationSha256 ?? "")))) {
      throw new Error("Retirement checkpoint convergence requires the completed linked receipts and a full normal backup");
    }
    if (args.generation === "v2") throw new Error("Retirement checkpoint convergence requires generation v3");
  }
  if (!args.pruneStaleParquet && (!args.retirementMirrorJournal || args.retirementContinuationReceipt)) {
    throw new Error("--no-prune-stale-parquet is reserved for pre-continuation manifest convergence with the original mirror receipt");
  }
  for (const [receipt, sha] of [[args.retirementCleanupReceipt, args.retirementCleanupSha256],
    [args.retirementPreparationEvidence, args.retirementPreparationSha256],
    [args.retirementFinalResumeEvidence, args.retirementFinalResumeSha256]]) {
    if ((receipt || sha) && (!hasMirrorReceipt || !receipt || !/^[a-f0-9]{64}$/.test(sha ?? ""))) {
      throw new Error("Retirement evidence requires paired path and SHA-256 and the mirror journal");
    }
  }
  if (hasMirrorReceipt && (!args.retirementCheckpointEvidenceOut ||
    (args.pruneStaleParquet && Boolean(args.retirementCleanupReceipt) === Boolean(args.retirementContinuationReceipt)) ||
    (!args.pruneStaleParquet && (args.retirementCleanupReceipt || args.retirementFinalResumeEvidence)) ||
    (args.pruneStaleParquet && args.retirementPreparationEvidence))) {
    throw new Error("Retirement requires a new checkpoint evidence output and the applicable independent cleanup receipt");
  }
  if (args.retirementCheckpointEvidenceOut && !hasMirrorReceipt) throw new Error("Checkpoint evidence requires retirement authority");
  if (hasCombinedRetirement && (!args.retirementCombinedPlan || !/^[a-f0-9]{64}$/.test(args.retirementCombinedSha256 ?? "") ||
      !args.retirementCombinedJournal || !args.retirementExecutionApproval?.trim() || args.dryRun || args.forcePruneRecheck ||
      args.timeseriesBindingPacksOnly || args.maxDaysPerRun !== "0" || selectedGeneration.version !== "v3" ||
      hasMirrorReceipt || hasContinuationReceipt || args.retirementCleanupReceipt || args.retirementPreparationEvidence ||
      args.retirementFinalResumeEvidence)) {
    throw new Error("Combined retirement requires one approved full v3 backup invocation without legacy retirement receipts");
  }
  assertExperimentalPackOnlyDestination({
    mode: args.timeseriesBindingBackupMode,
    destRoot: args.destRoot,
    allowExperimentalPackOnly: args.allowExperimentalPackOnly,
    env,
  });
  if (
    args.timeseriesBindingPacksOnly
    && args.timeseriesBindingBackupMode !== "pack"
  ) {
    throw new Error("--timeseries-binding-packs-only requires pack backup mode");
  }
  return Object.freeze(args);
}

function runRequired(command, commandArgs, { env, run = spawnSync }) {
  const result = run(command, commandArgs, { env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${command} terminated by ${result.signal}`);
  if (result.status !== 0) {
    const error = new Error(`${command} exited with status ${String(result.status)}`);
    error.exitCode = Number(result.status || 1);
    throw error;
  }
}

function reportStageStarted(label, { log, now }) {
  const startedAtMs = now();
  log(`[${new Date(startedAtMs).toISOString()}] R2 history backup stage: ${label}`);
  return startedAtMs;
}

function reportStageComplete(label, startedAtMs, { log, now }) {
  const completedAtMs = now();
  const elapsedSeconds = Math.max(0, completedAtMs - startedAtMs) / 1000;
  log(
    `[${new Date(completedAtMs).toISOString()}] R2 history backup stage complete: ${label} `
    + `(elapsed ${elapsedSeconds.toFixed(1)}s)`,
  );
}

export function requireLockedHistoryBackupMutation({
  dryRun = false,
  env = process.env,
} = {}) {
  if (dryRun) return null;
  return requireObservationsGlobalOperationLockContext({
    env,
    expectedOwner: "r2_history_dropbox_backup",
  });
}

function resolveLockedHistoryBackupContext({ args, env }) {
  const lock = requireObservationsGlobalOperationLockContext({
    env,
    expectedOwner: "r2_history_dropbox_backup",
  });
  const selectedEnv = args.generation == null ? env : {
    ...env,
    UK_AQ_R2_HISTORY_VERSION: args.generation,
  };
  const generation = resolveObservationHistoryGeneration(selectedEnv);
  if (args.retirementMirrorJournal && generation.version !== "v3") {
    throw new Error("Retirement checkpoint convergence requires generation v3");
  }
  const backupEnv = args.generation == null ? env : {
    ...selectedEnv,
    UK_AQ_R2_HISTORY_V2_OBSERVATIONS_PREFIX: generation.observations_prefix,
    UK_AQ_R2_HISTORY_V2_RUNS_PREFIX: generation.observations_runs_prefix,
    UK_AQ_R2_HISTORY_V2_CORE_PREFIX: generation.core_prefix,
    UK_AQ_R2_HISTORY_TIMESERIES_BINDING_V2_PREFIX:
      generation.timeseries_binding_index_prefix,
    UK_AQ_R2_HISTORY_INDEX_V2_PREFIX: generation.index_root_prefix,
    UK_AQ_R2_HISTORY_HIERARCHICAL_INVENTORY_PREFIX:
      generation.backup_inventory_prefix,
    UK_AQ_R2_HISTORY_HIERARCHICAL_STATE_PREFIX:
      generation.backup_state_prefix,
  };
  if (args.generation != null && args.generation !== env.UK_AQ_R2_HISTORY_VERSION &&
      (args.maxDaysPerRun !== "0" || args.timeseriesBindingPacksOnly)) {
    throw new Error("Selected non-default generation backup must cover the complete required scope");
  }
  const normalized = {
    ...args,
    forcePruneMaxDaysPerRun: validateForcePruneMaxDays(
      args.forcePruneMaxDaysPerRun
        ?? (String(env.UK_AQ_R2_HISTORY_FORCE_PRUNE_MAX_DAYS_PER_RUN ?? "").trim() || "50"),
    ),
    observationsPrefix: args.observationsPrefix ?? (backupEnv.UK_AQ_R2_HISTORY_V2_OBSERVATIONS_PREFIX || generation.observations_prefix),
    runsPrefix: args.runsPrefix ?? (backupEnv.UK_AQ_R2_HISTORY_V2_RUNS_PREFIX || generation.observations_runs_prefix),
    timeseriesBindingPrefix: args.timeseriesBindingPrefix ?? (backupEnv.UK_AQ_R2_HISTORY_TIMESERIES_BINDING_V2_PREFIX || generation.timeseries_binding_index_prefix),
    historyIndexVersion: args.historyIndexVersion ?? generation.version,
    corePrefix: args.corePrefix ?? (backupEnv.UK_AQ_R2_HISTORY_V2_CORE_PREFIX || generation.core_prefix),
    inventoryRootPrefix: args.inventoryRootPrefix ?? (backupEnv.UK_AQ_R2_HISTORY_HIERARCHICAL_INVENTORY_PREFIX || generation.backup_inventory_prefix),
    stateRootPrefix: args.stateRootPrefix ?? (backupEnv.UK_AQ_R2_HISTORY_HIERARCHICAL_STATE_PREFIX || generation.backup_state_prefix),
    timeseriesBindingPackPrefix: args.timeseriesBindingPackPrefix ?? generation.timeseries_binding_pack_prefix,
  };
  assertObservationHistoryGenerationPrefixes(generation, {
    indexPrefix: backupEnv.UK_AQ_R2_HISTORY_INDEX_V2_PREFIX || generation.index_root_prefix,
    observationsPrefix: normalized.observationsPrefix, bindingPrefix: normalized.timeseriesBindingPrefix,
    corePrefix: normalized.corePrefix, inventoryPrefix: normalized.inventoryRootPrefix,
    statePrefix: normalized.stateRootPrefix, packPrefix: normalized.timeseriesBindingPackPrefix,
    runsPrefix: normalized.runsPrefix,
  });
  if (normalized.runsPrefix !== generation.observations_runs_prefix || normalized.historyIndexVersion !== generation.version ||
      normalized.corePrefix !== generation.core_prefix) throw new Error("Backup arguments contradict selected complete generation");
  return { lock, generation, backupEnv, args: normalized };
}

export function runLockedHistoryBackup({
  args,
  env = process.env,
  run = spawnSync,
  log = (message) => console.log(message),
  now = Date.now,
} = {}) {
  const context = resolveLockedHistoryBackupContext({ args, env });
  return runLockedHistoryBackupSyncStages({ context, run, log, now });
}

function runLockedHistoryBackupSyncStages({ context, run, log, now }) {
  const { lock, generation, backupEnv } = context;
  const args = context.args;
  const node = process.execPath;
  if (args.timeseriesBindingBackupMode !== "individual") {
    const packStartedAtMs = reportStageStarted("building timeseries-binding packs", { log, now });
    runRequired(node, [
      "scripts/backup_r2/publish_timeseries_binding_backup_packs.mjs",
      "--source-root", args.sourceRoot,
      "--binding-prefix", args.timeseriesBindingPrefix,
      "--pack-prefix", args.timeseriesBindingPackPrefix,
      ...(args.packPublisherReportOut ? ["--report-out", args.packPublisherReportOut] : []),
      args.dryRun ? "--dry-run" : "--write-r2",
    ], { env: backupEnv, run });
    reportStageComplete("timeseries-binding packs", packStartedAtMs, { log, now });
  }
  const inventoryStartedAtMs = reportStageStarted("building backup inventory", { log, now });
  runRequired(node, [
    "scripts/backup_r2/build_backup_inventory.mjs",
    "--source-root", args.sourceRoot,
    "--observations-prefix", args.observationsPrefix,
    "--runs-prefix", args.runsPrefix,
    "--core-prefix", args.corePrefix,
    "--timeseries-binding-prefix", args.timeseriesBindingPrefix,
    "--timeseries-binding-backup-mode", args.timeseriesBindingBackupMode,
    "--timeseries-binding-pack-prefix", args.timeseriesBindingPackPrefix,
    "--history-index-version", args.historyIndexVersion,
    "--inventory-root-prefix", args.inventoryRootPrefix,
    "--report-out", args.inventoryReportOut,
    ...(args.dryRun ? ["--dry-run"] : []),
  ], { env: backupEnv, run });
  reportStageComplete("backup inventory", inventoryStartedAtMs, { log, now });
  const syncStartedAtMs = reportStageStarted("syncing history to Dropbox", { log, now });
  runRequired(node, buildDropboxSyncArguments(args), { env: backupEnv, run });
  reportStageComplete("Dropbox sync", syncStartedAtMs, { log, now });
  return {
    ok: true,
    ...(args.pruneStaleParquet === false ? { retirement_preparation: true, complete: false } : {}),
    generation: context.generation.version,
    observations_global_operation_lock: {
      owner: context.lock.owner,
      run_id: context.lock.run_id,
      logical_identity: context.lock.logical_identity,
      acquired: context.lock.acquired,
      wait_ms: context.lock.wait_ms,
      outcome: context.lock.outcome,
      boundary: "inventory_through_copy_verification_and_checkpoint_publication",
    },
  };
}

export async function runCombinedLockedHistoryBackup({ args, env = process.env, originalOperation,
  log = (message) => console.log(message), now = Date.now } = {}) {
  requireThatCombined(originalOperation, "Combined locked backup requires its live original-session operation");
  const context = resolveLockedHistoryBackupContext({ args, env });
  const { lock, generation, backupEnv } = context;
  const normalized = context.args;
  const node = process.execPath;
  const assertOriginal = async () => {
    const sessionPid = await originalOperation.assertHeld("publication");
    requireThatCombined(Number.isSafeInteger(sessionPid) && sessionPid > 0,
      "Combined locked backup original-session identity is missing");
  };
  await assertOriginal();
  if (normalized.timeseriesBindingBackupMode !== "individual") {
    const started = reportStageStarted("building timeseries-binding packs", { log, now });
    await assertOriginal();
    runRequired(node, [
      "scripts/backup_r2/publish_timeseries_binding_backup_packs.mjs",
      "--source-root", normalized.sourceRoot,
      "--binding-prefix", normalized.timeseriesBindingPrefix,
      "--pack-prefix", normalized.timeseriesBindingPackPrefix,
      ...(normalized.packPublisherReportOut ? ["--report-out", normalized.packPublisherReportOut] : []),
      normalized.dryRun ? "--dry-run" : "--write-r2",
    ], { env: backupEnv });
    await assertOriginal();
    reportStageComplete("timeseries-binding packs", started, { log, now });
  }
  const inventoryStarted = reportStageStarted("building backup inventory", { log, now });
  await assertOriginal();
  runRequired(node, [
    "scripts/backup_r2/build_backup_inventory.mjs",
    "--source-root", normalized.sourceRoot,
    "--observations-prefix", normalized.observationsPrefix,
    "--runs-prefix", normalized.runsPrefix,
    "--core-prefix", normalized.corePrefix,
    "--timeseries-binding-prefix", normalized.timeseriesBindingPrefix,
    "--timeseries-binding-backup-mode", normalized.timeseriesBindingBackupMode,
    "--timeseries-binding-pack-prefix", normalized.timeseriesBindingPackPrefix,
    "--history-index-version", normalized.historyIndexVersion,
    "--inventory-root-prefix", normalized.inventoryRootPrefix,
    "--report-out", normalized.inventoryReportOut,
    ...(normalized.dryRun ? ["--dry-run"] : []),
  ], { env: backupEnv });
  await assertOriginal();
  reportStageComplete("backup inventory", inventoryStarted, { log, now });
  const syncStarted = reportStageStarted("syncing history to Dropbox", { log, now });
  await assertOriginal();
  const child = spawn(node, buildDropboxSyncArguments(normalized), {
    env: backupEnv,
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    detached: false,
  });
  let closeAssertions = null;
  let forcedTimer = null;
  let assertionFailure = null;
  const stopChild = error => {
    if (error && !assertionFailure) assertionFailure = error;
    try { child.kill("SIGTERM"); } catch {}
    forcedTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 10_000);
    forcedTimer.unref?.();
  };
  closeAssertions = serveOriginalOperationAssertions({
    channel: child,
    runId: lock.run_id,
    nonce: lock.nonce,
    assertOwned: async () => {
      try { return await originalOperation.assertHeld("publication"); }
      catch (error) { assertionFailure ||= error; throw error; }
    },
    onFailure: () => stopChild(new Error("Combined Dropbox sync original-session assertion channel failed")),
  });
  const result = await new Promise((resolve, reject) => {
    child.once("error", error => { reject(error); });
    child.once("exit", (code, signal) => {
      if (assertionFailure) reject(assertionFailure);
      else if (signal) reject(new Error(`${node} terminated by ${signal}`));
      else if (Number(code || 0) !== 0) {
        const error = new Error(`${node} exited with status ${String(code)}`);
        error.exitCode = Number(code || 1);
        reject(error);
      } else resolve({ code: Number(code || 0) });
    });
  }).finally(() => {
    closeAssertions?.();
    if (forcedTimer) clearTimeout(forcedTimer);
  });
  await assertOriginal();
  reportStageComplete("Dropbox sync", syncStarted, { log, now });
  return {
    ok: true,
    generation: generation.version,
    observations_global_operation_lock: {
      owner: lock.owner,
      run_id: lock.run_id,
      logical_identity: lock.logical_identity,
      acquired: lock.acquired,
      wait_ms: lock.wait_ms,
      outcome: lock.outcome,
      boundary: "inventory_through_copy_verification_and_checkpoint_publication",
    },
  };
}

function requireThatCombined(condition, message) {
  if (!condition) throw new Error(message);
}

export function buildDropboxSyncArguments(args) {
  return [
    "scripts/backup_r2/sync_history_to_dropbox.mjs",
    "--source-root", args.sourceRoot,
    "--dest-root", args.destRoot,
    "--inventory-root-prefix", args.inventoryRootPrefix,
    "--state-root-prefix", args.stateRootPrefix,
    "--timeseries-binding-backup-mode", args.timeseriesBindingBackupMode,
    ...(args.observationParquetCopyModeExplicit
      ? ["--observation-parquet-copy-mode", args.observationParquetCopyMode]
      : []),
    "--max-days-per-run", args.maxDaysPerRun,
    "--checkpoint-batch-units", args.checkpointBatchUnits,
    "--checkpoint-flush-seconds", args.checkpointFlushSeconds,
    "--force-prune-max-days-per-run", args.forcePruneMaxDaysPerRun,
    "--report-out", args.backupReportOut,
    ...(args.pruneStaleParquet === false ? ["--no-prune-stale-parquet"] : []),
    ...(args.retirementMirrorJournal ? ["--retirement-mirror-journal", args.retirementMirrorJournal,
      "--retirement-mirror-sha256", args.retirementMirrorSha256, "--retirement-mirror-journal-sha256", args.retirementMirrorJournalSha256] : []),
    ...(args.retirementContinuationReceipt ? ["--retirement-continuation-receipt", args.retirementContinuationReceipt,
      "--retirement-continuation-sha256", args.retirementContinuationSha256] : []),
    ...(args.retirementCleanupReceipt ? ["--retirement-cleanup-receipt", args.retirementCleanupReceipt] : []),
    ...(args.retirementCleanupSha256 ? ["--retirement-cleanup-sha256", args.retirementCleanupSha256] : []),
    ...(args.retirementCheckpointEvidenceOut ? ["--retirement-checkpoint-evidence-out", args.retirementCheckpointEvidenceOut] : []),
    ...(args.retirementPreparationEvidence ? ["--retirement-preparation-evidence", args.retirementPreparationEvidence] : []),
    ...(args.retirementPreparationSha256 ? ["--retirement-preparation-sha256", args.retirementPreparationSha256] : []),
    ...(args.retirementFinalResumeEvidence ? ["--retirement-final-resume-evidence", args.retirementFinalResumeEvidence] : []),
    ...(args.retirementFinalResumeSha256 ? ["--retirement-final-resume-sha256", args.retirementFinalResumeSha256] : []),
    ...(args.retirementCombinedPlan ? ["--retirement-combined-plan", args.retirementCombinedPlan,
      "--retirement-combined-sha256", args.retirementCombinedSha256,
      "--retirement-combined-journal", args.retirementCombinedJournal,
      "--retirement-execution-approval", args.retirementExecutionApproval] : []),
    ...(args.dryRun ? ["--dry-run"] : []),
    ...(args.forcePruneRecheck ? ["--force-prune-recheck"] : []),
    ...(args.allowExperimentalPackOnly ? ["--allow-experimental-pack-only"] : []),
    ...(args.timeseriesBindingPacksOnly ? ["--timeseries-binding-packs-only"] : []),
  ];
}

export function assertRetirementOutputPaths(args) {
  if (args.retirementMirrorJournal) {
    const outputs = [args.inventoryReportOut, args.backupReportOut, args.packPublisherReportOut,
      args.retirementCheckpointEvidenceOut].filter(Boolean).map(filename => path.resolve(filename));
    if (new Set(outputs).size !== outputs.length || outputs.some(filename =>
      fs.realpathSync(path.dirname(filename)) !== path.dirname(filename) || fs.lstatSync(filename, { throwIfNoEntry: false }))) {
      throw new Error("Retirement reports and checkpoint evidence require separate new canonical output files");
    }
  }
  if (args.retirementCombinedPlan) {
    const evidence = [args.inventoryReportOut, args.backupReportOut, args.retirementCombinedPlan, args.retirementCombinedJournal]
      .filter(Boolean).map(filename => path.resolve(filename));
    if (new Set(evidence).size !== evidence.length || evidence.some(filename =>
      fs.realpathSync(path.dirname(filename)) !== path.dirname(filename))) {
      throw new Error("Combined retirement plan, journal and backup reports require distinct canonical output paths");
    }
  }
}

export async function main({ argv = process.argv.slice(2), env = process.env } = {}) {
  installProviderRequestCounting();
  const args = parseLockedHistoryBackupArgs(argv, env);
  assertRetirementOutputPaths(args);
  const configuredR2 = assertHistoryBackupSource(args.sourceRoot, env);
  assertHistoryBackupDestination(args.destRoot, env);
  assertHistoryBackupRemotes({ env, rcloneBin: env.UK_AQ_R2_HISTORY_BACKUP_RCLONE_BIN || "rclone" });
  let retainedOriginal = null;
  if (!args.timeseriesBindingPacksOnly && (args.generation ?? env.UK_AQ_R2_HISTORY_VERSION) === "v3" &&
      (publicationTrackingEnabled(env) || args.retirementCombinedPlan)) {
    const context = requireObservationsGlobalOperationLockContext({ env, expectedOwner: "r2_history_dropbox_backup" });
    const original = createPruneOriginalOperation({ runId: context.run_id, nonce: context.nonce });
    try {
      if (publicationTrackingEnabled(env) || !args.retirementCombinedPlan) {
        await createV3PublicationState({
          r2: resolveR2HistoryIndexConfig(env).r2,
          assertOwned: () => original.assertHeld("publication"),
        }).assertAcceptedAuthority();
      } else {
        await original.assertHeld("publication");
      }
      if (args.retirementCombinedPlan) {
        const planPath = await canonicalEvidenceFile(args.retirementCombinedPlan);
        const envelope = JSON.parse(fs.readFileSync(planPath, "utf8"));
        const combinedPlan = authenticateCombinedPlan(envelope, args.retirementCombinedSha256);
        const plan = combinedPlan.mirror;
        if (combinedPlan.observation_generation !== "v3" || plan.observation_generation !== "v3" ||
            args.stateRootPrefix && args.stateRootPrefix !== resolveObservationHistoryGeneration(env).backup_state_prefix ||
            args.inventoryRootPrefix && args.inventoryRootPrefix !== resolveObservationHistoryGeneration(env).backup_inventory_prefix ||
            args.timeseriesBindingBackupMode !== combinedPlan.backup_profile.timeseries_binding_backup_mode ||
            args.observationParquetCopyMode !== combinedPlan.backup_profile.observation_parquet_copy_mode ||
            combinedPlan.destination !== args.destRoot || plan.destination !== args.destRoot ||
            !equal(plan.target, { endpoint: configuredR2.endpoint, bucket: configuredR2.bucket, region: configuredR2.region })) {
          throw new Error("Combined retirement plan does not match the selected runner environment and backup profile");
        }
        const journalPath = await canonicalEvidenceFile(args.retirementCombinedJournal);
        await authenticateCombinedEvidenceBundle({ plan: combinedPlan, planPath, journalPath });
        const journal = await readCombinedJournal(journalPath, envelope, args.retirementCombinedSha256, planPath);
        assertCombinedJournalExecutionContext({ journal, planPath, approvedSha256: args.retirementCombinedSha256,
          executionApproval: args.retirementExecutionApproval, lockContext: context });
        retainedOriginal = original;
      } else original.close();
    } catch (error) {
      original.close();
      throw error;
    }
  }
  try {
    const result = args.retirementCombinedPlan
      ? await runCombinedLockedHistoryBackup({ args, env, originalOperation: retainedOriginal })
      : runLockedHistoryBackup({ args, env });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } finally {
    retainedOriginal?.close();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = Number(error?.exitCode || 1);
  }
}

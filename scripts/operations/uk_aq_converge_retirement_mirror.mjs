#!/usr/bin/env node
import { randomUUID, createHash } from "node:crypto";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, isDeepStrictEqual as equal } from "node:util";

import { assertHistoryBackupRemotes, configuredHistoryDropboxRoot, resolveHistoryBackupR2 } from "../backup_r2/lib/history_backup_targets.mjs";
import { isRcloneNotFoundMessage, joinTargetPath } from "../backup_r2/lib/rclone.mjs";
import { resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { assertSelectedBackupInventory, assertSelectedBackupState, validateHierarchicalInventoryRoot, validateHierarchicalStateRoot } from "../backup_r2/lib/hierarchical_backup_v2.mjs";
import { publicationTrackingEnabled, v3PublicationOperation } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock, OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV,
  requireObservationsGlobalOperationLockContext } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import { assertAuthorityCurrent } from "./lib/uk_aq_connector_history_retirement.mjs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { installProviderRequestCounting, PROVIDER_REQUEST_LOG_ENV, recordRcloneInvocation,
  summariseProviderRequests } from "../backup_r2/lib/provider_request_log.mjs";
import { collectDiagnostics, createOrigin, readPlan, safeOutput, saveJson, startProgress } from "./uk_aq_retire_connector_observation_history.mjs";
import { dropboxTransport } from "./lib/uk_aq_inactive_history_transport.mjs";
import { fileHash } from "./lib/uk_aq_inactive_history_scope.mjs";
import { readMirrorContinuationReceipt, planUnifiedDeferredActions, verifyUnifiedCleanup,
  settleCombinedBatchJob } from "./lib/uk_aq_retirement_mirror_continuation.mjs";
import { readRetirementCheckpointEvidence, protectedCheckpoint, verifyProtectedCheckpointShards } from "../backup_r2/lib/retired_observation_checkpoint.mjs";
import { validateObservationPruneAuditMonthState } from "../backup_r2/lib/observation_prune_audit.mjs";
import { runChildWhileLockHeld } from "./uk_aq_with_observations_global_operation_lock.mjs";
import { applyMirror, authenticateMirrorPlan, planMirror, verifyMirror, verifyMirrorCleanup, readMirrorJournal,
  readMirrorCleanupReceipt, assertDistinctEvidenceFiles, canonicalEvidenceFile, mirrorCheckpointKey, generation,
  authenticateCombinedPlan, createCombinedJournal, readCombinedJournal, appendCombinedJournal,
  verifyCombinedRecoveryChain, readCombinedPayload, combinedPlanTargets,
  authenticateCombinedUpstreamAuthority, authenticateCombinedEvidenceBundle, verifyMirrorFinalCheckpoint,
  combinedCodeIdentity } from "./lib/uk_aq_retirement_mirror.mjs";

const usage = `Usage (selected v3 history backup profile)
  combined-plan --retirement-journal PATH --retirement-sha256 SHA --retirement-verify PATH
      --quarantine-dir PATH --output-dir PATH [--settlement-evidence REF]
      [--successor-verify PATH --successor-sha256 SHA]   (R2 advanced after the retirement VERIFY)
      [--timeseries-binding-backup-mode MODE]
  combined-apply --plan PATH --approved-sha256 SHA --execution-approval REF --journal-dir PATH
      --inventory-report-out PATH --backup-report-out PATH [--timeseries-binding-backup-mode MODE]
  combined-verify --plan PATH --approved-sha256 SHA --journal PATH --journal-sha256 SHA --output-dir PATH
  combined-recover --plan PATH --approved-sha256 SHA --journal PATH --journal-sha256 SHA
      --settlement-evidence REF --output-dir PATH
  plan --retirement-journal PATH --retirement-sha256 SHA --retirement-verify PATH
      --quarantine-dir PATH --output-dir PATH [--settlement-evidence REF]
  apply --plan PATH --approved-sha256 SHA --retirement-verify PATH --execution-approval REF --journal-dir PATH
  verify-cleanup --plan PATH --approved-sha256 SHA --journal PATH --journal-sha256 SHA --output-dir PATH
  verify --plan PATH --approved-sha256 SHA --journal PATH --journal-sha256 SHA --output-dir PATH
      --checkpoint-evidence PATH --checkpoint-evidence-sha256 SHA
`;

const sha256Json = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

async function buildCombinedPlan({ origin, mirror, verification, retirementJournal, retirementSha256,
  verificationPath, quarantineDirectory, settlement, backupProfile, recovery = null, priorTargets = null,
  priorSiblings = [], successor = null }) {
  const planned = await planMirror({ origin, mirror, verification, quarantineDirectory, settlement, successor,
    preferProviderInventory: true, reuseVerification: true,
    input: { journal_path: await canonicalEvidenceFile(retirementJournal),
      approved_sha256: retirementSha256 } });
  const mirrorReport = {
    ...planned.report,
    successor_manifests: planned.report.successor_manifests.filter(row =>
      row.key !== generation.observations_root_key && row.key !== generation.observations_timeseries_latest_key),
  };
  const deferred = planUnifiedDeferredActions(mirrorReport);
  const providerRows = new Map();
  for (const inventory of Object.values(mirrorReport.provider_inventories ?? {})) {
    for (const row of [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean)) providerRows.set(row.key, row);
  }
  const direct_delete_actions = [];
  for (const entry of mirrorReport.deletes) {
    const identity = entry.provider_identity ?? providerRows.get(entry.key) ?? await mirror.api.head(entry.key, true);
    if (!identity || identity.type === "directory" || identity.size !== entry.byte_size || identity.hash !== entry.dropbox_hash ||
        typeof identity.id !== "string" || !identity.id.startsWith("id:") || typeof identity.rev !== "string") {
      throw new Error(`Cannot bind exact Dropbox identity for approved cleanup: ${entry.key}`);
    }
    direct_delete_actions.push({ key: entry.key, kind: entry.kind,
      identity: { key: identity.key, id: identity.id, rev: identity.rev, size: identity.size, hash: identity.hash },
      byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash, preservation: entry.preservation });
  }
  const residualKeys = new Set([...direct_delete_actions.map(row => row.key),
    ...deferred.schedule.map(row => row.key), ...deferred.already_absent.map(row => row.key)]);
  let recoveryReport = recovery;
  if (recovery && priorTargets) {
    const recovered_absent = priorTargets.filter(row => !residualKeys.has(row.key))
      .map(row => ({ key: row.key, byte_size: row.byte_size, dropbox_hash: row.dropbox_hash,
        preservation: row.preservation }))
      .sort((left, right) => Buffer.compare(Buffer.from(left.key), Buffer.from(right.key)));
    recoveryReport = { ...recovery, recovered_absent };
  }
  const ancestorKeys = new Set();
  for (const key of [...Object.keys(mirrorReport.provider_inventories).flatMap(base =>
    [base, ...(mirrorReport.provider_inventories[base]?.entries ?? []).map(row => row.key)]),
    ...direct_delete_actions.map(row => row.key), ...deferred.schedule.map(row => row.key),
    ...deferred.already_absent.map(row => row.key), ...mirrorReport.retained_file_keys,
    ...(mirrorReport.retained_source_keys ?? []), ...mirrorReport.successor_manifests.map(row => row.key)]) {
    for (let parent = path.posix.dirname(key); parent !== "."; parent = path.posix.dirname(parent)) ancestorKeys.add(parent);
  }
  const ancestorFolders = [];
  for (const key of [...ancestorKeys].sort()) {
    if (deferred.folders.some(folder => key === folder.root.key ||
      key.startsWith(`${folder.root.key}/`))) continue;
    const identity = await mirror.api.lookupFolder(key);
    if (identity) ancestorFolders.push({ key: identity.key, id: identity.id, type: "directory", size: 0 });
  }
  // Freeze the retained sibling folders of every retired folder. A recovery PLAN
  // also re-lists the previous plan's parents, whose retired folders may be gone.
  const retiredRoots = new Set(deferred.folders.map(folder => folder.root.key));
  const retainedSiblings = [];
  for (const parent of new Set([...retiredRoots, ...priorSiblings.map(row => row.key)].map(key => path.posix.dirname(key)))) {
    for (const row of await mirror.api.listChildFolders(parent) ?? []) {
      if (!retiredRoots.has(row.key)) retainedSiblings.push(row);
    }
  }
  retainedSiblings.sort((left, right) => Buffer.compare(Buffer.from(left.key), Buffer.from(right.key)));
  const report = { schema_version: 2, kind: "retirement_mirror_combined", observation_generation: generation.version,
    code_sha256: await combinedCodeIdentity(),
    mirror: mirrorReport, deferred, ancestor_folders: ancestorFolders, retained_siblings: retainedSiblings,
    upstream_verification: { path: await canonicalEvidenceFile(verificationPath),
      sha256: await fileHash(verificationPath, 512 * 1024 * 1024) },
    direct_delete_actions, source: mirrorReport.source, target: mirrorReport.target,
    destination: mirrorReport.destination, destination_root_id: mirrorReport.destination_root_id,
    checkpoint: { sha256: mirrorReport.predecessor.checkpoint_sha256,
      protected_sha256: mirrorReport.protected_checkpoint_sha256 },
    backup_profile: backupProfile,
    ...(recoveryReport ? { recovery: recoveryReport } : {}) };
  await authenticateCombinedUpstreamAuthority(report);
  return { report, approvedSha256: sha256Json(report) };
}

async function currentArtifact(api, mirror, key) {
  const pin = await api.head(key, false);
  if (!pin) return { exists: false, sha256: null, text: null };
  const text = await mirror.read(key);
  const body = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
  return { exists: true, sha256: createHash("sha256").update(body).digest("hex"), text };
}

async function recoverCombinedCheckpointPublication({ plan, journal, api, mirror, origin, lock, diagnostics,
  journalPath, approvedSha256 }) {
  requireThat(journal.cleanup_verified && journal.pending_action === null &&
    journal.actions.every(action => action.absent) && journal.checkpoint_plan,
  "Combined checkpoint publication recovery lacks complete cleanup and publication evidence");
  if (journal.terminal && journal.terminal !== "combined_completed") {
    throw new Error("A terminal failed combined journal cannot accept publication recovery evidence");
  }
  const destinationRootId = (await api.rootIdentity()).folder_id;
  if (destinationRootId !== plan.destination_root_id) throw new Error("Dropbox root identity changed during checkpoint recovery");
  await assertAuthorityCurrent(origin, { canonical_root: plan.mirror.source.canonical_root,
    latest_global: plan.mirror.source.latest_global, control: plan.mirror.source.control },
  "R2 authority changed during checkpoint recovery");
  const cleanup = await verifyUnifiedCleanup({ plan, api, lock, diagnostics });
  const publication = journal.checkpoint_plan;
  const plannedRoot = publication.root.sha256;
  const checkpointState = await currentArtifact(api, mirror, mirrorCheckpointKey);
  requireThat(checkpointState.exists, "Combined retirement checkpoint disappeared during recovery");
  requireThat(checkpointState.sha256 === plan.mirror.predecessor.checkpoint_sha256 || checkpointState.sha256 === plannedRoot,
    "Combined retirement checkpoint changed unexpectedly during recovery");
  const sourceEntries = new Map(publication.source_manifests.map(row => [row.key, row]));
  if (!journal.checkpoint_source_verified) {
    for (const [key, pin] of [[generation.observations_root_key, plan.mirror.source.canonical_root],
      [generation.observations_timeseries_latest_key, plan.mirror.source.latest_global]]) {
      const entry = sourceEntries.get(key);
      requireThat(entry && entry.sha256 === pin.sha256 && entry.byte_size === pin.byte_size,
        `Combined source manifest publication authority differs: ${key}`);
      const current = await currentArtifact(api, mirror, key);
      requireThat((current.exists || entry.previous_sha256 === null) &&
        (!current.exists || current.sha256 === pin.sha256 || current.sha256 === entry.previous_sha256),
      `Combined destination source manifest changed unexpectedly: ${key}`);
      if (!current.exists || current.sha256 !== pin.sha256) {
        await lock.assertOwned();
        const source = await origin.get(key);
        const body = Buffer.from(source.body);
        requireThat(createHash("sha256").update(body).digest("hex") === pin.sha256 &&
          body.length === pin.byte_size, `R2 source manifest identity changed: ${key}`);
        await mirror.upload(key, body);
        const readback = await currentArtifact(api, mirror, key);
        requireThat(readback.exists && readback.sha256 === pin.sha256,
          `Combined source manifest recovery readback differs: ${key}`);
      }
    }
    await lock.assertOwned();
    await appendCombinedJournal(journalPath, "checkpoint_source_manifests_verified", {
      root_sha256: plan.mirror.source.canonical_root.sha256,
      latest_sha256: plan.mirror.source.latest_global.sha256,
    });
  }
  for (const [key, sha256] of [[generation.observations_root_key, plan.mirror.source.canonical_root.sha256],
    [generation.observations_timeseries_latest_key, plan.mirror.source.latest_global.sha256]]) {
    const current = await currentArtifact(api, mirror, key);
    requireThat(current.exists && current.sha256 === sha256,
      `Combined source manifest differs from its planned authority during recovery: ${key}`);
  }
  const verifiedCount = journal.checkpoint_writes.filter(row => row.verified).length;
  const pendingIntent = journal.checkpoint_writes.length > verifiedCount ? journal.checkpoint_writes.at(-1) : null;
  requireThat(journal.checkpoint_writes.length === verifiedCount || journal.checkpoint_writes.length === verifiedCount + 1,
    "Combined checkpoint recovery has multiple unsettled child writes");
  const childTexts = new Map();
  for (let index = 0; index < publication.children.length; index++) {
    const child = publication.children[index];
    const current = await currentArtifact(api, mirror, child.key);
    requireThat((current.exists || child.previous_sha256 === null) &&
      (!current.exists || [child.previous_sha256, child.sha256].includes(current.sha256)),
    `Combined checkpoint child changed unexpectedly: ${child.key}`);
    if (index < verifiedCount) {
      requireThat(current.exists && current.sha256 === child.sha256,
        `Verified combined checkpoint child changed after acknowledgement: ${child.key}`);
      continue;
    }
    const hasIntent = journal.checkpoint_writes.length === index + 1;
    if (hasIntent) {
      requireThat(pendingIntent && pendingIntent.key === child.key && pendingIntent.sha256 === child.sha256,
        "Combined checkpoint child intent differs from the durable publication plan");
    } else {
      // An admitted interrupted shard can already hold its final bytes; only its root pointer is behind.
      requireThat(current.sha256 !== child.sha256 || child.previous_sha256 === child.sha256,
        `Combined checkpoint child appeared without a durable intent: ${child.key}`);
    }
    if (!current.exists || current.sha256 !== child.sha256) {
      const text = childTexts.get(child.sha256) ?? await readCombinedPayload(child.payload_path, child.sha256, child.payload_bytes);
      childTexts.set(child.sha256, text);
      if (!hasIntent) {
        await lock.assertOwned();
        await appendCombinedJournal(journalPath, "checkpoint_write_intent", {
          key: child.key, sha256: child.sha256, payload_path: child.payload_path, payload_bytes: child.payload_bytes,
        });
      }
      await lock.assertOwned();
      await mirror.upload(child.key, text);
      const readback = await currentArtifact(api, mirror, child.key);
      requireThat(readback.exists && readback.sha256 === child.sha256,
        `Combined checkpoint child recovery readback differs: ${child.key}`);
    }
    await lock.assertOwned();
    await appendCombinedJournal(journalPath, "checkpoint_write_verified", { key: child.key, sha256: child.sha256 });
  }
  const checkpointAfterChildren = await currentArtifact(api, mirror, mirrorCheckpointKey);
  requireThat(checkpointAfterChildren.exists &&
    [plan.mirror.predecessor.checkpoint_sha256, plannedRoot].includes(checkpointAfterChildren.sha256),
  "Combined retirement checkpoint changed during child recovery");
  if (!journal.root_intent) {
    requireThat(checkpointAfterChildren.sha256 === plan.mirror.predecessor.checkpoint_sha256,
      "Combined retirement checkpoint changed before root publication intent");
    await lock.assertOwned();
    await appendCombinedJournal(journalPath, "checkpoint_root_intent", {
      key: publication.root.key, sha256: publication.root.sha256,
      payload_path: publication.root.payload_path, payload_bytes: publication.root.payload_bytes,
    });
  }
  let finalCheckpoint = await currentArtifact(api, mirror, mirrorCheckpointKey);
  if (finalCheckpoint.sha256 !== plannedRoot) {
    const rootText = await readCombinedPayload(publication.root.payload_path, publication.root.sha256,
      publication.root.payload_bytes);
    await lock.assertOwned();
    await mirror.upload(publication.root.key, rootText);
    finalCheckpoint = await currentArtifact(api, mirror, mirrorCheckpointKey);
    requireThat(finalCheckpoint.exists && finalCheckpoint.sha256 === plannedRoot,
      "Combined retirement checkpoint root recovery readback differs");
  }
  if (!journal.root_verified) {
    await lock.assertOwned();
    await appendCombinedJournal(journalPath, "checkpoint_root_verified", {
      key: publication.root.key, sha256: plannedRoot,
    });
  }
  if (!journal.terminal) {
    await lock.assertOwned();
    await appendCombinedJournal(journalPath, "combined_completed", {
      approved_sha256: approvedSha256, checkpoint_sha256: plannedRoot,
    });
  }
  const checkpoint = validateHierarchicalStateRoot(JSON.parse(finalCheckpoint.text),
    generation.backup_state_prefix, generation);
  assertSelectedBackupState(generation, checkpoint);
  const rawInventory = JSON.parse((await origin.get(`${generation.backup_inventory_prefix}/root.json`)).body.toString("utf8"));
  const inventory = validateHierarchicalInventoryRoot(rawInventory);
  assertSelectedBackupInventory(generation, inventory);
  requireThat(inventory.observations.source_root_hash === plan.mirror.source.root_content_hash &&
    inventory.global_units.observations_timeseries_latest.sha256 === plan.mirror.source.latest_global.sha256,
  "Current scoped backup inventory does not match the approved recovery source");
  await verifyMirrorFinalCheckpoint({ plan: plan.mirror, checkpoint, mirror, origin, inventory,
    verifyAllShards: true, protectedCheckpointSha256: publication.protected_checkpoint_sha256 });
  const latestState = checkpoint.global_units.observations_timeseries_latest;
  requireThat(protectedCheckpoint(checkpoint) === publication.protected_checkpoint_sha256 &&
    checkpoint.observations.processed_source_root_hash === plan.mirror.source.root_content_hash &&
    latestState?.verified === true && latestState.source_relative_path === generation.observations_timeseries_latest_key &&
    latestState.processed_source_sha256 === plan.mirror.source.latest_global.sha256 &&
    latestState.byte_size === plan.mirror.source.latest_global.byte_size,
  "Recovered checkpoint does not match the approved converged source");
  return { destination_root_id: destinationRootId, checkpoint_sha256: plannedRoot, cleanup };
}

async function authenticateCombinedEnvironment({ plan, target, destination, api, origin, env, explicitProfile = false }) {
  requireThat(plan.observation_generation === generation.version &&
    plan.mirror.observation_generation === generation.version,
  "Combined retirement plan observation generation differs from the selected generation");
  requireThat(equal(plan.target, target) && equal(plan.mirror.target, target) &&
    plan.destination === destination && plan.mirror.destination === destination,
  "Combined retirement plan target or destination differs from the current configured environment");
  if (explicitProfile) {
    const binding = env.INPUT_TIMESERIES_BINDING_BACKUP_MODE?.trim();
    const parquet = env.INPUT_OBSERVATION_PARQUET_COPY_MODE?.trim();
    requireThat((!binding || binding === plan.backup_profile.timeseries_binding_backup_mode) &&
      (!parquet || parquet === plan.backup_profile.observation_parquet_copy_mode),
    "Combined retirement plan backup profile differs from the current configured environment");
  }
  const rootIdentity = await api.rootIdentity();
  requireThat(rootIdentity.folder_id === plan.destination_root_id,
    "Dropbox destination root identity differs from the approved combined plan");
  await assertAuthorityCurrent(origin, { canonical_root: plan.mirror.source.canonical_root,
    latest_global: plan.mirror.source.latest_global, control: plan.mirror.source.control },
  "R2 source or publication-control authority differs from the approved combined plan");
  return rootIdentity;
}

async function authenticateCombinedEvidence({ plan, planPath, extraEvidence = [] }) {
  return await authenticateCombinedEvidenceBundle({ plan, planPath, extraEvidence });
}

export function mirrorTransport(target, rcloneBin, signal, diagnostics) {
  const run = promisify(execFile);
  const bounded = async (args, maxBuffer = 256 * 1024 * 1024) => {
    if (diagnostics) diagnostics.dropbox_requests++;
    recordRcloneInvocation(args);
    return run(rcloneBin, [...args, "--retries", "1", "--low-level-retries", "1", "--timeout", "30s"],
      { signal, timeout: 120_000, maxBuffer });
  };
  const remote = key => joinTargetPath(target, key);
  const listing = async (key, stat) => {
    try {
      const { stdout } = await bounded(["lsjson", remote(key), ...(stat ? ["--stat"] : ["--recursive", "--files-only"]),
        "--hash", "--hash-type", "dropbox"]);
      const value = JSON.parse(stdout);
      if (stat && value) return { ...value, Path: path.posix.basename(key) };
      if (stat || Array.isArray(value)) return value;
      throw new Error(`Invalid Dropbox listing for ${key}`);
    } catch (error) {
      if (error.stderr && isRcloneNotFoundMessage(error.stderr)) return stat ? null : [];
      throw new Error(`Dropbox listing failed for ${key}: ${error.stderr?.trim() || error.message}`, { cause: error });
    }
  };
  return { target, async read(key) {
    const { stdout } = await bounded(["cat", remote(key)]);
    if (diagnostics) diagnostics.dropbox_read_bytes += Buffer.byteLength(stdout);
    return stdout;
  }, list: key => listing(key, false), stat: key => listing(key, true),
  async download(key, filename) {
    await bounded(["copyto", remote(key), filename], 4 * 1024 * 1024);
    if (diagnostics) diagnostics.dropbox_read_bytes += (await lstat(filename)).size;
  },
  async upload(key, body) {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uk_aq_combined_publication_"));
    const filename = path.join(tempDirectory, "payload");
    try {
      await writeFile(filename, body, { mode: 0o600 });
      await bounded(["copyto", filename, remote(key)], 4 * 1024 * 1024);
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  },
  remove: key => bounded(["deletefile", remote(key)], 4 * 1024 * 1024) };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const flags = ["retirement-journal", "retirement-sha256", "retirement-verify", "quarantine-dir", "output-dir",
    "settlement-evidence", "plan", "approved-sha256", "execution-approval", "journal-dir",
    "journal", "journal-sha256", "checkpoint-evidence", "checkpoint-evidence-sha256",
    "inventory-report-out", "backup-report-out", "timeseries-binding-backup-mode", "successor-verify", "successor-sha256"];
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true,
    options: { help: { type: "boolean" }, ...Object.fromEntries(flags.map(flag => [flag, { type: "string" }])) } });
  if (values.help) { console.log(usage); return; }
  const [mode] = positionals;
  const modes = { "combined-plan": ["retirement-journal", "retirement-sha256", "retirement-verify", "quarantine-dir", "output-dir"],
    "combined-apply": ["plan", "approved-sha256", "execution-approval", "journal-dir", "inventory-report-out", "backup-report-out"],
    "combined-verify": ["plan", "approved-sha256", "journal", "journal-sha256", "output-dir"],
    "combined-recover": ["plan", "approved-sha256", "journal", "journal-sha256", "settlement-evidence", "output-dir"],
    plan: ["retirement-journal", "retirement-sha256", "retirement-verify", "quarantine-dir", "output-dir"],
    apply: ["plan", "approved-sha256", "retirement-verify", "execution-approval", "journal-dir"],
    "verify-cleanup": ["plan", "approved-sha256", "journal", "journal-sha256", "output-dir"],
    verify: ["plan", "approved-sha256", "journal", "journal-sha256", "output-dir", "checkpoint-evidence", "checkpoint-evidence-sha256"] };
  if (positionals.length !== 1 || !modes[mode]?.every(flag => values[flag]?.trim()) ||
    Object.keys(values).some(flag => !modes[mode].includes(flag) &&
      !(["plan", "combined-plan"].includes(mode) && flag === "settlement-evidence") &&
      !(mode === "combined-plan" && ["successor-verify", "successor-sha256"].includes(flag)) &&
      !(["combined-plan", "combined-apply"].includes(mode) && flag === "timeseries-binding-backup-mode")) ||
    Boolean(values["successor-verify"]) !== Boolean(values["successor-sha256"])) throw new Error(usage);
  const approvedSha256 = values["approved-sha256"];
  const planPath = values.plan ? await canonicalEvidenceFile(values.plan) : null;
  const envelope = planPath && await readPlan(planPath);
  const plan = envelope && (mode.startsWith("combined-")
    ? authenticateCombinedPlan(envelope, approvedSha256) : authenticateMirrorPlan(envelope, approvedSha256));
  if (resolveObservationHistoryGeneration(env) !== generation) throw new Error("Mirror convergence requires selected v3 history");
  const r2 = resolveHistoryBackupR2(env);
  const target = { endpoint: r2.endpoint, bucket: r2.bucket, region: r2.region };
  const destination = configuredHistoryDropboxRoot(env);
  const rcloneBin = env.UK_AQ_R2_HISTORY_BACKUP_RCLONE_BIN || "rclone";
  if (mode.startsWith("combined-")) assertHistoryBackupRemotes({ env, rcloneBin, dropbox: true });
  const owner = mode.startsWith("combined-") ? "r2_history_dropbox_backup" : "observation_retirement_mirror";
  const runId = randomUUID();
  const verification = values["retirement-verify"] && await readPlan(await canonicalEvidenceFile(values["retirement-verify"]));
  // APPLY provider request counts, accumulated by this process and every child of the locked backup.
  let requestLog = null;
  if (mode === "combined-apply") {
    installProviderRequestCounting();
    const directory = await safeOutput(path.resolve(values["journal-dir"]), plan.mirror.archive.root);
    requestLog = path.join(directory, `retirement-combined-${approvedSha256}.provider-requests-${runId}.log`);
    process.env[PROVIDER_REQUEST_LOG_ENV] = requestLog;
  }
  const diagnostics = collectDiagnostics();
  const progress = startProgress(diagnostics, `retirement_mirror_${mode}`);
  let result;
  let failed = false;
  try {
    result = await withHistoryWriterClient(env.SUPABASE_DB_URL || env.DATABASE_URL, client =>
      withObservationsGlobalOperationLock({ client, owner, runId }, async (identity, lock) => {
        const lockStarted = performance.now();
        try {
          const session = await lock.assertOwned();
          const mirror = mirrorTransport(destination, rcloneBin, lock.signal, diagnostics);
          mirror.api = dropboxTransport(destination, env, lock, diagnostics);
          const origin = createOrigin(r2, publicationTrackingEnabled(env), target, lock, diagnostics, "verify", progress);
          if (mode === "combined-plan") {
            const bindingMode = values["timeseries-binding-backup-mode"] ?? env.INPUT_TIMESERIES_BINDING_BACKUP_MODE ?? "pack";
            const parquetCopyMode = env.INPUT_OBSERVATION_PARQUET_COPY_MODE ?? "full";
            if (!["individual", "dual", "pack"].includes(bindingMode) || !["full", "reuse_matching"].includes(parquetCopyMode)) {
              throw new Error("Combined PLAN backup profile is not supported by the ordinary locked backup owner");
            }
            return await buildCombinedPlan({ origin, mirror, verification, verificationPath: values["retirement-verify"],
              retirementJournal: values["retirement-journal"], retirementSha256: values["retirement-sha256"],
              quarantineDirectory: values["quarantine-dir"], settlement: values["settlement-evidence"],
              successor: values["successor-verify"] ? { path: await canonicalEvidenceFile(values["successor-verify"]),
                sha256: values["successor-sha256"] } : null,
              backupProfile: { timeseries_binding_backup_mode: bindingMode, observation_parquet_copy_mode: parquetCopyMode,
                max_days_per_run: "0", timeseries_binding_packs_only: false } });
          }
          if (mode === "plan") {
            const { report, approvedSha256 } = await planMirror({ origin, mirror, verification, quarantineDirectory: values["quarantine-dir"],
              settlement: values["settlement-evidence"], input: { journal_path: await canonicalEvidenceFile(values["retirement-journal"]),
                approved_sha256: values["retirement-sha256"] } });
            return { report, approvedSha256 };
          }
          if (mode === "combined-apply") {
            await authenticateCombinedEnvironment({ plan, target, destination, api: mirror.api, origin, env });
            requireThat(await combinedCodeIdentity() === plan.code_sha256,
              "Code changed after the reviewed combined PLAN; make and review a new PLAN");
            const backupMode = values["timeseries-binding-backup-mode"] ?? plan.backup_profile.timeseries_binding_backup_mode;
            if (backupMode !== plan.backup_profile.timeseries_binding_backup_mode ||
                (env.INPUT_OBSERVATION_PARQUET_COPY_MODE ?? "full") !== plan.backup_profile.observation_parquet_copy_mode) {
              throw new Error("Combined APPLY backup profile differs from the reviewed PLAN");
            }
            await authenticateCombinedEvidence({ plan, planPath });
            const destinationRootId = (await mirror.api.rootIdentity()).folder_id;
            const predecessorPins = { canonical_root: await mirror.api.head(generation.observations_root_key, true),
              latest_global: await mirror.api.head(generation.observations_timeseries_latest_key, true),
              checkpoint: await mirror.api.head(mirrorCheckpointKey, true) };
            if (destinationRootId !== plan.destination_root_id || !equal(predecessorPins, plan.mirror.predecessor_provider_pins) ||
                createHash("sha256").update(await mirror.read(mirrorCheckpointKey)).digest("hex") !== plan.mirror.predecessor.checkpoint_sha256) {
              throw new Error("Dropbox destination root, predecessor pins or checkpoint changed after combined PLAN");
            }
            for (const [base, approved] of Object.entries(plan.mirror.provider_inventories)) {
              await lock.assertOwned();
              const actual = await mirror.api.inventoryFolder(base, approved?.root?.id ?? null);
              if (!equal(actual?.root ?? null, approved?.root ?? null) ||
                  !equal([...(actual?.entries ?? [])].sort((a, b) => a.key.localeCompare(b.key)),
                    [...(approved?.entries ?? [])].sort((a, b) => a.key.localeCompare(b.key)))) {
                throw new Error(`Complete Dropbox inventory changed after combined PLAN: ${base}`);
              }
            }
            const journalDirectory = await safeOutput(path.resolve(values["journal-dir"]), plan.mirror.archive.root);
            const reportPaths = [];
            for (const requested of [values["inventory-report-out"], values["backup-report-out"]]) {
              const absolute = path.resolve(requested);
              const directory = await safeOutput(path.dirname(absolute), plan.mirror.archive.root);
              const outputPath = path.join(directory, path.basename(absolute));
              if (await lstat(outputPath).catch(error => { if (error.code === "ENOENT") return null; throw error; })) {
                throw new Error(`Combined APPLY report already exists: ${outputPath}`);
              }
              reportPaths.push(outputPath);
            }
            if (reportPaths[0] === reportPaths[1]) throw new Error("Combined APPLY requires separate inventory and backup reports");
            const writerGitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("../..", import.meta.url), encoding: "utf8" }).trim();
            const nonce = randomUUID();
            const operation = { ...v3PublicationOperation({ owner, runId, writerGitSha, nonce }), lock: { ...identity, backend_pid: session } };
            const journal = await createCombinedJournal(journalDirectory, envelope, planPath, approvedSha256,
              values["execution-approval"], operation);
            const names = OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV;
            const backupEnv = { ...env, ...(requestLog ? { [PROVIDER_REQUEST_LOG_ENV]: requestLog } : {}),
              [names.held]: "true", [names.owner]: owner, [names.runId]: runId,
              [names.logicalIdentity]: identity.logical_identity, [names.classId]: String(identity.class_id),
              [names.objectId]: String(identity.object_id), [names.nonce]: nonce,
              [names.acquired]: "true", [names.waitMs]: "0", [names.outcome]: "held" };
            try {
              await lock.assertOwned();
              await appendCombinedJournal(journal.filename, "combined_preflight_verified", { plan_sha256: approvedSha256,
                destination_root_id: destinationRootId, checkpoint_sha256: plan.mirror.predecessor.checkpoint_sha256,
                provider_inventory_sha256: sha256Json(plan.mirror.provider_inventories),
                canonical_root_identity: predecessorPins.canonical_root, latest_identity: predecessorPins.latest_global,
                checkpoint_identity: predecessorPins.checkpoint });
              requireObservationsGlobalOperationLockContext({ env: backupEnv, expectedOwner: owner, expectedRunId: runId });
            } catch (error) { await journal.close(); throw error; }
            const backupArgs = ["--source-root", `uk_aq_r2:${r2.bucket}`, "--dest-root", destination,
              "--generation", "v3", "--timeseries-binding-backup-mode", backupMode,
              "--observation-parquet-copy-mode", plan.backup_profile.observation_parquet_copy_mode,
              "--max-days-per-run", "0", "--inventory-report-out", reportPaths[0],
              "--backup-report-out", reportPaths[1],
              "--retirement-combined-plan", planPath, "--retirement-combined-sha256", approvedSha256,
              "--retirement-combined-journal", journal.filename, "--retirement-execution-approval", values["execution-approval"]];
            const forcePruneLimit = String(env.UK_AQ_R2_HISTORY_FORCE_PRUNE_MAX_DAYS_PER_RUN ?? "50").trim() || "50";
            backupArgs.push("--force-prune-max-days-per-run", forcePruneLimit,
              "--checkpoint-batch-units", String(env.UK_AQ_R2_HISTORY_CHECKPOINT_BATCH_UNITS ?? "10"),
              "--checkpoint-flush-seconds", String(env.UK_AQ_R2_HISTORY_CHECKPOINT_FLUSH_SECONDS ?? "60"));
            if (backupMode === "pack") backupArgs.push("--allow-experimental-pack-only");
            try {
              await lock.assertOwned();
              const exitCode = await runChildWhileLockHeld({
                command: process.execPath,
                commandArgs: [fileURLToPath(new URL("../backup_r2/uk_aq_run_locked_history_backup.mjs", import.meta.url)), ...backupArgs],
                env: backupEnv,
                lockSignal: lock.signal,
                originalOperation: {
                  runId, nonce,
                  assertOwned: async () => { lock.assertHeld(); return await lock.assertOwned(); },
                },
              });
              if (exitCode !== 0) throw new Error(`Locked backup runner exited with status ${exitCode}`);
              await lock.assertOwned();
              const journalState = await readCombinedJournal(journal.filename, envelope, approvedSha256, planPath);
              if (journalState.terminal !== "combined_completed" || !journalState.cleanup_verified || !journalState.root_verified ||
                  !journalState.checkpoint_plan || !journalState.checkpoint_source_verified) {
                throw new Error("Combined backup returned without complete cleanup and checkpoint publication evidence");
              }
              return { ok: true, journal_path: journal.filename, journal_sha256: journalState.journal_sha256,
                plan_path: planPath, approved_sha256: approvedSha256,
                backup_report: reportPaths[1], inventory_report: reportPaths[0] };
            } catch (error) {
              const state = await readCombinedJournal(journal.filename, envelope, approvedSha256, planPath).catch(() => null);
              if (state && !state.terminal && !state.checkpoint_plan && !state.checkpoint_root_sha256 &&
                  state.checkpoint_writes.length === 0) {
                await appendCombinedJournal(journal.filename, "combined_failed", { error: error.message });
              }
              throw error;
            } finally { await journal.close(); }
          }
          if (mode === "combined-recover") {
            await authenticateCombinedEnvironment({ plan, target, destination, api: mirror.api, origin, env, explicitProfile: true });
            const journalPath = await canonicalEvidenceFile(values.journal);
            const prior = await readCombinedJournal(journalPath, envelope, approvedSha256, planPath);
            if (prior.journal_sha256 !== values["journal-sha256"]) throw new Error("Recovery journal digest differs");
            const evidence = await authenticateCombinedEvidence({ plan, planPath, extraEvidence: [prior.journal_path] });
            if (prior.terminal === "combined_completed") return { ok: true, already_completed: true,
              plan_path: planPath, journal_path: prior.journal_path, journal_sha256: prior.journal_sha256 };
            if (prior.pending_action !== null && !values["settlement-evidence"].trim()) {
              throw new Error("Unsettled Dropbox action requires an operator settlement reference before residual PLAN");
            }
            if (prior.checkpoint_plan) {
              const completed = await recoverCombinedCheckpointPublication({ plan, journal: prior,
                api: mirror.api, mirror, origin, lock, diagnostics, journalPath: prior.journal_path,
                approvedSha256 });
              const settled = await readCombinedJournal(prior.journal_path, envelope, approvedSha256, planPath);
              requireThat(settled.terminal === "combined_completed" && settled.cleanup_verified && settled.root_verified,
                "Combined checkpoint publication recovery did not produce a complete journal");
              return { ok: true, recovered_checkpoint_publication: true, plan_path: planPath,
                journal_path: settled.journal_path, journal_sha256: settled.journal_sha256,
                plan_code_sha256: plan.code_sha256, recovery_code_sha256: await combinedCodeIdentity(),
                checkpoint_sha256: completed.checkpoint_sha256, cleanup: completed.cleanup };
            }
            if (prior.root_verified || prior.root_intent || prior.checkpoint_writes.length || prior.checkpoint_source_verified) {
              throw new Error("Checkpoint publication intent lacks its durable publication plan");
            }
            const jobOutcome = await settleCombinedBatchJob({ plan, journal: prior, api: mirror.api });
            const recovered = await buildCombinedPlan({ origin, mirror, verification: evidence.verification,
              verificationPath: plan.upstream_verification.path,
              retirementJournal: plan.mirror.input.journal_path,
              retirementSha256: plan.mirror.input.approved_sha256, quarantineDirectory: plan.mirror.quarantine_root,
              settlement: values["settlement-evidence"], backupProfile: plan.backup_profile,
              successor: plan.mirror.successor ?? null,
              recovery: { source_plan_path: planPath, source_plan_sha256: approvedSha256,
                source_journal_path: prior.journal_path, source_journal_sha256: prior.journal_sha256,
                settled_action: prior.pending_action, settlement: values["settlement-evidence"],
                ...(jobOutcome ? { job_outcome: jobOutcome } : {}) },
              priorTargets: combinedPlanTargets(plan), priorSiblings: plan.retained_siblings });
            authenticateCombinedPlan(recovered, recovered.approvedSha256);
            await verifyCombinedRecoveryChain(recovered.report);
            return recovered;
          }
          if (mode === "combined-verify") {
            await authenticateCombinedEnvironment({ plan, target, destination, api: mirror.api, origin, env, explicitProfile: true });
            const journalPath = await canonicalEvidenceFile(values.journal);
            const journal = await readCombinedJournal(journalPath, envelope, approvedSha256, planPath);
            if (journal.journal_sha256 !== values["journal-sha256"] || journal.terminal !== "combined_completed" ||
                !journal.cleanup_verified || !journal.root_verified || !journal.checkpoint_plan ||
                !journal.checkpoint_source_verified || journal.pending_action !== null ||
                journal.actions.some(action => !action.absent)) {
              throw new Error("Independent VERIFY requires the exact completed cleanup and checkpoint journal");
            }
            await authenticateCombinedEvidence({ plan, planPath, extraEvidence: [journal.journal_path] });
            const checked = await verifyUnifiedCleanup({ plan, api: mirror.api, lock, diagnostics });
            const currentRoot = await mirror.api.head(generation.observations_root_key, true);
            const currentLatest = await mirror.api.head(generation.observations_timeseries_latest_key, true);
            if (!currentRoot || !currentLatest ||
                currentRoot.size !== plan.mirror.source.canonical_root.byte_size ||
                currentLatest.size !== plan.mirror.source.latest_global.byte_size) {
              throw new Error("Current Dropbox root/latest provider identity differs from the approved source identities");
            }
            const rootBody = await mirror.api.read(generation.observations_root_key, currentRoot);
            const latestBody = await mirror.api.read(generation.observations_timeseries_latest_key, currentLatest);
            if (createHash("sha256").update(rootBody).digest("hex") !== plan.mirror.source.canonical_root.sha256 ||
                createHash("sha256").update(latestBody).digest("hex") !== plan.mirror.source.latest_global.sha256) {
              throw new Error("Current Dropbox root/latest bytes differ from the approved source identities");
            }
            const checkpointText = await mirror.read(mirrorCheckpointKey);
            const checkpoint = validateHierarchicalStateRoot(JSON.parse(checkpointText), generation.backup_state_prefix, generation);
            assertSelectedBackupState(generation, checkpoint);
            const checkpointSha256 = createHash("sha256").update(checkpointText).digest("hex");
            const latestChildWrites = new Map(journal.checkpoint_writes.map(write => [write.key, write]));
            for (const write of latestChildWrites.values()) {
              const body = await mirror.read(write.key);
              if (createHash("sha256").update(body).digest("hex") !== write.sha256) {
                throw new Error(`Retirement checkpoint child readback changed: ${write.key}`);
              }
            }
            for (const child of journal.checkpoint_plan.children) {
              const match = /^_ops\/checkpoints\/r2_history_backup_state_v2\/observation_prune_audit\/year=(\d{4})\/month=(\d{2})\.json$/.exec(child.key);
              if (!match) continue;
              const audit = validateObservationPruneAuditMonthState(JSON.parse(await mirror.read(child.key)), match[1], match[2]);
              requireThat(audit.days.every(item => !plan.mirror.units.days.includes(item.day_utc)),
                `Retired day remains in published prune audit: ${child.key}`);
            }
            const rawInventory = JSON.parse((await origin.get(`${generation.backup_inventory_prefix}/root.json`)).body.toString("utf8"));
            const inventory = validateHierarchicalInventoryRoot(rawInventory);
            assertSelectedBackupInventory(generation, inventory);
            requireThat(inventory.observations.source_root_hash === plan.mirror.source.root_content_hash &&
              inventory.global_units.observations_timeseries_latest.sha256 === plan.mirror.source.latest_global.sha256,
            "Current scoped backup inventory does not match the approved retirement source");
            await verifyMirrorFinalCheckpoint({ plan: plan.mirror, checkpoint, mirror, origin, inventory,
              verifyAllShards: true, protectedCheckpointSha256: journal.checkpoint_plan.protected_checkpoint_sha256 });
            const latestState = checkpoint.global_units.observations_timeseries_latest;
            if (checkpointSha256 !== journal.checkpoint_root_sha256 ||
                checkpointSha256 !== journal.planned_root_sha256 ||
                protectedCheckpoint(checkpoint) !== journal.checkpoint_plan?.protected_checkpoint_sha256 ||
                checkpoint.observations.processed_source_root_hash !== plan.mirror.source.root_content_hash ||
                JSON.parse(rootBody.toString("utf8")).content_hash !== plan.mirror.source.root_content_hash ||
                latestState?.verified !== true || latestState.source_relative_path !== generation.observations_timeseries_latest_key ||
                latestState.processed_source_sha256 !== plan.mirror.source.latest_global.sha256 ||
                latestState.byte_size !== plan.mirror.source.latest_global.byte_size) {
              throw new Error("Checkpoint root, protected domains or processed source identities did not converge");
            }
            const report = { schema_version: 1, kind: "retirement_mirror_combined_verification", ok: true,
              plan_path: planPath, plan_sha256: approvedSha256,
              plan_code_sha256: plan.code_sha256, verifier_code_sha256: await combinedCodeIdentity(),
              journal_path: journal.journal_path, journal_sha256: journal.journal_sha256,
              destination: plan.destination, destination_root_id: plan.destination_root_id,
              source: plan.source, checkpoint_sha256: checkpointSha256,
              current_root_identity: currentRoot, current_latest_identity: currentLatest,
              cleanup: checked, protected_checkpoint_sha256: protectedCheckpoint(checkpoint),
              root_last_publication_verified: true, no_uncertain_mutations: true,
              verification_operation: { owner, run_id: runId, lock: { ...identity, backend_pid: session } } };
            return { ok: true, report, approvedSha256: sha256Json(report) };
          }
          if (mode === "verify" || mode === "verify-cleanup") {
            await assertDistinctEvidenceFiles(values.plan, values.journal, values["checkpoint-evidence"],
              ...plan.chain.map(entry => entry.path));
            const journal = await readMirrorJournal(values.journal, approvedSha256);
            if (journal.terminal !== "mirror_completed" || journal.journal_sha256 !== values["journal-sha256"]) {
              throw new Error("Mirror verification requires its exact completed journal");
            }
            const mirrorOperation = { journal_path: journal.journal_path, journal_sha256: journal.journal_sha256,
              approved_sha256: approvedSha256, plan_sha256: approvedSha256, operation: journal.header.original_operation };
            const destinationRootId = (await mirror.api.rootIdentity()).folder_id;
            if (plan.destination_root_id && plan.destination_root_id !== destinationRootId) throw new Error("Mirror provider root changed");
            const checkpointSha256 = createHash("sha256").update(await mirror.read(mirrorCheckpointKey)).digest("hex");
            let checkpointEvidence, checkpointReference, cleanup, cleanupInventories, inventory;
            if (mode === "verify") {
              checkpointReference = { path: await canonicalEvidenceFile(values["checkpoint-evidence"]), sha256: values["checkpoint-evidence-sha256"] };
              const publication = await readPlan(checkpointReference.path);
              cleanup = publication.report.cleanup;
              await assertDistinctEvidenceFiles(values.plan, values.journal, checkpointReference.path, cleanup?.path,
                ...plan.chain.map(entry => entry.path));
              if (plan.deferred.length && cleanup?.kind === "continuation") {
                const receipt = await readMirrorContinuationReceipt(cleanup.path, cleanup.sha256, {
                  mirrorPlan: plan, mirrorJournalPath: journal.journal_path, mirrorJournalSha256: journal.journal_sha256 });
                cleanupInventories = receipt.cleanupInventories;
                if (receipt.report.destination_root_id !== destinationRootId ||
                  !equal(receipt.plan.preparation_evidence, publication.report.previous_preparation)) {
                  throw new Error("Final verification has inconsistent preparation and continuation authority");
                }
              } else if (!plan.deferred.length && cleanup?.kind === "mirror") {
                cleanupInventories = (await readMirrorCleanupReceipt(cleanup.path, cleanup.sha256, journal)).inventories;
              } else throw new Error("Final verification requires the applicable independent cleanup receipt");
              inventory = JSON.parse((await origin.get(`${generation.backup_inventory_prefix}/root.json`)).body.toString("utf8"));
              checkpointEvidence = readRetirementCheckpointEvidence(checkpointReference, { plan, mirrorOperation,
                destinationRootId, inventory, checkpointSha256, phase: "final", cleanup });
              if (!checkpointEvidence.retirement_converged) throw new Error("Final checkpoint publication has not converged");
            }
            const checked = mode === "verify-cleanup" ? await verifyMirrorCleanup({ origin, mirror, plan }) :
              await verifyMirror({ origin, mirror, plan, checkpointEvidence, cleanupInventories, inventory });
            const report = { ...checked, schema_version: 1,
              kind: mode === "verify-cleanup" ? "retirement_mirror_cleanup_verification" : "retirement_mirror_convergence_verification",
              observation_generation: generation.version, plan_path: await canonicalEvidenceFile(values.plan),
              plan_sha256: approvedSha256, journal_path: journal.journal_path, journal_sha256: journal.journal_sha256,
              operation: journal.header.original_operation, verification_operation: { owner, run_id: runId, lock: { ...identity, backend_pid: session } },
              r2_retirement_evidence: { input: plan.input, chain: plan.chain }, target: plan.target, source: plan.source,
              destination: plan.destination, destination_root_id: destinationRootId, checkpoint_sha256: checkpointSha256,
              current_root_identity: await mirror.api.head(generation.observations_root_key, true),
              current_latest_identity: await mirror.api.head(generation.observations_timeseries_latest_key, true),
              checkpoint_evidence: checkpointReference ?? null, cleanup: cleanup ?? null };
            return { ok: true, checkpoint_converged: checked.checkpoint_converged, report,
              approvedSha256: createHash("sha256").update(JSON.stringify(report)).digest("hex") };
          }
          const journalDirectory = await safeOutput(await realpath(values["journal-dir"]), plan.archive.root);
          const writerGitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("../..", import.meta.url), encoding: "utf8" }).trim();
          const operation = { ...v3PublicationOperation({ owner, runId, writerGitSha, nonce: `${runId}:${session}` }), lock: { ...identity, backend_pid: session } };
          return await applyMirror({ origin, mirror, envelope, approvedSha256, verification, journalDirectory, operation,
            executionApproval: values["execution-approval"] });
        } finally {
          diagnostics.global_lock_ms = Math.round(performance.now() - lockStarted);
        }
      }), { applicationName: owner });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    progress.stop();
    if (requestLog) {
      delete process.env[PROVIDER_REQUEST_LOG_ENV];
      // Never replace the operation's own outcome with a reporting failure.
      try {
        diagnostics.provider_requests = summariseProviderRequests(requestLog);
        await saveJson(path.dirname(requestLog), path.basename(requestLog).replace(/\.log$/, ".json"),
          { ok: !failed, mode, run_id: runId, plan_sha256: approvedSha256, provider_requests: diagnostics.provider_requests });
      } catch (error) {
        console.error(`Provider request summary failed: ${error.message}; raw log: ${requestLog}`);
      }
    }
    if (failed) console.error(JSON.stringify({ mode, diagnostics }));
  }
  result.diagnostics = diagnostics;
  if (mode !== "apply" && mode !== "combined-apply") {
    const evidenceRoot = plan?.mirror?.archive?.root ?? plan?.archive?.root ?? result.report?.mirror?.archive?.root ?? result.report?.archive?.root;
    const directory = await safeOutput(path.resolve(values["output-dir"]), evidenceRoot);
    result.evidence_path = await saveJson(directory, mode === "combined-plan" ? "combined-plan.json" :
      mode === "plan" ? "mirror-plan.json" : `mirror-${mode}-${runId}.json`, result);
  }
  const summary = mode === "combined-plan" ? { evidence_path: result.evidence_path, approved_sha256: result.approvedSha256,
    direct_deletes: result.report.direct_delete_actions.length, deferred_files: result.report.deferred.schedule.length,
    exclusive_folders: result.report.deferred.folders.length, already_absent: result.report.deferred.already_absent.length,
    ...(result.report.mirror.checkpoint_admission ? { checkpoint_admission: result.report.mirror.checkpoint_admission } : {}), diagnostics } :
    mode === "plan" ? { evidence_path: result.evidence_path, approved_sha256: result.approvedSha256,
      deletes: result.report.deletes.length, deferred: result.report.deferred.length, retired_units: result.report.units, diagnostics } : result;
  console.log(JSON.stringify(summary, null, 2));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => { if (result?.ok === false) process.exitCode = 1; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

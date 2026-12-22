import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";

import { batchLimits } from "./uk_aq_inactive_history_transport.mjs";
import { fileHash, hashBytes, readJson, requireThat, safeKey, shaPattern } from "./uk_aq_inactive_history_scope.mjs";
import {
  assertSelectedBackupInventory, assertSelectedBackupState,
  validateHierarchicalInventoryRoot, validateHierarchicalStateRoot,
  validateObservationMonthInventoryShard,
} from "../../backup_r2/lib/hierarchical_backup_v2.mjs";
import { validateExplainedRetirementCheckpointProgress } from "../../backup_r2/lib/retired_observation_checkpoint.mjs";
import {
  checkMirrorSource, readMirrorReceipt, verifyMirrorBeforeBackup,
  verifyMirrorSourceEvidence, generation, mirrorCheckpointKey as checkpointKey,
} from "./uk_aq_retirement_mirror.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const compare = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));
const keyOrder = (left, right) => compare(left.key, right.key);
const rootKey = generation.observations_root_key;
const latestKey = generation.observations_timeseries_latest_key;
const continuationKind = "retirement_mirror_continuation";
const receiptKind = "retirement_mirror_continuation_receipt";

function validateSchedule(schedule) {
  requireThat(Array.isArray(schedule), "Continuation schedule must be an array");
  const seen = new Set(), ids = new Set();
  for (const row of schedule) {
    requireThat(safeKey(row?.key) && row.key === row.key.toLowerCase() && !seen.has(row.key) &&
      typeof row.id === "string" && row.id.startsWith("id:") && /^[a-f0-9]{9,}$/.test(row.rev ?? "") &&
      !ids.has(row.id) &&
      Number.isSafeInteger(row.size) && row.size >= 0 && shaPattern.test(row.hash ?? "") &&
      Number.isSafeInteger(row.byte_size) && row.byte_size === row.size &&
      shaPattern.test(row.dropbox_hash ?? "") && row.dropbox_hash === row.hash,
    `Invalid or duplicate exact Dropbox continuation identity: ${row?.key}`);
    seen.add(row.key);
    ids.add(row.id);
  }
}

export function continuationBatches(schedule, limit = batchLimits.dropbox) {
  requireThat(Number.isInteger(limit) && limit > 0 && limit <= 1000, "Dropbox batch limit must be within 1..1000");
  validateSchedule(schedule);
  const batches = [];
  for (let offset = 0; offset < schedule.length; offset += limit) batches.push(schedule.slice(offset, offset + limit));
  return batches;
}

function wireRows(rows) {
  return rows.map(({ key, id, rev, size, hash }) => ({ key, id, rev, size, hash }));
}

function journalOutcomes(rows, outcomes) {
  return rows.map((row, index) => ({ key: row.key, status: outcomes[index]?.status,
    ...(outcomes[index]?.status === "deleted" ? { identity: wireRows([row])[0] } : {}),
    ...(outcomes[index]?.code ? { code: outcomes[index].code } : {}) }));
}

async function assertCheckpointProgress(plan, text, mirror, origin) {
  const state = validateHierarchicalStateRoot(JSON.parse(text), generation.backup_state_prefix, generation);
  assertSelectedBackupState(generation, state);
  if (hashBytes(text) !== plan.predecessor.checkpoint_sha256) {
    const inventoryResult = await origin.get(`${generation.backup_inventory_prefix}/root.json`);
    const inventory = validateHierarchicalInventoryRoot(JSON.parse(inventoryResult.body.toString("utf8")));
    assertSelectedBackupInventory(generation, inventory);
    requireThat(inventory.observations.source_root_hash === plan.source.root_content_hash &&
      inventory.global_units.observations_timeseries_latest.sha256 === plan.source.latest_global.sha256,
    "Current scoped backup inventory does not match the approved retirement source");
    await validateExplainedRetirementCheckpointProgress({ plan, stateRoot: state,
      stateRootPrefix: generation.backup_state_prefix,
      loadCheckpointMonth: key => mirror.read(key), inventory,
      observationsPrefix: generation.observations_prefix,
      loadInventoryMonth: async month => {
        const result = await origin.get(month.inventory_shard_key);
        return validateObservationMonthInventoryShard(JSON.parse(result.body.toString("utf8")));
      },
      loadSourceMonthManifest: async month => {
        const result = await origin.get(month.manifest_key);
        return JSON.parse(result.body.toString("utf8"));
      } });
  }
  return state;
}

function commonMirrorOptions(mirror, continuation = null, continuationReady = false, preservationStamps = null) {
  return {
    list: key => mirror.list(key),
    read: key => mirror.read(key),
    continuation,
    continuationReady,
    preservationStamps,
  };
}

async function authenticateOriginal({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256,
  continuation = null }) {
  const filename = path.resolve(mirrorJournalPath);
  const originalPlan = await readMirrorReceipt(filename, mirrorApprovedSha256);
  requireThat(originalPlan.schema_version === 2 &&
    originalPlan.destination === mirror.target && equal(origin.target, originalPlan.target) &&
    digest(originalPlan) === mirrorApprovedSha256 && await fileHash(filename) === mirrorJournalSha256,
  "Completed original mirror journal does not match the continuation input");
  const { graph } = await verifyMirrorSourceEvidence(origin, originalPlan);
  const rootIdentity = await api.rootIdentity();
  const preservationStamps = new Map();
  await verifyMirrorBeforeBackup(originalPlan, commonMirrorOptions(mirror, continuation, true, preservationStamps));
  const checkpointPin = await api.head(checkpointKey, true);
  const checkpointText = await api.read(checkpointKey, checkpointPin);
  const checkpoint = await assertCheckpointProgress(originalPlan, checkpointText, mirror, origin);
  return { plan: originalPlan, graph, rootIdentity, checkpoint, checkpointText, preservationStamps,
    mirrorOperation: { journal_path: filename, journal_sha256: mirrorJournalSha256,
      approved_sha256: mirrorApprovedSha256, plan_sha256: mirrorApprovedSha256 },
    r2RetirementEvidence: { input: originalPlan.input, chain: originalPlan.chain } };
}

function groupDeferredByBase(plan) {
  const bases = new Set(Object.keys(plan.affected_listings));
  const groups = new Map();
  for (const entry of plan.deferred) {
    requireThat(entry.kind === "parquet" && safeKey(entry.key) && entry.key === entry.key.toLowerCase() &&
      Number.isSafeInteger(entry.byte_size) && entry.byte_size >= 0 && shaPattern.test(entry.dropbox_hash ?? "") &&
      entry.preservation?.kind === "archive" && typeof entry.preservation.path === "string" &&
      shaPattern.test(entry.preservation.sha256 ?? ""), `Invalid approved deferred Parquet identity: ${entry.key}`);
    let base = path.posix.dirname(entry.key);
    while (base !== "." && !bases.has(base)) base = path.posix.dirname(base);
    requireThat(bases.has(base), `Deferred Parquet is outside every approved affected listing: ${entry.key}`);
    const rows = groups.get(base) ?? new Map();
    requireThat(!rows.has(entry.key), `Duplicate approved deferred Parquet: ${entry.key}`);
    rows.set(entry.key, entry);
    groups.set(base, rows);
  }
  return groups;
}

export function assertLinkedToMirrorContinuation(continuation, mirrorPlan, mirrorOperation) {
  const keys = mirrorPlan.deferred.map(({ key, byte_size, dropbox_hash }) => ({ key, byte_size, dropbox_hash })).sort(keyOrder);
  requireThat(continuation.original_mirror.approved_sha256 === mirrorOperation.approved_sha256 &&
    continuation.original_mirror.journal_sha256 === mirrorOperation.journal_sha256 &&
    path.resolve(continuation.original_mirror.journal_path) === path.resolve(mirrorOperation.journal_path) &&
    digest(mirrorPlan) === mirrorOperation.approved_sha256 &&
    equal(continuation.r2_retirement_evidence, { input: mirrorPlan.input, chain: mirrorPlan.chain }) &&
    continuation.destination === mirrorPlan.destination && equal(continuation.target, mirrorPlan.target) &&
    equal(continuation.source, mirrorPlan.source) && continuation.deferred_files === keys.length &&
    continuation.deferred_keys_sha256 === digest(keys),
  "Retirement continuation does not account for the full approved deferred Parquet set");
  const bases = Object.keys(mirrorPlan.affected_listings ?? {});
  const owned = ancestorFolders([...mirrorPlan.deferred, ...(mirrorPlan.deletes ?? [])].map(row => row.key));
  const retained = ancestorFolders([...(mirrorPlan.retained_file_keys ?? []), ...(mirrorPlan.successor_manifests ?? []).map(row => row.key)]);
  for (const folder of continuation.folders ?? []) {
    requireThat(bases.some(base => folder.root.key === base || folder.root.key.startsWith(`${base}/`)) &&
      [folder.root, ...folder.directories].every(dir => owned.has(dir.key)) &&
      !retained.has(folder.root.key), `Folder is outside exclusive approved retirement evidence: ${folder.root.key}`);
  }
}

// The original mirror planner selects only retired day, connector or pollutant
// scopes. A directory additionally needs evidence from an approved retired key;
// an unexplained empty directory must never be swept up by a recursive delete.
export function ancestorFolders(keys) {
  const parents = new Set();
  for (const key of keys) {
    for (let parent = path.posix.dirname(key); parent !== "."; parent = path.posix.dirname(parent)) parents.add(parent);
  }
  return parents;
}

export function exclusiveFolderActions(inventory, approved, owned, retained) {
  if (!inventory) return [];
  const { root, entries } = inventory;
  const within = key => key.startsWith(`${root.key}/`);
  const nodes = new Map([[root.key, { folder: root, children: [], files: [] }]]);
  const seen = new Set([root.key]);
  for (const entry of entries) {
    requireThat(within(entry.key) && !seen.has(entry.key), `Invalid or duplicate Dropbox descendant: ${entry.key}`);
    seen.add(entry.key);
    if (entry.type === "directory") nodes.set(entry.key, { folder: entry, children: [], files: [] });
  }
  for (const entry of entries) {
    const parent = nodes.get(path.posix.dirname(entry.key));
    requireThat(parent, `Dropbox inventory lacks parent directory: ${entry.key}`);
    if (entry.type === "directory") parent.children.push(nodes.get(entry.key));
    else parent.files.push(entry);
  }
  function inspect(node) {
    const descendants = node.children.map(inspect);
    const all = [...node.files, ...descendants.flatMap(child => [child.root, ...child.entries])].sort(keyOrder);
    const eligible = owned.has(node.folder.key) && !retained.has(node.folder.key) &&
      node.files.every(row => approved.has(row.key)) && descendants.every(child => child.eligible);
    return { root: node.folder, entries: all, eligible,
      actions: eligible ? [{ root: node.folder, entries: all }] : descendants.flatMap(child => child.actions) };
  }
  return inspect(nodes.get(root.key)).actions.sort((left, right) => keyOrder(left.root, right.root));
}

function plannedActions(plan) {
  const byKey = new Map(plan.schedule.map(row => [row.key, row]));
  const folders = plan.folders.map(folder => {
    const rows = folder.file_keys.map(key => {
      const row = byKey.get(key);
      requireThat(row, `Folder descendant exceeds approved schedule: ${key}`);
      byKey.delete(key);
      return row;
    });
    // All file identities and preservation references are already in the
    // approved schedule; directory identities are the only additional rows.
    const entries = [...folder.directories, ...wireRows(rows)].sort(keyOrder);
    return { type: "folder", folder: { root: folder.root, entries }, rows };
  });
  return [...folders, ...continuationBatches([...byKey.values()]).map(rows => ({ type: "batch", rows }))];
}

async function observeDeferredSchedule(api, plan, graph, metrics = null) {
  const groups = groupDeferredByBase(plan);
  const schedule = [], alreadyAbsent = [], folders = [];
  const owned = ancestorFolders([...plan.deferred, ...plan.deletes].map(entry => entry.key));
  const retained = ancestorFolders([...plan.retained_file_keys, ...plan.successor_manifests.map(entry => entry.key), ...graph.committed]);
  for (const [base, expected] of [...groups].sort(([left], [right]) => compare(left, right))) {
    const inventory = await api.inventoryFolder(base);
    const found = new Map();
    for (const row of inventory?.entries ?? []) {
      const entry = expected.get(row.key);
      if (!entry) continue;
      requireThat(row.type !== "directory" && row.size === entry.byte_size && row.hash === entry.dropbox_hash,
        `Deferred Dropbox identity changed: ${entry.key}`);
      requireThat(!found.has(row.key), `Duplicate Dropbox listing identity: ${row.key}`);
      const approved = { ...row, byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash, preservation: entry.preservation };
      found.set(row.key, approved);
      schedule.push(approved);
    }
    for (const [key, entry] of expected) if (!found.has(key)) alreadyAbsent.push({ key,
      byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash, preservation: entry.preservation });
    // The complete unfiltered listing is the approved content of each folder
    // action. A retained file or unowned directory forces lower or exact-file actions.
    for (const action of exclusiveFolderActions(inventory, found, owned, retained)) {
      folders.push({ root: action.root, directories: action.entries.filter(row => row.type === "directory"),
        file_keys: action.entries.filter(row => row.type !== "directory").map(row => row.key) });
    }
    if (metrics) {
      metrics.metrics.scheduled_files = schedule.length;
      metrics.metrics.already_absent_files = alreadyAbsent.length;
      metrics.report();
    }
  }
  schedule.sort(keyOrder);
  alreadyAbsent.sort(keyOrder);
  folders.sort((left, right) => keyOrder(left.root, right.root));
  validateSchedule(schedule);
  requireThat(schedule.length + alreadyAbsent.length === plan.deferred.length,
    "Continuation schedule does not account for every approved deferred Parquet");
  return { schedule, already_absent: alreadyAbsent, folders };
}

async function continuationCodeIdentity() {
  const files = ["./uk_aq_retirement_mirror_continuation.mjs", "./uk_aq_retirement_mirror.mjs", "./uk_aq_inactive_history_transport.mjs",
    "../../backup_r2/lib/retired_observation_checkpoint.mjs", "../../backup_r2/lib/stale_parquet_prune.mjs",
    "../uk_aq_continue_retirement_mirror.mjs"];
  return digest(await Promise.all(files.map(name => fileHash(fileURLToPath(new URL(name, import.meta.url))))));
}

// Bind an interrupted continuation's immutable journal to a fresh residual
// plan. Settlement is operator evidence that any outstanding provider request
// has ended or been effectively isolated; actual remaining contents are revisited.
async function priorContinuation(prior, settlement, mirrorOperation) {
  if (!prior) return null;
  requireThat(typeof settlement === "string" && settlement.trim() && shaPattern.test(prior.journal_sha256 ?? ""),
    "A prior continuation journal requires reviewed settlement and its exact SHA-256");
  const filename = path.resolve(prior.journal_path);
  requireThat(await fileHash(filename, 768 * 1024 * 1024) === prior.journal_sha256, "Prior continuation journal changed");
  const stream = createReadStream(filename);
  let header;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) { header = JSON.parse(line); break; }
  } finally { stream.destroy(); }
  requireThat(header?.event === "continuation_approved_schedule" && header.original_operation?.lock && header.execution_approval,
    "Prior continuation journal has no approved operation header");
  const envelope = await readJson(header.plan_path, 512 * 1024 * 1024);
  const plan = authenticateContinuationPlan(envelope, header.approved_sha256);
  requireThat(equal(plan.original_mirror, mirrorOperation), "Prior continuation belongs to a different mirror operation");
  return { journal_path: filename, journal_sha256: prior.journal_sha256, plan_sha256: header.approved_sha256 };
}

export async function planMirrorContinuation({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256, diagnostics, settlement = null, previous = null }) {
  const metrics = newMetrics({ schedule: [], already_absent: [], scheduled_bytes: 0, already_absent_bytes: 0 }, diagnostics, "plan");
  try {
    const authenticated = await authenticateOriginal({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256 });
    metrics.metrics.scheduled_files = authenticated.plan.deferred.length;
    metrics.metrics.remaining_files = authenticated.plan.deferred.length;
    metrics.metrics.scheduled_bytes = authenticated.plan.deferred.reduce((sum, entry) => sum + entry.byte_size, 0);
    metrics.metrics.remaining_bytes = metrics.metrics.scheduled_bytes;
    const previousContinuation = await priorContinuation(previous, settlement, authenticated.mirrorOperation);
    const { schedule, already_absent, folders } = await observeDeferredSchedule(api, authenticated.plan, authenticated.graph, metrics);
    const report = {
    schema_version: 3,
    kind: continuationKind,
    original_mirror: authenticated.mirrorOperation,
    r2_retirement_evidence: authenticated.r2RetirementEvidence,
    destination: authenticated.plan.destination,
    destination_root_id: authenticated.rootIdentity.folder_id,
    target: authenticated.plan.target,
    source: authenticated.plan.source,
    archive_root: authenticated.plan.archive.root,
    settlement,
    previous_continuation: previousContinuation,
    code_sha256: await continuationCodeIdentity(),
    checkpoint: { key: checkpointKey, sha256: hashBytes(authenticated.checkpointText),
      processed_source_root_hash: authenticated.checkpoint.observations.processed_source_root_hash,
      processed_latest_sha256: authenticated.checkpoint.global_units.observations_timeseries_latest.processed_source_sha256 },
    predecessor_checkpoint_sha256: authenticated.plan.predecessor.checkpoint_sha256,
    deferred_keys_sha256: digest(authenticated.plan.deferred.map(({ key, byte_size, dropbox_hash }) => ({ key, byte_size, dropbox_hash })).sort(keyOrder)),
    deferred_files: authenticated.plan.deferred.length,
    scheduled_files: schedule.length,
    already_absent_files: already_absent.length,
    scheduled_bytes: schedule.reduce((sum, row) => sum + row.byte_size, 0),
    already_absent_bytes: already_absent.reduce((sum, row) => sum + row.byte_size, 0),
    schedule,
    already_absent,
    folders,
    };
    metrics.metrics.scheduled_files = schedule.length;
    metrics.metrics.already_absent_files = already_absent.length;
    metrics.metrics.scheduled_bytes = report.scheduled_bytes;
    metrics.metrics.already_absent_bytes = report.already_absent_bytes;
    metrics.metrics.remaining_files = schedule.length;
    metrics.metrics.remaining_bytes = report.scheduled_bytes;
    metrics.metrics.folders_total = folders.length;
    metrics.metrics.actions_total = plannedActions(report).length;
    return { report, approvedSha256: digest(report), preservationStamps: authenticated.preservationStamps };
  } finally { metrics.stop(); }
}

export function authenticateContinuationPlan(envelope, approvedSha256) {
  requireThat(shaPattern.test(approvedSha256 ?? "") && envelope?.report?.kind === continuationKind &&
    envelope.report.schema_version === 3 && envelope.approvedSha256 === approvedSha256 &&
    digest(envelope.report) === approvedSha256, "Retirement continuation approval digest differs");
  const report = envelope.report;
  requireThat(shaPattern.test(report.original_mirror?.approved_sha256 ?? "") &&
    shaPattern.test(report.original_mirror?.journal_sha256 ?? "") && typeof report.original_mirror.journal_path === "string" &&
    path.isAbsolute(report.original_mirror.journal_path) &&
    report.original_mirror.approved_sha256 === report.original_mirror.plan_sha256 &&
    typeof report.r2_retirement_evidence?.input?.journal_path === "string" &&
    path.isAbsolute(report.r2_retirement_evidence.input.journal_path) &&
    shaPattern.test(report.r2_retirement_evidence.input.approved_sha256 ?? "") &&
    Array.isArray(report.r2_retirement_evidence.chain) &&
    report.r2_retirement_evidence.chain.length > 0 && report.r2_retirement_evidence.chain.length <= 32 &&
    report.r2_retirement_evidence.chain.every(entry => typeof entry.path === "string" && path.isAbsolute(entry.path) &&
      shaPattern.test(entry.sha256 ?? "") && shaPattern.test(entry.plan_sha256 ?? "")) &&
    path.resolve(report.r2_retirement_evidence.input.journal_path) === path.resolve(report.r2_retirement_evidence.chain[0].path) &&
    report.r2_retirement_evidence.input.approved_sha256 === report.r2_retirement_evidence.chain[0].plan_sha256 &&
    Array.isArray(report.schedule) && Array.isArray(report.folders) &&
    Array.isArray(report.already_absent) && report.schedule.length + report.already_absent.length === report.deferred_files &&
    report.scheduled_files === report.schedule.length && report.already_absent_files === report.already_absent.length,
  "Invalid approved retirement continuation schedule");
  requireThat(typeof report.archive_root === "string" && path.isAbsolute(report.archive_root) &&
    shaPattern.test(report.checkpoint?.sha256 ?? "") && shaPattern.test(report.deferred_keys_sha256 ?? "") &&
    shaPattern.test(report.code_sha256 ?? ""),
  "Continuation plan lacks its archive and checkpoint authority pins");
  validateSchedule(report.schedule);
  let previousFolder = null;
  const folderKeys = new Set();
  for (const folder of report.folders) {
    requireThat(safeKey(folder.root?.key) && folder.root.type === "directory" && folder.root.id?.startsWith("id:") &&
      Array.isArray(folder.directories) && Array.isArray(folder.file_keys), "Invalid approved folder identity");
    const keys = [...folder.directories.map(row => row.key), ...folder.file_keys];
    requireThat(keys.every(key => safeKey(key) && key.startsWith(`${folder.root.key}/`)) && new Set(keys).size === keys.length &&
      folder.directories.every(row => row.type === "directory" && row.id?.startsWith("id:")),
      `Invalid approved folder descendants: ${folder.root.key}`);
    requireThat(!previousFolder || compare(previousFolder, folder.root.key) < 0, `Unsorted approved folder: ${folder.root.key}`);
    for (const parent of ancestorFolders([folder.root.key])) requireThat(!folderKeys.has(parent), `Overlapping approved folder: ${folder.root.key}`);
    folderKeys.add(folder.root.key);
    previousFolder = folder.root.key;
  }
  plannedActions(report);
  const accounted = new Set();
  for (const entry of [...report.schedule, ...report.already_absent]) {
    requireThat(safeKey(entry.key) && entry.key === entry.key.toLowerCase() && !accounted.has(entry.key) &&
      Number.isSafeInteger(entry.byte_size) && entry.byte_size >= 0 && shaPattern.test(entry.dropbox_hash ?? "") &&
      entry.preservation?.kind === "archive" && shaPattern.test(entry.preservation.sha256 ?? ""),
    `Invalid or duplicate deferred continuation key: ${entry.key}`);
    accounted.add(entry.key);
  }
  requireThat(report.schedule.every((entry, index) => index === 0 || compare(report.schedule[index - 1].key, entry.key) < 0) &&
    report.already_absent.every((entry, index) => index === 0 || compare(report.already_absent[index - 1].key, entry.key) < 0) &&
    report.scheduled_bytes === report.schedule.reduce((sum, row) => sum + row.byte_size, 0) &&
    report.already_absent_bytes === report.already_absent.reduce((sum, row) => sum + row.byte_size, 0) &&
    report.deferred_keys_sha256 === digest([...report.schedule, ...report.already_absent]
      .map(({ key, byte_size, dropbox_hash }) => ({ key, byte_size, dropbox_hash })).sort(keyOrder)),
  "Continuation plan totals, key digest or deterministic ordering differs");
  return report;
}

async function createContinuationJournal(directory, envelope, planPath, executionApproval, operation, archiveRoot) {
  const canonical = await realpath(directory);
  const relative = path.relative(archiveRoot, canonical);
  requireThat(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative),
    "Continuation journal directory must be outside the preservation archive");
  const stored = await readJson(path.resolve(planPath), 512 * 1024 * 1024);
  authenticateContinuationPlan(stored, envelope.approvedSha256);
  // The fsynced approved plan is the immutable complete covered schedule.
  // Sync its directory before journalling references to the plan.
  const planDir = await open(path.dirname(path.resolve(planPath)), "r");
  try { await planDir.sync(); } finally { await planDir.close(); }
  const filename = path.join(canonical, `retirement-continuation-${envelope.approvedSha256}.jsonl`);
  const file = await open(filename, "ax", 0o600);
  const append = async (event, details = {}) => {
    await file.writeFile(JSON.stringify({ at_utc: new Date().toISOString(), event, ...details }) + "\n");
    await file.sync();
  };
  try {
    await append("continuation_approved_schedule", { journal_schema_version: 2,
      plan_path: path.resolve(planPath), approved_sha256: envelope.approvedSha256,
      execution_approval: executionApproval, original_operation: operation });
    const dir = await open(canonical, "r");
    try { await dir.sync(); } finally { await dir.close(); }
  } catch (error) {
    await file.close();
    throw new Error(`Could not establish durable continuation journal at ${filename}`, { cause: error });
  }
  return { filename, append, close: () => file.close() };
}

function newMetrics(plan, diagnostics, mode, initial = {}) {
  const started = performance.now();
  const metrics = { mode, scheduled_files: plan.schedule.length, acknowledged_deletions: 0,
    already_absent_files: plan.already_absent.length, remaining_files: plan.schedule.length,
    uncertain_files: 0, scheduled_bytes: plan.scheduled_bytes, acknowledged_bytes: 0,
    already_absent_bytes: plan.already_absent_bytes, remaining_bytes: plan.scheduled_bytes,
    uncertain_bytes: 0, reconciled_absent_files: 0, reconciled_absent_bytes: 0, actions_completed: 0,
    folders_total: plan.folders?.length ?? 0, actions_total: plan.folders ? plannedActions(plan).length : 0, ...initial };
  const report = () => console.error(JSON.stringify({ operation: "retirement_mirror_continuation", ...metrics,
    provider_requests: diagnostics.dropbox_requests, elapsed_ms: Math.round(performance.now() - started) }));
  const timer = setInterval(report, 15_000);
  timer.unref();
  report();
  return { metrics, report, stop() { clearInterval(timer); report(); } };
}

async function assertFreshAbsence(api, rows, lock) {
  const groups = new Map();
  for (const row of rows) {
    const base = path.posix.dirname(row.key);
    const keys = groups.get(base) ?? new Set();
    keys.add(row.key);
    groups.set(base, keys);
  }
  const present = new Set();
  for (const [base, expected] of groups) {
    await lock.assertOwned();
    for await (const row of api.list({ name: "history", base })) if (expected.has(row.key)) present.add(row.key);
  }
  requireThat(!present.size, `Dropbox batch deletion did not verify fresh scoped absence: ${[...present][0]}`);
}

function actionIntent(action) {
  return action.type === "folder" ? { folder: action.folder.root, inventory_sha256: digest(action.folder.entries),
    covered_files: action.rows.length } : { rows: wireRows(action.rows) };
}

async function checkActionPresent(api, action) {
  if (action.type === "folder") {
    const actual = await api.inventoryFolder(action.folder.root.key, action.folder.root.id);
    requireThat(actual && equal(actual.root, action.folder.root) &&
      equal(actual.entries.sort(keyOrder), action.folder.entries), `Approved Dropbox folder inventory changed: ${action.folder.root.key}`);
    return;
  }
  // The provider applies the reviewed file revision on exact-path batch deletion.
  // Revalidate revision, ID and content from scoped listings, rather than a HEAD per file.
  const groups = Map.groupBy(action.rows, row => path.posix.dirname(row.key));
  for (const [base, rows] of groups) {
    const actual = await api.inventoryFolder(base);
    const found = new Map((actual?.entries ?? []).map(row => [row.key, row]));
    for (const row of rows) requireThat(equal(found.get(row.key), wireRows([row])[0]), `Approved Dropbox file changed: ${row.key}`);
  }
}

async function assertActionAbsent(api, action, lock) {
  if (action.type === "folder") {
    requireThat(!await api.lookupFolder(action.folder.root.key), `Retired Dropbox folder remains: ${action.folder.root.key}`);
  } else await assertFreshAbsence(api, action.rows, lock);
  await lock.assertOwned();
}

function validateOutcome(action, outcome) {
  if (outcome?.status === "observed_absent") return typeof outcome.settlement === "string" && !!outcome.settlement.trim();
  if (action.type === "folder") return outcome?.status === "deleted" && equal(outcome.identity, action.folder.root);
  return Array.isArray(outcome) && outcome.length === action.rows.length && outcome.every((item, index) => {
    const row = action.rows[index];
    return item.key === row.key && (item.status === "deleted" ? equal(item.identity, wireRows([row])[0]) :
      item.status === "failed" && typeof item.code === "string");
  });
}

async function confirmAction({ api, lock, journal, index, action, outcome, metrics }) {
  requireThat(validateOutcome(action, outcome) && (!Array.isArray(outcome) || outcome.every(item => item.status === "deleted")),
    `Dropbox deletion action ${index} did not acknowledge every scheduled file; settle before further mutation`);
  await assertActionAbsent(api, action, lock);
  await journal.append("action_absence_verified", { action: index });
  const observed = outcome.status === "observed_absent";
  const count = action.rows.length, bytes = action.rows.reduce((sum, row) => sum + row.byte_size, 0);
  metrics.metrics[observed ? "reconciled_absent_files" : "acknowledged_deletions"] += count;
  metrics.metrics[observed ? "reconciled_absent_bytes" : "acknowledged_bytes"] += bytes;
  metrics.metrics.remaining_files -= count;
  metrics.metrics.remaining_bytes -= bytes;
  metrics.metrics.uncertain_files = 0;
  metrics.metrics.uncertain_bytes = 0;
  metrics.metrics.actions_completed++;
  metrics.report();
}

function markUncertain(action, metrics) {
  metrics.metrics.uncertain_files = action.rows.length;
  metrics.metrics.uncertain_bytes = action.rows.reduce((sum, row) => sum + row.byte_size, 0);
}

async function applyRemaining({ plan, api, lock, journal, approvedSha256, metrics, preservationStamps, startAt = 0 }) {
  const actions = plannedActions(plan);
  for (let index = startAt; index < actions.length; index++) {
    const action = actions[index];
    await lock.assertOwned();
    for (const row of action.rows) {
      const filename = row.preservation.path;
      const stat = await lstat(filename);
      requireThat(await realpath(filename) === filename && stat.isFile() &&
        equal([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs], preservationStamps.get(filename)),
        `Approved preservation changed before deletion: ${row.key}`);
    }
    await checkActionPresent(api, action);
    await lock.assertOwned();
    await journal.append("action_intent", { action: index, ...actionIntent(action) });
    markUncertain(action, metrics);
    await lock.assertOwned();
    const outcome = action.type === "folder" ? { status: "deleted", identity: await api.deleteFolder(action.folder.root) } :
      journalOutcomes(action.rows, await api.remove(action.rows, job => journal.append("batch_job", { action: index, job })));
    await journal.append("action_outcome", { action: index, outcome });
    await confirmAction({ api, lock, journal, index, action, outcome, metrics });
  }
  await lock.assertOwned();
  await journal.append("continuation_completed", { approved_sha256: approvedSha256,
    acknowledged_deletions: metrics.metrics.acknowledged_deletions,
    reconciled_absent_files: metrics.metrics.reconciled_absent_files,
    already_absent_files: plan.already_absent.length });
}

async function parseContinuationJournal(filename, approvedSha256, expectedEnvelope, expectedPlanPath) {
  const before = await lstat(filename);
  requireThat(before.isFile() && before.size > 0 && before.size <= 768 * 1024 * 1024, "Invalid continuation journal file");
  const plan = authenticateContinuationPlan(expectedEnvelope, approvedSha256);
  const actions = plannedActions(plan), records = [];
  const contents = createHash("sha256");
  let bytes = 0, lastByte = null, originalOperation, completed = false, current = null;
  let acknowledged = 0, reconciled = 0;
  const consume = line => {
    const record = JSON.parse(line);
    if (!originalOperation) {
      requireThat(record.event === "continuation_approved_schedule" && record.journal_schema_version === 2 &&
        record.approved_sha256 === approvedSha256 && path.resolve(record.plan_path) === path.resolve(expectedPlanPath) &&
        record.execution_approval && record.original_operation?.lock, "Continuation journal lacks its approved schedule and original-session lock");
      originalOperation = record.original_operation;
      return;
    }
    requireThat(!completed, "Unexpected record after continuation completion");
    if (record.event === "action_intent") {
      const index = records.length, action = actions[index];
      const { event, at_utc, action: recordedIndex, ...intent } = record;
      requireThat(!current && action && recordedIndex === index && equal(intent, actionIntent(action)),
        "Continuation action intent differs from its exact approved schedule");
      current = { index, job: null, outcome: null, absent: false };
      records.push(current);
    } else if (record.event === "recovery_session") {
      requireThat(record.operation?.lock && record.operation.owner === "observation_retirement_mirror_continuation",
        "Continuation recovery session lacks its active operation lock");
    } else if (record.event === "batch_job") {
      requireThat(current?.index === record.action && actions[current.index].type === "batch" && !current.job && !current.outcome &&
        typeof record.job === "string" && record.job.length > 0 && record.job.length <= 4096, "Invalid asynchronous Dropbox job ID");
      current.job = record.job;
    } else if (record.event === "action_outcome") {
      requireThat(current?.index === record.action && !current.outcome && validateOutcome(actions[current.index], record.outcome),
        "Continuation journal has mismatched action outcome");
      current.outcome = record.outcome;
    } else if (record.event === "action_absence_verified") {
      requireThat(current?.index === record.action && current.outcome &&
        (!Array.isArray(current.outcome) || current.outcome.every(item => item.status === "deleted")),
        "Continuation absence evidence lacks complete outcome");
      const count = actions[current.index].rows.length;
      if (current.outcome.status === "observed_absent") reconciled += count;
      else acknowledged += count;
      current.absent = true;
      current = null;
    } else if (record.event === "continuation_completed") {
      requireThat(!current && records.length === actions.length && acknowledged + reconciled === plan.schedule.length &&
        record.approved_sha256 === approvedSha256 && record.acknowledged_deletions === acknowledged &&
        record.reconciled_absent_files === reconciled && record.already_absent_files === plan.already_absent.length,
        "Continuation completion does not account for the approved schedule");
      completed = true;
    } else throw new Error(`Unexpected continuation journal event: ${record.event}`);
  };
  const stream = createReadStream(filename);
  stream.on("data", chunk => { bytes += chunk.length; lastByte = chunk.at(-1); contents.update(chunk); });
  let pending;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (pending !== undefined) consume(pending);
      pending = line;
    }
    if (lastByte === 10 && pending !== undefined) consume(pending);
  } finally { stream.destroy(); }
  const after = await lstat(filename);
  requireThat(originalOperation && lastByte === 10 && before.dev === after.dev && before.ino === after.ino && before.size === bytes &&
    after.size === bytes && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs,
    "Continuation journal is incomplete or changed while being read; preserve it for reviewed settlement");
  return { filename, plan, actions, records, current, completed, originalOperation, acknowledged, reconciled,
    journalSha256: contents.digest("hex"), identity: [after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs] };
}

async function verifyObservedSchedule(api, state, mirrorPlan, lock) {
  const { plan, actions, records, current } = state;
  const absent = new Set(plan.already_absent.map(row => row.key));
  for (const record of records.filter(record => record.absent)) {
    const action = actions[record.index];
    if (action.type === "folder") await assertActionAbsent(api, action, lock);
    for (const row of action.rows) absent.add(row.key);
  }
  const pending = new Set(current ? actions[current.index].rows.map(row => row.key) : []);
  const expected = new Map(plan.schedule.filter(row => !absent.has(row.key)).map(row => [row.key, row]));
  const groups = groupDeferredByBase(mirrorPlan);
  for (const [base] of groups) {
    await lock.assertOwned();
    const actual = await api.inventoryFolder(base);
    for (const row of actual?.entries ?? []) {
      requireThat(!absent.has(row.key), `Retired key reappeared: ${row.key}`);
      if (!expected.has(row.key)) continue;
      requireThat(equal(row, wireRows([expected.get(row.key)])[0]), `Approved Dropbox identity changed: ${row.key}`);
      expected.delete(row.key);
    }
  }
  requireThat([...expected.keys()].every(key => pending.has(key)), "Unexplained absence outside the interrupted action");
}

export async function applyMirrorContinuation({ origin, mirror, api, envelope, approvedSha256, executionApproval,
  journalDirectory, operation, planPath, mirrorJournalPath, mirrorJournalSha256, diagnostics }) {
  const plan = authenticateContinuationPlan(envelope, approvedSha256);
  requireThat(typeof executionApproval === "string" && executionApproval.trim() && operation?.lock && journalDirectory,
    "Separate continuation execution approval and operation journal are required");
  requireThat(plan.original_mirror.journal_sha256 === mirrorJournalSha256 &&
    path.resolve(plan.original_mirror.journal_path) === path.resolve(mirrorJournalPath), "Continuation plan links to a different completed mirror journal");
  const fresh = await planMirrorContinuation({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256: plan.original_mirror.approved_sha256,
    mirrorJournalSha256, diagnostics, settlement: plan.settlement, previous: plan.previous_continuation });
  requireThat(fresh.approvedSha256 === approvedSha256, "Stale approved retirement continuation plan");
  const journal = await createContinuationJournal(journalDirectory, envelope, planPath, executionApproval, operation, plan.archive_root);
  const metrics = newMetrics(plan, diagnostics, "apply");
  try {
    await checkMirrorSource(origin, plan);
    await applyRemaining({ plan, api, lock: origin, journal, approvedSha256, metrics, preservationStamps: fresh.preservationStamps });
    return { ok: true, journal_path: journal.filename, ...metrics.metrics };
  } catch (error) {
    throw new Error(`${error.message} (continuation journal: ${journal.filename})`, { cause: error });
  } finally { metrics.stop(); await journal.close(); }
}

export async function recoverMirrorContinuation({ origin, mirror, api, envelope, approvedSha256, journalPath, planPath, operation, diagnostics, settlement }) {
  const state = await parseContinuationJournal(journalPath, approvedSha256, envelope, planPath);
  const { plan, actions, current } = state;
  const auth = await authenticateOriginal({ origin, mirror, api, mirrorJournalPath: plan.original_mirror.journal_path,
    mirrorApprovedSha256: plan.original_mirror.approved_sha256, mirrorJournalSha256: plan.original_mirror.journal_sha256,
    continuation: state.completed ? { plan } : null });
  assertLinkedToMirrorContinuation(plan, auth.plan, auth.mirrorOperation);
  requireThat(auth.rootIdentity.folder_id === plan.destination_root_id && hashBytes(auth.checkpointText) === plan.checkpoint.sha256,
    "Dropbox root or checkpoint changed since the approved continuation plan");
  await verifyObservedSchedule(api, state, auth.plan, origin);
  if (state.completed) return { ok: true, already_completed: true, journal_path: path.resolve(journalPath) };
  requireThat(await continuationCodeIdentity() === plan.code_sha256, "Continuation implementation changed; use a reviewed residual plan");
  await priorContinuation(plan.previous_continuation, plan.settlement, plan.original_mirror);
  const done = state.records.filter(record => record.absent);
  const acknowledgedBytes = done.filter(record => record.outcome.status !== "observed_absent").flatMap(record => actions[record.index].rows)
    .reduce((sum, row) => sum + row.byte_size, 0);
  const reconciledBytes = done.filter(record => record.outcome.status === "observed_absent").flatMap(record => actions[record.index].rows)
    .reduce((sum, row) => sum + row.byte_size, 0);
  const metrics = newMetrics(plan, diagnostics, "recover", { acknowledged_deletions: state.acknowledged,
    reconciled_absent_files: state.reconciled, acknowledged_bytes: acknowledgedBytes, reconciled_absent_bytes: reconciledBytes,
    remaining_files: plan.schedule.length - state.acknowledged - state.reconciled,
    remaining_bytes: plan.scheduled_bytes - acknowledgedBytes - reconciledBytes, actions_completed: done.length });
  try {
    requireThat(operation?.lock && operation.owner === "observation_retirement_mirror_continuation", "Recovery requires the active operation lock identity");
    const journal = await openAppendJournal(journalPath, state.identity);
    try {
      await journal.append("recovery_session", { operation, original_lock: state.originalOperation.lock });
      if (current) {
        const action = actions[current.index];
        markUncertain(action, metrics);
        let outcome = current.outcome;
        if (!outcome) {
          if (current.job) outcome = journalOutcomes(action.rows, await api.poll(current.job, action.rows));
          else {
            requireThat(typeof settlement === "string" && settlement.trim(), "Unresolved deletion request: reviewed settlement is required before recovery");
            // An absent folder alone does not settle an uncertain request. The
            // operator must confirm settlement; never resubmit an uncertain action.
            await assertActionAbsent(api, action, origin);
            outcome = { status: "observed_absent", settlement };
          }
          await journal.append("action_outcome", { action: current.index, outcome });
        }
        await confirmAction({ api, lock: origin, journal, index: current.index, action, outcome, metrics });
      }
      await applyRemaining({ plan, api, lock: origin, journal, approvedSha256, metrics, preservationStamps: auth.preservationStamps,
        startAt: state.records.length });
      return { ok: true, recovered: true, journal_path: path.resolve(journalPath), ...metrics.metrics };
    } finally { await journal.close(); }
  } catch (error) { throw new Error(`${error.message} (continuation journal: ${path.resolve(journalPath)}); retain exclusion and review settlement before a fresh residual PLAN`, { cause: error }); }
  finally { metrics.stop(); }
}

async function openAppendJournal(filename, expectedIdentity) {
  const canonical = path.resolve(filename);
  const before = await lstat(canonical);
  requireThat(before.isFile() && await realpath(canonical) === canonical,
    "Continuation recovery journal must be a real regular file");
  const file = await open(canonical, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  const opened = await file.stat();
  if (before.dev !== opened.dev || before.ino !== opened.ino || !opened.isFile() ||
    !equal([opened.dev, opened.ino, opened.size, opened.mtimeMs, opened.ctimeMs], expectedIdentity)) {
    await file.close();
    throw new Error("Continuation journal changed before recovery append");
  }
  return { append: async (event, details = {}) => {
    await file.writeFile(JSON.stringify({ at_utc: new Date().toISOString(), event, ...details }) + "\n");
    await file.sync();
  }, close: () => file.close() };
}

export async function verifyMirrorContinuation({ origin, mirror, api, envelope, approvedSha256, journalPath,
  planPath, outputDirectory, saveJson, diagnostics }) {
  const plan = authenticateContinuationPlan(envelope, approvedSha256);
  const metrics = newMetrics(plan, diagnostics, "verify", { remaining_files: 0, remaining_bytes: 0 });
  try {
  const journal = await parseContinuationJournal(journalPath, approvedSha256, envelope, planPath);
  requireThat(journal.completed, "Continuation journal is not complete for the approved plan");
  metrics.metrics.acknowledged_deletions = journal.acknowledged;
  metrics.metrics.reconciled_absent_files = journal.reconciled;
  metrics.metrics.actions_completed = journal.actions.length;
  const original = await authenticateOriginal({ origin, mirror, api, mirrorJournalPath: plan.original_mirror.journal_path,
    mirrorApprovedSha256: plan.original_mirror.approved_sha256, mirrorJournalSha256: plan.original_mirror.journal_sha256,
    continuation: { plan } });
  requireThat(original.rootIdentity.folder_id === plan.destination_root_id,
    "Dropbox root identity changed since continuation planning");
  assertLinkedToMirrorContinuation(plan, original.plan, original.mirrorOperation);
  for (const action of journal.actions.filter(action => action.type === "folder")) await assertActionAbsent(api, action, origin);
  await priorContinuation(plan.previous_continuation, plan.settlement, plan.original_mirror);
  const currentRoot = await api.head(rootKey, true);
  const currentLatest = await api.head(latestKey, true);
  const report = {
    schema_version: 3,
    kind: receiptKind,
    plan_path: path.resolve(planPath),
    plan_sha256: approvedSha256,
    journal_path: path.resolve(journalPath),
    journal_sha256: journal.journalSha256,
    original_mirror: plan.original_mirror,
    r2_retirement_evidence: plan.r2_retirement_evidence,
    destination: plan.destination,
    destination_root_id: plan.destination_root_id,
    target: plan.target,
    source: plan.source,
    scheduled_files: plan.schedule.length,
    acknowledged_deletions: journal.acknowledged,
    reconciled_absent_files: journal.reconciled,
    already_absent_files: plan.already_absent.length,
    verified_absent_files: plan.deferred_files,
    scheduled_bytes: plan.scheduled_bytes,
    already_absent_bytes: plan.already_absent_bytes,
    current_root_id: currentRoot.id,
    current_latest_id: currentLatest.id,
    folder_actions: plan.folders.length,
    residual_batches: journal.actions.length - plan.folders.length,
    completed_at_utc: new Date().toISOString(),
  };
  const receipt = { report, approvedSha256: digest(report) };
  const directory = await outputDirectory;
  const saved = await saveJson(directory, `retirement-continuation-verify-${receipt.approvedSha256.slice(0, 12)}.json`, receipt);
  return { ok: true, ...receipt, receipt_path: saved, journal_path: journal.filename,
    scheduled_files: plan.schedule.length, acknowledged_deletions: journal.acknowledged,
    reconciled_absent_files: journal.reconciled, already_absent_files: plan.already_absent.length, verified_absent_files: plan.deferred_files };
  } finally { metrics.stop(); }
}

export async function readMirrorContinuationReceipt(filename, approvedSha256, { mirrorPlan, mirrorJournalPath, mirrorJournalSha256 } = {}) {
  const receipt = await readJson(filename, 512 * 1024 * 1024);
  requireThat(shaPattern.test(approvedSha256 ?? "") && receipt?.report?.kind === receiptKind &&
    receipt.report.schema_version === 3 && receipt.approvedSha256 === approvedSha256 &&
    digest(receipt.report) === approvedSha256,
  "Retirement continuation receipt digest differs");
  const report = receipt.report;
  const planEnvelope = await readJson(report.plan_path, 512 * 1024 * 1024);
  const plan = authenticateContinuationPlan(planEnvelope, report.plan_sha256);
  const journal = await parseContinuationJournal(report.journal_path, report.plan_sha256, planEnvelope, report.plan_path);
  requireThat(journal.journalSha256 === report.journal_sha256,
    "Retirement continuation journal changed after independent VERIFY");
  const authenticatedMirrorPlan = await readMirrorReceipt(plan.original_mirror.journal_path,
    plan.original_mirror.approved_sha256);
  assertLinkedToMirrorContinuation(plan, authenticatedMirrorPlan, plan.original_mirror);
  requireThat(journal.completed && report.scheduled_files === plan.schedule.length &&
    report.acknowledged_deletions === journal.acknowledged && report.reconciled_absent_files === journal.reconciled &&
    report.acknowledged_deletions + report.reconciled_absent_files === plan.schedule.length && report.already_absent_files === plan.already_absent.length &&
    report.verified_absent_files === plan.deferred_files && report.scheduled_bytes === plan.scheduled_bytes &&
    report.folder_actions === plan.folders.length && report.residual_batches === journal.actions.length - plan.folders.length &&
    equal(report.original_mirror, plan.original_mirror) &&
    equal(report.r2_retirement_evidence, plan.r2_retirement_evidence),
  "Retirement continuation receipt does not authenticate its complete journal and both authorities");
  if (mirrorPlan) {
    requireThat(equal(authenticatedMirrorPlan, mirrorPlan) &&
      plan.original_mirror.approved_sha256 === digest(mirrorPlan) &&
      report.destination === mirrorPlan.destination && equal(report.source, mirrorPlan.source),
    "Retirement continuation receipt is linked to a different original mirror plan");
  }
  if (mirrorJournalPath) requireThat(path.resolve(plan.original_mirror.journal_path) === path.resolve(mirrorJournalPath),
    "Retirement continuation receipt references a different original mirror journal path");
  if (mirrorJournalSha256) requireThat(plan.original_mirror.journal_sha256 === mirrorJournalSha256,
    "Retirement continuation receipt references a different original mirror journal digest");
  requireThat(await fileHash(plan.original_mirror.journal_path) === plan.original_mirror.journal_sha256 &&
    plan.original_mirror.plan_sha256 === plan.original_mirror.approved_sha256,
    "Original completed mirror journal changed after continuation verification");
  await priorContinuation(plan.previous_continuation, plan.settlement, plan.original_mirror);
  return { report, plan, journal };
}

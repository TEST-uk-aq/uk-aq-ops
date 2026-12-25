import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, open, realpath, writeFile } from "node:fs/promises";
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
import { validateExplainedRetirementCheckpointProgress, readRetirementCheckpointEvidence } from "../../backup_r2/lib/retired_observation_checkpoint.mjs";
import { collectManifestParquetReferences } from "../../backup_r2/lib/stale_parquet_prune.mjs";
import {
  checkMirrorSource, readMirrorJournal, verifyMirrorJournalChain, verifyMirrorBeforeBackup, approvedProviderSuccessor, canonicalEvidenceFile, assertDistinctEvidenceFiles, assertJournalFields,
  verifyMirrorSourceEvidence, generation, mirrorCheckpointKey as checkpointKey, mirrorFileIdentity, preserveQuarantine,
  appendCombinedJournal, combinedActionSpecs, combinedPlanTargets, authenticateCombinedUpstreamAuthority,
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

async function assertCheckpointProgress(plan, text, mirror, origin, evidence, mirrorOperation, destinationRootId) {
  const state = validateHierarchicalStateRoot(JSON.parse(text), generation.backup_state_prefix, generation);
  assertSelectedBackupState(generation, state);
  const inventoryResult = await origin.get(`${generation.backup_inventory_prefix}/root.json`);
  const rawInventory = JSON.parse(inventoryResult.body.toString("utf8"));
  const inventory = validateHierarchicalInventoryRoot(rawInventory);
  assertSelectedBackupInventory(generation, inventory);
  requireThat(inventory.observations.source_root_hash === plan.source.root_content_hash &&
    inventory.global_units.observations_timeseries_latest.sha256 === plan.source.latest_global.sha256,
  "Current scoped backup inventory does not match the approved retirement source");
  const checkpointSha256 = hashBytes(text);
  const preparation = evidence ? readRetirementCheckpointEvidence(evidence, { plan, mirrorOperation, destinationRootId,
    inventory: rawInventory, checkpointSha256 }) : null;
  const advanced = checkpointSha256 !== plan.predecessor.checkpoint_sha256;
  requireThat(!advanced || preparation,
    "Checkpoint progress requires authenticated preparation publication evidence");
  await validateExplainedRetirementCheckpointProgress({ plan, stateRoot: state, preparation, verifyAllShards: advanced || Boolean(preparation),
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
  return state;
}

function commonMirrorOptions(mirror, continuation = null, continuationReady = false, preservationStamps = null) {
  return {
    list: key => mirror.list(key),
    read: key => mirror.read(key),
    stat: key => mirror.stat(key),
    continuation,
    continuationReady,
    preservationStamps,
  };
}

async function authenticateOriginal({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256,
  continuation = null, preparationEvidence = null }) {
  const filename = await canonicalEvidenceFile(mirrorJournalPath);
  const originalJournal = await readMirrorJournal(filename, mirrorApprovedSha256);
  requireThat(originalJournal.terminal === "mirror_completed", "Original mirror journal is incomplete");
  const originalPlan = originalJournal.plan;
  requireThat(originalPlan.schema_version === 2 &&
    originalPlan.destination === mirror.target && equal(origin.target, originalPlan.target) &&
    digest(originalPlan) === mirrorApprovedSha256 && await fileHash(filename) === mirrorJournalSha256,
  "Completed original mirror journal does not match the continuation input");
  const { graph } = await verifyMirrorSourceEvidence(origin, originalPlan);
  const rootIdentity = await api.rootIdentity();
  requireThat(!originalPlan.destination_root_id || originalPlan.destination_root_id === rootIdentity.folder_id,
    "Original mirror provider root identity changed");
  const mirrorOperation = { journal_path: filename, journal_sha256: mirrorJournalSha256,
    approved_sha256: mirrorApprovedSha256, plan_sha256: mirrorApprovedSha256, operation: originalJournal.header.original_operation };
  const preservationStamps = new Map();
  const manifestEvidence = await verifyMirrorBeforeBackup(originalPlan, commonMirrorOptions(mirror, continuation, true, preservationStamps));
  const checkpointPin = await api.head(checkpointKey, true);
  const checkpointText = await api.read(checkpointKey, checkpointPin);
  const checkpoint = await assertCheckpointProgress(originalPlan, checkpointText, mirror, origin, preparationEvidence, mirrorOperation, rootIdentity.folder_id);
  return { plan: originalPlan, graph, rootIdentity, checkpoint, checkpointText, preservationStamps, manifestEvidence,
    mirrorOperation,
    r2RetirementEvidence: { input: originalPlan.input, chain: originalPlan.chain } };
}

function groupDeferredByBase(plan) {
  const bases = new Set(Object.keys(plan.affected_listings));
  const groups = new Map([...bases].map(base => [base, new Map()]));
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
    equal(continuation.original_mirror.operation, mirrorOperation.operation) &&
    digest(mirrorPlan) === mirrorOperation.approved_sha256 &&
    equal(continuation.r2_retirement_evidence, { input: mirrorPlan.input, chain: mirrorPlan.chain }) &&
    continuation.destination === mirrorPlan.destination && equal(continuation.target, mirrorPlan.target) &&
    equal(continuation.source, mirrorPlan.source) && continuation.deferred_files === keys.length &&
    continuation.deferred_keys_sha256 === digest(keys),
  "Retirement continuation does not account for the full approved deferred Parquet set");
  const bases = Object.keys(mirrorPlan.affected_listings ?? {});
  if (continuation.inventories) requireThat(equal(Object.keys(continuation.inventories).sort(), bases.sort()), "Continuation lacks complete approved scoped inventory");
  const owned = ancestorFolders([...mirrorPlan.deferred, ...(mirrorPlan.deletes ?? []), ...(mirrorPlan.archive?.objects ?? []),
    ...(mirrorPlan.settled_quarantine ?? [])].map(row => row.key));
  const retained = ancestorFolders([...(mirrorPlan.retained_file_keys ?? []), ...(mirrorPlan.successor_manifests ?? []).map(row => row.key)]);
  if (continuation.inventories) {
    const seen = new Map(), ids = new Set();
    const approved = new Map(continuation.schedule.map(row => [row.key, wireRows([row])[0]]));
    const retainedFiles = new Set(mirrorPlan.retained_file_keys);
    for (const [base, inventory] of Object.entries(continuation.inventories)) {
      if (!inventory) continue;
      requireThat(inventory.root?.key === base && inventory.root.type === "directory", "Invalid approved inventory root");
      const rows = [inventory.root, ...inventory.entries];
      const directories = new Set(rows.filter(row => row.type === "directory").map(row => row.key));
      for (const row of rows) {
        requireThat(safeKey(row.key) && !seen.has(row.key) && typeof row.id === "string" && !ids.has(row.id) &&
          (row.key === base || (row.key.startsWith(base + "/") && directories.has(path.posix.dirname(row.key)))),
        `Invalid or duplicate scoped inventory identity: ${row.key}`);
        seen.set(row.key, row);
        ids.add(row.id);
        if (row.type === "directory") requireThat(owned.has(row.key) || retained.has(row.key),
          `Unapproved directory in continuation inventory: ${row.key}`);
        else requireThat(equal(approved.get(row.key), row) || retainedFiles.has(row.key),
          `Unapproved file in continuation inventory: ${row.key}`);
      }
    }
    requireThat([...approved].every(([key, row]) => equal(seen.get(key), row)) &&
      continuation.already_absent.every(row => !seen.has(row.key)) && [...retainedFiles].every(key => seen.has(key)),
    "Complete scoped inventory does not reconcile present, absent and retained files");
    for (const folder of continuation.folders) {
      const descendants = [...seen.values()].filter(row => row.key.startsWith(folder.root.key + "/")).sort(keyOrder);
      const scheduled = [...folder.directories, ...folder.file_keys.map(key => approved.get(key))].sort(keyOrder);
      requireThat(equal(seen.get(folder.root.key), folder.root) && equal(descendants, scheduled),
        `Folder does not account for its complete approved descendants: ${folder.root.key}`);
    }
  }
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

// Build the deferred Parquet part of the simplified one-plan route from the
// complete API inventories already collected by planMirror. This keeps the
// recursive provider inventory authoritative and avoids a second enumeration.
export function planUnifiedDeferredActions(plan) {
  requireThat(plan?.provider_inventories && Array.isArray(plan.deferred),
    "Unified retirement PLAN requires complete Dropbox provider inventories");
  const groups = groupDeferredByBase(plan);
  const owned = ancestorFolders([...plan.deferred, ...plan.deletes, ...plan.archive.objects,
    ...(plan.settled_quarantine ?? []), ...(plan.absent_obsolete ?? [])].map(entry => entry.key));
  const retained = ancestorFolders([...plan.retained_file_keys, ...plan.successor_manifests.map(entry => entry.key),
    ...(plan.retained_source_keys ?? [])]);
  const schedule = [], alreadyAbsent = [], folders = [];
  // Approved exact deletions run before any folder action, so folders are planned
  // against what remains after them. Any other file still blocks its folder.
  const removedFirst = new Set(plan.deletes.map(entry => entry.key));
  for (const [base, expected] of [...groups].sort(([left], [right]) => compare(left, right))) {
    const inventory = plan.provider_inventories[base];
    requireThat(Object.hasOwn(plan.provider_inventories, base), `Unified provider inventory is missing: ${base}`);
    const found = new Map();
    for (const row of [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean)) {
      if (row.type === "directory") continue;
      const entry = expected.get(row.key);
      if (!entry) continue;
      requireThat(row.size === entry.byte_size && row.hash === entry.dropbox_hash &&
        typeof row.id === "string" && typeof row.rev === "string",
      `Deferred Dropbox identity differs from its complete inventory: ${row.key}`);
      found.set(row.key, { ...row, byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash,
        preservation: entry.preservation });
    }
    for (const [key, entry] of expected) if (!found.has(key)) alreadyAbsent.push({ key,
      byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash, preservation: entry.preservation });
    const atFolderDeletion = inventory && { root: inventory.root,
      entries: inventory.entries.filter(row => row.type === "directory" || !removedFirst.has(row.key)) };
    for (const action of exclusiveFolderActions(atFolderDeletion, found, owned, retained)) {
      folders.push({ root: action.root, directories: action.entries.filter(row => row.type === "directory"),
        file_keys: action.entries.filter(row => row.type !== "directory").map(row => row.key) });
    }
    schedule.push(...found.values());
  }
  for (const row of plan.absent_obsolete ?? []) {
    requireThat(safeKey(row.key) && row.key === row.key.toLowerCase() &&
      Number.isSafeInteger(row.byte_size) && shaPattern.test(row.dropbox_hash ?? "") &&
      row.preservation && typeof row.preservation === "object",
    `Invalid absent obsolete approved object: ${row?.key}`);
    alreadyAbsent.push({ key: row.key, byte_size: row.byte_size, dropbox_hash: row.dropbox_hash,
      preservation: row.preservation });
  }
  schedule.sort(keyOrder);
  alreadyAbsent.sort(keyOrder);
  folders.sort((left, right) => keyOrder(left.root, right.root));
  const folderKeys = new Set(folders.flatMap(folder => folder.file_keys));
  const residual = schedule.filter(row => !folderKeys.has(row.key));
  requireThat(new Set(alreadyAbsent.map(row => row.key)).size === alreadyAbsent.length &&
    schedule.length + alreadyAbsent.length === plan.deferred.length + (plan.absent_obsolete?.length ?? 0),
    "Unified deferred inventory does not account for every approved retirement object");
  return { folders, schedule, residual, already_absent: alreadyAbsent };
}

function providerInventoryDigest(inventories) {
  return digest(Object.fromEntries(Object.entries(inventories).sort(([a], [b]) => compare(a, b))
    .map(([base, inventory]) => [base, inventory && { root: inventory.root, entries: [...inventory.entries].sort(keyOrder) }])));
}

function preservationStampMatches(filename, expected) {
  return lstat(filename).then(async stat => stat.isFile() && await realpath(filename) === filename &&
    equal([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs], expected)).catch(() => false);
}

const withinDirectory = (base, value) => {
  const relative = path.relative(base, value);
  return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
};

async function verifyUnifiedPreservation(entry, diagnostics, { plan, rehash = false } = {}) {
  const preservation = entry.preservation;
  requireThat(preservation && typeof preservation === "object", `Unified cleanup lacks independent preservation: ${entry.key}`);
  if (preservation.kind === "archive") {
    requireThat(typeof preservation.path === "string" && path.isAbsolute(preservation.path) &&
      plan && withinDirectory(plan.mirror.archive.root, preservation.path) && shaPattern.test(preservation.sha256 ?? ""),
    `Unified cleanup lacks valid archive preservation: ${entry.key}`);
    if (!rehash && preservation.file_stamp && await preservationStampMatches(preservation.path, preservation.file_stamp)) return;
    requireThat(await realpath(preservation.path) === preservation.path, `Preservation path changed: ${entry.key}`);
    const actual = await mirrorFileIdentity(preservation.path, { diagnostics });
    requireThat(actual.sha256 === preservation.sha256 && actual.byte_size === entry.byte_size &&
      actual.dropbox_hash === entry.dropbox_hash, `Independent archive preservation differs: ${entry.key}`);
    return;
  }
  if (preservation.kind === "quarantine") {
    requireThat(plan && typeof plan.mirror.quarantine_root === "string" && path.isAbsolute(plan.mirror.quarantine_root) &&
      preservation.path === path.resolve(plan.mirror.quarantine_root, entry.key) &&
      withinDirectory(plan.mirror.quarantine_root, preservation.path),
    `Unified cleanup lacks valid quarantine preservation path: ${entry.key}`);
    requireThat(await realpath(preservation.path) === preservation.path, `Quarantine preservation is missing or changed: ${entry.key}`);
    const actual = await mirrorFileIdentity(preservation.path, { diagnostics });
    requireThat(actual.byte_size === entry.byte_size && actual.dropbox_hash === entry.dropbox_hash &&
      (!preservation.sha256 || actual.sha256 === preservation.sha256),
    `Independent quarantine preservation differs: ${entry.key}`);
    return;
  }
  throw new Error(`Unknown unified preservation kind: ${entry.key}`);
}

async function verifyAllUnifiedPreservation(plan, diagnostics, { rehash = false } = {}) {
  for (const entry of combinedPlanTargets(plan)) {
    await verifyUnifiedPreservation(entry, diagnostics, { plan, rehash });
  }
}

async function preserveActionQuarantine(plan, api, action, { presentKeys, allPresent }, diagnostics) {
  const downloader = { async download(key, filename) {
    const pin = await api.head(key, true);
    await writeFile(filename, await api.read(key, pin), { flag: "wx", mode: 0o600 });
  } };
  for (const row of action.rows) {
    const present = allPresent || presentKeys.has(row.key);
    if (row.preservation?.kind === "quarantine" && present) {
      await preserveQuarantine(downloader, row, plan.mirror.quarantine_root, diagnostics);
    }
  }
  for (const row of action.rows) await verifyUnifiedPreservation(row, diagnostics, { plan });
}

function validateScopedFileIdentity(row, key, label) {
  requireThat(row && row.key === key && row.type === undefined && typeof row.id === "string" && row.id.startsWith("id:") &&
    typeof row.rev === "string" && /^[a-f0-9]{9,}$/.test(row.rev) && Number.isSafeInteger(row.size) && row.size >= 0 &&
    /^[a-f0-9]{64}$/.test(row.hash ?? ""), `Invalid Dropbox file identity (${label}): ${key}`);
}

function validateScopedProviderInventory(base, inventory, predecessor, globalIds) {
  requireThat(inventory && typeof inventory === "object" && !Array.isArray(inventory) &&
    Array.isArray(inventory.entries), `Incomplete Dropbox provider inventory: ${base}`);
  const { root, entries } = inventory;
  requireThat(root?.key === base && root.type === "directory" && typeof root.id === "string" &&
    root.id.startsWith("id:") && root.size === 0, `Invalid Dropbox provider inventory root: ${base}`);
  if (predecessor?.root) requireThat(equal(root, predecessor.root),
    `Approved Dropbox folder identity changed or was recreated: ${base}`);
  const all = [root, ...entries];
  const keys = new Set(), ids = new Set(), directories = new Set([base]);
  for (const row of all) {
    requireThat(row && safeKey(row.key) && row.key === row.key.toLowerCase() && typeof row.id === "string" &&
      row.id.startsWith("id:") && !keys.has(row.key) && !ids.has(row.id),
    `Invalid or duplicate Dropbox provider inventory identity: ${row?.key}`);
    requireThat(row === root || row.key.startsWith(`${base}/`),
      `Dropbox provider inventory entry escapes its scope: ${row.key}`);
    if (globalIds.has(row.id)) requireThat(globalIds.get(row.id) === row.key,
      `Dropbox provider identity is reused by another path: ${row.key}`);
    if (row.type === "directory") {
      requireThat(Number.isSafeInteger(row.size) && row.size === 0,
        `Invalid Dropbox provider directory identity: ${row.key}`);
      directories.add(row.key);
    } else validateScopedFileIdentity(row, row.key, "provider inventory");
    keys.add(row.key); ids.add(row.id); globalIds.set(row.id, row.key);
  }
  for (const row of entries) {
    if (row.type === "directory") continue;
    requireThat(directories.has(path.posix.dirname(row.key)),
      `Dropbox provider inventory is missing a parent directory: ${row.key}`);
  }
  return { root, entries, directories, byKey: new Map(all.map(row => [row.key, row])) };
}

function approvedFolderEvidence(plan) {
  const roots = new Set(), directories = new Set(), files = new Set();
  for (const folder of plan.deferred?.folders ?? []) {
    requireThat(folder?.root?.key && Array.isArray(folder.directories) && Array.isArray(folder.file_keys),
      "Combined plan folder evidence is malformed");
    roots.add(folder.root.key);
    for (const directory of folder.directories) directories.add(directory.key);
    for (const key of folder.file_keys) files.add(key);
  }
  return { roots, directories, files };
}

async function validateUnifiedInventory(plan, api, lock, { verifySuccessorBytes = true, onlyBases = null,
  deletedFolderRoots = [], final = false } = {}) {
  requireThat(plan?.kind === "retirement_mirror_combined" && plan.mirror && api && lock,
    "Unified inventory validation requires its approved plan and provider");
  const mirrorPlan = plan.mirror;
  const targets = combinedPlanTargets(plan);
  const cleanupKeys = new Set(targets.map(row => row.key));
  const preAbsentKeys = new Set([...(plan.deferred.already_absent ?? []), ...(plan.recovery?.recovered_absent ?? [])]
    .map(row => row.key));
  const sourceKeys = new Set(mirrorPlan.retained_source_keys ?? []);
  const retainedKeys = new Set(mirrorPlan.retained_file_keys ?? []);
  const successors = new Map(mirrorPlan.successor_manifests.map(row => [row.key, row]));
  const sourceDirectories = ancestorFolders([...sourceKeys, ...successors.keys(), ...retainedKeys]);
  const folders = approvedFolderEvidence(plan);
  const deletedRoots = new Set([...deletedFolderRoots, ...(final ? folders.roots : [])]);
  const isDeletedFolderKey = key => [...deletedRoots].some(root => key === root || key.startsWith(`${root}/`));
  const actualInventories = {};
  const observedKeys = new Set();
  const successorIdentities = {};
  const globalIds = new Map();
  const scopedKeys = new Set(Object.values(mirrorPlan.provider_inventories).flatMap(inventory =>
    [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean).map(row => row.key)));
  const predecessorRows = new Map(Object.values(mirrorPlan.provider_inventories).flatMap(inventory =>
    [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean).map(row => [row.key, row])));
  const baseEntries = Object.entries(mirrorPlan.provider_inventories)
    .filter(([base]) => !onlyBases || onlyBases.has(base))
    .sort(([a], [b]) => compare(a, b));
  for (const [base, predecessor] of baseEntries) {
    await lock.assertOwned();
    const actual = await api.inventoryFolder(base, predecessor?.root?.id ?? null);
    if (!predecessor && !actual) { actualInventories[base] = null; continue; }
    if (predecessor && !actual) {
      requireThat(isDeletedFolderKey(base), `Approved Dropbox folder disappeared outside an approved folder action: ${base}`);
      const expected = [predecessor.root, ...predecessor.entries].filter(Boolean);
      requireThat(expected.every(row => cleanupKeys.has(row.key) || row.type === "directory" &&
        [...cleanupKeys].some(key => key.startsWith(`${row.key}/`))), `Approved Dropbox folder disappeared: ${base}`);
      actualInventories[base] = null;
      continue;
    }
    if (!predecessor && actual) {
      requireThat(sourceDirectories.has(actual.root.key) &&
        [...sourceKeys, ...successors.keys(), ...retainedKeys].some(key => key.startsWith(`${base}/`)),
      `Dropbox folder appeared outside retained source scope: ${base}`);
    }
    const checked = validateScopedProviderInventory(base, actual, predecessor, globalIds);
    const before = new Map([predecessor?.root, ...(predecessor?.entries ?? [])].filter(Boolean).map(row => [row.key, row]));
    for (const row of [actual.root, ...actual.entries]) {
      const previous = before.get(row.key);
      if (preAbsentKeys.has(row.key)) throw new Error(`Approved already-absent Dropbox object reappeared: ${row.key}`);
      const successor = successors.get(row.key);
      if (successor) {
        requireThat(row.type !== "directory", `Retained successor manifest is not a file: ${row.key}`);
        requireThat((!previous || row.id === previous.id) && row.size === successor.byte_size,
          `Retained successor manifest provider identity changed: ${row.key}`);
        if (verifySuccessorBytes) {
          const body = await api.read(row.key, row);
          requireThat(createHash("sha256").update(body).digest("hex") === successor.sha256,
            `Retained successor manifest bytes differ: ${row.key}`);
        }
        successorIdentities[row.key] = row;
        observedKeys.add(row.key);
        continue;
      }
      if (previous && equal(row, previous)) { observedKeys.add(row.key); continue; }
      if (cleanupKeys.has(row.key)) {
        requireThat(previous && equal(row, previous), `Cleanup target provider identity changed: ${row.key}`);
        observedKeys.add(row.key);
        continue;
      }
      if (!previous && sourceKeys.has(row.key) && row.type !== "directory") { observedKeys.add(row.key); continue; }
      if (!previous && sourceDirectories.has(row.key) && row.type === "directory") { observedKeys.add(row.key); continue; }
      throw new Error(`Unexpected or changed Dropbox provider identity: ${row.key}`);
    }
    for (const previous of before.values()) {
      if (checked.byKey.has(previous.key)) continue;
      if (previous.type === "directory") {
        requireThat(isDeletedFolderKey(previous.key), `Approved retained Dropbox directory disappeared: ${previous.key}`);
      } else requireThat(cleanupKeys.has(previous.key), `Approved retained Dropbox identity disappeared: ${previous.key}`);
    }
    actualInventories[base] = { root: actual.root, entries: [...actual.entries].sort(keyOrder) };
  }
  if (!onlyBases) {
    for (const action of plan.direct_delete_actions) {
      if (scopedKeys.has(action.key)) continue;
      await lock.assertOwned();
      const current = await api.head(action.key, false);
      if (current) {
        requireThat(equal(current, action.identity), `Out-of-inventory cleanup identity changed: ${action.key}`);
        observedKeys.add(action.key);
      }
    }
    for (const key of preAbsentKeys) {
      if (scopedKeys.has(key)) continue;
      await lock.assertOwned();
      requireThat(!await api.head(key, false), `Approved already-absent Dropbox object reappeared: ${key}`);
    }
    for (const successor of mirrorPlan.successor_manifests) {
      const found = [...Object.values(actualInventories)].flatMap(inventory => [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean))
        .find(row => row.key === successor.key);
      const direct = found ?? await api.head(successor.key, false);
      if (!direct) throw new Error(`Retained successor manifest is missing: ${successor.key}`);
      const predecessor = predecessorRows.get(successor.key);
      requireThat(!predecessor || direct.id === predecessor.id, `Retained successor manifest provider identity changed: ${successor.key}`);
      if (verifySuccessorBytes) {
        const body = await api.read(successor.key, direct);
        requireThat(createHash("sha256").update(body).digest("hex") === successor.sha256,
          `Retained successor manifest bytes differ: ${successor.key}`);
      }
      successorIdentities[successor.key] = direct;
    }
    if (final) {
      for (const folder of plan.deferred?.folders ?? []) {
        await lock.assertOwned();
        requireThat(!await api.lookupFolder(folder.root.key), `Retired Dropbox folder remains: ${folder.root.key}`);
      }
      for (const parent of new Set(plan.retained_siblings.map(row => path.posix.dirname(row.key)))) {
        await lock.assertOwned();
        const present = new Map((await api.listChildFolders(parent) ?? []).map(row => [row.key, row.id]));
        for (const row of plan.retained_siblings.filter(row => path.posix.dirname(row.key) === parent)) {
          requireThat(present.get(row.key) === row.id, `Retained sibling Dropbox folder is missing or changed: ${row.key}`);
        }
      }
    }
  }
  if (plan.ancestor_folders !== undefined) {
    for (const expected of plan.ancestor_folders) {
      await lock.assertOwned();
      const actual = await api.lookupFolder(expected.key);
      if (!actual) {
        requireThat(isDeletedFolderKey(expected.key), `Approved Dropbox ancestor folder disappeared: ${expected.key}`);
        continue;
      }
      requireThat(equal(actual, expected), `Surviving Dropbox ancestor folder identity changed: ${expected.key}`);
    }
  }
  return { inventories: actualInventories, inventory_sha256: providerInventoryDigest(actualInventories), observed_keys: observedKeys,
    successor_identities: successorIdentities };
}

export async function verifyCombinedManifestReferences({ plan, api, lock, readSourceManifest = null }) {
  requireThat(plan?.kind === "retirement_mirror_combined" && api && lock,
    "Combined cleanup manifest verification requires its approved plan and provider");
  const targets = new Set(combinedPlanTargets(plan).map(row => row.key));
  const successors = new Map(plan.mirror.successor_manifests.map(row => [row.key, row]));
  const rowsByKey = new Map(Object.values(plan.mirror.provider_inventories).flatMap(inventory =>
    [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean).map(row => [row.key, row])));
  const manifestKeys = new Set();
  for (const [key, row] of rowsByKey) {
    if (row.type !== "directory" && key.endsWith("/manifest.json") && !targets.has(key)) manifestKeys.add(key);
  }
  for (const key of successors.keys()) if (!targets.has(key)) manifestKeys.add(key);
  const observationsPrefix = generation.observations_prefix;
  for (const key of [...manifestKeys].sort()) {
    await lock.assertOwned();
    const pin = await api.head(key, true);
    requireThat(pin, `Retained destination manifest is missing before cleanup: ${key}`);
    const predecessor = rowsByKey.get(key);
    const successor = successors.get(key);
    if (successor) {
      requireThat(pin.size === successor.byte_size && (!predecessor || pin.id === predecessor.id),
        `Retained successor manifest provider identity changed before cleanup: ${key}`);
    } else if (predecessor) requireThat(equal(pin, predecessor),
      `Retained destination manifest identity changed before cleanup: ${key}`);
    const body = await api.read(key, pin);
    const hash = createHash("sha256").update(body).digest("hex");
    const text = body.toString("utf8");
    if (successor && hash !== successor.sha256) {
      throw new Error(`Retained successor manifest has not converged before cleanup: ${key}`);
    }
    const match = /^day_utc=(\d{4}-\d{2}-\d{2})\//.exec(key.slice(observationsPrefix.length + 1));
    const unit = match ? `${observationsPrefix}/day_utc=${match[1]}` : observationsPrefix;
    const relative = key.startsWith(`${unit}/`) ? key.slice(unit.length + 1) : key;
    const references = collectManifestParquetReferences([{ relative_path: relative, text }], unit);
    for (const relativePath of references.keys()) {
      const referenced = `${unit}/${relativePath}`;
      requireThat(!targets.has(referenced),
        `MANIFEST_BACKED_DESTINATION_DIVERGENCE: retained destination manifest still references retired Parquet: ${key} -> ${referenced}`);
    }
    if (successor && readSourceManifest) {
      await lock.assertOwned();
      const sourceText = await readSourceManifest(key);
      requireThat(createHash("sha256").update(sourceText).digest("hex") === successor.sha256 &&
        Buffer.byteLength(sourceText, "utf8") === successor.byte_size,
      `Current source manifest differs from the approved successor: ${key}`);
      const sourceReferences = collectManifestParquetReferences([{ relative_path: relative, text: sourceText }], unit);
      for (const relativePath of sourceReferences.keys()) {
        requireThat(!targets.has(`${unit}/${relativePath}`),
          `MANIFEST_BACKED_DESTINATION_DIVERGENCE: current source manifest still references retired Parquet: ${key}`);
      }
    }
  }
}

function combinedBatchOutcome(rows, dispatched, results) {
  const byKey = new Map(dispatched.map((row, position) => [row.key, results[position]]));
  const outcomes = rows.map(row => {
    const result = byKey.get(row.key);
    if (!result) return { key: row.key, status: "observed_absent" };
    if (result.status === "deleted") return { key: row.key, status: "deleted", identity: wireRows([row])[0] };
    return { key: row.key, status: "failed", code: String(result.code ?? "failed") };
  });
  return { status: outcomes.some(row => row.status === "failed") ? "failed" : "settled", outcomes };
}

// Settle an interrupted exact-file delete through its recorded job ID, as the
// legacy recovery route does, before any residual PLAN. A pending, failed or
// unrecognised job throws, so recovery stops and nothing is resubmitted. The
// prior journal may already be terminal, so the outcome is returned for the
// residual PLAN to carry. The journal does not record a dispatched subset, so a
// job that covered fewer files than its action fails the response count check.
export async function settleCombinedBatchJob({ plan, journal, api }) {
  const pending = journal.pending_action === null ? null : journal.actions.at(-1);
  if (!pending?.jobs?.length || pending.outcome) return null;
  const { rows } = combinedActionSpecs(plan)[journal.pending_action];
  return { job: pending.jobs[0], ...combinedBatchOutcome(rows, rows, await api.poll(pending.jobs[0], rows)) };
}

export async function applyUnifiedCleanup({ plan, api, mirror, journalPath, lock, diagnostics, readSourceManifest = null }) {
  requireThat(plan?.kind === "retirement_mirror_combined" && api && journalPath && lock,
    "Unified retirement cleanup requires its approved plan, provider and original lock");
  await authenticateCombinedUpstreamAuthority(plan);
  const initial = await validateUnifiedInventory(plan, api, lock);
  await verifyCombinedManifestReferences({ plan, api, lock, readSourceManifest });
  for (const successor of plan.mirror.successor_manifests) {
    const identity = initial.successor_identities[successor.key];
    requireThat(identity, `Retained successor manifest is missing before cleanup: ${successor.key}`);
    await appendCombinedJournal(journalPath, "successor_manifest_verified", { key: successor.key,
      sha256: successor.sha256, identity: { key: identity.key, id: identity.id, rev: identity.rev, size: identity.size, hash: identity.hash } });
  }
  const actions = combinedActionSpecs(plan);
  const preAbsentKeys = new Set([...(plan.deferred.already_absent ?? []), ...(plan.recovery?.recovered_absent ?? [])]
    .map(row => row.key));
  for (const entry of combinedPlanTargets(plan)) {
    if (entry.preservation?.kind === "archive" || preAbsentKeys.has(entry.key)) {
      await verifyUnifiedPreservation(entry, diagnostics, { plan });
    }
  }
  const deletedFolderRoots = [];
  let index = 0;
  const outcomes = [];
  for (const action of actions) {
    await lock.assertOwned();
    let outcome;
    let absenceDigest;
    if (action.kind === "folder") {
      const root = action.folder.root;
      const current = await api.inventoryFolder(root.key, root.id);
      const expected = [...action.folder.directories, ...action.rows.map(row => wireRows([row])[0])].sort(keyOrder);
      requireThat(current && equal(current.root, root) && equal([...current.entries].sort(keyOrder), expected),
        `Approved exclusive folder changed or disappeared before deletion: ${root.key}`);
      await preserveActionQuarantine(plan, api, action, { allPresent: true }, diagnostics);
      const actionIdentity = digest(action);
      await appendCombinedJournal(journalPath, "cleanup_action_intent", { action: index, kind: action.kind,
        identity_sha256: actionIdentity });
      const dispatch = await api.inventoryFolder(root.key, root.id);
      requireThat(dispatch && equal(dispatch.root, root) && equal([...dispatch.entries].sort(keyOrder), expected),
        `Approved exclusive folder changed before dispatch: ${root.key}`);
      const identity = await api.deleteFolder(root);
      outcome = { status: "deleted", identity };
      await appendCombinedJournal(journalPath, "cleanup_action_outcome", { action: index, outcome });
      await lock.assertOwned();
      requireThat(!await api.lookupFolder(root.key), `Retired Dropbox folder remains: ${root.key}`);
      deletedFolderRoots.push(root.key);
      const scopeBases = new Set(Object.keys(plan.mirror.provider_inventories).filter(base =>
        root.key === base || root.key.startsWith(`${base}/`) || base.startsWith(`${root.key}/`)));
      requireThat(scopeBases.size > 0, `Retired folder has no approved scoped inventory: ${root.key}`);
      const scoped = await validateUnifiedInventory(plan, api, lock, { verifySuccessorBytes: false,
        onlyBases: scopeBases, deletedFolderRoots });
      const actionKeys = [root.key, ...action.folder.directories.map(row => row.key), ...action.rows.map(row => row.key)];
      requireThat(actionKeys.every(key => !scoped.observed_keys.has(key)),
        `Retired Dropbox folder or descendant remains after deletion: ${root.key}`);
      absenceDigest = scoped.inventory_sha256;
    } else {
      const present = [];
      const absent = [];
      for (const row of action.rows) {
        await lock.assertOwned();
        const current = await api.head(row.key, false);
        if (!current) absent.push(row);
        else {
          requireThat(current.id === row.id && current.rev === row.rev && current.size === row.size && current.hash === row.hash,
            `Approved Dropbox identity changed before exact deletion: ${row.key}`);
          present.push(row);
        }
      }
      await preserveActionQuarantine(plan, api, action, { presentKeys: new Set(present.map(row => row.key)) }, diagnostics);
      const actionIdentity = digest(action);
      await appendCombinedJournal(journalPath, "cleanup_action_intent", { action: index, kind: action.kind,
        identity_sha256: actionIdentity });
      const dispatchPresent = [];
      for (const row of present) {
        await lock.assertOwned();
        const current = await api.head(row.key, false);
        if (!current) continue;
        requireThat(current.id === row.id && current.rev === row.rev && current.size === row.size && current.hash === row.hash,
          `Approved Dropbox identity changed before exact deletion: ${row.key}`);
        dispatchPresent.push(row);
      }
      if (dispatchPresent.length) {
        const deleted = await api.remove(dispatchPresent,
          job => appendCombinedJournal(journalPath, "batch_job", { action: index, job }));
        requireThat(Array.isArray(deleted) && deleted.length === dispatchPresent.length,
          "Dropbox deletion did not account for every scheduled file");
        outcome = combinedBatchOutcome(action.rows, dispatchPresent, deleted);
        await appendCombinedJournal(journalPath, "cleanup_action_outcome", { action: index, outcome });
        requireThat(outcome.status === "settled",
          `Dropbox deletion did not acknowledge every scheduled file for action ${index}; settlement is required`);
      } else {
        outcome = { status: "observed_absent", settlement: "all scheduled Dropbox files absent before dispatch" };
        await appendCombinedJournal(journalPath, "cleanup_action_outcome", { action: index, outcome });
      }
      await lock.assertOwned();
      const actionBases = new Set(Object.keys(plan.mirror.provider_inventories).filter(base =>
        action.rows.some(row => row.key === base || row.key.startsWith(`${base}/`))));
      if (actionBases.size) {
        const scoped = await validateUnifiedInventory(plan, api, lock, { verifySuccessorBytes: false,
          onlyBases: actionBases, deletedFolderRoots });
        const remaining = action.rows.filter(row => scoped.observed_keys.has(row.key));
        requireThat(!remaining.length, `Retired Dropbox file remains after cleanup: ${remaining[0]?.key}`);
        absenceDigest = scoped.inventory_sha256;
      } else {
        const observations = {};
        for (const row of action.rows) {
          await lock.assertOwned();
          const current = await api.head(row.key, false);
          requireThat(!current, `Retired Dropbox file remains after cleanup: ${row.key}`);
          observations[row.key] = current;
        }
        absenceDigest = digest(observations);
      }
    }
    await appendCombinedJournal(journalPath, "cleanup_action_absence_verified", { action: index,
      inventory_sha256: absenceDigest });
    outcomes.push(outcome);
    index++;
  }
  const final = await validateUnifiedInventory(plan, api, lock, { verifySuccessorBytes: false, final: true,
    deletedFolderRoots });
  const remaining = combinedPlanTargets(plan).map(row => row.key)
    .filter(key => final.observed_keys.has(key));
  requireThat(!remaining.length, `Unified cleanup left approved Dropbox keys present: ${remaining[0]}`);
  await verifyAllUnifiedPreservation(plan, diagnostics);
  const absentObjects = combinedPlanTargets(plan).length;
  await appendCombinedJournal(journalPath, "cleanup_verified", { inventory_sha256: final.inventory_sha256,
    absent_objects: absentObjects });
  return { ok: true, inventory_sha256: final.inventory_sha256, initial_inventory_sha256: initial.inventory_sha256,
    actions: outcomes.length, absent_objects: absentObjects };
}

export async function verifyUnifiedCleanup({ plan, api, lock, diagnostics }) {
  requireThat(plan?.kind === "retirement_mirror_combined" && api && lock,
    "Independent unified cleanup verification requires its approved plan and provider");
  await authenticateCombinedUpstreamAuthority(plan);
  const actual = await validateUnifiedInventory(plan, api, lock, { final: true });
  const targets = combinedPlanTargets(plan);
  requireThat(targets.every(entry => !actual.observed_keys.has(entry.key)), "Approved retirement objects remain in Dropbox");
  for (const entry of targets) await verifyUnifiedPreservation(entry, diagnostics, { plan, rehash: true });
  return { ok: true, inventory_sha256: actual.inventory_sha256, absent_objects: targets.length,
    preserved_objects: targets.length };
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

// The prior chain is authenticated and each unresolved request is settled
// before residual planning. Only executed/intended folder actions can explain
// disappearance of their exact reviewed directory identities.
function explainedMissingDirectories(prior) {
  const directories = new Map();
  for (let link = prior; link; link = link.previous) {
    const { actions, records, current } = link.state;
    for (const record of records) {
      const action = actions[record.index];
      if (action.type !== "folder" || (!record.absent && record !== current)) continue;
      for (const row of [action.folder.root, ...action.folder.entries]) {
        if (row.type !== "directory") continue;
        requireThat(!directories.has(row.key) || equal(directories.get(row.key), row),
          `Prior folder actions disagree on directory identity: ${row.key}`);
        directories.set(row.key, row);
      }
    }
  }
  return directories;
}

export async function observeDeferredSchedule(api, plan, graph, manifestEvidence, metrics = null, prior = null) {
  const groups = groupDeferredByBase(plan);
  const schedule = [], alreadyAbsent = [], folders = [], inventories = {};
  const missingDirectories = explainedMissingDirectories(prior);
  const owned = ancestorFolders([...plan.deferred, ...plan.deletes, ...plan.archive.objects, ...plan.settled_quarantine].map(entry => entry.key));
  const retained = ancestorFolders([...plan.retained_file_keys, ...plan.successor_manifests.map(entry => entry.key), ...graph.committed]);
  for (const [base, expected] of [...groups].sort(([left], [right]) => compare(left, right))) {
    const inventory = await api.inventoryFolder(base);
    const found = new Map();
    const knownFiles = new Set(plan.retained_file_keys);
    for (const row of [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean)) {
      if (row.type === "directory") {
        requireThat(owned.has(row.key) || retained.has(row.key), `Unexpected Dropbox directory: ${row.key}`);
        continue;
      }
      const observed = manifestEvidence.observed.get(row.key);
      requireThat(observed?.byte_size === row.size && observed.dropbox_hash === row.hash,
        `Provider inventory disagrees with independently checked mirror file: ${row.key}`);
      const entry = expected.get(row.key);
      if (!entry) {
        requireThat(knownFiles.has(row.key), `Unexpected Dropbox file: ${row.key}`);
        continue;
      }
      requireThat(row.type !== "directory" && row.size === entry.byte_size && row.hash === entry.dropbox_hash,
        `Deferred Dropbox identity changed: ${entry.key}`);
      requireThat(!found.has(row.key), `Duplicate Dropbox listing identity: ${row.key}`);
      const approved = { ...row, byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash, preservation: entry.preservation };
      found.set(row.key, approved);
      schedule.push(approved);
    }
    inventories[base] = inventory ? { root: inventory.root, entries: inventory.entries.sort(keyOrder) } : null;
    const predecessor = plan.provider_inventories?.[base];
    if (plan.provider_inventories && !predecessor) requireThat(!inventory, `Previously absent provider folder appeared: ${base}`);
    if (predecessor) {
      const original = new Map([predecessor.root, ...predecessor.entries].map(row => [row.key, row]));
      for (const row of [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean)) {
        const priorEntry = original.get(row.key);
        requireThat(priorEntry && (equal(row, priorEntry) || (plan.retained_file_keys.includes(row.key) &&
          manifestEvidence.manifestStates.get(row.key) === "successor" &&
          row.type !== "directory" && priorEntry.id === row.id && priorEntry.hash !== row.hash)), `Unexplained provider inventory change: ${row.key}`);
        original.delete(row.key);
      }
      // Missing directories are explained only by a previously authorised folder
      // action (handled by residual recovery below). Exact-file cleanup leaves directories.
      for (const row of original.values()) {
        requireThat(row.type === "directory" ? equal(missingDirectories.get(row.key), row) : !plan.retained_file_keys.includes(row.key),
          `Unexplained missing provider identity: ${row.key}`);
      }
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
  return { schedule, already_absent: alreadyAbsent, folders, inventories };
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
async function priorContinuation(prior, settlement, mirrorOperation, mirrorPlan, depth = 0) {
  if (!prior) return null;
  requireThat(depth < 32, "Prior continuation journal chain exceeds its bound");
  requireThat(typeof settlement === "string" && settlement.trim() && shaPattern.test(prior.journal_sha256 ?? ""),
    "A prior continuation journal requires reviewed settlement and its exact SHA-256");
  const filename = path.resolve(prior.journal_path);
  requireThat(await fileHash(filename, 768 * 1024 * 1024) === prior.journal_sha256, "Prior continuation journal changed");
  await canonicalEvidenceFile(filename);
  const stream = createReadStream(filename);
  let header;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) { header = JSON.parse(line); break; }
  } finally { stream.destroy(); }
  requireThat(header?.event === "continuation_approved_schedule" && header.original_operation?.lock && header.execution_approval,
    "Prior continuation journal has no approved operation header");
  const envelope = await readJson(header.plan_path, 512 * 1024 * 1024);
  const state = await parseContinuationJournal(filename, header.approved_sha256, envelope, header.plan_path);
  requireThat(state.journalSha256 === prior.journal_sha256 && (!prior.plan_sha256 || prior.plan_sha256 === header.approved_sha256) &&
    equal(state.plan.original_mirror, mirrorOperation),
    "Prior continuation belongs to a different mirror operation");
  assertLinkedToMirrorContinuation(state.plan, mirrorPlan, mirrorOperation);
  const previous = await priorContinuation(state.plan.previous_continuation, state.plan.settlement, mirrorOperation, mirrorPlan, depth + 1);
  return { journal_path: filename, journal_sha256: prior.journal_sha256, plan_sha256: header.approved_sha256, state, previous };
}

export async function planMirrorContinuation({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256, diagnostics, settlement = null, previous = null, preparationEvidence = null }) {
  const metrics = newMetrics({ schedule: [], already_absent: [], scheduled_bytes: 0, already_absent_bytes: 0 }, diagnostics, "plan");
  try {
    const authenticated = await authenticateOriginal({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256, preparationEvidence });
    requireThat(authenticated.plan.deferred.length > 0, "Original mirror has no deferred Parquet; use independent mirror cleanup verification");
    metrics.metrics.scheduled_files = authenticated.plan.deferred.length;
    metrics.metrics.remaining_files = authenticated.plan.deferred.length;
    metrics.metrics.scheduled_bytes = authenticated.plan.deferred.reduce((sum, entry) => sum + entry.byte_size, 0);
    metrics.metrics.remaining_bytes = metrics.metrics.scheduled_bytes;
    const prior = await priorContinuation(previous, settlement, authenticated.mirrorOperation, authenticated.plan);
    if (prior) await verifyObservedSchedule(api, prior.state, authenticated.plan, origin);
    const previousContinuation = prior ? { journal_path: prior.journal_path, journal_sha256: prior.journal_sha256,
      plan_sha256: prior.plan_sha256 } : null;
    const { schedule, already_absent, folders, inventories } = await observeDeferredSchedule(api, authenticated.plan, authenticated.graph, authenticated.manifestEvidence, metrics, prior);
    const report = {
    schema_version: 4,
    kind: continuationKind,
    observation_generation: generation.version,
    original_mirror: authenticated.mirrorOperation,
    r2_retirement_evidence: authenticated.r2RetirementEvidence,
    destination: authenticated.plan.destination,
    destination_root_id: authenticated.rootIdentity.folder_id,
    current_root_identity: await api.head(rootKey, true),
    current_latest_identity: await api.head(latestKey, true),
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
    preparation_evidence: preparationEvidence,
    deferred_keys_sha256: digest(authenticated.plan.deferred.map(({ key, byte_size, dropbox_hash }) => ({ key, byte_size, dropbox_hash })).sort(keyOrder)),
    deferred_files: authenticated.plan.deferred.length,
    scheduled_files: schedule.length,
    already_absent_files: already_absent.length,
    scheduled_bytes: schedule.reduce((sum, row) => sum + row.byte_size, 0),
    already_absent_bytes: already_absent.reduce((sum, row) => sum + row.byte_size, 0),
    schedule,
    already_absent,
    folders,
    inventories,
    };
    assertLinkedToMirrorContinuation(report, authenticated.plan, authenticated.mirrorOperation);
    metrics.metrics.scheduled_files = schedule.length;
    metrics.metrics.already_absent_files = already_absent.length;
    metrics.metrics.scheduled_bytes = report.scheduled_bytes;
    metrics.metrics.already_absent_bytes = report.already_absent_bytes;
    metrics.metrics.remaining_files = schedule.length;
    metrics.metrics.remaining_bytes = report.scheduled_bytes;
    metrics.metrics.folders_total = folders.length;
    metrics.metrics.actions_total = plannedActions(report).length;
    return { report, approvedSha256: digest(report), preservationStamps: authenticated.preservationStamps, mirrorPlan: authenticated.plan };
  } finally { metrics.stop(); }
}

export function authenticateContinuationPlan(envelope, approvedSha256) {
  requireThat(shaPattern.test(approvedSha256 ?? "") && envelope?.report?.kind === continuationKind &&
    envelope.report.schema_version === 4 && envelope.report.observation_generation === generation.version && envelope.approvedSha256 === approvedSha256 &&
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
    report.inventories && typeof report.inventories === "object" && Array.isArray(report.schedule) && Array.isArray(report.folders) &&
    Array.isArray(report.already_absent) && report.schedule.length + report.already_absent.length === report.deferred_files &&
    report.scheduled_files === report.schedule.length && report.already_absent_files === report.already_absent.length,
  "Invalid approved retirement continuation schedule");
  requireThat(typeof report.archive_root === "string" && path.isAbsolute(report.archive_root) &&
    shaPattern.test(report.checkpoint?.sha256 ?? "") && shaPattern.test(report.deferred_keys_sha256 ?? "") &&
    shaPattern.test(report.code_sha256 ?? "") && report.current_root_identity?.key === rootKey &&
    report.current_latest_identity?.key === latestKey,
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
  await assertDistinctEvidenceFiles(planPath, envelope.report.original_mirror.journal_path,
    ...envelope.report.r2_retirement_evidence.chain.map(entry => entry.path), envelope.report.preparation_evidence?.path,
    envelope.report.previous_continuation?.journal_path);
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

async function checkFolderPresent(api, action) {
  const actual = await api.inventoryFolder(action.folder.root.key, action.folder.root.id);
  requireThat(actual && equal(actual.root, action.folder.root) &&
    equal(actual.entries.sort(keyOrder), action.folder.entries), `Approved Dropbox folder inventory changed: ${action.folder.root.key}`);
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

async function confirmAction({ api, lock, journal, index, action, outcome, metrics, verifyAbsent }) {
  requireThat(validateOutcome(action, outcome) && (!Array.isArray(outcome) || outcome.every(item => item.status === "deleted")),
    `Dropbox deletion action ${index} did not acknowledge every scheduled file; settle before further mutation`);
  await assertActionAbsent(api, action, lock);
  await verifyAbsent();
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

async function applyRemaining({ plan, mirrorPlan, api, lock, journal, approvedSha256, metrics, preservationStamps, startAt = 0 }) {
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
    const bases = Object.keys(plan.inventories).filter(base => (action.type === "folder" &&
      (action.folder.root.key === base || action.folder.root.key.startsWith(base + "/"))) ||
      action.rows.some(row => row.key.startsWith(base + "/")));
    const check = count => verifyObservedSchedule(api, { plan, actions,
      records: actions.slice(0, count).map((_, index) => ({ index, absent: true })), current: null }, mirrorPlan, lock, bases);
    await check(index);
    if (action.type === "folder") await checkFolderPresent(api, action);
    await lock.assertOwned();
    await journal.append("action_intent", { action: index, ...actionIntent(action) });
    markUncertain(action, metrics);
    await lock.assertOwned();
    const outcome = action.type === "folder" ? { status: "deleted", identity: await api.deleteFolder(action.folder.root) } :
      journalOutcomes(action.rows, await api.remove(action.rows, job => journal.append("batch_job", { action: index, job })));
    await journal.append("action_outcome", { action: index, outcome });
    await confirmAction({ api, lock, journal, index, action, outcome, metrics, verifyAbsent: () => check(index + 1) });
  }
  await verifyObservedSchedule(api, { plan, actions, records: actions.map((_, index) => ({ index, absent: true })),
    current: null }, mirrorPlan, lock);
  await lock.assertOwned();
  await journal.append("continuation_completed", { approved_sha256: approvedSha256,
    acknowledged_deletions: metrics.metrics.acknowledged_deletions,
    reconciled_absent_files: metrics.metrics.reconciled_absent_files,
    already_absent_files: plan.already_absent.length });
}

export async function parseContinuationJournal(filename, approvedSha256, expectedEnvelope, expectedPlanPath) {
  await assertDistinctEvidenceFiles(filename, expectedPlanPath, expectedEnvelope.report.original_mirror.journal_path,
    ...expectedEnvelope.report.r2_retirement_evidence.chain.map(entry => entry.path),
    expectedEnvelope.report.previous_continuation?.journal_path, expectedEnvelope.report.preparation_evidence?.path);
  filename = await canonicalEvidenceFile(filename);
  expectedPlanPath = await canonicalEvidenceFile(expectedPlanPath);
  const before = await lstat(filename);
  requireThat(before.isFile() && before.size > 0 && before.size <= 768 * 1024 * 1024, "Invalid continuation journal file");
  const plan = authenticateContinuationPlan(expectedEnvelope, approvedSha256);
  const actions = plannedActions(plan), records = [];
  const contents = createHash("sha256");
  let bytes = 0, lastByte = null, originalOperation, completed = false, current = null;
  let acknowledged = 0, reconciled = 0;
  const recoveryOperations = new Set();
  let recoveryForCurrent = false;
  const consume = line => {
    const record = JSON.parse(line);
    requireThat(record && typeof record.at_utc === "string" && Number.isFinite(Date.parse(record.at_utc)), "Malformed continuation journal record");
    if (!originalOperation) {
      assertJournalFields(record, ["journal_schema_version", "plan_path", "approved_sha256", "execution_approval", "original_operation"]);
      requireThat(record.event === "continuation_approved_schedule" && record.journal_schema_version === 2 &&
        record.approved_sha256 === approvedSha256 && record.plan_path === expectedPlanPath &&
        typeof record.execution_approval === "string" && record.execution_approval.trim() && record.original_operation?.lock &&
        record.original_operation.owner === "observation_retirement_mirror_continuation" && record.original_operation.run_id, "Continuation journal lacks its approved schedule and original-session lock");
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
      recoveryForCurrent = false;
      records.push(current);
    } else if (record.event === "recovery_session") {
      assertJournalFields(record, ["operation", "original_lock"]);
      requireThat(record.operation?.lock && record.operation.owner === "observation_retirement_mirror_continuation" &&
        record.operation.run_id && record.operation.run_id !== originalOperation.run_id && !recoveryOperations.has(record.operation.run_id) &&
        equal(record.original_lock, originalOperation.lock),
        "Continuation recovery session lacks its active operation lock");
      recoveryOperations.add(record.operation.run_id);
      if (current) recoveryForCurrent = true;
    } else if (record.event === "batch_job") {
      assertJournalFields(record, ["action", "job"]);
      requireThat(current?.index === record.action && actions[current.index].type === "batch" && !current.job && !current.outcome &&
        typeof record.job === "string" && record.job.length > 0 && record.job.length <= 4096, "Invalid asynchronous Dropbox job ID");
      current.job = record.job;
    } else if (record.event === "action_outcome") {
      assertJournalFields(record, ["action", "outcome"]);
      requireThat(current?.index === record.action && !current.outcome && validateOutcome(actions[current.index], record.outcome) &&
        (record.outcome?.status !== "observed_absent" || recoveryForCurrent),
        "Continuation journal has mismatched action outcome");
      current.outcome = record.outcome;
    } else if (record.event === "action_absence_verified") {
      assertJournalFields(record, ["action"]);
      requireThat(current?.index === record.action && current.outcome &&
        (!Array.isArray(current.outcome) || current.outcome.every(item => item.status === "deleted")),
        "Continuation absence evidence lacks complete outcome");
      const count = actions[current.index].rows.length;
      if (current.outcome.status === "observed_absent") reconciled += count;
      else acknowledged += count;
      current.absent = true;
      current = null;
    } else if (record.event === "continuation_completed") {
      assertJournalFields(record, ["approved_sha256", "acknowledged_deletions", "reconciled_absent_files", "already_absent_files"]);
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

// Compare the entire approved provider inventory, including directories and
// already-absent keys. Only an intended action may explain a disappearance.
export async function verifyObservedSchedule(api, state, mirrorPlan, lock, bases = null, successorEvidence = null) {
  const { plan, actions, records, current } = state;
  const removed = new Set(), pending = new Set();
  for (const record of records) {
    const action = actions[record.index];
    const keys = action.type === "folder" ? [action.folder.root.key, ...action.folder.entries.map(row => row.key)] :
      action.rows.map(row => row.key);
    if (record.absent) for (const key of keys) removed.add(key);
    else if (record === current) for (const key of keys) pending.add(key);
  }
  const groups = groupDeferredByBase(mirrorPlan);
  requireThat(equal(Object.keys(plan.inventories).sort(), [...groups.keys()].sort()), "Approved scoped inventory is incomplete");
  for (const base of bases ?? groups.keys()) {
    await lock.assertOwned();
    const approved = plan.inventories[base];
    const expected = new Map([approved?.root, ...(approved?.entries ?? [])].filter(Boolean)
      .filter(row => !removed.has(row.key)).map(row => [row.key, row]));
    const actual = await api.inventoryFolder(base);
    for (const row of [actual?.root, ...(actual?.entries ?? [])].filter(Boolean)) {
      requireThat(expected.has(row.key) && (equal(row, expected.get(row.key)) ||
        approvedProviderSuccessor(row, expected.get(row.key), successorEvidence)),
        `Unexpected or changed Dropbox inventory identity: ${row.key}`);
      expected.delete(row.key);
    }
    requireThat([...expected.keys()].every(key => pending.has(key)), `Unexplained missing Dropbox inventory: ${base}`);
  }
}

export async function applyMirrorContinuation({ origin, mirror, api, envelope, approvedSha256, executionApproval,
  journalDirectory, operation, planPath, mirrorJournalPath, mirrorJournalSha256, diagnostics }) {
  const plan = authenticateContinuationPlan(envelope, approvedSha256);
  requireThat(typeof executionApproval === "string" && executionApproval.trim() && operation?.lock && journalDirectory,
    "Separate continuation execution approval and operation journal are required");
  requireThat(plan.original_mirror.journal_sha256 === mirrorJournalSha256 &&
    path.resolve(plan.original_mirror.journal_path) === path.resolve(mirrorJournalPath), "Continuation plan links to a different completed mirror journal");
  const fresh = await planMirrorContinuation({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256: plan.original_mirror.approved_sha256,
    mirrorJournalSha256, diagnostics, settlement: plan.settlement, previous: plan.previous_continuation, preparationEvidence: plan.preparation_evidence });
  requireThat(fresh.approvedSha256 === approvedSha256, "Stale approved retirement continuation plan");
  const journal = await createContinuationJournal(journalDirectory, envelope, planPath, executionApproval, operation, plan.archive_root);
  const metrics = newMetrics(plan, diagnostics, "apply");
  try {
    await checkMirrorSource(origin, plan);
    await applyRemaining({ plan, mirrorPlan: fresh.mirrorPlan, api, lock: origin, journal, approvedSha256, metrics, preservationStamps: fresh.preservationStamps });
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
    continuation: state.completed ? { plan } : null, preparationEvidence: plan.preparation_evidence });
  assertLinkedToMirrorContinuation(plan, auth.plan, auth.mirrorOperation);
  requireThat(auth.rootIdentity.folder_id === plan.destination_root_id && hashBytes(auth.checkpointText) === plan.checkpoint.sha256 &&
    equal(await api.head(rootKey, true), plan.current_root_identity) && equal(await api.head(latestKey, true), plan.current_latest_identity),
    "Dropbox root or checkpoint changed since the approved continuation plan");
  await verifyObservedSchedule(api, state, auth.plan, origin);
  await priorContinuation(plan.previous_continuation, plan.settlement, plan.original_mirror, auth.plan);
  if (state.completed) return { ok: true, already_completed: true, journal_path: path.resolve(journalPath) };
  requireThat(await continuationCodeIdentity() === plan.code_sha256, "Continuation implementation changed; use a reviewed residual plan");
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
        await confirmAction({ api, lock: origin, journal, index: current.index, action, outcome, metrics,
          verifyAbsent: () => verifyObservedSchedule(api, { ...state, current: null,
            records: state.records.map(record => ({ ...record, absent: true })) }, auth.plan, origin) });
      }
      await applyRemaining({ plan, mirrorPlan: auth.plan, api, lock: origin, journal, approvedSha256, metrics, preservationStamps: auth.preservationStamps,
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
  planPath, outputDirectory, saveJson, diagnostics, verificationOperation }) {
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
    continuation: { plan }, preparationEvidence: plan.preparation_evidence });
  requireThat(original.rootIdentity.folder_id === plan.destination_root_id && hashBytes(original.checkpointText) === plan.checkpoint.sha256,
    "Dropbox root identity changed since continuation planning");
  assertLinkedToMirrorContinuation(plan, original.plan, original.mirrorOperation);
  await verifyObservedSchedule(api, journal, original.plan, origin);
  for (const action of journal.actions.filter(action => action.type === "folder")) await assertActionAbsent(api, action, origin);
  await priorContinuation(plan.previous_continuation, plan.settlement, plan.original_mirror, original.plan);
  const currentRoot = await api.head(rootKey, true);
  const currentLatest = await api.head(latestKey, true);
  requireThat(equal(currentRoot, plan.current_root_identity) && equal(currentLatest, plan.current_latest_identity),
    "Approved destination source-manifest provider identity changed");
  const report = {
    schema_version: 4,
    kind: receiptKind,
    observation_generation: generation.version,
    plan_path: path.resolve(planPath),
    plan_sha256: approvedSha256,
    journal_path: path.resolve(journalPath),
    journal_sha256: journal.journalSha256,
    original_mirror: plan.original_mirror,
    operation: journal.originalOperation,
    verification_operation: verificationOperation,
    checkpoint: plan.checkpoint,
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
    current_root_identity: currentRoot,
    current_latest_identity: currentLatest,
    preparation_evidence: plan.preparation_evidence,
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
  await canonicalEvidenceFile(filename);
  const receipt = await readJson(filename, 512 * 1024 * 1024);
  requireThat(shaPattern.test(approvedSha256 ?? "") && receipt?.report?.kind === receiptKind &&
    receipt.report.schema_version === 4 && receipt.report.observation_generation === generation.version && receipt.approvedSha256 === approvedSha256 &&
    digest(receipt.report) === approvedSha256,
  "Retirement continuation receipt digest differs");
  const report = receipt.report;
  await assertDistinctEvidenceFiles(filename, report.plan_path, report.journal_path, report.original_mirror.journal_path);
  for (const file of [report.plan_path, report.journal_path, report.original_mirror.journal_path]) {
    requireThat(file === await canonicalEvidenceFile(file), "Continuation receipt has a noncanonical evidence reference");
  }
  const planEnvelope = await readJson(report.plan_path, 512 * 1024 * 1024);
  const plan = authenticateContinuationPlan(planEnvelope, report.plan_sha256);
  const journal = await parseContinuationJournal(report.journal_path, report.plan_sha256, planEnvelope, report.plan_path);
  requireThat(journal.journalSha256 === report.journal_sha256,
    "Retirement continuation journal changed after independent VERIFY");
  const originalJournal = await readMirrorJournal(plan.original_mirror.journal_path, plan.original_mirror.approved_sha256);
  requireThat(originalJournal.terminal === "mirror_completed" &&
    equal(originalJournal.header.original_operation, plan.original_mirror.operation), "Original mirror operation identity differs");
  const authenticatedMirrorPlan = originalJournal.plan;
  assertLinkedToMirrorContinuation(plan, authenticatedMirrorPlan, plan.original_mirror);
  await verifyMirrorJournalChain(authenticatedMirrorPlan);
  requireThat(journal.completed && report.scheduled_files === plan.schedule.length &&
    report.acknowledged_deletions === journal.acknowledged && report.reconciled_absent_files === journal.reconciled &&
    report.acknowledged_deletions + report.reconciled_absent_files === plan.schedule.length && report.already_absent_files === plan.already_absent.length &&
    report.verified_absent_files === plan.deferred_files && report.scheduled_bytes === plan.scheduled_bytes &&
    report.folder_actions === plan.folders.length && report.residual_batches === journal.actions.length - plan.folders.length &&
    report.destination === plan.destination && report.destination_root_id === plan.destination_root_id &&
    equal(report.target, plan.target) && equal(report.source, plan.source) &&
    equal(report.operation, journal.originalOperation) && equal(report.checkpoint, plan.checkpoint) &&
    equal(report.preparation_evidence, plan.preparation_evidence) &&
    report.verification_operation?.owner === "observation_retirement_mirror_continuation" &&
    report.verification_operation.run_id && report.verification_operation.lock &&
    equal(report.current_root_identity, plan.current_root_identity) && equal(report.current_latest_identity, plan.current_latest_identity) &&
    report.current_root_id === report.current_root_identity?.id && report.current_latest_id === report.current_latest_identity?.id &&
    report.current_root_identity?.key === rootKey && report.current_latest_identity?.key === latestKey &&
    report.already_absent_bytes === plan.already_absent_bytes &&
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
  await priorContinuation(plan.previous_continuation, plan.settlement, plan.original_mirror, authenticatedMirrorPlan);
  const removed = new Set(journal.actions.flatMap(action => action.type === "folder" ?
    [action.folder.root.key, ...action.folder.entries.map(row => row.key)] : action.rows.map(row => row.key)));
  const cleanupInventories = Object.fromEntries(Object.entries(plan.inventories).map(([base, inventory]) =>
    [base, !inventory || removed.has(inventory.root.key) ? null :
      { root: inventory.root, entries: inventory.entries.filter(row => !removed.has(row.key)) }]));
  return { report, plan, journal, cleanupInventories };
}

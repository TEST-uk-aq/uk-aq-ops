import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual as equal } from "node:util";

import { assertSelectedBackupState, observationMonthStateShardKey, sha256Hex, stateMonthEntry, validateHierarchicalStateRoot, validateObservationMonthState } from "../../backup_r2/lib/hierarchical_backup_v2.mjs";
import { validateR2HistoryV2ObservationsAggregateManifest } from "../../../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";
import { observationPruneAuditMonthShardKey, validateObservationPruneAuditMonthState } from "../../backup_r2/lib/observation_prune_audit.mjs";
import { protectedCheckpoint, verifyProtectedCheckpointShards } from "../../backup_r2/lib/retired_observation_checkpoint.mjs";
import { fileHash, readJson } from "./uk_aq_inactive_history_scope.mjs";
import { collectManifestParquetReferences } from "../../backup_r2/lib/stale_parquet_prune.mjs";
import { assertAuthorityCurrent, createJournal, generation, readRecoveryJournal, verifyRetirement } from "./uk_aq_connector_history_retirement.mjs";

const prefix = generation.observations_prefix;
const rootKey = generation.observations_root_key;
const latestKey = generation.observations_timeseries_latest_key;
export const mirrorCheckpointKey = `${generation.backup_state_prefix}/root.json`;
const scopeDay = key => /^day_utc=(\d{4}-\d{2}-\d{2})\//.exec(key.slice(prefix.length + 1))?.[1];
const sha = /^[a-f0-9]{64}$/;
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const digest = value => sha256Hex(JSON.stringify(value));
const keyOrder = (a, b) => a.key.localeCompare(b.key);
function coveredByListing(key, bases) {
  for (let slash = key.lastIndexOf("/"); slash !== -1; slash = key.lastIndexOf("/", slash - 1)) {
    if (bases.has(key.slice(0, slash))) return true;
    if (slash === 0) break;
  }
  return false;
}

const within = (base, value) => { const rel = path.relative(base, value); return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)); };

const fileStamp = info => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs];

export async function mirrorFileIdentity(filename, { diagnostics, stamps } = {}) {
  const info = await lstat(filename);
  requireThat(info.isFile() && info.size <= 256 * 1024 * 1024, `Invalid preservation file: ${filename}`);
  const bodyHash = createHash("sha256"), blocks = createHash("sha256");
  const stream = createReadStream(filename, { highWaterMark: 4 * 1024 * 1024 });
  let carry = Buffer.alloc(0);
  for await (const chunk of stream) {
    bodyHash.update(chunk);
    carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    if (carry.length >= 4 * 1024 * 1024) {
      blocks.update(createHash("sha256").update(carry.subarray(0, 4 * 1024 * 1024)).digest());
      carry = carry.subarray(4 * 1024 * 1024);
    }
  }
  if (carry.length) blocks.update(createHash("sha256").update(carry).digest());
  const after = await lstat(filename);
  requireThat(info.dev === after.dev && info.ino === after.ino && info.size === after.size &&
    info.mtimeMs === after.mtimeMs && info.ctimeMs === after.ctimeMs, `Preservation file changed: ${filename}`);
  if (diagnostics) {
    diagnostics.archive_files_hashed++;
    diagnostics.archive_bytes_hashed += info.size;
  }
  stamps?.set(filename, fileStamp(after));
  return { byte_size: info.size, sha256: bodyHash.digest("hex"), dropbox_hash: blocks.digest("hex") };
}

async function retirementEvidence(origin, input, verification) {
  origin.progress?.stage("mirror_retirement_evidence");
  let { journal_path, approved_sha256 } = input;
  journal_path = await canonicalEvidenceFile(journal_path);
  const latest = await readRecoveryJournal(journal_path, approved_sha256, { allowCompleted: true });
  requireThat((latest.completed || latest.verifiedCleanup) && verification?.ok === true &&
    verification.approved_sha256 === approved_sha256 && equal(verification.target, origin.target) &&
    verification.logical_absence && verification.physical_absence && verification.retained_authority_preserved &&
    verification.publication_control_consistent && Array.isArray(verification.outstanding) && !verification.outstanding.length,
  "Completed retirement journal and successful independent VERIFY are required");
  const envelope = { report: latest.plan, approvedSha256: approved_sha256 };
  let graph;
  const checked = await verifyRetirement({ origin, envelope, approvedSha256: approved_sha256,
    onVerifiedGraph: value => { graph = value; } });
  requireThat(checked.ok, `Current R2 retirement verification failed: ${checked.failures.join("; ")}`);
  requireThat(equal(checked.authority, verification.authority), "Independent VERIFY authority differs from current R2 pins");
  for (const [key, identity] of latest.readbacks) requireThat(equal(graph.finalPins.get(key), identity),
    `R2 journal final readback differs: ${key}`);
  let prior = latest;
  const chain = [{ path: journal_path, sha256: latest.journalSha256, plan_sha256: approved_sha256 }];
  while (prior.plan.recovery) {
    requireThat(chain.length < 32, "Retirement recovery journal chain exceeds its bound");
    const link = prior.plan.recovery;
    journal_path = await canonicalEvidenceFile(link.journal_path);
    approved_sha256 = link.source_sha256;
    prior = await readRecoveryJournal(journal_path, approved_sha256);
    requireThat(prior.journalSha256 === link.journal_sha256, "Retirement recovery source journal changed");
    chain.push({ path: journal_path, sha256: prior.journalSha256, plan_sha256: approved_sha256 });
  }
  const { ok, target, logical_absence, physical_absence, retained_authority_preserved, publication_control_consistent,
    authority, outstanding } = checked;
  return { original: prior.plan, graph, chain, verificationProof: { ok, approved_sha256: input.approved_sha256, target,
    logical_absence, physical_absence, retained_authority_preserved, publication_control_consistent, authority, outstanding } };
}

export function mirrorListingIdentities(rows, base) {
  const entries = new Map();
  for (const row of rows) {
    const rel = row.Path;
    requireThat(typeof rel === "string" && !/[\\\x00-\x1f\x7f]/.test(rel) &&
      rel.split("/").every(part => part && part !== "." && part !== "..") && row.IsDir === false &&
      Number.isSafeInteger(row.Size) && row.Size >= 0 && row.ModTime && sha.test(row.Hashes?.dropbox),
    `Invalid Dropbox object identity: ${base}/${rel}`);
    const key = `${base}/${rel}`;
    requireThat(!entries.has(key), `Duplicate Dropbox identity: ${key}`);
    entries.set(key, { key, byte_size: row.Size, modified: row.ModTime, dropbox_hash: row.Hashes.dropbox });
  }
  return entries;
}

function assertCompleteProviderInventory(base, inventory) {
  if (!inventory) return;
  const all = [inventory.root, ...inventory.entries];
  const directories = new Set(all.filter(row => row.type === "directory").map(row => row.key));
  requireThat(inventory.root.key === base && inventory.root.type === "directory" &&
    new Set(all.map(row => row.key)).size === all.length && new Set(all.map(row => row.id)).size === all.length &&
    inventory.entries.every(row => row.key.startsWith(base + "/") && directories.has(path.posix.dirname(row.key))),
  `Incomplete or ambiguous provider inventory: ${base}`);
}

async function readMirrorPins(mirror) {
  const [state, root, latest] = await Promise.all([mirror.read(mirrorCheckpointKey), mirror.read(rootKey), mirror.read(latestKey)]);
  const checkpoint = validateHierarchicalStateRoot(JSON.parse(state), generation.backup_state_prefix, generation);
  assertSelectedBackupState(generation, checkpoint);
  const rootHash = JSON.parse(root).content_hash;
  const latestHash = sha256Hex(latest);
  requireThat(checkpoint.observations.processed_source_root_hash === rootHash &&
    checkpoint.global_units.observations_timeseries_latest.verified &&
    checkpoint.global_units.observations_timeseries_latest.source_relative_path === latestKey &&
    checkpoint.global_units.observations_timeseries_latest.byte_size === Buffer.byteLength(latest) &&
    checkpoint.global_units.observations_timeseries_latest.processed_source_sha256 === latestHash,
  "Dropbox checkpoint does not authenticate its current root and latest");
  return { checkpoint_sha256: sha256Hex(state), root_sha256: sha256Hex(root), root_content_hash: rootHash,
    latest_sha256: latestHash, checkpoint, checkpoint_text: state };
}

async function assertMirrorCheckpoint(mirror, sha256, message) {
  requireThat(sha256Hex(await mirror.read(mirrorCheckpointKey)) === sha256, message);
}

function retiredUnits(original) {
  const deleted = original.intended_deletes;
  return {
    days: deleted.filter(item => item.kind === "day").map(item => scopeDay(item.key)).sort(),
    months: deleted.filter(item => item.kind === "month").map(item => item.key.match(/year=(\d{4})\/month=(\d{2})/).slice(1).join("-")).sort(),
    years: deleted.filter(item => item.kind === "year").map(item => item.key.match(/year=(\d{4})/)[1]).sort(),
  };
}

async function verifyArchiveRecord(record, archiveRoot, diagnostics, stamps) {
  const filename = path.resolve(archiveRoot, record.path);
  requireThat(within(archiveRoot, filename) && await realpath(filename) === filename, `Invalid archived path: ${record.key}`);
  const actual = await mirrorFileIdentity(filename, { diagnostics, stamps });
  requireThat(actual.sha256 === record.sha256 && actual.byte_size === record.byte_size, `Archive contradicts approved preservation: ${record.key}`);
  return { filename, ...actual };
}

async function preservationFor(key, object, record, archiveRoot, quarantineRoot, snapshots, diagnostics) {
  if (record) {
    const stamps = new Map();
    const actual = await verifyArchiveRecord(record, archiveRoot, diagnostics, stamps);
    snapshots.set(key, stamps.get(actual.filename));
    requireThat(actual.byte_size === object.byte_size && actual.dropbox_hash === object.dropbox_hash,
      `Archive contradicts obsolete mirror object: ${key}`);
    return { kind: "archive", path: actual.filename, sha256: actual.sha256 };
  }
  requireThat(quarantineRoot, `Independent quarantine directory required for ${key}`);
  const filename = path.join(quarantineRoot, key);
  if (await lstat(filename).catch(error => { if (error.code === "ENOENT") return null; throw error; })) {
    requireThat(await realpath(filename) === filename, `Unsafe existing quarantine path: ${key}`);
    const proof = await mirrorFileIdentity(filename);
    requireThat(proof.byte_size === object.byte_size && proof.dropbox_hash === object.dropbox_hash, `Existing quarantine differs: ${key}`);
  }
  return { kind: "quarantine", path: filename };
}

export async function planMirror({ origin, mirror, input, verification, quarantineDirectory, settlement }) {
  const { original, graph, chain, verificationProof } = await retirementEvidence(origin, input, verification);
  origin.progress?.stage("mirror_checkpoint");
  const { checkpoint, checkpoint_text, ...predecessor } = await readMirrorPins(mirror);
  const source = { canonical_root: graph.authority.canonical_root, latest_global: graph.authority.latest_global,
    control: graph.authority.control?.identity ?? null, root_content_hash: original.expected.root_content_hash };
  const alreadyConverged = predecessor.root_sha256 === source.canonical_root.sha256 && predecessor.latest_sha256 === source.latest_global.sha256;
  requireThat(alreadyConverged || (predecessor.root_sha256 === original.predecessor.canonical_root.sha256 &&
    predecessor.latest_sha256 === original.predecessor.latest_global.sha256),
  "Dropbox checkpoint is neither the reviewed R2 predecessor nor the final retirement authority");
  const quarantine_root = quarantineDirectory ? await realpath(quarantineDirectory) : null;
  requireThat(await realpath(original.archive.root) === original.archive.root && (!quarantine_root ||
    (!within(original.archive.root, quarantine_root) && !within(quarantine_root, original.archive.root))),
  "Independent quarantine must be separate from the preservation archive");
  const changes = new Map(original.intended_puts.filter(item => item.key.startsWith(`${prefix}/`)).map(item => [item.key, item]));
  const obsolete = new Map([...original.intended_deletes, ...original.missing]
    .filter(item => item.key.startsWith(`${prefix}/`)).map(item => [item.key, item]));
  const archived = new Map(original.archive.objects.filter(entry => obsolete.has(entry.key)).map(entry => [entry.key, entry]));
  const units = retiredUnits(original);
  const affected = [...new Set([...changes.keys(), ...obsolete.keys()].map(scopeDay).filter(Boolean))].sort();
  const absentAncestorBases = [...units.years.map(year => `${prefix}/_manifests/year=${year}`),
    ...units.months.filter(period => !units.years.includes(period.slice(0, 4)))
      .map(period => `${prefix}/_manifests/year=${period.slice(0, 4)}/month=${period.slice(5)}`)];
  const priorCheckpointShards = {};
  for (const period of new Set(affected.map(day => day.slice(0, 7)))) {
    const [year, month] = period.split("-");
    const summary = stateMonthEntry(checkpoint, year, month);
    if (summary) {
      const text = await mirror.read(summary.state_shard_key);
      const state = validateObservationMonthState(JSON.parse(text), year, month);
      requireThat(sha256Hex(text) === summary.state_shard_hash && state.processed_source_month_hash === summary.processed_source_month_hash,
        `Prior Dropbox checkpoint month differs: ${period}`);
      if (!alreadyConverged) requireThat(units.days.filter(day => day.startsWith(period)).every(day =>
        state.days.some(entry => entry.day_utc === day)), `Prior Dropbox checkpoint omits retired day: ${period}`);
      priorCheckpointShards[period] = { key: summary.state_shard_key, sha256: summary.state_shard_hash, state };
    } else requireThat(alreadyConverged || !units.days.some(day => day.startsWith(period)),
      `Prior Dropbox checkpoint omits retired month: ${period}`);
  }

  origin.progress?.stage("mirror_selected_objects");
  const retiredDays = new Set(units.days);
  const bases = new Set(absentAncestorBases);
  for (const day of affected) {
    const dayBase = `${prefix}/day_utc=${day}`;
    const connectorBase = `${dayBase}/connector_id=${original.selection.connector_id}`;
    if (retiredDays.has(day)) bases.add(dayBase);
    else if (original.selection.all_pollutants || obsolete.has(`${connectorBase}/manifest.json`)) bases.add(connectorBase);
    else for (const code of original.selection.pollutants) bases.add(`${connectorBase}/pollutant_code=${code}`);
  }
  const deletes = [], deferred = [], retainedKeys = [], settledQuarantine = [];
  const preservationSnapshots = new Map(), observedObsolete = new Set();
  const affectedListings = {}, keptListings = {}, providerInventories = {};
  const destinationRootId = mirror.api ? (await mirror.api.rootIdentity()).folder_id : null;
  const providerPins = mirror.api ? {
    canonical_root: await mirror.api.head(rootKey, true), latest_global: await mirror.api.head(latestKey, true),
    checkpoint: await mirror.api.head(mirrorCheckpointKey, true),
  } : null;
  const knownDirectories = new Set();
  for (const key of [...changes.keys(), ...obsolete.keys()]) {
    for (let parent = path.posix.dirname(key); parent !== "."; parent = path.posix.dirname(parent)) knownDirectories.add(parent);
  }
  const inspect = async object => {
    const { key } = object;
    origin.progress?.advance("keys_processed");
    const entry = obsolete.get(key);
    if (!entry) {
      const change = changes.get(key);
      requireThat(change, `Unexplained destination key: ${key}`);
      const expected = alreadyConverged ? change.sha256 : change.before.sha256;
      requireThat(sha256Hex(await mirror.read(key)) === expected, `Retained destination manifest disagrees with its authority: ${key}`);
      return false;
    }
    observedObsolete.add(key);
    requireThat(!alreadyConverged && !graph.committed.has(key), `Obsolete object conflicts with current authority: ${key}`);
    const reference = entry.before ?? entry.body_identity ?? entry.expected_reference ?? entry;
    if (entry.kind !== "parquet" && reference.sha256) {
      requireThat(sha256Hex(await mirror.read(key)) === reference.sha256, `Obsolete destination manifest differs: ${key}`);
    }
    const preservation = await preservationFor(key, object, archived.get(key), original.archive.root,
      quarantine_root, preservationSnapshots, origin.diagnostics);
    const delegated = entry.kind === "parquet" && scopeDay(key) && preservation.kind === "archive";
    (delegated ? deferred : deletes).push({ ...object, kind: entry.kind, preservation });
    return !delegated;
  };
  for (const base of [...bases].sort()) {
    await origin.assertOwned();
    const listing = [...mirrorListingIdentities(await mirror.list(base), base).values()].sort(keyOrder);
    if (mirror.api) {
      const inventory = await mirror.api.inventoryFolder(base);
      assertCompleteProviderInventory(base, inventory);
      const files = (inventory?.entries ?? []).filter(row => row.type !== "directory").sort(keyOrder);
      requireThat(files.length === listing.length && files.every((row, index) => row.key === listing[index].key &&
        row.size === listing[index].byte_size && row.hash === listing[index].dropbox_hash),
      `Provider and mirror listings differ: ${base}`);
      for (const directory of [inventory?.root, ...(inventory?.entries ?? []).filter(row => row.type === "directory")].filter(Boolean)) {
        requireThat(knownDirectories.has(directory.key), `Unexpected Dropbox directory: ${directory.key}`);
      }
      providerInventories[base] = inventory ? { root: inventory.root, entries: inventory.entries.sort(keyOrder) } : null;
    }
    const kept = [];
    for (const entry of listing) {
      if (!await inspect(entry)) kept.push(entry);
      if (changes.has(entry.key)) retainedKeys.push(entry.key);
    }
    affectedListings[base] = digest(listing);
    keptListings[base] = digest(kept);
    origin.progress?.advance("paths_processed");
  }
  // Parents of retained days/units are checked by exact key. Their bodies
  // carry sibling references; retained payload trees are outside this cleanup.
  for (const [key, entry] of [...changes, ...obsolete]) {
    if (key === rootKey || coveredByListing(key, bases)) continue;
    if (!changes.has(key) && entry.kind !== "connector_manifest") {
      requireThat(["connector", "day", "month", "year"].includes(entry.kind), `Unclassified destination candidate: ${key}`);
    }
    const row = await mirror.stat(key);
    if (row) await inspect(mirrorListingIdentities([row], path.posix.dirname(key)).get(key));
    else requireThat(!changes.has(key), `Retained destination ancestor is missing: ${key}`);
  }
  for (const [key, entry] of obsolete) {
    if (observedObsolete.has(key) || archived.has(key) || !entry.before) continue;
    requireThat(quarantine_root, `Independent quarantine is required for absent predecessor manifest: ${key}`);
    const filename = path.join(quarantine_root, key);
    requireThat(await realpath(filename).catch(() => null) === filename,
      `Absent predecessor manifest lacks quarantine evidence: ${key}`);
    const identity = await mirrorFileIdentity(filename, { diagnostics: origin.diagnostics });
    requireThat(identity.byte_size === entry.before.byte_size && identity.sha256 === entry.before.sha256,
      `Quarantined predecessor manifest differs: ${key}`);
    settledQuarantine.push({ key, path: filename, ...identity });
  }
  for (const record of archived.values()) {
    if (!preservationSnapshots.has(record.key)) {
      await verifyArchiveRecord(record, original.archive.root, origin.diagnostics);
    }
  }
  const order = ["year", "month", "day", "connector", "connector_manifest", "canonical_manifest", "parquet"];
  deletes.sort((left, right) => order.indexOf(left.kind) - order.indexOf(right.kind) || keyOrder(left, right));
  await assertMirrorCheckpoint(mirror, predecessor.checkpoint_sha256, "Dropbox checkpoint changed during planning");
  await assertAuthorityCurrent(origin, source, "R2 retirement authority changed during mirror planning");
  const report = { schema_version: 2, kind: "retirement_mirror", observation_generation: generation.version, input, source, chain, verification: verificationProof,
    destination: mirror.target, ...(mirror.api ? { destination_root_id: destinationRootId, predecessor_provider_pins: providerPins, provider_inventories: providerInventories } : {}), predecessor, prior_checkpoint: checkpoint_text, target: origin.target,
    archive: { root: original.archive.root, objects: [...archived.values()].sort(keyOrder) },
    quarantine_root, settlement: settlement ?? null, units, prior_checkpoint_shards: priorCheckpointShards,
    affected_listings: affectedListings, kept_listings: keptListings, absent_ancestor_bases: absentAncestorBases,
    retained_file_keys: retainedKeys.sort(), unchanged_mirror_sha256: digest([]),
    settled_quarantine: settledQuarantine.sort(keyOrder),
    successor_manifests: [...changes.values()].map(({ key, sha256, byte_size, before }) =>
      ({ key, sha256, byte_size, predecessor_sha256: before.sha256 })),
    protected_checkpoint_sha256: protectedCheckpoint(checkpoint),
    selection: original.selection, deletes, deferred: deferred.sort(keyOrder) };
  return { report, approvedSha256: digest(report), preservationSnapshots };
}

export function authenticateMirrorPlan(envelope, approvedSha256) {
  requireThat(sha.test(approvedSha256 ?? "") && envelope?.report?.kind === "retirement_mirror" && [1, 2].includes(envelope.report.schema_version) &&
    envelope.approvedSha256 === approvedSha256 && digest(envelope.report) === approvedSha256, "Mirror approval digest differs");
  return envelope.report;
}

async function preserveQuarantine(mirror, entry, quarantineRoot, diagnostics) {
  const filename = entry.preservation.path;
  const directory = path.dirname(filename);
  let existing = directory;
  for (;;) {
    if (await lstat(existing).catch(error => { if (error.code === "ENOENT") return null; throw error; })) break;
    existing = path.dirname(existing);
  }
  requireThat(await realpath(existing) === existing, `Unsafe quarantine parent: ${filename}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  requireThat(await realpath(directory) === directory, `Unsafe quarantine path: ${filename}`);
  const temp = `${filename}.${randomUUID()}.pending`;
  try {
    let identity;
    if (!await lstat(filename).catch(error => { if (error.code === "ENOENT") return null; throw error; })) {
      await mirror.download(entry.key, temp);
      identity = await mirrorFileIdentity(temp, { diagnostics });
      requireThat(identity.byte_size === entry.byte_size && identity.dropbox_hash === entry.dropbox_hash, `Quarantine copy differs: ${entry.key}`);
      const file = await open(temp, "r");
      try { await file.sync(); } finally { await file.close(); }
      await link(temp, filename);
    }
    requireThat(await realpath(filename) === filename, `Unsafe quarantine file: ${entry.key}`);
    identity ??= await mirrorFileIdentity(filename, { diagnostics });
    requireThat(identity.byte_size === entry.byte_size && identity.dropbox_hash === entry.dropbox_hash, `Existing quarantine differs: ${entry.key}`);
    let folder = directory;
    do {
      const dir = await open(folder, "r");
      try { await dir.sync(); } finally { await dir.close(); }
      if (folder === quarantineRoot) break;
      folder = path.dirname(folder);
    } while (within(quarantineRoot, folder));
    return identity;
  } finally { await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}

export async function applyMirror({ origin, mirror, verification, envelope, approvedSha256, executionApproval, journalDirectory, operation }) {
  const plan = authenticateMirrorPlan(envelope, approvedSha256);
  requireThat(typeof executionApproval === "string" && executionApproval.trim() && operation && journalDirectory, "Explicit mirror execution approval and operation journal are required");
  requireThat(plan.schema_version === 2, "Earlier mirror approval requires a newly reviewed scoped plan");
  requireThat(equal(mirror.target, plan.destination) && equal(origin.target, plan.target), "Mirror proposal target differs");
  const fresh = await planMirror({ origin, mirror, input: plan.input, verification, quarantineDirectory: plan.quarantine_root, settlement: plan.settlement });
  requireThat(fresh.approvedSha256 === approvedSha256, "Stale approved mirror proposal");
  const journal = await createJournal(journalDirectory, envelope, executionApproval, operation);
  let activeKey = null;
  try {
    origin.progress?.stage("mirror_exact_cleanup");
    await checkMirrorSource(origin, plan);
    await assertMirrorCheckpoint(mirror, plan.predecessor.checkpoint_sha256, "Dropbox checkpoint changed before exact cleanup");
    for (const entry of plan.deletes) {
      activeKey = entry.key;
      if (entry.preservation.kind === "quarantine") {
        const identity = await preserveQuarantine(mirror, entry, plan.quarantine_root, origin.diagnostics);
        await journal.append("mirror_preserved", { key: entry.key, identity });
      }
      if (entry.preservation.kind === "archive") {
        const filename = entry.preservation.path;
        requireThat(await realpath(filename) === filename &&
          equal(fileStamp(await lstat(filename)), fresh.preservationSnapshots.get(entry.key)),
        `Archive changed before deletion: ${entry.key}`);
      }
      const parent = path.posix.dirname(entry.key);
      const current = await mirror.stat(entry.key);
      const { kind: _kind, preservation: _preservation, ...expected } = entry;
      requireThat(current && equal(mirrorListingIdentities([current], parent).get(entry.key), expected), `Dropbox object changed before deletion: ${entry.key}`);
      await origin.assertOwned();
      await journal.append("mirror_delete_attempt", { key: entry.key });
      await origin.assertOwned();
      await mirror.remove(entry.key);
      await origin.assertOwned();
      requireThat(!await mirror.stat(entry.key), `Dropbox deletion did not verify: ${entry.key}`);
      await journal.append("mirror_delete_verified", { key: entry.key });
      origin.progress?.advance("keys_processed");
    }
    origin.progress?.stage("mirror_cleanup_verification");
    for (const [base, expected] of Object.entries(plan.kept_listings)) {
      await origin.assertOwned();
      requireThat(digest([...mirrorListingIdentities(await mirror.list(base), base).values()].sort(keyOrder)) === expected,
        `Post-cleanup retained destination listing differs: ${base}`);
    }
    await checkMirrorSource(origin, plan);
    await assertMirrorCheckpoint(mirror, plan.predecessor.checkpoint_sha256, "Dropbox checkpoint changed during exact cleanup");
    await origin.assertOwned();
    await journal.append("mirror_completed", { approved_sha256: approvedSha256 });
    return { ok: true, journal_path: journal.filename, deleted: plan.deletes.length, deferred_to_normal_backup: plan.deferred.length };
  } catch (error) {
    await journal.append("mirror_failed", { key: activeKey, error: error.message });
    throw new Error(`${error.message} (mirror journal: ${journal.filename})`, { cause: error });
  } finally { await journal.close(); }
}

export async function checkMirrorSource(origin, plan) {
  requireThat(equal(origin.target, plan.target), "Retirement mirror R2 target changed");
  await assertAuthorityCurrent(origin, plan.source, "Retirement mirror source changed");
}

export async function verifyMirrorSourceEvidence(origin, plan) {
  const { graph, chain } = await retirementEvidence(origin, plan.input, plan.verification);
  requireThat(equal(chain, plan.chain) && equal(graph.authority.canonical_root, plan.source.canonical_root) &&
    equal(graph.authority.latest_global, plan.source.latest_global) &&
    equal(graph.authority.control?.identity ?? null, plan.source.control),
  "Retirement mirror evidence changed");
  for (const entry of plan.deferred) requireThat(!graph.committed.has(entry.key),
    `Deferred Parquet remains referenced by the final R2 graph: ${entry.key}`);
  return { graph, chain };
}

export async function verifyMirrorCleanup({ origin, mirror, plan }) {
  requireThat(!plan.deferred.length, "Deferred keys require independent continuation verification");
  await verifyMirrorSourceEvidence(origin, plan);
  if (plan.predecessor_provider_pins) requireThat(equal(plan.predecessor_provider_pins, {
    canonical_root: await mirror.api.head(rootKey, true), latest_global: await mirror.api.head(latestKey, true),
    checkpoint: await mirror.api.head(mirrorCheckpointKey, true),
  }), "Original mirror checkpoint/root/latest provider identities changed");
  await assertMirrorCheckpoint(mirror, plan.predecessor.checkpoint_sha256, "Checkpoint changed before independent cleanup verification");
  await verifyMirrorBeforeBackup(plan, { list: key => mirror.list(key), read: key => mirror.read(key), stat: key => mirror.stat(key) });
  const inventories = {};
  const deleted = new Set(plan.deletes.map(row => row.key));
  const known = new Set();
  for (const entry of [...plan.deletes, ...plan.archive.objects, ...plan.settled_quarantine, ...plan.successor_manifests]) {
    for (let parent = path.posix.dirname(entry.key); parent !== "."; parent = path.posix.dirname(parent)) known.add(parent);
  }
  for (const base of Object.keys(plan.affected_listings)) {
    const actual = await mirror.api.inventoryFolder(base);
    assertCompleteProviderInventory(base, actual);
    const approved = plan.provider_inventories?.[base];
    if (plan.provider_inventories) requireThat(equal(actual?.root ?? null, approved?.root ?? null) &&
      equal((actual?.entries ?? []).sort(keyOrder), (approved?.entries ?? []).filter(row => !deleted.has(row.key))),
    `Scoped provider inventory differs after mirror cleanup: ${base}`);
    else for (const row of [actual?.root, ...(actual?.entries ?? [])].filter(Boolean)) {
      requireThat(row.type === "directory" ? known.has(row.key) : plan.retained_file_keys.includes(row.key),
        `Unexplained provider inventory identity: ${row.key}`);
    }
    inventories[base] = actual ? { root: actual.root, entries: actual.entries.sort(keyOrder) } : null;
  }
  await checkMirrorSource(origin, plan);
  return { ok: true, checkpoint_converged: false, inventories };
}

export async function readMirrorCleanupReceipt(filename, approvedSha256, mirrorJournal) {
  await assertDistinctEvidenceFiles(filename, mirrorJournal.journal_path);
  const receipt = await readJson(filename, 512 * 1024 * 1024);
  const { plan, header, journal_path, journal_sha256 } = mirrorJournal;
  const report = receipt.report;
  requireThat(sha.test(approvedSha256 ?? "") && receipt.approvedSha256 === approvedSha256 && digest(report) === approvedSha256,
    "Original cleanup receipt digest differs");
  await assertDistinctEvidenceFiles(filename, report.plan_path, mirrorJournal.journal_path, ...plan.chain.map(entry => entry.path));
  requireThat(report.plan_path === await canonicalEvidenceFile(report.plan_path) &&
    equal(authenticateMirrorPlan(await readJson(report.plan_path, 512 * 1024 * 1024), report.plan_sha256), plan),
    "Original cleanup verification links to a different mirror plan file");
  requireThat(report.kind === "retirement_mirror_cleanup_verification" && report.schema_version === 1 &&
    report.observation_generation === generation.version &&
    report.ok === true && report.checkpoint_converged === false && report.plan_sha256 === digest(plan) &&
    report.journal_path === journal_path && report.journal_sha256 === journal_sha256 &&
    equal(report.operation, header.original_operation) && equal(report.r2_retirement_evidence, { input: plan.input, chain: plan.chain }) &&
    report.destination === plan.destination && equal(report.target, plan.target) && equal(report.source, plan.source) &&
    report.checkpoint_sha256 === plan.predecessor.checkpoint_sha256 && typeof report.destination_root_id === "string" &&
    report.inventories && equal(Object.keys(report.inventories).sort(), Object.keys(plan.affected_listings).sort()) &&
    report.verification_operation?.owner === "observation_retirement_mirror" && report.verification_operation.run_id &&
    report.verification_operation.lock &&
    report.current_root_identity?.key === rootKey && report.current_latest_identity?.key === latestKey &&
    (!plan.destination_root_id || plan.destination_root_id === report.destination_root_id) &&
    (!plan.predecessor_provider_pins || (equal(report.current_root_identity, plan.predecessor_provider_pins.canonical_root) &&
      equal(report.current_latest_identity, plan.predecessor_provider_pins.latest_global))),
  "Independent mirror cleanup receipt does not authenticate its approved operation");
  if (plan.provider_inventories) {
    const deleted = new Set(plan.deletes.map(row => row.key));
    const expected = Object.fromEntries(Object.entries(plan.provider_inventories).map(([base, inventory]) =>
      [base, inventory ? { root: inventory.root, entries: inventory.entries.filter(row => !deleted.has(row.key)) } : null]));
    requireThat(equal(report.inventories, expected), "Original cleanup receipt contains contradictory scoped provider inventory");
  }
  return report;
}

export async function verifyMirror({ origin, mirror, plan, checkpointEvidence, cleanupInventories, inventory }) {
  requireThat(plan.schema_version === 2, "Earlier mirror approval requires a newly reviewed scoped plan");
  requireThat(equal(mirror.target, plan.destination), "Retirement mirror destination changed");
  requireThat(equal(origin.target, plan.target), "Retirement mirror R2 target changed");
  const { graph, chain } = await retirementEvidence(origin, plan.input, plan.verification);
  requireThat(equal(chain, plan.chain) && equal(graph.authority.canonical_root, plan.source.canonical_root) &&
    equal(graph.authority.latest_global, plan.source.latest_global) &&
    equal(graph.authority.control?.identity ?? null, plan.source.control), "Retirement mirror evidence changed");
  origin.progress?.stage("verify_mirror_checkpoint");
  const { checkpoint, checkpoint_sha256, root_sha256, latest_sha256 } = await readMirrorPins(mirror);
  requireThat(root_sha256 === plan.source.canonical_root.sha256 && latest_sha256 === plan.source.latest_global.sha256,
    "Dropbox backup has not converged to the retirement root and latest");
  requireThat(protectedCheckpoint(checkpoint) === (checkpointEvidence?.protected_checkpoint_sha256 ?? plan.protected_checkpoint_sha256), "Unrelated Dropbox checkpoint authority changed");
  if (checkpointEvidence) await verifyProtectedCheckpointShards(checkpoint, key => mirror.read(key));
  const touchedDays = new Set([...plan.units.days, ...plan.successor_manifests.map(entry => scopeDay(entry.key)).filter(Boolean)]);
  const prior = JSON.parse(plan.prior_checkpoint);
  requireThat(equal(checkpoint.observations.years.map(year => year.year).sort(),
    prior.observations.years.map(year => year.year).filter(year => !plan.units.years.includes(year)).sort()),
  "Unexpected checkpoint year membership after retirement");
  if (inventory) {
    requireThat(inventory.observations.source_root_hash === plan.source.root_content_hash &&
      inventory.global_units.observations_timeseries_latest.sha256 === plan.source.latest_global.sha256 &&
      checkpoint.observations.years.every(year => {
        const sourceYear = inventory.observations.years.find(item => item.year === year.year);
        return sourceYear?.content_hash === year.processed_source_year_hash && year.months.every(month =>
          sourceYear.months.find(item => item.month === month.month)?.content_hash === month.processed_source_month_hash);
      }), "Final checkpoint processed source identities differ from authenticated inventory");
  }
  const expectedPeriods = prior.observations.years.flatMap(year => year.months.map(month => `${year.year}-${month.month}`))
    .filter(period => !plan.units.months.includes(period) && !plan.units.years.includes(period.slice(0, 4))).sort();
  requireThat(equal(checkpoint.observations.years.flatMap(year => year.months.map(month => `${year.year}-${month.month}`)).sort(), expectedPeriods),
    "Unexpected checkpoint year/month membership after retirement");
  for (const year of prior.observations.years) for (const month of year.months) {
    const period = `${year.year}-${month.month}`;
    if (!Object.hasOwn(plan.prior_checkpoint_shards, period)) requireThat(
      equal(stateMonthEntry(checkpoint, year.year, month.month), month), `Unaffected month checkpoint changed: ${period}`);
    if (checkpointEvidence && !Object.hasOwn(plan.prior_checkpoint_shards, period)) requireThat(
      sha256Hex(await mirror.read(month.state_shard_key)) === month.state_shard_hash, `Unaffected month checkpoint body changed: ${period}`);
  }
  for (const period of new Set([...Object.keys(plan.prior_checkpoint_shards), ...plan.units.days.map(day => day.slice(0, 7))])) {
    const [year, month] = period.split("-");
    const pointer = stateMonthEntry(checkpoint, year, month);
    requireThat(!plan.units.months.includes(period) || !pointer, `Retired checkpoint month still present: ${period}`);
    const days = new Set(plan.units.days.filter(day => day.startsWith(period)));
    const key = pointer?.state_shard_key ?? observationMonthStateShardKey(generation.backup_state_prefix, year, month);
    if (pointer || (days.size && await mirror.stat(key))) {
      const text = await mirror.read(key);
      const state = validateObservationMonthState(JSON.parse(text), year, month);
      requireThat(!pointer || (sha256Hex(text) === pointer.state_shard_hash &&
        state.processed_source_month_hash === pointer.processed_source_month_hash), `Current month checkpoint body differs: ${period}`);
      requireThat(state.days.every(item => !days.has(item.day_utc)), `Retired day remains in checkpoint: ${period}`);
      const currentDays = new Map(state.days.map(day => [day.day_utc, day]));
      const expectedDays = (plan.prior_checkpoint_shards[period]?.state.days ?? []).filter(day => !days.has(day.day_utc))
        .map(day => day.day_utc).sort();
      requireThat(equal([...currentDays.keys()].sort(), expectedDays), `Unexpected retained checkpoint membership: ${period}`);
      if (inventory && pointer) {
        const sourceMonth = inventory.observations.years.find(item => item.year === year)?.months.find(item => item.month === month);
        requireThat(sourceMonth, `Retained checkpoint month is absent from source inventory: ${period}`);
        const manifest = validateR2HistoryV2ObservationsAggregateManifest(
          JSON.parse((await origin.get(sourceMonth.manifest_key)).body.toString("utf8")), { basePrefix: prefix });
        requireThat(manifest.content_hash === sourceMonth.content_hash &&
          equal(manifest.children.map(item => ({ day_utc: item.day_utc, manifest_hash: item.manifest_hash })),
            state.days.map(item => ({ day_utc: item.day_utc, manifest_hash: item.manifest_hash }))),
        `Retained checkpoint day identities differ from canonical source manifest: ${period}`);
      }
      for (const day of plan.prior_checkpoint_shards[period]?.state.days ?? []) {
        if (!touchedDays.has(day.day_utc)) requireThat(equal(currentDays.get(day.day_utc), day),
          `Unaffected day checkpoint changed: ${day.day_utc}`);
      }
    }
    const auditKey = observationPruneAuditMonthShardKey(year, month);
    if (days.size && await mirror.stat(auditKey)) {
      const audit = validateObservationPruneAuditMonthState(JSON.parse(await mirror.read(auditKey)), year, month);
      requireThat(audit.days.every(item => !days.has(item.day_utc)), `Retired day remains in prune audit: ${period}`);
    }
  }
  for (const year of plan.units.years) requireThat(!checkpoint.observations.years.some(item => item.year === year),
    `Retired year remains in checkpoint: ${year}`);

  origin.progress?.stage("verify_mirror_selected_objects");
  const retained = new Set(plan.retained_file_keys);
  const observed = new Map();
  const bases = new Set(Object.keys(plan.affected_listings));
  for (const base of bases) {
    await origin.assertOwned();
    for (const [key, row] of mirrorListingIdentities(await mirror.list(base), base)) {
      observed.set(key, row);
      requireThat(retained.delete(key), `Unexpected destination payload after backup: ${key}`);
    }
    origin.progress?.advance("paths_processed");
  }
  requireThat(!retained.size, "Retained destination membership changed after backup");
  if (cleanupInventories) {
    const changed = new Set(plan.successor_manifests.map(entry => entry.key));
    for (const [base, inventory] of Object.entries(cleanupInventories)) {
      const actual = await mirror.api.inventoryFolder(base);
      assertCompleteProviderInventory(base, actual);
      const expected = new Map([inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean).map(row => [row.key, row]));
      for (const row of [actual?.root, ...(actual?.entries ?? [])].filter(Boolean)) {
        const prior = expected.get(row.key);
        requireThat(prior && (equal(row, prior) || (changed.has(row.key) && row.type !== "directory" && row.id === prior.id &&
          prior.hash !== row.hash && observed.get(row.key)?.dropbox_hash === row.hash && observed.get(row.key)?.byte_size === row.size)),
          `Unexpected post-backup provider identity: ${row.key}`);
        expected.delete(row.key);
      }
      requireThat(!expected.size, `Post-backup provider inventory is incomplete: ${base}`);
    }
  }
  for (const entry of plan.successor_manifests) {
    if (entry.key !== rootKey) requireThat(sha256Hex(await mirror.read(entry.key)) === entry.sha256,
      `Changed destination manifest did not converge: ${entry.key}`);
  }
  const archived = new Map(plan.archive.objects.map(entry => [entry.key, entry]));
  for (const entry of [...plan.deletes, ...plan.deferred]) {
    if (!coveredByListing(entry.key, bases)) requireThat(!await mirror.stat(entry.key), `Retired payload still present: ${entry.key}`);
    const record = archived.get(entry.key);
    const preserved = record ? await verifyArchiveRecord(record, plan.archive.root, origin.diagnostics) :
      await mirrorFileIdentity(entry.preservation.path, { diagnostics: origin.diagnostics });
    requireThat(preserved.byte_size === entry.byte_size && preserved.dropbox_hash === entry.dropbox_hash &&
      (!entry.preservation.sha256 || entry.preservation.sha256 === preserved.sha256), `Independent preservation changed: ${entry.key}`);
    archived.delete(entry.key);
    origin.progress?.advance("keys_processed");
  }
  for (const record of archived.values()) await verifyArchiveRecord(record, plan.archive.root, origin.diagnostics);
  for (const { key, path: filename, ...identity } of plan.settled_quarantine) {
    requireThat(await realpath(filename) === filename &&
      equal(await mirrorFileIdentity(filename, { diagnostics: origin.diagnostics }), identity), `Independent quarantine changed: ${key}`);
    if (!coveredByListing(key, bases)) requireThat(!await mirror.stat(key), `Retired payload still present: ${key}`);
  }
  await assertMirrorCheckpoint(mirror, checkpoint_sha256, "Dropbox checkpoint changed during verification");
  await checkMirrorSource(origin, plan);
  return { ok: true, source: plan.source, destination: plan.destination, checkpoint_converged: true };
}

// Evidence files must have a single canonical name and a stable regular-file identity.
export async function canonicalEvidenceFile(filename) {
  const canonical = path.resolve(filename);
  const info = await lstat(canonical);
  requireThat(info.isFile() && info.nlink === 1 && await realpath(canonical) === canonical,
    "Evidence must be a canonical, unaliased regular file");
  return canonical;
}

export async function assertDistinctEvidenceFiles(...filenames) {
  const seen = new Set();
  for (const filename of filenames.filter(Boolean)) {
    const canonical = await canonicalEvidenceFile(filename);
    const info = await lstat(canonical);
    const identity = `${info.dev}:${info.ino}`;
    requireThat(!seen.has(identity), "Evidence files alias one another");
    seen.add(identity);
  }
}

export function assertJournalFields(record, fields) {
  requireThat(equal(Object.keys(record).sort(), ["at_utc", "event", ...fields].sort()),
    `Malformed journal record: ${record.event}`);
}

export async function readMirrorJournal(filename, approvedSha256) {
  filename = await canonicalEvidenceFile(filename);
  const before = await lstat(filename);
  requireThat(before.size > 0 && before.size < 768 * 1024 * 1024, "Invalid mirror journal file");
  let plan, header, terminal, index = 0, stage = "start", lastByte;
  const hash = createHash("sha256");
  const input = createReadStream(filename);
  input.on("data", chunk => { hash.update(chunk); lastByte = chunk.at(-1); });
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const record = JSON.parse(line);
    requireThat(record && typeof record.at_utc === "string" && Number.isFinite(Date.parse(record.at_utc)) && !terminal,
      "Invalid or post-terminal mirror journal record");
    if (!plan) {
      assertJournalFields(record, ["journal_schema_version", "plan", "execution_approval", "original_operation"]);
      requireThat(record.event === "approved_schedule" && record.journal_schema_version === 1 &&
        record.original_operation?.lock && typeof record.execution_approval === "string" && record.execution_approval.trim(),
        "Missing mirror operation approval and lock evidence");
      plan = authenticateMirrorPlan(record.plan, approvedSha256);
      header = record;
      continue;
    }
    const entry = plan.deletes[index];
    switch (record.event) {
      case "mirror_preserved":
        assertJournalFields(record, ["key", "identity"]);
        requireThat(entry?.key === record.key && entry.preservation.kind === "quarantine" &&
          stage === "start" && record.identity?.byte_size === entry.byte_size &&
          record.identity?.dropbox_hash === entry.dropbox_hash && sha.test(record.identity?.sha256 ?? ""),
        "Invalid mirror preservation record");
        stage = "preserved";
        break;
      case "mirror_delete_attempt":
        assertJournalFields(record, ["key"]);
        requireThat(entry?.key === record.key && stage === (entry.preservation.kind === "quarantine" ? "preserved" : "start"),
          "Invalid mirror deletion intent");
        stage = "attempt";
        break;
      case "mirror_delete_verified":
        assertJournalFields(record, ["key"]);
        requireThat(entry?.key === record.key && stage === "attempt", "Invalid mirror deletion verification");
        index++;
        stage = "start";
        break;
      case "mirror_completed":
        assertJournalFields(record, ["approved_sha256"]);
        requireThat(index === plan.deletes.length && stage === "start" && record.approved_sha256 === approvedSha256,
          "Mirror completion does not account for the exact approved schedule");
        terminal = record.event;
        break;
      case "mirror_failed":
        assertJournalFields(record, ["key", "error"]);
        requireThat(typeof record.error === "string" && (record.key === null ||
          record.key === entry?.key || record.key === plan.deletes[index - 1]?.key), "Invalid mirror failure record");
        terminal = record.event;
        break;
      default: throw new Error("Unknown mirror journal event");
    }
  }
  const after = await lstat(filename);
  requireThat(header && lastByte === 10 && equal(fileStamp(before), fileStamp(after)),
    "Mirror journal is truncated or changed while reading");
  return { plan, header, terminal, journal_path: filename, journal_sha256: hash.digest("hex") };
}

export async function verifyMirrorJournalChain(plan) {
  requireThat(Array.isArray(plan.chain) && plan.chain.length > 0 && plan.chain.length <= 32 &&
    plan.chain[0].path === plan.input.journal_path && plan.chain[0].plan_sha256 === plan.input.approved_sha256,
  "Mirror journal lacks its upstream retirement authority");
  await assertDistinctEvidenceFiles(...plan.chain.map(link => link.path));
  for (const link of plan.chain) {
    requireThat(link.path === await canonicalEvidenceFile(link.path), "Noncanonical upstream journal reference");
    requireThat(await fileHash(link.path, 768 * 1024 * 1024) === link.sha256, "Upstream retirement journal changed");
  }
}

export async function readMirrorReceipt(filename, approvedSha256) {
  const journal = await readMirrorJournal(filename, approvedSha256);
  requireThat(journal.terminal === "mirror_completed", "Mirror journal does not prove complete exact cleanup");
  return journal.plan;
}

export function approvedProviderSuccessor(actual, expected, evidence) {
  const observed = evidence?.observed.get(actual.key);
  return expected && actual.type !== "directory" && actual.id === expected.id && actual.hash !== expected.hash &&
    evidence?.manifestStates.get(actual.key) === "successor" &&
    observed?.byte_size === actual.size && observed.dropbox_hash === actual.hash;
}

export async function verifyMirrorBeforeBackup(plan, { list, read, stat, continuationReady = false, continuation = null, preservationStamps = null }) {
  if (continuation) requireThat(continuation.plan?.original_mirror?.approved_sha256 === digest(plan) &&
    continuation.plan?.original_mirror?.plan_sha256 === digest(plan) &&
    digest(continuation.plan?.r2_retirement_evidence) === digest({ input: plan.input, chain: plan.chain }),
  "Retirement continuation receipt is linked to a different mirror operation");
  const authorityStates = new Map();
  for (const [key, before, after] of [
    [rootKey, plan.predecessor.root_sha256, plan.source.canonical_root.sha256],
    [latestKey, plan.predecessor.latest_sha256, plan.source.latest_global.sha256],
  ]) {
    const current = sha256Hex(await read(key));
    requireThat(current === after || current === before, `Destination authority changed before backup: ${key}`);
    authorityStates.set(key, current === before ? "predecessor" : "successor");
  }
  const deferred = new Map(plan.deferred.map(entry => [entry.key, entry]));
  const retained = new Set(plan.retained_file_keys);
  const changed = new Map(plan.successor_manifests.map(entry => [entry.key, entry]));
  const unaffected = [], observed = new Map(), manifestStates = new Map();
  for (const folder of Object.keys(plan.affected_listings)) {
    for (const [key, actual] of mirrorListingIdentities(await list(folder), folder)) {
      observed.set(key, actual);
      const entry = deferred.get(key);
      if (entry) {
        if (continuation) throw new Error(`Retirement continuation receipt contradicts present deferred Parquet: ${key}`);
        const { kind: _kind, preservation: _preservation, ...expected } = entry;
        requireThat(equal(actual, expected), `Deferred mirror Parquet identity changed: ${key}`);
      } else {
        requireThat(retained.delete(key), `Unexpected destination payload before backup: ${key}`);
        if (!changed.has(key)) unaffected.push(actual);
      }
    }
  }
  requireThat(!retained.size && digest(unaffected.sort(keyOrder)) === plan.unchanged_mirror_sha256,
    "Retained destination sibling inventory changed before backup");
  for (const entry of changed.values()) {
    if (entry.key === rootKey || entry.key === latestKey) continue;
    const text = await read(entry.key);
    const hash = sha256Hex(text);
    requireThat(hash === entry.sha256 || hash === entry.predecessor_sha256, `Destination manifest drift before backup: ${entry.key}`);
    manifestStates.set(entry.key, hash === entry.predecessor_sha256 ? "predecessor" : "successor");
    if (continuation || continuationReady) {
      // A legitimate predecessor aggregate/connector manifest may remain until
      // normal backup. Only a direct Parquet reference requires prior copy.
      const day = scopeDay(entry.key);
      const unit = day ? `${prefix}/day_utc=${day}` : prefix;
      const references = collectManifestParquetReferences([{ relative_path: entry.key.slice(unit.length + 1), text }], unit);
      for (const relativePath of references.keys()) requireThat(!deferred.has(`${unit}/${relativePath}`),
        `MANIFEST_BACKED_DESTINATION_DIVERGENCE: retained destination manifest still references deferred Parquet: ${entry.key}`);
    }
  }
  for (const { key, byte_size, dropbox_hash, preservation } of deferred.values()) {
    requireThat(await realpath(preservation.path) === preservation.path, `Deferred preservation path changed: ${key}`);
    const archive = await mirrorFileIdentity(preservation.path, { stamps: preservationStamps });
    requireThat(archive.sha256 === preservation.sha256 && archive.byte_size === byte_size && archive.dropbox_hash === dropbox_hash,
      `Deferred mirror Parquet preservation changed: ${key}`);
  }
  for (const entry of plan.deletes) {
    requireThat(await realpath(entry.preservation.path) === entry.preservation.path, `Preservation path changed: ${entry.key}`);
    const preserved = await mirrorFileIdentity(entry.preservation.path);
    requireThat(preserved.byte_size === entry.byte_size && preserved.dropbox_hash === entry.dropbox_hash &&
      (!entry.preservation.sha256 || entry.preservation.sha256 === preserved.sha256),
    `Independent mirror preservation changed: ${entry.key}`);
  }
  for (const { key, path: filename, ...expected } of plan.settled_quarantine) {
    requireThat(await realpath(filename) === filename && equal(await mirrorFileIdentity(filename), expected), `Quarantine evidence changed: ${key}`);
  }
  const scheduled = new Set([...plan.deletes, ...plan.deferred].map(entry => entry.key));
  for (const entry of plan.archive?.objects ?? []) if (!scheduled.has(entry.key)) await verifyArchiveRecord(entry, plan.archive.root);
  if (stat) {
    const bases = new Set(Object.keys(plan.affected_listings));
    for (const entry of [...plan.deletes, ...plan.settled_quarantine]) if (!coveredByListing(entry.key, bases)) {
      requireThat(!await stat(entry.key), `Retired mirror object remains: ${entry.key}`);
    }
  }
  for (const base of plan.absent_ancestor_bases) {
    if (!Object.hasOwn(plan.affected_listings, base)) requireThat(!(await list(base)).length,
      `Retired destination aggregate is not absent: ${base}`);
  }
  return { observed, manifestStates, authorityStates };
}

export { generation };

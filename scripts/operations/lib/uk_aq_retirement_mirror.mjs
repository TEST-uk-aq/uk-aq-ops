import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, closeSync, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, writeSync } from "node:fs";
import { link, lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual as equal } from "node:util";
import { fileURLToPath } from "node:url";
import { batchLimits } from "./uk_aq_inactive_history_transport.mjs";

import { assertSelectedBackupState, observationMonthStateShardKey, sha256Hex, stateMonthEntry, validateHierarchicalStateRoot, validateObservationMonthState } from "../../backup_r2/lib/hierarchical_backup_v2.mjs";
import { validateR2HistoryV2ObservationsAggregateManifest } from "../../../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";
import { observationPruneAuditMonthShardKey, validateObservationPruneAuditMonthState } from "../../backup_r2/lib/observation_prune_audit.mjs";
import { protectedCheckpoint, protectedCheckpointOfPublished, verifyProtectedCheckpointShards } from "../../backup_r2/lib/retired_observation_checkpoint.mjs";
import { validateCanonicalHistoryV2Manifest } from "../../../workers/shared/uk_aq_r2_history_canonical.mjs";
import { fileHash, readJson } from "./uk_aq_inactive_history_scope.mjs";
import { collectManifestParquetReferences } from "../../backup_r2/lib/stale_parquet_prune.mjs";
import { assertAuthorityCurrent, createJournal, generation, inspectSuccessorAuthority, readRecoveryJournal, verifyRetirement } from "./uk_aq_connector_history_retirement.mjs";

const prefix = generation.observations_prefix;
const rootKey = generation.observations_root_key;
const latestKey = generation.observations_timeseries_latest_key;
export const mirrorCheckpointKey = `${generation.backup_state_prefix}/root.json`;
const scopeDay = key => /^day_utc=(\d{4}-\d{2}-\d{2})\//.exec(key.slice(prefix.length + 1))?.[1];
const sha = /^[a-f0-9]{64}$/;
const pendingManifestPattern = new RegExp(`^${prefix}/(?:day_utc=\\d{4}-\\d{2}-\\d{2}|_manifests/year=\\d{4}(?:/month=\\d{2})?)/manifest\\.json$`);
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

async function retirementEvidence(origin, input, verification, { reuseVerification = false, successor = null } = {}) {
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
  let graph, checked;
  if (reuseVerification) {
    const authority = verification.authority;
    requireThat(authority?.canonical_root?.key === rootKey &&
      authority?.latest_global?.key === latestKey && equal(verification.target, origin.target),
    "Independent VERIFY authority pins are incomplete");
    // A successor receipt replaces only the requirement that R2 has not moved.
    // The journal and original VERIFY must still agree with each other.
    if (!successor) await assertAuthorityCurrent(origin, { canonical_root: authority.canonical_root,
      latest_global: authority.latest_global, control: authority.control ?? null },
    "Independent VERIFY R2 authority pins changed since verification");
    for (const key of [rootKey, latestKey]) {
      const readback = latest.readbacks.get(key);
      requireThat(readback && equal(readback, key === rootKey ? authority.canonical_root : authority.latest_global),
        `R2 journal final readback differs from independent VERIFY: ${key}`);
    }
    graph = {
      authority: { canonical_root: authority.canonical_root, latest_global: authority.latest_global,
        control: authority.control ? { identity: authority.control } : null },
      committed: new Set((latest.plan.intended_puts ?? []).map(entry => entry.key)),
    };
    checked = verification;
  } else {
    const checkedResult = await verifyRetirement({ origin, envelope, approvedSha256: approved_sha256,
      onVerifiedGraph: value => { graph = value; } });
    requireThat(checkedResult.ok, `Current R2 retirement verification failed: ${checkedResult.failures.join("; ")}`);
    requireThat(equal(checkedResult.authority, verification.authority),
      "Independent VERIFY authority differs from current R2 pins");
    for (const [key, identity] of latest.readbacks) requireThat(equal(graph.finalPins.get(key), identity),
      `R2 journal final readback differs: ${key}`);
    checked = checkedResult;
  }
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

function archivePreservation(original) {
  return { root: original.archive.root, object_count: original.archive.objects.length, objects_sha256: digest(original.archive.objects) };
}

// Read-only proof, under the caller's global lock, that a completed and verified
// retirement still holds after later legitimate R2 publications. The original
// plan, journals and VERIFY are authenticated and linked, never replaced.
export async function createSuccessorVerification({ origin, input, verificationPath, settlement, operation }) {
  requireThat(typeof settlement === "string" && settlement.trim() && settlement.length <= 500,
    "Successor verification requires a settlement and maintenance exclusion reference");
  input = { journal_path: await canonicalEvidenceFile(input.journal_path), approved_sha256: input.approved_sha256 };
  verificationPath = await canonicalEvidenceFile(verificationPath);
  const verification = await readJson(verificationPath, 512 * 1024 * 1024);
  const { original, chain } = await retirementEvidence(origin, input, verification, { reuseVerification: true, successor: true });
  await assertDistinctEvidenceFiles(verificationPath, ...chain.map(entry => entry.path));
  for (const record of original.archive.objects) {
    const filename = path.resolve(original.archive.root, record.path);
    const info = await lstat(filename).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    requireThat(within(original.archive.root, filename) && info?.isFile() && info.size === record.byte_size,
      `Preserved archive object is missing or has changed size: ${record.key}`);
  }
  const current = await inspectSuccessorAuthority({ origin, plan: original });
  const report = { schema_version: 1, kind: "retirement_successor_verification", observation_generation: generation.version,
    original_retirement: { input, chain, verification: { path: verificationPath,
      sha256: await fileHash(verificationPath, 512 * 1024 * 1024) }, authority: verification.authority },
    target: original.target, selection: original.selection, settlement: settlement.trim(),
    preservation: archivePreservation(original), ...current, operation };
  await origin.assertOwned();
  return { ok: true, report, approvedSha256: digest(report) };
}

export async function readSuccessorVerification(reference) {
  requireThat(typeof reference?.path === "string" && path.isAbsolute(reference.path) && sha.test(reference.sha256 ?? "") &&
    await canonicalEvidenceFile(reference.path) === reference.path, "Successor verification reference is incomplete");
  const envelope = await readJson(reference.path, 512 * 1024 * 1024);
  const report = envelope?.report;
  requireThat(envelope.ok === true && envelope.approvedSha256 === reference.sha256 && digest(report) === reference.sha256 &&
    report.kind === "retirement_successor_verification" && report.schema_version === 1 &&
    report.observation_generation === generation.version && report.absence?.logical === true && report.absence.physical === true &&
    report.source?.canonical_root?.key === rootKey && report.source.latest_global?.key === latestKey &&
    report.source.control !== undefined && sha.test(report.source.root_content_hash ?? "") &&
    Array.isArray(report.retained_manifests) && report.operation?.lock && report.settlement,
  "Successor verification receipt is invalid or differs from its approved digest");
  return report;
}

function assertSuccessorLinks(report, { input, chain, original, verificationAuthority, verificationFile = null }) {
  const linked = report.original_retirement;
  requireThat(equal(linked.input, input) && equal(linked.chain, chain) && equal(linked.authority, verificationAuthority) &&
    (!verificationFile || equal(linked.verification, verificationFile)) &&
    equal(report.target, original.target) && equal(report.selection, original.selection) &&
    equal(report.preservation, archivePreservation(original)),
  "Successor verification does not link to this retirement plan, journal and independent VERIFY");
}

const upstreamChangeMap = original => new Map((original.intended_puts ?? [])
  .filter(entry => entry?.key?.startsWith(`${prefix}/`)).map(entry => [entry.key, entry]));
const upstreamObsoleteMap = original => new Map([...(original.intended_deletes ?? []), ...(original.missing ?? [])]
  .filter(entry => entry?.key?.startsWith(`${prefix}/`)).map(entry => [entry.key, entry]));
const upstreamExpectedSize = entry => entry?.byte_size ?? entry?.before?.byte_size ??
  entry?.body_identity?.byte_size ?? entry?.expected_reference?.byte_size ?? null;

function assertUpstreamVerification(plan, verification, successor = null) {
  requireThat(verification?.ok === true && verification.approved_sha256 === plan.input.approved_sha256 &&
    equal(verification.target, plan.target) && verification.logical_absence === true &&
    verification.physical_absence === true && verification.retained_authority_preserved === true &&
    verification.publication_control_consistent === true && Array.isArray(verification.outstanding) &&
    verification.outstanding.length === 0,
  "Independent upstream R2 verification evidence does not authenticate the approved plan source");
  const authority = verification.authority;
  const expected = successor?.source ?? authority;
  requireThat(authority?.canonical_root?.key === rootKey && authority?.latest_global?.key === latestKey &&
    equal(plan.source.canonical_root, expected.canonical_root) &&
    equal(plan.source.latest_global, expected.latest_global) &&
    equal(plan.source.control ?? null, expected.control ?? null) &&
    equal(plan.verification?.authority, authority),
  "Retirement plan source authority differs from independent upstream verification");
}

function assertUpstreamPreservation(plan, original, record, target, label) {
  const { key, preservation } = target;
  requireThat(preservation && typeof preservation === "object", `Missing upstream preservation (${label}): ${key}`);
  if (record) {
    const expectedPath = path.resolve(original.archive.root, record.path);
    requireThat(preservation.kind === "archive" && preservation.path === expectedPath &&
      within(original.archive.root, expectedPath) && preservation.sha256 === record.sha256 &&
      sha.test(record.sha256 ?? ""),
    `Upstream archive preservation differs (${label}): ${key}`);
    requireThat(target.byte_size === record.byte_size &&
      (!record.dropbox_hash || target.dropbox_hash === record.dropbox_hash),
    `Upstream archive identity differs (${label}): ${key}`);
  } else {
    requireThat(typeof plan.quarantine_root === "string" && path.isAbsolute(plan.quarantine_root) &&
      preservation.kind === "quarantine" && preservation.path === path.resolve(plan.quarantine_root, key),
    `Upstream quarantine preservation differs (${label}): ${key}`);
  }
}

function reconcileMirrorTargets(plan, original, { combined, envelope = null, changes = upstreamChangeMap(original) }) {
  const obsolete = upstreamObsoleteMap(original);
  const archive = new Map((original.archive?.objects ?? []).map(record => [record.key, record]));
  const archived = new Map([...archive].filter(([key]) => obsolete.has(key)));
  requireThat(Array.isArray(plan.archive?.objects) &&
    equal([...archived.values()].sort(keyOrder), [...plan.archive.objects].sort(keyOrder)),
  "Retirement plan archive evidence differs from the immutable upstream preservation set");
  requireThat(Array.isArray(plan.retained_file_keys) &&
    plan.retained_file_keys.every(key => changes.has(key)),
  "Retirement plan retains files outside the immutable upstream successor set");
  const checkTarget = (target, label, kind = target.kind) => {
    requireThat(safeCombinedKey(target.key) && obsolete.has(target.key) && !changes.has(target.key),
      `Retirement target escapes the immutable upstream deletion scope (${label}): ${target?.key}`);
    const upstream = obsolete.get(target.key);
    if (kind !== undefined && upstream.kind !== undefined) {
      requireThat(kind === upstream.kind, `Retirement target kind differs from upstream (${label}): ${target.key}`);
    }
    const expectedSize = upstreamExpectedSize(upstream);
    requireThat(expectedSize === null || target.byte_size === expectedSize,
      `Retirement target byte size differs from upstream (${label}): ${target.key}`);
    assertUpstreamPreservation(plan, original, archive.get(target.key), target, label);
  };
  if (combined) {
    const direct = combinedPlanTargets({ direct_delete_actions: [], deferred: { schedule: [], already_absent: [] }, ...envelope });
    for (const row of direct) checkTarget(row, "combined target");
    for (const entry of plan.deletes ?? []) checkTarget(entry, "mirror delete");
    for (const entry of plan.deferred ?? []) checkTarget({ ...entry, byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash,
      preservation: entry.preservation }, "mirror deferred", entry.kind ?? "parquet");
    for (const entry of plan.absent_obsolete ?? []) checkTarget(entry, "absent obsolete");
  } else {
    for (const entry of plan.deletes ?? []) checkTarget(entry, "mirror delete");
    for (const entry of plan.deferred ?? []) checkTarget(entry, "mirror deferred", entry.kind ?? "parquet");
    for (const entry of plan.absent_obsolete ?? []) checkTarget(entry, "absent obsolete");
  }
}

// The original retirement still bounds every deletion. Only the retained side of the
// plan follows the successor receipt and, for later days, the current hierarchy.
function reconcileSuccessorPlan(plan, original, receipt, { combined, envelope }) {
  requireThat(combined && equal(plan.source, receipt.source), "Successor mirror plan differs from its verified R2 authority");
  assertSuccessorLinks(receipt, { input: plan.input, chain: plan.chain, original, verificationAuthority: plan.verification?.authority });
  const planned = new Map((plan.successor_manifests ?? []).map(entry => [entry.key, entry]));
  const obsolete = upstreamObsoleteMap(original);
  const verified = receipt.retained_manifests.filter(entry => entry.key !== rootKey);
  requireThat(planned.size === plan.successor_manifests?.length && verified.every(entry => {
    const row = planned.get(entry.key);
    return row && row.sha256 === entry.sha256 && row.byte_size === entry.byte_size;
  }), "Successor mirror plan omits or alters a verified retained manifest");
  const verifiedKeys = new Set(verified.map(entry => entry.key));
  for (const key of planned.keys()) requireThat(!obsolete.has(key) && (verifiedKeys.has(key) || pendingManifestPattern.test(key)),
    `Successor mirror plan names an unexplained retained manifest: ${key}`);
  requireThat(Array.isArray(plan.checkpoint_admission?.pending_days) && Array.isArray(plan.checkpoint_admission.advanced_shards),
    "Successor mirror plan lacks its checkpoint admission evidence");
  assertUpstreamVerification(plan, plan.verification, receipt);
  reconcileMirrorTargets(plan, original, { combined, envelope, changes: planned });
  return original;
}

function reconcileMirrorPlanWithUpstream(plan, original, { combined = false, envelope = null, receipt = null } = {}) {
  requireThat(plan?.kind === "retirement_mirror" && plan.input && Array.isArray(plan.chain) &&
    plan.chain.length > 0 && plan.chain.length <= 32,
  "Mirror plan lacks its immutable upstream retirement authority");
  requireThat(equal(plan.target, original.target) && equal(plan.selection, original.selection) &&
    plan.archive?.root === original.archive?.root &&
    plan.source?.root_content_hash === (receipt ? receipt.source : original.expected)?.root_content_hash &&
    equal(plan.units, retiredUnits(original)),
  "Mirror plan selection, target, archive or retired units differ from the immutable upstream plan");
  const priorCheckpointState = typeof plan.prior_checkpoint === "string"
    ? validateHierarchicalStateRoot(JSON.parse(plan.prior_checkpoint), generation.backup_state_prefix, generation) : null;
  requireThat(priorCheckpointState &&
    sha256Hex(plan.prior_checkpoint) === plan.predecessor?.checkpoint_sha256 &&
    protectedCheckpoint(priorCheckpointState) === plan.protected_checkpoint_sha256,
  "Mirror plan predecessor checkpoint or protected domain digest differs from its authority");
  if (receipt) return reconcileSuccessorPlan(plan, original, receipt, { combined, envelope });
  const changes = upstreamChangeMap(original);
  const expectedSuccessors = new Map([...changes].filter(([key]) => !(combined &&
    [rootKey, latestKey].includes(key))).map(([key, entry]) => [key, {
    key, sha256: entry.sha256, byte_size: entry.byte_size, predecessor_sha256: entry.before?.sha256,
  }]));
  requireThat(Array.isArray(plan.successor_manifests) &&
    plan.successor_manifests.length === expectedSuccessors.size &&
    new Set(plan.successor_manifests.map(entry => entry.key)).size === expectedSuccessors.size &&
    plan.successor_manifests.every(entry => {
      const expected = expectedSuccessors.get(entry.key);
      return expected && entry.sha256 === expected.sha256 && entry.byte_size === expected.byte_size &&
        entry.predecessor_sha256 === expected.predecessor_sha256;
    }),
  "Retirement successor manifests differ from the immutable upstream intended publications");
  const allPuts = new Map((original.intended_puts ?? []).map(entry => [entry.key, entry]));
  const rootChange = allPuts.get(rootKey);
  const latestChange = allPuts.get(latestKey);
  const expectedRoot = { sha256: rootChange?.sha256 ?? original.predecessor?.canonical_root?.sha256,
    byte_size: rootChange?.byte_size ?? original.predecessor?.canonical_root?.byte_size };
  const expectedLatest = { sha256: latestChange?.sha256 ?? original.predecessor?.latest_global?.sha256,
    byte_size: latestChange?.byte_size ?? original.predecessor?.latest_global?.byte_size };
  requireThat(plan.source?.canonical_root?.key === rootKey &&
    plan.source.canonical_root.sha256 === expectedRoot.sha256 &&
    plan.source.canonical_root.byte_size === expectedRoot.byte_size &&
    plan.source?.latest_global?.key === latestKey &&
    plan.source.latest_global.sha256 === expectedLatest.sha256 &&
    plan.source.latest_global.byte_size === expectedLatest.byte_size,
  "Retirement mirror source authority differs from the immutable upstream final publications");
  requireThat([original.predecessor?.canonical_root?.sha256, expectedRoot.sha256]
    .includes(plan.predecessor?.root_sha256) &&
    [original.predecessor?.latest_global?.sha256, expectedLatest.sha256]
      .includes(plan.predecessor?.latest_sha256),
  "Retirement mirror predecessor checkpoint differs from the immutable upstream predecessor");
  assertUpstreamVerification(plan, plan.verification);
  reconcileMirrorTargets(plan, original, { combined, envelope });
  return original;
}

export async function authenticateMirrorUpstreamAuthority(plan, { combined = false, envelope = null } = {}) {
  requireThat(plan?.input && typeof plan.input.journal_path === "string" && path.isAbsolute(plan.input.journal_path) &&
    sha.test(plan.input.approved_sha256 ?? "") && Array.isArray(plan.chain) &&
    plan.chain.length > 0 && plan.chain.length <= 32,
  "Mirror journal lacks its upstream retirement authority");
  requireThat(plan.chain[0].path === plan.input.journal_path &&
    plan.chain[0].plan_sha256 === plan.input.approved_sha256,
  "Mirror journal lacks its upstream retirement authority");
  const paths = [];
  for (const link of plan.chain) {
    requireThat(path.isAbsolute(link?.path ?? "") && sha.test(link?.sha256 ?? "") && sha.test(link?.plan_sha256 ?? ""),
      "Mirror journal chain link is malformed");
    requireThat(link.path === await canonicalEvidenceFile(link.path), "Noncanonical upstream journal reference");
    paths.push(link.path);
  }
  await assertDistinctEvidenceFiles(...paths);
  let current = await readRecoveryJournal(plan.chain[0].path, plan.chain[0].plan_sha256, { allowCompleted: true });
  requireThat(current.journalSha256 === plan.chain[0].sha256 && (current.completed || current.verifiedCleanup),
    "Upstream retirement journal is incomplete or changed");
  let index = 0;
  while (current.plan.recovery) {
    requireThat(index + 1 < plan.chain.length, "Mirror journal chain omits an upstream recovery journal");
    const recovery = current.plan.recovery;
    const next = plan.chain[index + 1];
    const canonical = await canonicalEvidenceFile(recovery.journal_path);
    requireThat(canonical === recovery.journal_path && next.path === canonical &&
      next.plan_sha256 === recovery.source_sha256 && sha.test(recovery.journal_sha256 ?? ""),
    "Mirror journal recovery chain does not match the immutable upstream links");
    const previous = await readRecoveryJournal(canonical, recovery.source_sha256);
    requireThat(previous.journalSha256 === recovery.journal_sha256 && previous.journalSha256 === next.sha256,
      "Upstream retirement recovery journal changed");
    current = previous;
    index += 1;
  }
  requireThat(index === plan.chain.length - 1, "Mirror journal chain contains unexplained upstream links");
  const original = current.plan;
  const receipt = plan.successor ? await readSuccessorVerification(plan.successor) : null;
  reconcileMirrorPlanWithUpstream(plan, original, { combined, envelope, receipt });
  return { original, chain: plan.chain };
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

// Ordinary backup writes children before parents, so after an interruption a child may
// be ahead of its parent. A destination parent is explained when it is current, when
// the checkpoint records exactly that version, or when the checkpoint marks it
// incomplete and it names only children that the checkpoint knows.
function explainDestinationParent(label, actual, processed, sourceHash, childIds, knownIds) {
  if (!actual) { requireThat(processed === null, `Checkpoint records a missing destination manifest: ${label}`); return; }
  if (actual.content_hash === sourceHash) return;
  requireThat(processed === null ? childIds.every(id => knownIds.has(id)) : processed === actual.content_hash,
    `Unexplained destination manifest or checkpoint progress: ${label}`);
}

// Classify every difference between the observed Dropbox checkpoint and current R2
// before a successor plan relies on it. A day must match current R2, or match its own
// checkpoint record and destination manifest and so be ordinary pending copy work, or
// belong to the approved retirement. Anything else blocks. Reads only.
async function admitSuccessorCheckpoint({ origin, mirror, source, original, units, obsolete }) {
  const encode = (object, stage) => ({ key: object.key, stage, sha256: sha256Hex(object.body), byte_size: object.body.length });
  const aggregate = (text, level, key) => {
    const value = validateR2HistoryV2ObservationsAggregateManifest(JSON.parse(text), { basePrefix: prefix });
    requireThat(value.kind === `uk_aq_observations_${level}_manifest`, `Unexpected ${level} manifest: ${key}`);
    return value;
  };
  const sourceAggregate = async (key, level, contentHash) => {
    const object = await origin.get(key);
    const value = aggregate(object.body, level, key);
    requireThat(value.content_hash === contentHash, `Current R2 ${level} manifest disagrees with its parent: ${key}`);
    return { entry: encode(object, level), value };
  };
  const observed = new Map();
  const destination = async key => {
    await origin.assertOwned();
    const pin = await mirror.api.head(key, false);
    const text = pin ? (await mirror.api.read(key, pin)).toString("utf8") : null;
    observed.set(key, text === null ? null : sha256Hex(text));
    return text;
  };
  const dayKey = day => `${prefix}/day_utc=${day}/manifest.json`;
  const dayManifest = (text, day) => {
    const value = JSON.parse(text);
    validateCanonicalHistoryV2Manifest(value, { manifest_kind: "day", manifest_key: dayKey(day), domain: "observations", day_utc: day });
    return value;
  };

  const checkpointText = await mirror.read(mirrorCheckpointKey);
  const checkpoint = validateHierarchicalStateRoot(JSON.parse(checkpointText), generation.backup_state_prefix, generation);
  assertSelectedBackupState(generation, checkpoint);
  // Progress outside the observation tree is not interpreted here: those shards must
  // agree with the checkpoint root, otherwise the plan stops.
  await verifyProtectedCheckpointShards(checkpoint, key => mirror.read(key));
  const [rootText, latestText] = [await destination(rootKey), await destination(latestKey)];
  requireThat(rootText !== null && latestText !== null, "Dropbox observations root or latest registry is missing");
  const latestState = checkpoint.global_units.observations_timeseries_latest;
  requireThat(latestState?.verified === true && latestState.source_relative_path === latestKey &&
    ((latestState.processed_source_sha256 === observed.get(latestKey) && latestState.byte_size === Buffer.byteLength(latestText)) ||
      observed.get(latestKey) === source.latest_global.sha256),
  "Unexplained destination latest registry or checkpoint progress");
  const predecessor = { checkpoint_sha256: sha256Hex(checkpointText), root_sha256: observed.get(rootKey),
    root_content_hash: aggregate(rootText, "root", rootKey).content_hash, latest_sha256: observed.get(latestKey) };

  const root = await sourceAggregate(rootKey, "root", source.root_content_hash);
  requireThat(root.entry.sha256 === source.canonical_root.sha256, "R2 root changed during checkpoint admission");
  const manifests = new Map([[rootKey, root.entry]]);
  const affected = new Set([...original.intended_puts, ...original.intended_deletes, ...original.missing]
    .filter(entry => entry.key.startsWith(`${prefix}/`)).map(entry => scopeDay(entry.key)).filter(Boolean));
  const affectedPeriods = new Set([...affected].map(day => day.slice(0, 7)));
  const retiredDays = new Set(units.days);
  const destinationDays = new Map(), shards = {}, pendingDays = [], advancedShards = [];

  const admitMonth = async (year, month, sourceRef, summary) => {
    const period = `${year}-${month}`;
    requireThat(sourceRef || units.months.includes(period), `Unexplained checkpoint month: ${period}`);
    const key = observationMonthStateShardKey(generation.backup_state_prefix, year, month);
    requireThat(!summary || summary.state_shard_key === key, `Unexpected checkpoint month shard: ${period}`);
    const text = await destination(key);
    const pointer = summary?.state_shard_hash ?? null;
    requireThat(!summary || text !== null, `Checkpoint month shard is missing: ${period}`);
    const advanced = observed.get(key) !== pointer;
    const settled = Boolean(sourceRef) && summary?.processed_source_month_hash === sourceRef.content_hash;
    requireThat(!(advanced && settled), `Checkpoint month shard changed without pending backup work: ${period}`);
    if (settled && !affectedPeriods.has(period)) return false;
    const state = validateObservationMonthState(text === null ? null : JSON.parse(text), year, month);
    requireThat(advanced || !summary || state.processed_source_month_hash === summary.processed_source_month_hash,
      `Checkpoint month state and root pointer disagree: ${period}`);
    if (text !== null) shards[period] = { key, sha256: observed.get(key), state, ...(advanced ? { pointer_sha256: pointer } : {}) };
    if (advanced) advancedShards.push(period);
    const known = new Map(state.days.map(day => [day.day_utc, day]));
    let current = new Map(), listed = new Map();
    if (sourceRef) {
      const sourceMonth = await sourceAggregate(sourceRef.manifest_key, "month", sourceRef.content_hash);
      manifests.set(sourceMonth.entry.key, sourceMonth.entry);
      current = new Map(sourceMonth.value.children.map(ref => [ref.day_utc, ref]));
      const monthText = await destination(sourceRef.manifest_key);
      const actual = monthText === null ? null : aggregate(monthText, "month", sourceRef.manifest_key);
      explainDestinationParent(period, actual, state.processed_source_month_hash, sourceRef.content_hash,
        actual?.children.map(ref => ref.day_utc) ?? [], known);
      listed = new Map((actual?.children ?? []).map(ref => [ref.day_utc, ref.manifest_hash]));
    }
    for (const day of new Set([...known.keys(), ...current.keys()])) {
      const recorded = known.get(day)?.manifest_hash ?? null, ref = current.get(day);
      const dayText = await destination(dayKey(day));
      const actual = dayText === null ? null : dayManifest(dayText, day);
      if (!ref) {
        requireThat(retiredDays.has(day) && obsolete.has(dayKey(day)) && (!actual || actual.manifest_hash === recorded),
          `Unexplained checkpoint day: ${day}`);
        continue;
      }
      requireThat(!retiredDays.has(day), `Retired day reappeared in current R2: ${day}`);
      requireThat(actual ? [recorded, ref.manifest_hash].includes(actual.manifest_hash) : recorded === null,
        `Retained destination day is missing or matches neither its checkpoint nor current R2: ${day}`);
      // No root pointer covers an advanced shard, so each day it records needs its own evidence:
      // current R2, the destination day, or the destination month from before the interruption.
      requireThat(!advanced || recorded === null || [ref.manifest_hash, actual.manifest_hash, listed.get(day)].includes(recorded),
        `Interrupted checkpoint records an unexplained day identity: ${day}`);
      if (actual) destinationDays.set(day, actual);
      if (recorded !== ref.manifest_hash) {
        const object = await origin.get(dayKey(day));
        requireThat(dayManifest(object.body, day).manifest_hash === ref.manifest_hash, `Current R2 day disagrees with its parent: ${day}`);
        manifests.set(object.key, encode(object, "day"));
        pendingDays.push({ day_utc: day, checkpoint_manifest_hash: recorded, destination_manifest_hash: actual?.manifest_hash ?? null,
          source_manifest_hash: ref.manifest_hash });
      } else if (affected.has(day)) {
        // The checkpoint claims this affected day is complete, so its retained connectors must be there.
        const inventory = await mirror.api.inventoryFolder(`${prefix}/day_utc=${day}`);
        const present = new Set((inventory?.entries ?? []).filter(row => row.type !== "directory").map(row => row.key));
        for (const { manifest_key } of actual.child_manifests) requireThat(present.has(manifest_key),
          `Retained destination content is missing without pending copy work: ${manifest_key}`);
      }
      origin.progress?.advance("scopes_processed");
    }
    return true;
  };

  const sourceYears = new Map(root.value.children.map(ref => [String(ref.year), ref]));
  const checkpointYears = new Map(checkpoint.observations.years.map(entry => [entry.year, entry]));
  for (const year of [...new Set([...sourceYears.keys(), ...checkpointYears.keys()])].sort()) {
    const ref = sourceYears.get(year), recorded = checkpointYears.get(year);
    requireThat(ref || units.years.includes(year), `Unexplained checkpoint year: ${year}`);
    const sourceYear = ref ? await sourceAggregate(ref.manifest_key, "year", ref.content_hash) : null;
    const months = new Map((sourceYear?.value.children ?? []).map(child => [child.month, child]));
    const summaries = new Map((recorded?.months ?? []).map(entry => [entry.month, entry]));
    let touched = Boolean(ref) && recorded?.processed_source_year_hash !== ref.content_hash;
    for (const month of [...new Set([...months.keys(), ...summaries.keys()])].sort()) {
      if (await admitMonth(year, month, months.get(month), summaries.get(month))) touched = true;
    }
    if (!ref) continue;
    const text = await destination(ref.manifest_key);
    const actual = text === null ? null : aggregate(text, "year", ref.manifest_key);
    explainDestinationParent(year, actual, recorded?.processed_source_year_hash ?? null, ref.content_hash,
      actual?.children.map(child => child.month) ?? [], summaries);
    if (touched) manifests.set(ref.manifest_key, sourceYear.entry);
  }
  explainDestinationParent("root", aggregate(rootText, "root", rootKey), checkpoint.observations.processed_source_root_hash,
    source.root_content_hash, aggregate(rootText, "root", rootKey).children.map(child => String(child.year)), checkpointYears);
  return { checkpoint, checkpoint_text: checkpointText, predecessor, shards, manifests, observed, destinationDays,
    record: { pending_days: pendingDays, advanced_shards: advancedShards,
      checkpoint_root_complete: checkpoint.observations.processed_source_root_hash === source.root_content_hash } };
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
  return { filename, stamp: stamps?.get(filename) ?? null, ...actual };
}

async function preservationFor(key, object, record, archiveRoot, quarantineRoot, snapshots, diagnostics) {
  if (record) {
    const stamps = new Map();
    const actual = await verifyArchiveRecord(record, archiveRoot, diagnostics, stamps);
    snapshots.set(key, stamps.get(actual.filename));
    requireThat(actual.byte_size === object.byte_size && actual.dropbox_hash === object.dropbox_hash,
      `Archive contradicts obsolete mirror object: ${key}`);
    return { kind: "archive", path: actual.filename, sha256: actual.sha256,
      ...(actual.stamp ? { file_stamp: actual.stamp } : {}) };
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

export async function planMirror({ origin, mirror, input, verification, quarantineDirectory, settlement,
  preferProviderInventory = false, reuseVerification = false, successor = null }) {
  const { original, graph, chain, verificationProof } = await retirementEvidence(origin, input, verification,
    { reuseVerification, successor });
  const receipt = successor ? await readSuccessorVerification(successor) : null;
  if (receipt) {
    requireThat(reuseVerification && preferProviderInventory && mirror.api, "Successor verification requires the combined route");
    assertSuccessorLinks(receipt, { input, chain, original, verificationAuthority: verification.authority });
    await assertAuthorityCurrent(origin, receipt.source, "R2 authority changed after successor verification");
  }
  origin.progress?.stage("mirror_checkpoint");
  const units = retiredUnits(original);
  const obsolete = upstreamObsoleteMap(original);
  const admitted = receipt ? await admitSuccessorCheckpoint({ origin, mirror, source: receipt.source, original, units, obsolete }) : null;
  const { checkpoint, checkpoint_text, ...predecessor } = admitted ? { checkpoint: admitted.checkpoint,
    checkpoint_text: admitted.checkpoint_text, ...admitted.predecessor } : await readMirrorPins(mirror);
  const source = receipt ? receipt.source : { canonical_root: graph.authority.canonical_root, latest_global: graph.authority.latest_global,
    control: graph.authority.control?.identity ?? null, root_content_hash: original.expected.root_content_hash };
  const alreadyConverged = !receipt && predecessor.root_sha256 === source.canonical_root.sha256 && predecessor.latest_sha256 === source.latest_global.sha256;
  requireThat(receipt || alreadyConverged || (predecessor.root_sha256 === original.predecessor.canonical_root.sha256 &&
    predecessor.latest_sha256 === original.predecessor.latest_global.sha256),
  "Dropbox checkpoint is neither the reviewed R2 predecessor nor the final retirement authority");
  const quarantine_root = quarantineDirectory ? await realpath(quarantineDirectory) : null;
  requireThat(await realpath(original.archive.root) === original.archive.root && (!quarantine_root ||
    (!within(original.archive.root, quarantine_root) && !within(quarantine_root, original.archive.root))),
  "Independent quarantine must be separate from the preservation archive");
  const approvedChanges = upstreamChangeMap(original);
  const changes = admitted ? new Map([...receipt.retained_manifests.map(entry => [entry.key, entry]), ...admitted.manifests])
    : approvedChanges;
  const archived = new Map(original.archive.objects.filter(entry => obsolete.has(entry.key)).map(entry => [entry.key, entry]));
  const affected = [...new Set([...approvedChanges.keys(), ...obsolete.keys()].map(scopeDay).filter(Boolean))].sort();
  const absentAncestorBases = [...units.years.map(year => `${prefix}/_manifests/year=${year}`),
    ...units.months.filter(period => !units.years.includes(period.slice(0, 4)))
      .map(period => `${prefix}/_manifests/year=${period.slice(0, 4)}/month=${period.slice(5)}`)];
  const priorCheckpointShards = admitted ? admitted.shards : {};
  if (!admitted) for (const period of new Set(affected.map(day => day.slice(0, 7)))) {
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
  // Successor mode takes retained keys from current authority, never from the original intended writes.
  const committed = admitted ? new Set(changes.keys()) : graph.committed;
  if (preferProviderInventory) for (const key of committed) {
    for (let parent = path.posix.dirname(key); parent !== "."; parent = path.posix.dirname(parent)) knownDirectories.add(parent);
  }
  const inspect = async object => {
    const { key } = object;
    origin.progress?.advance("keys_processed");
    const entry = obsolete.get(key);
    if (!entry) {
      const change = changes.get(key);
      requireThat(change, `Unexplained destination key: ${key}`);
      const text = await mirror.read(key), actual = sha256Hex(text);
      if (admitted) {
        // Only retained connector manifests reach here; their day manifest authenticates them.
        const ref = admitted.destinationDays.get(scopeDay(key))?.child_manifests.find(child => child.manifest_key === key);
        requireThat(actual === change.sha256 || (ref && JSON.parse(text).manifest_hash === ref.manifest_hash),
          `Retained destination manifest matches neither its day manifest nor current R2: ${key}`);
        admitted.observed.set(key, actual);
        return false;
      }
      requireThat(actual === change.sha256 || actual === change.before?.sha256,
        `Retained destination manifest disagrees with its authority: ${key}`);
      return false;
    }
    observedObsolete.add(key);
    requireThat(!alreadyConverged && !committed.has(key), `Obsolete object conflicts with current authority: ${key}`);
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
    let inventory = null;
    let listing;
    if (mirror.api) {
      inventory = await mirror.api.inventoryFolder(base);
      assertCompleteProviderInventory(base, inventory);
      const files = (inventory?.entries ?? []).filter(row => row.type !== "directory").sort(keyOrder);
      if (preferProviderInventory) {
        listing = files.map(row => ({ key: row.key, byte_size: row.size, dropbox_hash: row.hash,
          provider_identity: row }));
      } else {
        listing = [...mirrorListingIdentities(await mirror.list(base), base).values()].sort(keyOrder);
        requireThat(files.length === listing.length && files.every((row, index) => row.key === listing[index].key &&
          row.size === listing[index].byte_size && row.hash === listing[index].dropbox_hash),
        `Provider and mirror listings differ: ${base}`);
      }
      for (const directory of [inventory?.root, ...(inventory?.entries ?? []).filter(row => row.type === "directory")].filter(Boolean)) {
        requireThat(knownDirectories.has(directory.key), `Unexpected Dropbox directory: ${directory.key}`);
      }
      providerInventories[base] = inventory ? { root: inventory.root, entries: inventory.entries.sort(keyOrder) } : null;
    } else listing = [...mirrorListingIdentities(await mirror.list(base), base).values()].sort(keyOrder);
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
    if (admitted?.observed.has(key) && changes.has(key)) continue;
    if (!changes.has(key) && entry.kind !== "connector_manifest") {
      requireThat(["connector", "day", "month", "year"].includes(entry.kind), `Unclassified destination candidate: ${key}`);
    }
    const row = preferProviderInventory && mirror.api ? await mirror.api.head(key, true) : await mirror.stat(key);
    if (row) await inspect(preferProviderInventory && mirror.api ? {
      key, byte_size: row.size, dropbox_hash: row.hash, provider_identity: row,
    } : mirrorListingIdentities([row], path.posix.dirname(key)).get(key));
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
  const archiveEvidence = new Map();
  for (const record of archived.values()) {
    if (!preservationSnapshots.has(record.key)) {
      const stamps = new Map();
      const actual = await verifyArchiveRecord(record, original.archive.root, origin.diagnostics, stamps);
      archiveEvidence.set(record.key, { ...actual, stamp: stamps.get(actual.filename) ?? null });
    }
  }
  const absentObsolete = [];
  if (preferProviderInventory) {
    for (const [key, entry] of obsolete) {
      if (observedObsolete.has(key)) continue;
      const record = archived.get(key);
      if (record) {
        const actual = archiveEvidence.get(key);
        requireThat(actual, `Absent obsolete archive object lacks verified identity: ${key}`);
        const expectedSize = entry.byte_size ?? entry.before?.byte_size ?? entry.expected_reference?.byte_size;
        requireThat(expectedSize === undefined || actual.byte_size === expectedSize,
          `Absent obsolete object disagrees with its approved archive identity: ${key}`);
        absentObsolete.push({ key, kind: entry.kind, byte_size: actual.byte_size,
          dropbox_hash: actual.dropbox_hash,
          preservation: { kind: "archive", path: actual.filename, sha256: actual.sha256,
            ...(actual.stamp ? { file_stamp: actual.stamp } : {}) } });
        continue;
      }
      const quarantined = settledQuarantine.find(row => row.key === key);
      if (!quarantined) continue;
      const { key: _key, path: _path, ...identity } = quarantined;
      absentObsolete.push({ key, kind: entry.kind, byte_size: identity.byte_size,
        dropbox_hash: identity.dropbox_hash,
        preservation: { kind: "quarantine", path: quarantined.path, sha256: identity.sha256 } });
    }
  }
  const order = ["year", "month", "day", "connector", "connector_manifest", "canonical_manifest", "parquet"];
  deletes.sort((left, right) => order.indexOf(left.kind) - order.indexOf(right.kind) || keyOrder(left, right));
  await assertMirrorCheckpoint(mirror, predecessor.checkpoint_sha256, "Dropbox checkpoint changed during planning");
  await assertAuthorityCurrent(origin, source, "R2 retirement authority changed during mirror planning");
  const report = { schema_version: 2, kind: "retirement_mirror", observation_generation: generation.version, input, source, chain, verification: verificationProof,
    ...(receipt ? { successor, checkpoint_admission: admitted.record } : {}),
    destination: mirror.target, ...(mirror.api ? { destination_root_id: destinationRootId, predecessor_provider_pins: providerPins, provider_inventories: providerInventories } : {}), predecessor, prior_checkpoint: checkpoint_text, target: origin.target,
    archive: { root: original.archive.root, objects: [...archived.values()].sort(keyOrder) },
    quarantine_root, settlement: settlement ?? null, units, prior_checkpoint_shards: priorCheckpointShards,
    affected_listings: affectedListings, kept_listings: keptListings, absent_ancestor_bases: absentAncestorBases,
    retained_file_keys: retainedKeys.sort(), unchanged_mirror_sha256: digest([]),
    settled_quarantine: settledQuarantine.sort(keyOrder),
    successor_manifests: [...changes.values()].map(({ key, sha256, byte_size, before }) =>
      ({ key, sha256, byte_size, predecessor_sha256: admitted ? admitted.observed.get(key) ?? null : before.sha256 })),
    ...(preferProviderInventory ? { retained_source_keys: [...committed].filter(key =>
      [...bases].some(base => key.startsWith(`${base}/`))).sort(),
      absent_obsolete: absentObsolete.sort(keyOrder) } : {}),
    protected_checkpoint_sha256: protectedCheckpoint(checkpoint),
    selection: original.selection, deletes, deferred: deferred.sort(keyOrder) };
  return { report, approvedSha256: digest(report), preservationSnapshots };
}

export function authenticateMirrorPlan(envelope, approvedSha256) {
  requireThat(sha.test(approvedSha256 ?? "") && envelope?.report?.kind === "retirement_mirror" && [1, 2].includes(envelope.report.schema_version) &&
    envelope.approvedSha256 === approvedSha256 && digest(envelope.report) === approvedSha256, "Mirror approval digest differs");
  return envelope.report;
}

const safeCombinedKey = key => typeof key === "string" && key.length > 0 && key.length <= 4096 &&
  key.isWellFormed() && !/[\\\x00-\x1f\x7f]/.test(key) &&
  key.split("/").every(part => part && part !== "." && part !== "..");

function combinedPayloadDirectory(journalFilename, approvedSha256) {
  const filename = path.resolve(journalFilename);
  return path.join(path.dirname(filename), `retirement-combined-${approvedSha256}.payloads`);
}

async function fsyncDirectory(directory) {
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function persistCombinedPayload(journalFilename, approvedSha256, text) {
  requireThat(typeof text === "string" && Buffer.byteLength(text, "utf8") <= 256 * 1024 * 1024,
    "Combined publication payload is invalid or exceeds its byte limit");
  const sha256 = createHash("sha256").update(text).digest("hex");
  const byteSize = Buffer.byteLength(text, "utf8");
  const directory = combinedPayloadDirectory(journalFilename, approvedSha256);
  const journalDirectory = path.dirname(directory);
  requireThat(await realpath(journalDirectory) === journalDirectory,
    "Combined publication directory must be canonical");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  requireThat(await realpath(directory) === directory, "Combined publication evidence directory is not canonical");
  const filename = path.join(directory, `${sha256}.json`);
  const existing = await lstat(filename).catch(error => { if (error.code === "ENOENT") return null; throw error; });
  if (existing) {
    requireThat(existing.isFile() && existing.nlink === 1 && existing.size === byteSize &&
      await realpath(filename) === filename, "Existing combined publication evidence differs");
  } else {
    const handle = await open(filename, "wx", 0o600);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    await fsyncDirectory(directory);
    await fsyncDirectory(journalDirectory);
  }
  requireThat(await realpath(filename) === filename &&
    await fileHash(filename, 256 * 1024 * 1024) === sha256, "Combined publication evidence readback differs");
  return { payload_path: filename, sha256, byte_size: byteSize };
}

async function verifyCombinedPayloadEvidence(journalFilename, approvedSha256, evidence, cache = null) {
  requireThat(evidence && typeof evidence === "object" &&
    typeof evidence.payload_path === "string" && path.isAbsolute(evidence.payload_path) &&
    sha.test(evidence.sha256 ?? "") && Number.isSafeInteger(evidence.byte_size) && evidence.byte_size >= 0 &&
    evidence.byte_size <= 256 * 1024 * 1024, "Combined publication payload evidence is incomplete");
  const directory = combinedPayloadDirectory(journalFilename, approvedSha256);
  requireThat(path.dirname(evidence.payload_path) === directory &&
    path.basename(evidence.payload_path) === `${evidence.sha256}.json`,
    "Combined publication payload path does not match its authenticated digest");
  if (cache?.has(evidence.payload_path)) {
    requireThat(equal(cache.get(evidence.payload_path), evidence.sha256),
      "Combined publication payload digest is inconsistent");
    return evidence;
  }
  const before = await lstat(evidence.payload_path);
  requireThat(before.isFile() && before.nlink === 1 && before.size === evidence.byte_size &&
    await realpath(evidence.payload_path) === evidence.payload_path &&
    await fileHash(evidence.payload_path, 256 * 1024 * 1024) === evidence.sha256,
  "Combined publication payload evidence changed or is absent");
  const after = await lstat(evidence.payload_path);
  requireThat(equal(fileStamp(before), fileStamp(after)), "Combined publication payload changed while reading");
  cache?.set(evidence.payload_path, evidence.sha256);
  return evidence;
}

function validateCombinedPreservation(plan, key, preservation, label) {
  requireThat(preservation && typeof preservation === "object", `Missing preservation evidence: ${key}`);
  if (preservation.kind === "archive") {
    requireThat(typeof preservation.path === "string" && path.isAbsolute(preservation.path) &&
      within(plan.mirror.archive.root, preservation.path) && sha.test(preservation.sha256 ?? "") &&
      (!preservation.file_stamp || (Array.isArray(preservation.file_stamp) && preservation.file_stamp.length === 5 &&
        preservation.file_stamp.every(value => typeof value === "number" && Number.isFinite(value)))),
    `Invalid archive preservation record (${label}): ${key}`);
  } else if (preservation.kind === "quarantine") {
    requireThat(typeof plan.mirror.quarantine_root === "string" && path.isAbsolute(plan.mirror.quarantine_root) &&
      preservation.path === path.resolve(plan.mirror.quarantine_root, key) &&
      (!preservation.sha256 || sha.test(preservation.sha256)) &&
      (!preservation.file_stamp || (Array.isArray(preservation.file_stamp) && preservation.file_stamp.length === 5 &&
        preservation.file_stamp.every(value => typeof value === "number" && Number.isFinite(value)))),
    `Invalid quarantine preservation record (${label}): ${key}`);
  } else {
    throw new Error(`Unknown preservation kind (${label}): ${key}`);
  }
}

function validateCombinedFileIdentity(row, key, label) {
  requireThat(row && row.key === key && !row.type && typeof row.id === "string" && row.id.startsWith("id:") &&
    typeof row.rev === "string" && /^[a-f0-9]{9,}$/.test(row.rev) && Number.isSafeInteger(row.size) &&
    row.size >= 0 && sha.test(row.hash ?? ""), `Invalid Dropbox file identity (${label}): ${key}`);
  return row;
}

export async function readCombinedPayload(payloadPath, expectedSha256, expectedBytes) {
  const before = await lstat(payloadPath);
  requireThat(before.isFile() && before.nlink === 1 &&
    Number.isSafeInteger(expectedBytes) && before.size === expectedBytes &&
    await realpath(payloadPath) === payloadPath &&
    await fileHash(payloadPath, 256 * 1024 * 1024) === expectedSha256,
  "Combined publication payload evidence changed or is absent");
  const text = await readFile(payloadPath, "utf8");
  const after = await lstat(payloadPath);
  requireThat(equal(fileStamp(before), fileStamp(after)) &&
    createHash("sha256").update(text).digest("hex") === expectedSha256 &&
    Buffer.byteLength(text, "utf8") === expectedBytes,
  "Combined publication payload changed while reading");
  return text;
}

export function combinedPlanTargets(plan) {
  const direct = (plan.direct_delete_actions ?? []).map(row => ({ key: row.key,
    byte_size: row.byte_size, dropbox_hash: row.dropbox_hash, preservation: row.preservation }));
  const schedule = (plan.deferred?.schedule ?? []).map(row => ({ key: row.key,
    byte_size: row.byte_size, dropbox_hash: row.dropbox_hash, preservation: row.preservation }));
  const alreadyAbsent = (plan.deferred?.already_absent ?? []).map(row => ({ key: row.key,
    byte_size: row.byte_size, dropbox_hash: row.dropbox_hash, preservation: row.preservation }));
  const recovered = (plan.recovery?.recovered_absent ?? []).map(row => ({ key: row.key,
    byte_size: row.byte_size, dropbox_hash: row.dropbox_hash, preservation: row.preservation }));
  return [...direct, ...schedule, ...alreadyAbsent, ...recovered];
}

export function combinedActionSpecs(plan) {
  const batches = rows => {
    const result = [];
    for (let index = 0; index < rows.length; index += batchLimits.dropbox) result.push(rows.slice(index, index + batchLimits.dropbox));
    return result;
  };
  const directRows = plan.direct_delete_actions.map(entry => ({ ...entry.identity,
    byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash, preservation: entry.preservation }));
  const deferred = new Map(plan.deferred.schedule.map(row => [row.key, row]));
  const folders = plan.deferred.folders.map(folder => ({ kind: "folder", folder,
    rows: folder.file_keys.map(key => {
      const row = deferred.get(key);
      requireThat(row, `Combined folder action exceeds schedule: ${key}`);
      deferred.delete(key);
      return row;
    }) }));
  return [...batches(directRows).map(rows => ({ kind: "exact_files", rows })), ...folders,
    ...batches([...deferred.values()]).map(rows => ({ kind: "exact_files", rows }))];
}

// Identity of the code that runs a combined retirement: its entry points, every
// repository module they import and the dependency lock, hashed from the working
// tree so that uncommitted edits change it.
const combinedCodeEntryPoints = ["scripts/operations/uk_aq_converge_retirement_mirror.mjs",
  "scripts/backup_r2/uk_aq_run_locked_history_backup.mjs", "scripts/backup_r2/sync_history_to_dropbox.mjs",
  "scripts/backup_r2/build_backup_inventory.mjs", "scripts/backup_r2/publish_timeseries_binding_backup_packs.mjs"];

export async function combinedCodeIdentity() {
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  const pending = [...combinedCodeEntryPoints, "package.json", "package-lock.json"]
    .map(name => path.join(repository, name));
  const files = new Map();
  while (pending.length) {
    const filename = pending.pop();
    if (files.has(filename)) continue;
    const text = await readFile(filename, "utf8");
    files.set(filename, sha256Hex(text));
    if (!filename.endsWith(".mjs")) continue;
    for (const match of text.matchAll(/^(?:import\s+|(?:import|export)\b[^;]*?\bfrom\s*|\}\s*from\s*)["'](\.{1,2}\/[^"']+)["']/gm)) {
      pending.push(path.resolve(path.dirname(filename), match[1]));
    }
  }
  return digest([...files].map(([filename, sha256]) => [path.relative(repository, filename), sha256]).sort());
}

export function authenticateCombinedPlan(envelope, approvedSha256) {
  requireThat(sha.test(approvedSha256 ?? "") && envelope?.approvedSha256 === approvedSha256 &&
    envelope?.report?.kind === "retirement_mirror_combined" && envelope.report.schema_version === 2 &&
    digest(envelope.report) === approvedSha256 && envelope.report.mirror?.kind === "retirement_mirror" &&
    envelope.report.mirror.schema_version === 2 && Array.isArray(envelope.report.direct_delete_actions) &&
    Array.isArray(envelope.report.deferred?.schedule) && Array.isArray(envelope.report.deferred?.folders) &&
    Array.isArray(envelope.report.deferred?.already_absent) &&
    (envelope.report.ancestor_folders === undefined || Array.isArray(envelope.report.ancestor_folders)),
  "Combined retirement approval digest differs or its scope is incomplete");
  const plan = envelope.report;
  const mirror = plan.mirror;
  requireThat(plan.observation_generation === generation.version && mirror.observation_generation === generation.version &&
    sha.test(plan.code_sha256 ?? "") &&
    path.isAbsolute(plan.upstream_verification?.path ?? "") && sha.test(plan.upstream_verification?.sha256 ?? "") &&
    path.isAbsolute(mirror.archive?.root ?? "") && plan.destination === mirror.destination &&
    equal(plan.target, mirror.target) && plan.destination_root_id === mirror.destination_root_id &&
    typeof plan.destination_root_id === "string" && plan.destination_root_id.startsWith("id:") &&
    plan.source && equal(plan.source, mirror.source) &&
    plan.checkpoint && plan.checkpoint.sha256 === mirror.predecessor?.checkpoint_sha256 &&
    plan.checkpoint.protected_sha256 === mirror.protected_checkpoint_sha256 &&
    path.isAbsolute(mirror.input?.journal_path ?? "") && sha.test(mirror.input?.approved_sha256 ?? "") &&
    Array.isArray(mirror.chain) && mirror.chain.length > 0 && mirror.chain.length <= 32 &&
    mirror.chain[0].path === mirror.input.journal_path && mirror.chain[0].plan_sha256 === mirror.input.approved_sha256 &&
    mirror.chain.every(link => path.isAbsolute(link?.path ?? "") && sha.test(link?.sha256 ?? "") &&
      sha.test(link?.plan_sha256 ?? "")) &&
    Array.isArray(mirror.retained_file_keys) && mirror.retained_file_keys.every(key => safeCombinedKey(key)) &&
    (mirror.retained_source_keys === undefined ||
      (Array.isArray(mirror.retained_source_keys) && mirror.retained_source_keys.every(key => safeCombinedKey(key)))) &&
    Array.isArray(mirror.successor_manifests) &&
    mirror.provider_inventories && typeof mirror.provider_inventories === "object" &&
    mirror.predecessor_provider_pins && typeof mirror.predecessor_provider_pins === "object" &&
    typeof mirror.predecessor?.checkpoint_sha256 === "string" && /^[a-f0-9]{64}$/.test(mirror.predecessor.checkpoint_sha256) &&
    ["individual", "dual", "pack"].includes(plan.backup_profile?.timeseries_binding_backup_mode) &&
    ["full", "reuse_matching"].includes(plan.backup_profile?.observation_parquet_copy_mode) &&
    plan.backup_profile?.max_days_per_run === "0" && plan.backup_profile?.timeseries_binding_packs_only === false,
  "Combined retirement authority/profile pins are incomplete");
  requireThat(mirror.successor === undefined || (path.isAbsolute(mirror.successor?.path ?? "") && sha.test(mirror.successor?.sha256 ?? "")),
    "Combined retirement successor verification reference is incomplete");
  requireThat(mirror.destination === plan.destination && equal(mirror.target, plan.target) &&
    plan.target?.endpoint && plan.target?.bucket && typeof plan.target?.region === "string" &&
    typeof plan.destination === "string" && plan.destination.startsWith("uk_aq_dropbox:") &&
    typeof mirror.quarantine_root === "string" && path.isAbsolute(mirror.quarantine_root) &&
    !within(mirror.archive.root, mirror.quarantine_root) && !within(mirror.quarantine_root, mirror.archive.root) &&
    mirror.quarantine_root !== mirror.archive.root &&
    mirror.verification?.ok === true && mirror.verification?.approved_sha256 === mirror.input.approved_sha256 &&
    equal(mirror.verification?.target, mirror.target) &&
    mirror.predecessor_provider_pins.canonical_root?.key === generation.observations_root_key &&
    mirror.predecessor_provider_pins.latest_global?.key === generation.observations_timeseries_latest_key &&
    mirror.predecessor_provider_pins.checkpoint?.key === mirrorCheckpointKey &&
    ["canonical_root", "latest_global", "checkpoint"].every(field => mirror.predecessor_provider_pins[field] &&
      typeof mirror.predecessor_provider_pins[field].id === "string" &&
      mirror.predecessor_provider_pins[field].id.startsWith("id:")),
  "Combined retirement destination, quarantine or upstream authority pins are invalid");
  const ancestorKeys = new Set(), ancestorIds = new Set();
  if (plan.ancestor_folders !== undefined) {
    let previous = null;
    for (const row of plan.ancestor_folders) {
      requireThat(row && safeCombinedKey(row.key) && row.key === row.key.toLowerCase() &&
        row.type === "directory" && typeof row.id === "string" && row.id.startsWith("id:") && row.size === 0 &&
        !ancestorKeys.has(row.key) && !ancestorIds.has(row.id) &&
        (previous === null || keyOrder({ key: previous }, row) < 0),
      `Invalid combined ancestor folder identity: ${row?.key}`);
      ancestorKeys.add(row.key); ancestorIds.add(row.id); previous = row.key;
    }
  }
  const direct = new Set(), directIds = new Set(), directKeys = new Set();
  for (const row of plan.direct_delete_actions) {
    requireThat(safeCombinedKey(row.key) && row.key === row.key.toLowerCase() && row.key === row.identity?.key &&
      validateCombinedFileIdentity(row.identity, row.key, "direct delete") &&
      row.identity.size === row.byte_size && row.identity.hash === row.dropbox_hash &&
      !direct.has(row.key) && !directIds.has(row.identity.id), `Invalid exact combined delete identity: ${row.key}`);
    validateCombinedPreservation(plan, row.key, row.preservation, "direct delete");
    direct.add(row.key); directIds.add(row.identity.id); directKeys.add(row.key);
  }
  const deferred = new Set(), deferredIds = new Set();
  for (const row of plan.deferred.schedule) {
    requireThat(safeCombinedKey(row.key) && row.key === row.key.toLowerCase() &&
      validateCombinedFileIdentity(row, row.key, "deferred schedule") &&
      row.byte_size === row.size && row.hash === row.dropbox_hash &&
      !deferred.has(row.key) && !direct.has(row.key) && !directIds.has(row.id) && !deferredIds.has(row.id),
    `Invalid or duplicate combined deferred identity: ${row.key}`);
    validateCombinedPreservation(plan, row.key, row.preservation, "deferred schedule");
    deferred.add(row.key); deferredIds.add(row.id);
  }
  const preAbsent = new Set();
  for (const row of plan.deferred.already_absent) {
    requireThat(safeCombinedKey(row.key) && row.key === row.key.toLowerCase() && Number.isSafeInteger(row.byte_size) &&
      row.byte_size >= 0 && sha.test(row.dropbox_hash ?? "") &&
      !deferred.has(row.key) && !direct.has(row.key) && !preAbsent.has(row.key),
    `Invalid or duplicate combined already-absent identity: ${row.key}`);
    validateCombinedPreservation(plan, row.key, row.preservation, "already absent");
    deferred.add(row.key); preAbsent.add(row.key);
  }
  requireThat(Array.isArray(plan.retained_siblings) && plan.retained_siblings.every(row => row?.type === "directory" &&
    safeCombinedKey(row.key) && typeof row.id === "string" && row.id.startsWith("id:") && row.size === 0),
  "Combined plan lacks its retained sibling folder identities");
  const scheduled = new Set(plan.deferred.schedule.map(row => row.key));
  const folderRoots = new Set(), folderDirectoryKeys = new Set(), folderDirectoryIds = new Set(), folderFiles = new Set();
  for (const folder of plan.deferred.folders) {
    requireThat(folder.root && safeCombinedKey(folder.root.key) && folder.root.key === folder.root.key.toLowerCase() &&
      folder.root.type === "directory" && folder.root.id?.startsWith("id:") &&
      Array.isArray(folder.directories) && Array.isArray(folder.file_keys) && !folderRoots.has(folder.root.key),
    `Invalid combined exclusive-folder action: ${folder.root?.key}`);
    for (const parent of folderRoots) requireThat(!folder.root.key.startsWith(`${parent}/`) && !parent.startsWith(`${folder.root.key}/`),
      `Overlapping combined folder actions: ${folder.root.key}`);
    for (const retained of [...(mirror.retained_file_keys ?? []), ...(mirror.successor_manifests ?? []).map(row => row.key),
      ...(mirror.retained_source_keys ?? []), ...plan.retained_siblings.map(row => row.key)]) requireThat(
      retained !== folder.root.key && !retained.startsWith(`${folder.root.key}/`),
      `Folder action overlaps retained content: ${folder.root.key}`);
    folderRoots.add(folder.root.key);
    const directoryKeys = new Set();
    for (const directory of folder.directories) {
      requireThat(directory && safeCombinedKey(directory.key) && directory.key.startsWith(`${folder.root.key}/`) &&
        directory.type === "directory" && directory.id?.startsWith("id:") &&
        !folderDirectoryKeys.has(directory.key) && !folderDirectoryIds.has(directory.id) && !directoryKeys.has(directory.key),
      `Invalid combined folder descendant: ${directory.key}`);
      directoryKeys.add(directory.key); folderDirectoryKeys.add(directory.key); folderDirectoryIds.add(directory.id);
    }
    requireThat(folder.directories.every((directory, index) => index === 0 || keyOrder(folder.directories[index - 1], directory) < 0),
      `Combined folder directories are not uniquely ordered: ${folder.root.key}`);
    for (const key of folder.file_keys) requireThat(scheduled.has(key) && safeCombinedKey(key) &&
      key.startsWith(`${folder.root.key}/`) && !folderFiles.has(key), `Combined folder action exceeds the approved schedule: ${key}`);
    requireThat(folder.file_keys.every((key, index) => index === 0 || keyOrder({ key: folder.file_keys[index - 1] }, { key }) < 0),
      `Combined folder file keys are not uniquely ordered: ${folder.root.key}`);
    for (const key of folder.file_keys) folderFiles.add(key);
  }
  requireThat(folderFiles.size <= scheduled.size, "Combined folder actions exceed the reviewed deferred schedule");
  for (const folder of plan.deferred.folders) {
    for (const directory of folder.directories) {
      requireThat([...folderFiles].some(key => key.startsWith(`${directory.key}/`)) ||
        [...direct, ...deferred, ...preAbsent].some(key => key.startsWith(`${directory.key}/`)),
      `Combined folder contains an unexplained empty directory: ${directory.key}`);
    }
  }
  const allowedKeys = new Set([...direct, ...deferred, ...preAbsent]);
  const successorKeys = new Set(), successorByKey = new Map();
  for (const successor of mirror.successor_manifests) {
    requireThat(successor && safeCombinedKey(successor.key) && successor.key.toLowerCase() === successor.key &&
      successor.key !== generation.observations_root_key && successor.key !== generation.observations_timeseries_latest_key &&
      sha.test(successor.sha256 ?? "") && Number.isSafeInteger(successor.byte_size) && successor.byte_size >= 0 &&
      (sha.test(successor.predecessor_sha256 ?? "") || (mirror.successor && successor.predecessor_sha256 === null)) && !allowedKeys.has(successor.key) && !successorKeys.has(successor.key),
    `Invalid combined retained successor manifest: ${successor?.key}`);
    successorKeys.add(successor.key); successorByKey.set(successor.key, successor);
  }
  const wire = row => row ? { key: row.key, size: row.size, id: row.id, rev: row.rev, hash: row.hash } : null;
  const directByKey = new Map(plan.direct_delete_actions.map(row => [row.key, wire(row.identity)]));
  const scheduleByKey = new Map(plan.deferred.schedule.map(row => [row.key, wire(row)]));
  const retainedFiles = new Set([...(mirror.retained_file_keys ?? []), ...(mirror.retained_source_keys ?? [])]);
  const inventoryIds = new Set();
  const allApprovedPaths = [...allowedKeys, ...retainedFiles, ...successorKeys];
  for (const base of Object.keys(mirror.provider_inventories).sort()) {
    requireThat(safeCombinedKey(base), `Invalid combined provider inventory base: ${base}`);
    const inventory = mirror.provider_inventories[base];
    if (inventory === null) continue;
    requireThat(inventory?.root?.key === base && inventory.root.type === "directory" &&
      inventory.root.id?.startsWith("id:") && Array.isArray(inventory.entries),
    `Invalid combined provider inventory: ${base}`);
    const all = [inventory.root, ...inventory.entries];
    const keys = new Set(), ids = new Set();
    const directories = new Set(all.filter(row => row.type === "directory").map(row => row.key));
    for (const row of all) {
      requireThat(row && safeCombinedKey(row.key) && row.key === row.key.toLowerCase() &&
        typeof row.id === "string" && row.id.startsWith("id:") && !keys.has(row.key) && !ids.has(row.id) &&
        !inventoryIds.has(row.id), `Duplicate or invalid combined provider inventory identity: ${row?.key}`);
      if (row.type === "directory") {
        requireThat((row.key === base || row.key.startsWith(`${base}/`)) && row.size === 0,
          "Invalid directory inventory row");
      } else {
        validateCombinedFileIdentity(row, row.key, "provider inventory");
        requireThat(row.key.startsWith(`${base}/`) && directories.has(path.posix.dirname(row.key)),
          `Provider inventory is missing a parent directory: ${row.key}`);
        const expected = directByKey.get(row.key) ?? scheduleByKey.get(row.key);
        const successor = successorByKey.get(row.key);
        requireThat(equal(row, expected) || (successor && row.size === successor.byte_size) ||
          retainedFiles.has(row.key), `Unexpected file in combined provider inventory: ${row.key}`);
      }
      keys.add(row.key); ids.add(row.id); inventoryIds.add(row.id);
    }
    for (const directory of all.filter(row => row.type === "directory")) {
      const descendants = [...keys].some(key => key !== directory.key && key.startsWith(`${directory.key}/`));
      requireThat(directory.key === base || descendants ||
        allApprovedPaths.some(key => key.startsWith(`${directory.key}/`)),
      `Unexpected empty directory in combined provider inventory: ${directory.key}`);
    }
  }
  if (plan.recovery) {
    const recovery = plan.recovery;
    const recovered = new Set();
    requireThat(path.isAbsolute(recovery.source_plan_path ?? "") && sha.test(recovery.source_plan_sha256 ?? "") &&
      path.isAbsolute(recovery.source_journal_path ?? "") && sha.test(recovery.source_journal_sha256 ?? "") &&
      (recovery.settled_action === null || (Number.isSafeInteger(recovery.settled_action) && recovery.settled_action >= 0)) &&
      typeof recovery.settlement === "string" && recovery.settlement.trim() && recovery.settlement.length <= 500 &&
      mirror.settlement === recovery.settlement && Array.isArray(recovery.recovered_absent),
    "Combined recovery metadata is incomplete");
    for (const row of recovery.recovered_absent) {
      requireThat(safeCombinedKey(row?.key) && row.key === row.key.toLowerCase() && Number.isSafeInteger(row.byte_size) &&
        sha.test(row.dropbox_hash ?? "") && !recovered.has(row.key) && !allowedKeys.has(row.key) &&
        !folderFiles.has(row.key) && !mirror.retained_file_keys.includes(row.key) &&
        !successorKeys.has(row.key) && !(mirror.retained_source_keys ?? []).includes(row.key),
      `Invalid recovered absent scope entry: ${row?.key}`);
      validateCombinedPreservation(plan, row.key, row.preservation, "recovered absent");
      recovered.add(row.key);
    }
    requireThat(recovery.recovered_absent.every((row, index) => index === 0 || keyOrder(recovery.recovered_absent[index - 1], row) < 0),
      "Recovered absent scope is not uniquely ordered");
  } else {
    requireThat(mirror.settlement === null || mirror.settlement === undefined, "Non-recovery combined plan has a settlement reference");
  }
  return envelope.report;
}

export async function createCombinedJournal(directory, envelope, planPath, approvedSha256, executionApproval, operation) {
  const plan = authenticateCombinedPlan(envelope, approvedSha256);
  await authenticateCombinedUpstreamAuthority(plan);
  requireThat(typeof executionApproval === "string" && executionApproval.trim() && operation?.lock,
    "Combined retirement requires separate execution approval and original-session lock evidence");
  const canonical = await realpath(directory);
  requireThat(canonical === path.resolve(directory) && !within(plan.mirror.archive.root, canonical),
    "Combined journal directory must be canonical and outside the preservation archive");
  const filename = path.join(canonical, `retirement-combined-${approvedSha256}.jsonl`);
  const file = await open(filename, "ax", 0o600);
  const append = async (event, details = {}) => {
    await file.writeFile(JSON.stringify({ at_utc: new Date().toISOString(), event, ...details }) + "\n");
    await file.sync();
  };
  try {
    await append("combined_approved", { journal_schema_version: 2, plan_path: path.resolve(planPath),
      approved_sha256: approvedSha256, execution_approval: executionApproval, original_operation: operation });
    const dir = await open(canonical, "r");
    try { await dir.sync(); } finally { await dir.close(); }
  } catch (error) {
    await file.close();
    throw new Error(`Could not establish durable combined journal at ${filename}`, { cause: error });
  }
  return { filename, close: () => file.close() };
}

export async function appendCombinedJournal(filename, event, details = {}) {
  const canonical = path.resolve(filename);
  const before = await lstat(canonical);
  requireThat(before.isFile() && await realpath(canonical) === canonical,
    "Combined retirement journal must be a canonical regular file");
  const file = await open(canonical, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    const opened = await file.stat();
    requireThat(equal(fileStamp(before), fileStamp(opened)), "Combined retirement journal changed before append");
    await file.writeFile(JSON.stringify({ at_utc: new Date().toISOString(), event, ...details }) + "\n");
    await file.sync();
  } finally { await file.close(); }
}

export function appendCombinedJournalSync(filename, event, details = {}) {
  const canonical = path.resolve(filename);
  const before = lstatSync(canonical);
  requireThat(before.isFile() && realpathSync(canonical) === canonical,
    "Combined retirement journal must be a canonical regular file");
  const fd = openSync(canonical, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    requireThat(equal(fileStamp(before), fileStamp(fstatSync(fd))), "Combined retirement journal changed before append");
    writeSync(fd, JSON.stringify({ at_utc: new Date().toISOString(), event, ...details }) + "\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function combinedActionDigests(plan) {
  return combinedActionSpecs(plan).map(action => ({ kind: action.kind, sha256: digest(action) }));
}

// Month shards that an interrupted ordinary backup wrote before its root. The plan
// binds their exact bytes, which stand in for the older root pointer.
export function admittedCheckpointShards(mirrorPlan) {
  return new Map(Object.values(mirrorPlan.prior_checkpoint_shards ?? {})
    .filter(shard => shard.pointer_sha256 !== undefined).map(shard => [shard.key, shard.sha256]));
}

export function collectCheckpointStatePointers(stateRoot) {
  const pointers = new Map();
  const walk = value => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    if (typeof value.state_shard_key === "string" && typeof value.state_shard_hash === "string") {
      requireThat(sha.test(value.state_shard_hash), `Invalid checkpoint shard pointer hash: ${value.state_shard_key}`);
      requireThat(!pointers.has(value.state_shard_key) || pointers.get(value.state_shard_key) === value.state_shard_hash,
        `Conflicting checkpoint shard pointers: ${value.state_shard_key}`);
      pointers.set(value.state_shard_key, value.state_shard_hash);
    }
    for (const child of Object.values(value)) walk(child);
  };
  walk(stateRoot);
  return pointers;
}

export function combinedCheckpointAuditPeriods(plan) {
  const periods = new Set([...Object.keys(plan.mirror.prior_checkpoint_shards ?? {}),
    ...(plan.mirror.units?.days ?? []).map(day => day.slice(0, 7)), ...(plan.mirror.units?.months ?? [])]);
  for (const base of Object.keys(plan.mirror.affected_listings ?? {})) {
    const match = /day_utc=(\d{4}-\d{2}-\d{2})/.exec(base);
    if (match) periods.add(match[1].slice(0, 7));
  }
  for (const entry of plan.mirror.successor_manifests ?? []) {
    let match = /day_utc=(\d{4}-\d{2}-\d{2})\/manifest\.json$/.exec(entry.key);
    if (match) { periods.add(match[1].slice(0, 7)); continue; }
    match = /year=(\d{4})\/month=(\d{2})\/manifest\.json$/.exec(entry.key);
    if (match) periods.add(`${match[1]}-${match[2]}`);
  }
  return periods;
}

export function combinedAllowedCheckpointChildKeys(plan, plannedRootState) {
  const keys = new Set(collectCheckpointStatePointers(plannedRootState).keys());
  for (const period of plan.mirror.units?.months ?? []) {
    const [year, month] = period.split("-");
    keys.add(observationMonthStateShardKey(generation.backup_state_prefix, year, month));
  }
  for (const period of combinedCheckpointAuditPeriods(plan)) {
    const [year, month] = period.split("-");
    keys.add(observationPruneAuditMonthShardKey(year, month));
  }
  return keys;
}

function exactFields(value, fields, label) {
  requireThat(value && typeof value === "object" && !Array.isArray(value) &&
    equal(Object.keys(value).sort(), [...fields].sort()), `Malformed ${label}`);
  return value;
}

function combinedWireIdentity(row) {
  return { key: row.key, id: row.id, rev: row.rev, size: row.size, hash: row.hash };
}

function validateCombinedOutcome(action, outcome) {
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return false;
  if (action.kind === "folder") {
    if (outcome.status === "observed_absent") return typeof outcome.settlement === "string" && outcome.settlement.trim().length > 0 &&
      equal(Object.keys(outcome).sort(), ["settlement", "status"]);
    return outcome.status === "deleted" && equal(Object.keys(outcome).sort(), ["identity", "status"]) &&
      equal(outcome.identity, action.folder.root);
  }
  if (outcome.status === "observed_absent") return typeof outcome.settlement === "string" && outcome.settlement.trim().length > 0 &&
    equal(Object.keys(outcome).sort(), ["settlement", "status"]);
  if (!["settled", "failed"].includes(outcome.status) || !Array.isArray(outcome.outcomes) ||
      outcome.outcomes.length !== action.rows.length ||
      !equal(Object.keys(outcome).sort(), ["outcomes", "status"])) return false;
  const valid = outcome.outcomes.every((item, index) => {
    const row = action.rows[index];
    if (!item || typeof item !== "object" || item.key !== row.key) return false;
    if (item.status === "deleted") return equal(Object.keys(item).sort(), ["identity", "key", "status"]) &&
      equal(item.identity, combinedWireIdentity(row));
    if (item.status === "observed_absent") return equal(Object.keys(item).sort(), ["key", "status"]);
    return item.status === "failed" && equal(Object.keys(item).sort(), ["code", "key", "status"]) && typeof item.code === "string";
  });
  if (!valid) return false;
  return outcome.status === "settled"
    ? outcome.outcomes.every(item => ["deleted", "observed_absent"].includes(item.status))
    : outcome.outcomes.some(item => item.status === "failed");
}

function successfulCombinedOutcome(outcome) {
  if (outcome?.status === "observed_absent" || outcome?.status === "deleted") return true;
  return outcome?.status === "settled" && outcome.outcomes.every(item => ["deleted", "observed_absent"].includes(item.status));
}

function combinedOperationValid(operation) {
  const lock = operation?.lock;
  return operation?.owner === "r2_history_dropbox_backup" && typeof operation.run_id === "string" && operation.run_id.length > 0 &&
    sha.test(operation.lock_nonce_sha256 ?? "") && /^[a-f0-9]{40}$/.test(operation.writer_git_sha ?? "") &&
    lock && lock.logical_identity === "uk_aq:r2_history:v2:observations_global_operation" &&
    Number.isSafeInteger(lock.class_id) && Number.isSafeInteger(lock.object_id) &&
    Number.isSafeInteger(lock.backend_pid) && lock.backend_pid > 0;
}

function combinedPublicationPayloadValid(record, journalFilename, approvedSha256, payloadCache) {
  return verifyCombinedPayloadEvidence(journalFilename, approvedSha256, {
    payload_path: record.payload_path, sha256: record.sha256, byte_size: record.payload_bytes,
  }, payloadCache);
}

export async function readCombinedJournal(filename, envelope, approvedSha256, expectedPlanPath = null) {
  const plan = authenticateCombinedPlan(envelope, approvedSha256);
  filename = await canonicalEvidenceFile(filename);
  const before = await lstat(filename);
  requireThat(before.isFile() && before.size > 0 && before.size < 768 * 1024 * 1024,
    "Invalid combined retirement journal file");
  const hash = createHash("sha256"), input = createReadStream(filename);
  let header = null, terminal = null, preflightVerified = false, cleanupVerified = false, rootIntent = false, rootVerified = false;
  let activeAction = null, nextAction = 0, lastByte, expectedRootHash = null;
  let checkpointPlan = null, sourceManifestsVerified = false;
  const actions = [], checkpointWrites = [], verifiedSuccessors = new Map();
  const expectedActions = combinedActionDigests(plan);
  const actionSpecs = combinedActionSpecs(plan);
  const payloadCache = new Map();
  const successorsComplete = () => verifiedSuccessors.size === plan.mirror.successor_manifests.length;
  input.on("data", chunk => { hash.update(chunk); lastByte = chunk.at(-1); });
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const record = JSON.parse(line);
    requireThat(record && typeof record.at_utc === "string" && Number.isFinite(Date.parse(record.at_utc)) && !terminal,
      "Invalid or post-terminal combined journal record");
    if (!header) {
      assertJournalFields(record, ["journal_schema_version", "plan_path", "approved_sha256", "execution_approval", "original_operation"]);
      requireThat(record.event === "combined_approved" && [1, 2].includes(record.journal_schema_version) &&
        record.approved_sha256 === approvedSha256 && path.isAbsolute(record.plan_path ?? "") &&
        record.plan_path === path.resolve(record.plan_path) &&
        typeof record.execution_approval === "string" && record.execution_approval.trim() &&
        combinedOperationValid(record.original_operation),
      "Combined journal lacks its reviewed plan, execution approval or original-session lock");
      header = record;
      continue;
    }
    switch (record.event) {
      case "combined_preflight_verified":
        assertJournalFields(record, ["plan_sha256", "destination_root_id", "checkpoint_sha256", "provider_inventory_sha256",
          "canonical_root_identity", "latest_identity", "checkpoint_identity"]);
        requireThat(!preflightVerified && actions.length === 0 && !cleanupVerified && record.plan_sha256 === approvedSha256 &&
          record.destination_root_id === plan.destination_root_id && record.checkpoint_sha256 === plan.mirror.predecessor.checkpoint_sha256 &&
          record.provider_inventory_sha256 === digest(plan.mirror.provider_inventories) &&
          equal(record.canonical_root_identity, plan.mirror.predecessor_provider_pins?.canonical_root) &&
          equal(record.latest_identity, plan.mirror.predecessor_provider_pins?.latest_global) &&
          equal(record.checkpoint_identity, plan.mirror.predecessor_provider_pins?.checkpoint),
        "Combined preflight does not authenticate the reviewed authority and inventory");
        preflightVerified = true;
        break;
      case "successor_manifest_verified": {
        assertJournalFields(record, ["key", "sha256", "identity"]);
        const successor = plan.mirror.successor_manifests.find(row => row.key === record.key);
        const predecessor = Object.values(plan.mirror.provider_inventories ?? {}).flatMap(inventory =>
          [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean)).find(row => row.key === record.key);
        const unchangedPredecessor = predecessor && record.identity.id === predecessor.id &&
          record.identity.rev === predecessor.rev && record.identity.size === predecessor.size &&
          record.identity.hash === predecessor.hash;
        const changedPredecessor = !predecessor || (record.identity.id === predecessor.id &&
          (record.identity.rev !== predecessor.rev || record.identity.hash !== predecessor.hash));
        requireThat(preflightVerified && activeAction === null && actions.length === 0 && !cleanupVerified &&
          !checkpointPlan && successor && successor.sha256 === record.sha256 &&
          validateCombinedFileIdentity(record.identity, record.key, "successor manifest") &&
          record.identity.size === successor.byte_size &&
          (unchangedPredecessor ? successor.sha256 === successor.predecessor_sha256 : changedPredecessor) &&
          !verifiedSuccessors.has(record.key),
        "Invalid retained successor manifest verification");
        verifiedSuccessors.set(record.key, record.identity);
        break;
      }
      case "cleanup_action_intent":
        assertJournalFields(record, ["action", "kind", "identity_sha256"]);
        requireThat(preflightVerified && !cleanupVerified && activeAction === null && record.action === nextAction &&
          successorsComplete() && expectedActions[nextAction]?.kind === record.kind &&
          expectedActions[nextAction]?.sha256 === record.identity_sha256,
        "Invalid combined cleanup action intent or incomplete successor manifest proof");
        activeAction = record.action;
        actions.push({ action: record.action, kind: record.kind, intent_sha256: record.identity_sha256 });
        break;
      case "cleanup_action_outcome":
        assertJournalFields(record, ["action", "outcome"]);
        requireThat(activeAction === record.action && !actions.at(-1)?.outcome &&
          validateCombinedOutcome(actionSpecs[record.action], record.outcome),
        "Combined cleanup outcome has no matching intent or is malformed");
        actions.at(-1).outcome = record.outcome;
        break;
      case "batch_job":
        assertJournalFields(record, ["action", "job"]);
        requireThat(activeAction === record.action && actionSpecs[record.action]?.kind === "exact_files" &&
          !actions.at(-1)?.outcome && !(actions.at(-1)?.jobs?.length) &&
          typeof record.job === "string" && record.job.length > 0 && record.job.length <= 4096,
        "Dropbox batch job has no matching combined action intent");
        actions.at(-1).jobs = [record.job];
        break;
      case "cleanup_action_absence_verified":
        assertJournalFields(record, ["action", "inventory_sha256"]);
        requireThat(activeAction === record.action && successfulCombinedOutcome(actions.at(-1)?.outcome) &&
          sha.test(record.inventory_sha256 ?? ""),
        "Combined cleanup absence lacks an acknowledged or observed-absent action");
        actions.at(-1).absent = true;
        activeAction = null;
        nextAction++;
        break;
      case "cleanup_verified":
        assertJournalFields(record, ["inventory_sha256", "absent_objects"]);
        requireThat(preflightVerified && !cleanupVerified && !checkpointPlan && activeAction === null &&
          actions.length === nextAction && nextAction === expectedActions.length &&
          actions.every(action => action.absent && successfulCombinedOutcome(action.outcome)) &&
          successorsComplete() && sha.test(record.inventory_sha256 ?? "") &&
          record.absent_objects === combinedPlanTargets(plan).length,
        "Combined cleanup proof is incomplete or contradicts its approved target count");
        cleanupVerified = true;
        break;
      case "checkpoint_publication_plan": {
        assertJournalFields(record, ["children", "root", "source_manifests", "protected_checkpoint_sha256"]);
        requireThat(cleanupVerified && !checkpointPlan && !rootIntent && !rootVerified && checkpointWrites.length === 0 &&
          Array.isArray(record.children) && record.children.length <= 4096 &&
          Array.isArray(record.source_manifests) && record.source_manifests.length === 2 &&
          sha.test(record.protected_checkpoint_sha256 ?? ""),
        "Combined checkpoint publication plan is out of order or malformed");
        const childKeys = new Set();
        let previousChildKey = null;
        for (const child of record.children) {
          exactFields(child, ["key", "sha256", "payload_path", "payload_bytes", "previous_sha256"], "combined checkpoint child plan");
          requireThat(safeCombinedKey(child.key) && child.key === child.key.toLowerCase() && child.key !== mirrorCheckpointKey &&
            !childKeys.has(child.key) && (previousChildKey === null || keyOrder({ key: previousChildKey }, child) < 0) &&
            sha.test(child.sha256 ?? "") && (child.previous_sha256 === null || sha.test(child.previous_sha256 ?? "")),
          `Invalid combined checkpoint child plan: ${child.key}`);
          await combinedPublicationPayloadValid(child, filename, approvedSha256, payloadCache);
          childKeys.add(child.key); previousChildKey = child.key;
        }
        exactFields(record.root, ["key", "sha256", "payload_path", "payload_bytes", "previous_sha256"], "combined checkpoint root plan");
        requireThat(record.root.key === mirrorCheckpointKey && sha.test(record.root.sha256 ?? "") &&
          record.root.previous_sha256 === plan.mirror.predecessor.checkpoint_sha256,
        "Invalid combined checkpoint root plan");
        await combinedPublicationPayloadValid(record.root, filename, approvedSha256, payloadCache);
        const sourceByKey = new Map();
        for (const source of record.source_manifests) {
          exactFields(source, ["key", "sha256", "byte_size", "previous_sha256"], "combined source manifest plan");
          requireThat(!sourceByKey.has(source.key) && sha.test(source.sha256 ?? "") && sha.test(source.previous_sha256 ?? "") &&
            Number.isSafeInteger(source.byte_size) && source.byte_size >= 0, "Invalid combined source manifest plan");
          sourceByKey.set(source.key, source);
        }
        const rootSource = sourceByKey.get(generation.observations_root_key);
        const latestSource = sourceByKey.get(generation.observations_timeseries_latest_key);
        requireThat(sourceByKey.size === 2 && rootSource && latestSource &&
          rootSource.sha256 === plan.mirror.source.canonical_root.sha256 &&
          rootSource.byte_size === plan.mirror.source.canonical_root.byte_size &&
          rootSource.previous_sha256 === plan.mirror.predecessor.root_sha256 &&
          latestSource.sha256 === plan.mirror.source.latest_global.sha256 &&
          latestSource.byte_size === plan.mirror.source.latest_global.byte_size &&
          latestSource.previous_sha256 === plan.mirror.predecessor.latest_sha256,
        "Combined source manifest plan does not match the approved source and predecessor authority");
        const plannedRootText = await readCombinedPayload(record.root.payload_path, record.root.sha256,
          record.root.payload_bytes);
        const plannedRootState = validateHierarchicalStateRoot(JSON.parse(plannedRootText),
          generation.backup_state_prefix, generation);
        assertSelectedBackupState(generation, plannedRootState);
        requireThat(protectedCheckpointOfPublished(plannedRootText, generation.backup_state_prefix, generation) ===
          record.protected_checkpoint_sha256,
          "Combined checkpoint root payload contradicts its protected checkpoint domain digest");
        const allowedChildren = combinedAllowedCheckpointChildKeys(plan, plannedRootState);
        for (const child of record.children) {
          requireThat(allowedChildren.has(child.key), `Combined checkpoint child escapes its simulated publication plan: ${child.key}`);
        }
        const plannedPointers = collectCheckpointStatePointers(plannedRootState);
        const priorPointers = collectCheckpointStatePointers(JSON.parse(plan.mirror.prior_checkpoint));
        const childrenByKey = new Map(record.children.map(child => [child.key, child]));
        const admittedShards = admittedCheckpointShards(plan.mirror);
        for (const [key, hash] of plannedPointers) {
          const priorHash = priorPointers.get(key) ?? null;
          const child = childrenByKey.get(key);
          if (child) {
            requireThat(child.sha256 === hash &&
              (admittedShards.has(key) ? child.previous_sha256 === admittedShards.get(key) :
                priorHash !== null ? child.previous_sha256 === priorHash : child.previous_sha256 === null || sha.test(child.previous_sha256 ?? "")),
            `Combined checkpoint child does not match its authenticated root pointer: ${key}`);
          } else requireThat(priorHash === hash,
            `Combined checkpoint plan omits a changed protected child: ${key}`);
        }
        checkpointPlan = { children: record.children, root: record.root, source_manifests: record.source_manifests,
          protected_checkpoint_sha256: record.protected_checkpoint_sha256 };
        break;
      }
      case "checkpoint_source_manifests_verified":
        assertJournalFields(record, ["root_sha256", "latest_sha256"]);
        requireThat(checkpointPlan && !sourceManifestsVerified && checkpointWrites.length === 0 && !rootIntent && !rootVerified &&
          record.root_sha256 === plan.mirror.source.canonical_root.sha256 &&
          record.latest_sha256 === plan.mirror.source.latest_global.sha256,
        "Combined source manifest verification does not match its publication plan");
        sourceManifestsVerified = true;
        break;
      case "checkpoint_write_intent": {
        assertJournalFields(record, ["key", "sha256", "payload_path", "payload_bytes"]);
        const next = checkpointPlan?.children[checkpointWrites.length];
        requireThat(checkpointPlan && sourceManifestsVerified && cleanupVerified && !rootIntent && !rootVerified &&
          next && checkpointWrites.every(row => row.verified) &&
          record.key === next.key && record.sha256 === next.sha256 &&
          record.payload_path === next.payload_path && record.payload_bytes === next.payload_bytes,
        "Checkpoint child write intent is out of order or differs from its durable publication plan");
        checkpointWrites.push({ key: record.key, sha256: record.sha256, payload_path: record.payload_path,
          payload_bytes: record.payload_bytes, previous_sha256: next.previous_sha256, verified: false });
        break;
      }
      case "checkpoint_write_verified":
        assertJournalFields(record, ["key", "sha256"]);
        requireThat(checkpointPlan && sourceManifestsVerified && !rootIntent && !rootVerified &&
          checkpointWrites.at(-1)?.key === record.key && checkpointWrites.at(-1)?.sha256 === record.sha256 &&
          !checkpointWrites.at(-1).verified,
        "Checkpoint child readback has no matching durable intent");
        checkpointWrites.at(-1).verified = true;
        break;
      case "checkpoint_root_intent":
        assertJournalFields(record, ["key", "sha256", "payload_path", "payload_bytes"]);
        requireThat(preflightVerified && cleanupVerified && checkpointPlan && sourceManifestsVerified &&
          !rootIntent && !rootVerified && checkpointWrites.length === checkpointPlan.children.length &&
          checkpointWrites.every((row, index) => row.verified && row.key === checkpointPlan.children[index].key &&
            row.sha256 === checkpointPlan.children[index].sha256) &&
          record.key === mirrorCheckpointKey && record.sha256 === checkpointPlan.root.sha256 &&
          record.payload_path === checkpointPlan.root.payload_path && record.payload_bytes === checkpointPlan.root.payload_bytes,
        "Checkpoint root intent is not after all planned source and child publication proof");
        rootIntent = true;
        expectedRootHash = record.sha256;
        break;
      case "checkpoint_root_verified":
        assertJournalFields(record, ["key", "sha256"]);
        requireThat(rootIntent && !rootVerified && record.key === mirrorCheckpointKey && record.sha256 === expectedRootHash &&
          expectedRootHash === checkpointPlan?.root.sha256,
        "Checkpoint root readback has no matching intent");
        rootVerified = true;
        break;
      case "combined_completed":
        assertJournalFields(record, ["approved_sha256", "checkpoint_sha256"]);
        requireThat(preflightVerified && cleanupVerified && checkpointPlan && sourceManifestsVerified && rootVerified &&
          record.approved_sha256 === approvedSha256 && record.checkpoint_sha256 === expectedRootHash &&
          expectedRootHash === checkpointPlan.root.sha256,
        "Combined retirement completion lacks verified root-last publication");
        terminal = record.event;
        break;
      case "combined_failed":
        assertJournalFields(record, ["error"]);
        requireThat(typeof record.error === "string" && record.error.length > 0 && !checkpointPlan && !rootIntent && !rootVerified,
          "Invalid combined failure evidence");
        terminal = record.event;
        break;
      default: throw new Error("Unknown combined retirement journal event");
    }
  }
  const after = await lstat(filename);
  const canonicalPlan = await canonicalEvidenceFile(expectedPlanPath ?? header?.plan_path ?? "");
  requireThat(header && header.plan_path === canonicalPlan && header.approved_sha256 === approvedSha256 &&
    lastByte === 10 && equal(fileStamp(before), fileStamp(after)),
  "Combined journal is truncated, changed or linked to another plan");
  return { plan, header, terminal, preflight_verified: preflightVerified, cleanup_verified: cleanupVerified, root_verified: rootVerified,
    root_intent: rootIntent, checkpoint_plan: checkpointPlan, checkpoint_source_verified: sourceManifestsVerified,
    planned_root_sha256: checkpointPlan?.root.sha256 ?? null,
    actions, pending_action: activeAction, checkpoint_root_sha256: rootIntent ? expectedRootHash : null,
    checkpoint_writes: checkpointWrites, verified_successors: Object.fromEntries(verifiedSuccessors),
    journal_path: filename, journal_sha256: hash.digest("hex") };
}

export async function reconcileCombinedPlanUpstream(plan) {
  requireThat(plan?.kind === "retirement_mirror_combined" && plan.mirror?.kind === "retirement_mirror" &&
    path.isAbsolute(plan.upstream_verification?.path ?? "") && sha.test(plan.upstream_verification?.sha256 ?? ""),
  "Combined retirement plan lacks its independent upstream verification evidence");
  const upstreamPath = await canonicalEvidenceFile(plan.upstream_verification.path);
  requireThat(upstreamPath === plan.upstream_verification.path &&
    await fileHash(upstreamPath, 512 * 1024 * 1024) === plan.upstream_verification.sha256,
  "Independent upstream R2 verification evidence changed after PLAN");
  const verification = await readJson(upstreamPath, 512 * 1024 * 1024);
  const receipt = plan.mirror.successor ? await readSuccessorVerification(plan.mirror.successor) : null;
  requireThat(!receipt || equal(receipt.original_retirement.verification, plan.upstream_verification),
    "Successor verification links to a different independent VERIFY");
  assertUpstreamVerification(plan.mirror, verification, receipt);
  await verifyMirrorJournalChain(plan.mirror, { combined: true, envelope: plan });
  return verification;
}

export async function authenticateCombinedUpstreamAuthority(plan, { skipRecovery = false } = {}) {
  const verification = await reconcileCombinedPlanUpstream(plan);
  if (!skipRecovery) await verifyCombinedRecoveryChain(plan);
  return { verification };
}

export async function authenticateCombinedEvidenceBundle({ plan, planPath, journalPath = null, extraEvidence = [] }) {
  const upstreamPath = await canonicalEvidenceFile(plan.upstream_verification.path);
  requireThat(upstreamPath === plan.upstream_verification.path,
    "Independent upstream R2 verification evidence path changed after PLAN");
  const { verification } = await authenticateCombinedUpstreamAuthority(plan);
  const recoveryEvidence = [];
  for (let recovery = plan.recovery; recovery;) {
    const sourcePlanPath = await canonicalEvidenceFile(recovery.source_plan_path);
    recoveryEvidence.push(sourcePlanPath, recovery.source_journal_path);
    const envelope = await readJson(sourcePlanPath, 512 * 1024 * 1024);
    const previous = authenticateCombinedPlan(envelope, recovery.source_plan_sha256);
    recovery = previous.recovery;
  }
  await assertDistinctEvidenceFiles(planPath, upstreamPath, journalPath, plan.mirror.successor?.path,
    ...plan.mirror.chain.map(entry => entry.path), ...recoveryEvidence, ...extraEvidence);
  return { verification, recoveryEvidence, upstreamPath };
}

export function assertCombinedJournalExecutionContext({ journal, planPath, approvedSha256, executionApproval,
  lockContext, requirePreflight = true }) {
  const nonceHash = createHash("sha256").update(lockContext?.nonce ?? "").digest("hex");
  requireThat(journal && !journal.terminal && journal.pending_action === null && journal.actions.length === 0 &&
    (!requirePreflight || journal.preflight_verified) && !journal.cleanup_verified && !journal.checkpoint_plan &&
    journal.header.plan_path === planPath && journal.header.execution_approval === executionApproval &&
    journal.header.approved_sha256 === approvedSha256 &&
    journal.header.original_operation.owner === lockContext?.owner &&
    journal.header.original_operation.run_id === lockContext?.run_id &&
    journal.header.original_operation.lock_nonce_sha256 === nonceHash &&
    journal.header.original_operation.lock?.logical_identity === lockContext?.logical_identity &&
    journal.header.original_operation.lock?.class_id === lockContext?.class_id &&
    journal.header.original_operation.lock?.object_id === lockContext?.object_id,
  "Combined retirement journal does not match the approved plan, execution approval or lock context");
  return journal;
}

function samePreservation(prior, current) {
  if (equal(prior, current)) return true;
  return prior?.kind === "quarantine" && prior.sha256 === undefined && current?.kind === "quarantine" &&
    equal(prior, { kind: current.kind, path: current.path });
}

export async function verifyCombinedRecoveryChain(plan, depth = 0) {
  requireThat(depth < 32, "Combined retirement recovery chain exceeds its bound");
  if (!plan.recovery) return true;
  const recovery = plan.recovery;
  const sourcePlanPath = await canonicalEvidenceFile(recovery.source_plan_path);
  const sourceJournalPath = await canonicalEvidenceFile(recovery.source_journal_path);
  await assertDistinctEvidenceFiles(sourcePlanPath, sourceJournalPath);
  requireThat(sourcePlanPath === recovery.source_plan_path && sourceJournalPath === recovery.source_journal_path &&
    sha.test(recovery.source_plan_sha256 ?? "") && sha.test(recovery.source_journal_sha256 ?? "") &&
    typeof recovery.settlement === "string" && recovery.settlement.trim() && plan.mirror.settlement === recovery.settlement,
  "Combined recovery plan lacks exact prior evidence and settlement reference");
  const previousEnvelope = await readJson(sourcePlanPath, 512 * 1024 * 1024);
  const previousPlan = authenticateCombinedPlan(previousEnvelope, recovery.source_plan_sha256);
  await reconcileCombinedPlanUpstream(previousPlan);
  requireThat(equal(previousPlan.target, plan.target) && previousPlan.destination === plan.destination &&
    previousPlan.destination_root_id === plan.destination_root_id && equal(previousPlan.source, plan.source) &&
    previousPlan.observation_generation === plan.observation_generation &&
    previousPlan.mirror.archive.root === plan.mirror.archive.root &&
    previousPlan.mirror.quarantine_root === plan.mirror.quarantine_root &&
    equal(previousPlan.backup_profile, plan.backup_profile) &&
    equal(previousPlan.upstream_verification, plan.upstream_verification) &&
    equal(previousPlan.mirror.successor, plan.mirror.successor) &&
    equal(previousPlan.mirror.input, plan.mirror.input) && equal(previousPlan.mirror.chain, plan.mirror.chain),
  "Combined recovery plan crosses its approved source, target, destination or scope");
  const previousJournal = await readCombinedJournal(sourceJournalPath, previousEnvelope, recovery.source_plan_sha256, sourcePlanPath);
  requireThat(previousJournal.journal_sha256 === recovery.source_journal_sha256 && previousJournal.terminal !== "combined_completed" &&
    recovery.settled_action === previousJournal.pending_action &&
    (previousJournal.pending_action === null || recovery.settlement.trim()),
  "Combined recovery source journal changed, has an unsettled action or was already completed");
  const siblings = new Map(plan.retained_siblings.map(row => [row.key, row]));
  requireThat(previousPlan.retained_siblings.every(row => equal(siblings.get(row.key), row)),
    "Combined recovery plan lost a retained sibling folder");
  const previousSpecs = combinedActionSpecs(previousPlan);
  const previouslyRemoved = new Set();
  for (const action of previousJournal.actions) {
    if (!action.absent) continue;
    const spec = previousSpecs[action.action];
    if (spec.kind === "folder") {
      previouslyRemoved.add(spec.folder.root.key);
      for (const key of spec.folder.file_keys) previouslyRemoved.add(key);
    } else for (const row of spec.rows) previouslyRemoved.add(row.key);
  }
  for (const row of [...previousPlan.deferred.already_absent, ...(previousPlan.recovery?.recovered_absent ?? [])]) previouslyRemoved.add(row.key);
  const currentTargets = combinedPlanTargets(plan);
  // Only direct deletions and the deferred schedule claim an object is present.
  // Recorded-absent entries are carried forward and must not look reintroduced.
  const currentPresent = new Set([...plan.direct_delete_actions, ...plan.deferred.schedule].map(row => row.key));
  requireThat(![...currentPresent].some(key => previouslyRemoved.has(key) ||
    [...previouslyRemoved].some(removed => key.startsWith(`${removed}/`))),
  "Combined recovery plan reintroduces an object already verified absent");
  const currentResidual = new Set([...currentPresent, ...plan.deferred.already_absent.map(row => row.key)]);
  const priorTargets = new Map(combinedPlanTargets(previousPlan).map(row => [row.key, row]));
  requireThat(currentTargets.every(row => priorTargets.has(row.key)),
    "Combined recovery plan expands the immutable prior retirement scope");
  const priorProviderRows = new Map(Object.values(previousPlan.mirror.provider_inventories ?? {})
    .flatMap(inventory => [inventory?.root, ...(inventory?.entries ?? [])].filter(Boolean).map(row => [row.key, row])));
  for (const row of currentTargets) {
    const prior = priorTargets.get(row.key);
    requireThat(prior && prior.byte_size === row.byte_size && prior.dropbox_hash === row.dropbox_hash &&
      samePreservation(prior.preservation, row.preservation),
    `Combined recovery target differs from its source plan: ${row.key}`);
    const provider = priorProviderRows.get(row.key);
    if (provider) requireThat(row.identity === undefined || equal(row.identity, provider),
      `Combined recovery target provider identity changed: ${row.key}`);
  }
  const priorDirect = new Map(previousPlan.direct_delete_actions.map(row => [row.key, row.identity]));
  for (const row of plan.direct_delete_actions) {
    const prior = priorDirect.get(row.key) ?? priorProviderRows.get(row.key);
    requireThat(prior && equal(row.identity, prior), `Combined recovery direct delete provider identity changed: ${row.key}`);
  }
  for (const row of plan.deferred.schedule) {
    const prior = priorProviderRows.get(row.key);
    requireThat(prior && prior.type !== "directory" && row.id === prior.id && row.rev === prior.rev &&
      row.size === prior.size && row.hash === prior.hash,
    `Combined recovery deferred provider identity changed: ${row.key}`);
  }
  for (const folder of plan.deferred.folders ?? []) {
    for (const directory of [folder.root, ...folder.directories]) {
      const prior = priorProviderRows.get(directory.key);
      requireThat(prior && equal(prior, directory), `Combined recovery folder identity changed: ${directory.key}`);
    }
  }
  const carriedExpected = [...priorTargets.keys()].filter(key => !currentResidual.has(key)).sort();
  requireThat(equal(recovery.recovered_absent.map(row => row.key), carriedExpected),
    "Combined recovery does not account for every previously approved retirement object");
  for (const row of recovery.recovered_absent) {
    const prior = priorTargets.get(row.key);
    requireThat(prior && prior.byte_size === row.byte_size && prior.dropbox_hash === row.dropbox_hash &&
      equal(prior.preservation, row.preservation),
    `Combined recovered absent evidence differs from its source plan: ${row.key}`);
    requireThat(!priorProviderRows.has(row.key) || row.identity === undefined,
      `Combined recovered absent object lacks provider identity reconciliation: ${row.key}`);
  }
  await verifyCombinedRecoveryChain(previousPlan, depth + 1);
  return true;
}

export async function preserveQuarantine(mirror, entry, quarantineRoot, diagnostics) {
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

export async function verifyMirrorFinalCheckpoint({ plan, checkpoint, mirror, origin, inventory = null,
  verifyAllShards = true, protectedCheckpointSha256 = plan.protected_checkpoint_sha256, priorCheckpoint = null }) {
  const prior = priorCheckpoint ?? validateHierarchicalStateRoot(JSON.parse(plan.prior_checkpoint),
    generation.backup_state_prefix, generation);
  const finalProtected = protectedCheckpoint(checkpoint);
  requireThat(finalProtected === protectedCheckpointSha256, "Unrelated Dropbox checkpoint authority changed");
  if (verifyAllShards) {
    await verifyProtectedCheckpointShards(checkpoint, key => mirror.read(key));
    const packs = checkpoint.timeseries_binding_packs;
    if (packs?.verified === true) {
      requireThat(typeof packs.pack_root_relative_path === "string" &&
        Number.isSafeInteger(packs.pack_root_size) && packs.pack_root_size > 0 &&
        sha.test(packs.processed_pack_root_sha256 ?? ""),
      "Checkpoint binding pack root authority is incomplete");
      const body = await mirror.read(packs.pack_root_relative_path);
      requireThat(sha256Hex(body) === packs.processed_pack_root_sha256 &&
        Buffer.byteLength(body, "utf8") === packs.pack_root_size,
      "Checkpoint binding pack root differs from its authenticated authority");
    }
  }
  if (finalProtected !== protectedCheckpoint(prior)) {
    for (const field of ["schema_version", "kind", "backup_version", "observation_generation"]) {
      requireThat(equal(checkpoint[field], prior[field]), `Unrelated checkpoint kernel domain changed: ${field}`);
    }
    const prefixPath = `${generation.backup_state_prefix}/observations/`;
    const finalPointers = collectCheckpointStatePointers(checkpoint);
    for (const key of collectCheckpointStatePointers(prior).keys()) {
      if (!key.startsWith(prefixPath)) requireThat(finalPointers.has(key),
        `Unaffected protected checkpoint pointer disappeared: ${key}`);
    }
  }
  const touchedDays = new Set([...plan.units.days, ...plan.successor_manifests.map(entry => scopeDay(entry.key)).filter(Boolean)]);
  // After later publications the expected membership is current R2, not the old checkpoint.
  requireThat(!plan.successor || inventory, "Successor retirement verification requires the current backup inventory");
  const expectedMembership = plan.successor ? inventory.observations.years : prior.observations.years;
  requireThat(equal(checkpoint.observations.years.map(year => year.year).sort(),
    expectedMembership.map(year => year.year).filter(year => !plan.units.years.includes(year)).sort()),
  "Unexpected checkpoint year membership after retirement");
  if (inventory) {
    requireThat(inventory.observations.source_root_hash === plan.source.root_content_hash &&
      inventory.global_units.observations_timeseries_latest.sha256 === plan.source.latest_global.sha256 &&
      checkpoint.observations.years.every(year => {
        const sourceYear = inventory.observations.years.find(item => item.year === year.year);
        return sourceYear?.content_hash === year.processed_source_year_hash && year.months.every(month =>
          sourceYear.months.find(item => item.month === month.month)?.content_hash === month.processed_source_month_hash);
      }), "Final checkpoint processed source identities differ from authenticated inventory");
    if (inventory.global_units?.observation_run_manifests?.content_hash &&
        checkpoint.global_units?.observation_run_manifests?.processed_source_hash) {
      requireThat(checkpoint.global_units.observation_run_manifests.processed_source_hash ===
        inventory.global_units.observation_run_manifests.content_hash,
      "Final checkpoint run manifest authority differs from authenticated inventory");
    }
    if (inventory.core?.source_hash && checkpoint.core?.processed_source_hash) {
      requireThat(checkpoint.core.processed_source_hash === inventory.core.source_hash,
        "Final checkpoint core authority differs from authenticated inventory");
    }
  }
  const expectedPeriods = expectedMembership.flatMap(year => year.months.map(month => `${year.year}-${month.month}`))
    .filter(period => !plan.units.months.includes(period) && !plan.units.years.includes(period.slice(0, 4))).sort();
  requireThat(equal(checkpoint.observations.years.flatMap(year => year.months.map(month => `${year.year}-${month.month}`)).sort(), expectedPeriods),
    "Unexpected checkpoint year/month membership after retirement");
  for (const year of prior.observations.years) for (const month of year.months) {
    const period = `${year.year}-${month.month}`;
    if (!Object.hasOwn(plan.prior_checkpoint_shards, period)) requireThat(
      equal(stateMonthEntry(checkpoint, year.year, month.month), month), `Unaffected month checkpoint changed: ${period}`);
    if (verifyAllShards && !Object.hasOwn(plan.prior_checkpoint_shards, period)) requireThat(
      sha256Hex(await mirror.read(month.state_shard_key)) === month.state_shard_hash, `Unaffected month checkpoint body changed: ${period}`);
  }
  const pendingPeriods = plan.checkpoint_admission?.pending_days.map(day => day.day_utc.slice(0, 7)) ?? [];
  for (const period of new Set([...Object.keys(plan.prior_checkpoint_shards), ...plan.units.days.map(day => day.slice(0, 7)),
    ...pendingPeriods])) {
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
      // The source manifest comparison below fixes successor membership exactly.
      requireThat(plan.successor || equal([...currentDays.keys()].sort(), expectedDays), `Unexpected retained checkpoint membership: ${period}`);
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
    if ((days.size || pointer) && await mirror.stat(auditKey)) {
      const audit = validateObservationPruneAuditMonthState(JSON.parse(await mirror.read(auditKey)), year, month);
      requireThat(audit.days.every(item => !days.has(item.day_utc)), `Retired day remains in prune audit: ${period}`);
    }
  }
  for (const year of plan.units.years) requireThat(!checkpoint.observations.years.some(item => item.year === year),
    `Retired year remains in checkpoint: ${year}`);
  return { checkpoint, prior };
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
  await verifyMirrorFinalCheckpoint({ plan, checkpoint, mirror, origin, inventory,
    verifyAllShards: Boolean(checkpointEvidence),
    protectedCheckpointSha256: checkpointEvidence?.protected_checkpoint_sha256 ?? plan.protected_checkpoint_sha256 });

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

export async function verifyMirrorJournalChain(plan, options = {}) {
  return await authenticateMirrorUpstreamAuthority(plan, options);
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

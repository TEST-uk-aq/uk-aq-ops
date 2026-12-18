import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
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
  verifyMirrorSourceEvidence, generation,
} from "./uk_aq_retirement_mirror.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const compare = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));
const keyOrder = (left, right) => compare(left.key, right.key);
const rootKey = generation.observations_root_key;
const latestKey = generation.observations_timeseries_latest_key;
const checkpointKey = `${generation.backup_state_prefix}/root.json`;
const continuationKind = "retirement_mirror_continuation";
const receiptKind = "retirement_mirror_continuation_receipt";

export function continuationBatches(schedule, limit = batchLimits.dropbox) {
  requireThat(Number.isInteger(limit) && limit > 0 && limit <= 1000, "Dropbox batch limit must be within 1..1000");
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

function commonMirrorOptions(mirror, continuation = null, continuationReady = false) {
  return {
    list: key => mirror.list(key),
    read: key => mirror.read(key),
    continuation,
    continuationReady,
  };
}

async function authenticateOriginal({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256 }) {
  const filename = path.resolve(mirrorJournalPath);
  const originalPlan = await readMirrorReceipt(filename, mirrorApprovedSha256);
  requireThat(originalPlan.schema_version === 2 &&
    originalPlan.destination === mirror.target && equal(origin.target, originalPlan.target) &&
    digest(originalPlan) === mirrorApprovedSha256 && await fileHash(filename) === mirrorJournalSha256,
  "Completed original mirror journal does not match the continuation input");
  await verifyMirrorSourceEvidence(origin, originalPlan);
  const rootIdentity = await api.rootIdentity();
  await verifyMirrorBeforeBackup(originalPlan, commonMirrorOptions(mirror, null, true));
  const checkpointPin = await api.head(checkpointKey, true);
  const checkpointText = await api.read(checkpointKey, checkpointPin);
  const checkpoint = await assertCheckpointProgress(originalPlan, checkpointText, mirror, origin);
  const rootPin = await api.head(rootKey, true);
  const rootText = await api.read(rootKey, rootPin);
  const root = JSON.parse(rootText);
  const latestPin = await api.head(latestKey, true);
  const latestText = await api.read(latestKey, latestPin);
  requireThat(root.content_hash === originalPlan.source.root_content_hash &&
    hashBytes(latestText) === originalPlan.source.latest_global.sha256 &&
    latestPin.size === originalPlan.source.latest_global.byte_size,
  "MANIFEST_BACKED_DESTINATION_DIVERGENCE: destination root/latest have not converged to final R2 authority");
  return { plan: originalPlan, rootIdentity, checkpointPin, checkpoint, checkpointText,
    mirrorOperation: { journal_path: filename, journal_sha256: mirrorJournalSha256,
      approved_sha256: mirrorApprovedSha256, plan_sha256: mirrorApprovedSha256 },
    r2RetirementEvidence: { input: originalPlan.input, chain: originalPlan.chain } };
}

function groupDeferredByBase(plan) {
  const bases = Object.keys(plan.affected_listings).sort((left, right) => right.length - left.length || compare(left, right));
  const groups = new Map();
  for (const entry of plan.deferred) {
    requireThat(entry.kind === "parquet" && safeKey(entry.key) && entry.key === entry.key.toLowerCase() &&
      Number.isSafeInteger(entry.byte_size) && entry.byte_size >= 0 && shaPattern.test(entry.dropbox_hash ?? "") &&
      entry.preservation?.kind === "archive" && typeof entry.preservation.path === "string" &&
      shaPattern.test(entry.preservation.sha256 ?? ""), `Invalid approved deferred Parquet identity: ${entry.key}`);
    const base = bases.find(value => entry.key.startsWith(`${value}/`));
    requireThat(base, `Deferred Parquet is outside every approved affected listing: ${entry.key}`);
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
}

async function observeDeferredSchedule(api, plan, metrics = null) {
  const groups = groupDeferredByBase(plan);
  const schedule = [], alreadyAbsent = [];
  for (const [base, expected] of [...groups].sort(([left], [right]) => compare(left, right))) {
    const found = new Set();
    for await (const row of api.list({ name: "history", base })) {
      const entry = expected.get(row.key);
      if (!entry) continue;
      requireThat(row.type !== "directory" && row.size === entry.byte_size && row.hash === entry.dropbox_hash,
        `Deferred Dropbox identity changed: ${entry.key}`);
      requireThat(!found.has(row.key), `Duplicate Dropbox listing identity: ${row.key}`);
      found.add(row.key);
      schedule.push({ key: row.key, id: row.id, rev: row.rev, size: row.size, hash: row.hash,
        byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash, preservation: entry.preservation });
    }
    for (const [key, entry] of expected) if (!found.has(key)) alreadyAbsent.push({ key,
      byte_size: entry.byte_size, dropbox_hash: entry.dropbox_hash, preservation: entry.preservation });
    if (metrics) {
      metrics.metrics.scheduled_files = schedule.length;
      metrics.metrics.already_absent_files = alreadyAbsent.length;
      metrics.metrics.scheduled_bytes = schedule.reduce((sum, row) => sum + row.byte_size, 0);
      metrics.metrics.already_absent_bytes = alreadyAbsent.reduce((sum, row) => sum + row.byte_size, 0);
      metrics.metrics.remaining_files = schedule.length;
      metrics.metrics.remaining_bytes = metrics.metrics.scheduled_bytes;
      metrics.report();
    }
  }
  schedule.sort(keyOrder);
  alreadyAbsent.sort(keyOrder);
  continuationBatches(schedule);
  requireThat(schedule.length + alreadyAbsent.length === plan.deferred.length,
    "Continuation schedule does not account for every approved deferred Parquet");
  return { schedule, already_absent: alreadyAbsent };
}

export async function planMirrorContinuation({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256, diagnostics }) {
  const metrics = newMetrics({ schedule: [], already_absent: [], scheduled_bytes: 0, already_absent_bytes: 0 }, diagnostics, "plan");
  try {
    const authenticated = await authenticateOriginal({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256 });
    metrics.metrics.scheduled_files = authenticated.plan.deferred.length;
    metrics.metrics.remaining_files = authenticated.plan.deferred.length;
    metrics.metrics.scheduled_bytes = authenticated.plan.deferred.reduce((sum, entry) => sum + entry.byte_size, 0);
    metrics.metrics.remaining_bytes = metrics.metrics.scheduled_bytes;
    const { schedule, already_absent } = await observeDeferredSchedule(api, authenticated.plan, metrics);
    const report = {
    schema_version: 2,
    kind: continuationKind,
    original_mirror: authenticated.mirrorOperation,
    r2_retirement_evidence: authenticated.r2RetirementEvidence,
    destination: authenticated.plan.destination,
    destination_root_id: authenticated.rootIdentity.folder_id,
    target: authenticated.plan.target,
    source: authenticated.plan.source,
    archive_root: authenticated.plan.archive.root,
    checkpoint: { key: checkpointKey, sha256: hashBytes(authenticated.checkpointText),
      processed_source_root_hash: authenticated.checkpoint.observations.processed_source_root_hash,
      processed_latest_sha256: authenticated.checkpoint.global_units.observations_timeseries_latest.processed_source_sha256 },
    predecessor_checkpoint_sha256: authenticated.plan.predecessor.checkpoint_sha256,
    deferred_keys_sha256: digest(authenticated.plan.deferred.map(({ key, byte_size, dropbox_hash }) => ({ key, byte_size, dropbox_hash }))),
    deferred_files: authenticated.plan.deferred.length,
    scheduled_files: schedule.length,
    already_absent_files: already_absent.length,
    scheduled_bytes: schedule.reduce((sum, row) => sum + row.byte_size, 0),
    already_absent_bytes: already_absent.reduce((sum, row) => sum + row.byte_size, 0),
    schedule,
    already_absent,
    };
    metrics.metrics.scheduled_files = schedule.length;
    metrics.metrics.already_absent_files = already_absent.length;
    metrics.metrics.scheduled_bytes = report.scheduled_bytes;
    metrics.metrics.already_absent_bytes = report.already_absent_bytes;
    metrics.metrics.remaining_files = schedule.length;
    metrics.metrics.remaining_bytes = report.scheduled_bytes;
    return { report, approvedSha256: digest(report) };
  } finally { metrics.stop(); }
}

export function authenticateContinuationPlan(envelope, approvedSha256) {
  requireThat(shaPattern.test(approvedSha256 ?? "") && envelope?.report?.kind === continuationKind &&
    envelope.report.schema_version === 2 && envelope.approvedSha256 === approvedSha256 &&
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
    Array.isArray(report.schedule) &&
    Array.isArray(report.already_absent) && report.schedule.length + report.already_absent.length === report.deferred_files &&
    report.scheduled_files === report.schedule.length && report.already_absent_files === report.already_absent.length,
  "Invalid approved retirement continuation schedule");
  requireThat(typeof report.archive_root === "string" && path.isAbsolute(report.archive_root) &&
    shaPattern.test(report.checkpoint?.sha256 ?? "") && shaPattern.test(report.deferred_keys_sha256 ?? ""),
  "Continuation plan lacks its archive and checkpoint authority pins");
  continuationBatches(report.schedule);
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
  const filename = path.join(canonical, `retirement-continuation-${envelope.approvedSha256}.jsonl`);
  const file = await open(filename, "ax", 0o600);
  const append = async (event, details = {}) => {
    await file.writeFile(JSON.stringify({ at_utc: new Date().toISOString(), event, ...details }) + "\n");
    await file.sync();
  };
  try {
    await append("continuation_approved_schedule", { journal_schema_version: 1,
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
    uncertain_bytes: 0, batches_completed: 0, batches_total: continuationBatches(plan.schedule).length, ...initial };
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

async function submitBatch({ api, lock, journal, batchNumber, rows, state, metrics }) {
  await lock.assertOwned();
  await journal.append("batch_intent", { batch: batchNumber, rows: wireRows(rows) });
  const outcomes = await api.remove(rows, async job => {
    await journal.append("batch_job", { batch: batchNumber, job });
    state.job = job;
  });
  await journal.append("batch_outcomes", { batch: batchNumber, outcomes: journalOutcomes(rows, outcomes) });
  requireThat(outcomes.length === rows.length && outcomes.every(outcome => outcome?.status === "deleted"),
    `Dropbox returned a failed per-file deletion outcome in batch ${batchNumber}`);
  metrics.metrics.uncertain_files = rows.length;
  metrics.metrics.uncertain_bytes = rows.reduce((sum, row) => sum + row.byte_size, 0);
  await assertFreshAbsence(api, rows, lock);
  await journal.append("batch_absence_verified", { batch: batchNumber, keys: rows.map(row => row.key) });
  state.outcomes = true;
  state.absence = true;
  metrics.metrics.acknowledged_deletions += rows.length;
  metrics.metrics.acknowledged_bytes += rows.reduce((sum, row) => sum + row.byte_size, 0);
  metrics.metrics.remaining_files = metrics.metrics.scheduled_files - metrics.metrics.acknowledged_deletions;
  metrics.metrics.remaining_bytes = metrics.metrics.scheduled_bytes - metrics.metrics.acknowledged_bytes;
  metrics.metrics.uncertain_files = 0;
  metrics.metrics.uncertain_bytes = 0;
  metrics.metrics.batches_completed++;
  metrics.report();
}

async function applyRemaining({ plan, api, lock, journal, journalState, metrics, startAt = 0 }) {
  const batches = continuationBatches(plan.schedule);
  for (let index = startAt; index < batches.length; index++) {
    const state = { outcomes: false, absence: false, job: null };
    metrics.metrics.uncertain_files = batches[index].length;
    metrics.metrics.uncertain_bytes = batches[index].reduce((sum, row) => sum + row.byte_size, 0);
    await submitBatch({ api, lock, journal, batchNumber: index, rows: batches[index], state, metrics });
    journalState.batches[index] = state;
  }
  await lock.assertOwned();
  await journal.append("continuation_completed", { approved_sha256: journalState.approvedSha256,
    scheduled_files: plan.schedule.length, acknowledged_deletions: plan.schedule.length,
    already_absent_files: plan.already_absent.length });
}

async function parseContinuationJournal(filename, approvedSha256, expectedEnvelope, expectedPlanPath) {
  const before = await lstat(filename);
  requireThat(before.isFile() && before.size > 0 && before.size <= 768 * 1024 * 1024, "Invalid continuation journal file");
  const contents = createHash("sha256");
  let bytes = 0, lastByte = null, envelope, plan, executionApproval, originalOperation, completed = false;
  let nextIntent = 0, current = null;
  const batches = [];
  const expectedBatches = [];
  const consume = line => {
    const record = JSON.parse(line);
    if (!envelope) {
      requireThat(record.event === "continuation_approved_schedule" && record.journal_schema_version === 1 &&
        record.approved_sha256 === approvedSha256 && typeof record.plan_path === "string" && path.isAbsolute(record.plan_path) &&
        path.resolve(record.plan_path) === path.resolve(expectedPlanPath) &&
        record.execution_approval && record.original_operation?.lock,
      "Continuation journal lacks its approved schedule and original-session lock");
      envelope = expectedEnvelope;
      plan = authenticateContinuationPlan(envelope, approvedSha256);
      executionApproval = record.execution_approval;
      originalOperation = record.original_operation;
      expectedBatches.push(...continuationBatches(plan.schedule));
      return;
    }
    if (record.event === "batch_intent") {
      requireThat(!completed && !current && record.batch === nextIntent && record.batch < expectedBatches.length &&
        equal(record.rows, wireRows(expectedBatches[record.batch])), "Continuation batch intent differs from its exact approved schedule");
      current = { batch: record.batch, job: null, outcomes: null, absence: false };
      batches.push(current);
      nextIntent++;
    } else if (record.event === "recovery_session") {
      requireThat(!completed && record.operation?.lock && record.operation.owner === "observation_retirement_mirror_continuation",
        "Continuation recovery session lacks its active operation lock");
    } else if (record.event === "batch_job") {
      requireThat(current && current.batch === record.batch && current.job === null && current.outcomes === null &&
        typeof record.job === "string" && record.job.length > 0 && record.job.length <= 4096,
      "Continuation journal contains an invalid asynchronous Dropbox job ID");
      current.job = record.job;
    } else if (record.event === "batch_outcomes") {
      const rows = current && expectedBatches[current.batch];
      requireThat(current && current.batch === record.batch && current.outcomes === null && Array.isArray(record.outcomes) &&
        record.outcomes.length === rows.length && record.outcomes.every((item, index) => item.key === rows[index].key &&
          (item.status === "deleted" ? equal(item.identity, wireRows([rows[index]])[0])
            : item.status === "failed" && typeof item.code === "string")),
      "Continuation journal has incomplete or mismatched file outcomes");
      current.outcomes = record.outcomes;
    } else if (record.event === "batch_absence_verified") {
      const rows = current && expectedBatches[current.batch];
      requireThat(current && current.batch === record.batch && current.absence === false &&
        current.outcomes?.length === rows.length && current.outcomes.every(item => item.status === "deleted") &&
        equal(record.keys, rows.map(row => row.key)), "Continuation absence evidence does not match acknowledged deletions");
      current.absence = true;
      current = null;
    } else if (record.event === "continuation_completed") {
      requireThat(!current && !completed && record.approved_sha256 === approvedSha256 &&
        nextIntent === expectedBatches.length && batches.length === expectedBatches.length &&
        batches.every(batch => batch.absence && batch.outcomes.every(item => item.status === "deleted")) &&
        record.scheduled_files === plan.schedule.length && record.acknowledged_deletions === plan.schedule.length &&
        record.already_absent_files === plan.already_absent.length,
      "Continuation completion record does not account for the approved schedule");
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
  requireThat(envelope && lastByte === 10 && before.dev === after.dev && before.ino === after.ino && before.size === bytes &&
    after.size === bytes && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs,
  "Continuation journal is incomplete or changed while being read");
  return { filename, envelope, plan, executionApproval, originalOperation, batches, current, completed,
    nextIntent, approvedSha256, journalSha256: contents.digest("hex"),
    identity: [after.dev, after.ino, after.size, after.mtimeMs, after.ctimeMs] };
}

async function recoverCurrentBatch({ state, api, lock, journal, metrics }) {
  const { plan, current, batches } = state;
  if (!current) return;
  const rows = continuationBatches(plan.schedule)[current.batch];
  if (current.outcomes) {
    requireThat(current.outcomes.every(item => item.status === "deleted"),
      `Continuation batch ${current.batch} has a recorded failed outcome; do not resubmit it`);
    metrics.metrics.uncertain_files = rows.length;
    metrics.metrics.uncertain_bytes = rows.reduce((sum, row) => sum + row.byte_size, 0);
    await assertFreshAbsence(api, rows, lock);
    await journal.append("batch_absence_verified", { batch: current.batch, keys: rows.map(row => row.key) });
    current.absence = true;
    state.current = null;
    metrics.metrics.acknowledged_deletions += rows.length;
    metrics.metrics.acknowledged_bytes += rows.reduce((sum, row) => sum + row.byte_size, 0);
    metrics.metrics.batches_completed++;
    metrics.metrics.remaining_files = metrics.metrics.scheduled_files - metrics.metrics.acknowledged_deletions;
    metrics.metrics.remaining_bytes = metrics.metrics.scheduled_bytes - metrics.metrics.acknowledged_bytes;
    metrics.metrics.uncertain_files = 0;
    metrics.metrics.uncertain_bytes = 0;
    return;
  }
  requireThat(current.job, `Batch ${current.batch} has no durable Dropbox job ID; outcome is uncertain and must not be resubmitted`);
  metrics.metrics.uncertain_files = rows.length;
  metrics.metrics.uncertain_bytes = rows.reduce((sum, row) => sum + row.byte_size, 0);
  const outcomes = await api.poll(current.job, rows);
  await journal.append("batch_outcomes", { batch: current.batch, outcomes: journalOutcomes(rows, outcomes) });
  current.outcomes = journalOutcomes(rows, outcomes);
  requireThat(outcomes.length === rows.length && outcomes.every(outcome => outcome?.status === "deleted"),
    `Recorded Dropbox job ${current.job} returned a failed per-file outcome`);
  await assertFreshAbsence(api, rows, lock);
  await journal.append("batch_absence_verified", { batch: current.batch, keys: rows.map(row => row.key) });
  current.absence = true;
  state.current = null;
  metrics.metrics.acknowledged_deletions += rows.length;
  metrics.metrics.acknowledged_bytes += rows.reduce((sum, row) => sum + row.byte_size, 0);
  metrics.metrics.batches_completed++;
  metrics.metrics.remaining_files = metrics.metrics.scheduled_files - metrics.metrics.acknowledged_deletions;
  metrics.metrics.remaining_bytes = metrics.metrics.scheduled_bytes - metrics.metrics.acknowledged_bytes;
  metrics.metrics.uncertain_files = 0;
  metrics.metrics.uncertain_bytes = 0;
}

async function verifyObservedSchedule(api, plan, mirrorPlan, completedBatchCount, lock,
  additionallyAbsent = [], possiblyInFlight = []) {
  const allDeferred = [...plan.schedule, ...plan.already_absent].map(entry => ({ ...entry, kind: "parquet" }));
  const groups = groupDeferredByBase({ affected_listings: mirrorPlan.affected_listings, deferred: allDeferred });
  const completedKeys = new Set(continuationBatches(plan.schedule).slice(0, completedBatchCount).flat().map(row => row.key));
  const expectedAbsent = new Set([...completedKeys, ...additionallyAbsent, ...plan.already_absent.map(row => row.key)]);
  const expectedPresent = new Map(plan.schedule.filter(row => !expectedAbsent.has(row.key)).map(row => [row.key, row]));
  const observed = new Set();
  for (const [base] of groups) {
    await lock.assertOwned();
    for await (const row of api.list({ name: "history", base })) {
      if (expectedAbsent.has(row.key)) throw new Error(`Continuation recovery found an approved key present after absence: ${row.key}`);
      const expected = expectedPresent.get(row.key);
      if (!expected) continue;
      requireThat(row.type !== "directory" && row.id === expected.id && row.rev === expected.rev &&
        row.size === expected.size && row.hash === expected.hash,
      `Continuation recovery found unexplained Dropbox drift: ${row.key}`);
      observed.add(row.key);
    }
  }
  const inFlight = new Set(possiblyInFlight);
  const unexplainedMissing = [...expectedPresent.keys()].filter(key => !observed.has(key) && !inFlight.has(key));
  requireThat(!unexplainedMissing.length,
    `Continuation recovery found an approved scheduled key absent without recorded acknowledgement: ${unexplainedMissing[0]}`);
}

export async function applyMirrorContinuation({ origin, mirror, api, envelope, approvedSha256, executionApproval,
  journalDirectory, operation, planPath, mirrorJournalPath, mirrorJournalSha256, diagnostics }) {
  const plan = authenticateContinuationPlan(envelope, approvedSha256);
  requireThat(typeof executionApproval === "string" && executionApproval.trim() && operation && journalDirectory,
    "Separate continuation execution approval and operation journal are required");
  requireThat(plan.original_mirror.journal_sha256 === mirrorJournalSha256 &&
    plan.original_mirror.approved_sha256 === plan.original_mirror.plan_sha256 &&
    path.resolve(plan.original_mirror.journal_path) === path.resolve(mirrorJournalPath),
  "Continuation plan links to a different completed mirror journal");
  const fresh = await planMirrorContinuation({ origin, mirror, api, mirrorJournalPath, mirrorApprovedSha256: plan.original_mirror.approved_sha256,
    mirrorJournalSha256, diagnostics });
  requireThat(fresh.approvedSha256 === approvedSha256, "Stale approved retirement continuation plan");
  const mirrorPlan = await readMirrorReceipt(mirrorJournalPath, plan.original_mirror.approved_sha256);
  assertLinkedToMirrorContinuation(plan, mirrorPlan, plan.original_mirror);
  const journal = await createContinuationJournal(journalDirectory, envelope, planPath, executionApproval, operation, plan.archive_root);
  const journalState = { approvedSha256, batches: [] };
  const metrics = newMetrics(plan, diagnostics, "apply");
  try {
    await checkMirrorSource(origin, fresh.report);
    await applyRemaining({ plan, api, lock: origin.lock ?? { assertOwned: origin.assertOwned }, journal, journalState,
      metrics, startAt: 0 });
    return { ok: true, journal_path: journal.filename, scheduled_files: plan.schedule.length,
      acknowledged_deletions: plan.schedule.length, already_absent_files: plan.already_absent.length,
      batches: continuationBatches(plan.schedule).length };
  } catch (error) {
    throw new Error(`${error.message} (continuation journal: ${journal.filename})`, { cause: error });
  } finally {
    metrics.stop();
    await journal.close();
  }
}

export async function recoverMirrorContinuation({ origin, mirror, api, envelope, approvedSha256, journalPath, planPath, operation, diagnostics }) {
  const plan = authenticateContinuationPlan(envelope, approvedSha256);
  const journalState = await parseContinuationJournal(journalPath, approvedSha256, envelope, planPath);
  requireThat(equal(journalState.envelope, envelope) && plan.original_mirror.journal_sha256 === journalState.plan.original_mirror.journal_sha256,
    "Recovery plan differs from its durable continuation journal");
  const auth = await authenticateOriginal({ origin, mirror, api, mirrorJournalPath: plan.original_mirror.journal_path,
    mirrorApprovedSha256: plan.original_mirror.approved_sha256, mirrorJournalSha256: plan.original_mirror.journal_sha256 });
  assertLinkedToMirrorContinuation(plan, auth.plan, auth.mirrorOperation);
  requireThat(auth.rootIdentity.folder_id === plan.destination_root_id &&
    hashBytes(auth.checkpointText) === plan.checkpoint.sha256,
  "Dropbox root or checkpoint changed since the approved continuation plan");
  await verifyMirrorBeforeBackup(auth.plan, commonMirrorOptions(mirror));
  if (journalState.completed) return { ok: true, already_completed: true, journal_path: path.resolve(journalPath),
    acknowledged_deletions: plan.schedule.length, already_absent_files: plan.already_absent.length,
    batches: continuationBatches(plan.schedule).length };
  const metrics = newMetrics(plan, diagnostics, "recover");
  metrics.metrics.acknowledged_deletions = journalState.batches.filter(batch => batch.absence)
    .reduce((sum, batch) => sum + batch.outcomes.length, 0);
  metrics.metrics.acknowledged_bytes = journalState.batches.filter(batch => batch.absence)
    .flatMap(batch => continuationBatches(plan.schedule)[batch.batch]).reduce((sum, row) => sum + row.byte_size, 0);
  metrics.metrics.remaining_files = plan.schedule.length - metrics.metrics.acknowledged_deletions;
  metrics.metrics.remaining_bytes = plan.scheduled_bytes - metrics.metrics.acknowledged_bytes;
  metrics.metrics.batches_completed = journalState.batches.filter(batch => batch.absence).length;
  try {
    const journal = await openAppendJournal(journalPath, journalState.identity);
    try {
      requireThat(operation?.lock && operation.owner === "observation_retirement_mirror_continuation",
        "Continuation recovery requires the active operation lock identity");
      await journal.append("recovery_session", { operation,
        original_lock: journalState.originalOperation.lock });
      const completedBatches = journalState.batches.filter(batch => batch.absence).length;
      const currentAcknowledged = journalState.current?.outcomes?.every(item => item.status === "deleted")
        ? continuationBatches(plan.schedule)[journalState.current.batch].map(row => row.key) : [];
      const currentInFlight = journalState.current?.job && !journalState.current.outcomes
        ? continuationBatches(plan.schedule)[journalState.current.batch].map(row => row.key) : [];
      await verifyObservedSchedule(api, plan, auth.plan, completedBatches, origin, currentAcknowledged, currentInFlight);
      await recoverCurrentBatch({ state: journalState, api, lock: origin, journal, metrics });
      const next = journalState.current ? journalState.current.batch + 1 : journalState.nextIntent;
      await applyRemaining({ plan, api, lock: origin, journal, journalState, metrics, startAt: next });
      return { ok: true, recovered: true, journal_path: path.resolve(journalPath),
        acknowledged_deletions: plan.schedule.length, already_absent_files: plan.already_absent.length,
        batches: continuationBatches(plan.schedule).length };
    } finally { await journal.close(); }
  } catch (error) {
    throw new Error(`${error.message} (continuation journal: ${path.resolve(journalPath)})`, { cause: error });
  } finally { metrics.stop(); }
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
  const metrics = newMetrics(plan, diagnostics, "verify", { acknowledged_deletions: plan.schedule.length,
    acknowledged_bytes: plan.scheduled_bytes, remaining_files: 0, remaining_bytes: 0,
    batches_completed: continuationBatches(plan.schedule).length });
  try {
  const journal = await parseContinuationJournal(journalPath, approvedSha256, envelope, planPath);
  requireThat(journal.completed && equal(journal.envelope, envelope), "Continuation journal is not complete for the approved plan");
  const original = await authenticateOriginal({ origin, mirror, api, mirrorJournalPath: plan.original_mirror.journal_path,
    mirrorApprovedSha256: plan.original_mirror.approved_sha256, mirrorJournalSha256: plan.original_mirror.journal_sha256 });
  requireThat(original.rootIdentity.folder_id === plan.destination_root_id,
    "Dropbox root identity changed since continuation planning");
  await verifyMirrorBeforeBackup(original.plan, commonMirrorOptions(mirror, { plan }, true));
  assertLinkedToMirrorContinuation(plan, original.plan, original.mirrorOperation);
  await verifyObservedSchedule(api, plan, original.plan, continuationBatches(plan.schedule).length, origin);
  const currentRoot = await api.head(rootKey, true);
  const currentLatest = await api.head(latestKey, true);
  const report = {
    schema_version: 2,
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
    acknowledged_deletions: plan.schedule.length,
    already_absent_files: plan.already_absent.length,
    verified_absent_files: plan.deferred_files,
    scheduled_bytes: plan.scheduled_bytes,
    already_absent_bytes: plan.already_absent_bytes,
    current_root_id: currentRoot.id,
    current_latest_id: currentLatest.id,
    journal_batches: journal.batches.length,
    completed_at_utc: new Date().toISOString(),
  };
  const receipt = { report, approvedSha256: digest(report) };
  const directory = await outputDirectory;
  const saved = await saveJson(directory, `retirement-continuation-verify-${receipt.approvedSha256.slice(0, 12)}.json`, receipt);
  return { ok: true, ...receipt, receipt_path: saved, journal_path: journal.filename,
    scheduled_files: plan.schedule.length, acknowledged_deletions: plan.schedule.length,
    already_absent_files: plan.already_absent.length, verified_absent_files: plan.deferred_files };
  } finally { metrics.stop(); }
}

export async function readMirrorContinuationReceipt(filename, approvedSha256, { mirrorPlan, mirrorJournalPath, mirrorJournalSha256 } = {}) {
  const receipt = await readJson(filename, 512 * 1024 * 1024);
  requireThat(shaPattern.test(approvedSha256 ?? "") && receipt?.report?.kind === receiptKind &&
    receipt.report.schema_version === 2 && receipt.approvedSha256 === approvedSha256 &&
    digest(receipt.report) === approvedSha256,
  "Retirement continuation receipt digest differs");
  const report = receipt.report;
  const planEnvelope = await readJson(report.plan_path, 512 * 1024 * 1024);
  const plan = authenticateContinuationPlan(planEnvelope, report.plan_sha256);
  requireThat(await fileHash(report.journal_path) === report.journal_sha256,
    "Retirement continuation journal changed after independent VERIFY");
  const journal = await parseContinuationJournal(report.journal_path, report.plan_sha256, planEnvelope, report.plan_path);
  const authenticatedMirrorPlan = await readMirrorReceipt(plan.original_mirror.journal_path,
    plan.original_mirror.approved_sha256);
  assertLinkedToMirrorContinuation(plan, authenticatedMirrorPlan, plan.original_mirror);
  requireThat(journal.completed && report.scheduled_files === plan.schedule.length &&
    report.acknowledged_deletions === plan.schedule.length && report.already_absent_files === plan.already_absent.length &&
    report.verified_absent_files === plan.deferred_files && report.scheduled_bytes === plan.scheduled_bytes &&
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
  return { report, plan, journal };
}

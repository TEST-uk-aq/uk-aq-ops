import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, realpath, writeFile, link, unlink, symlink, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { readMirrorJournal, assertDistinctEvidenceFiles, readMirrorCleanupReceipt, generation } from "../scripts/operations/lib/uk_aq_retirement_mirror.mjs";

import { ancestorFolders, assertLinkedToMirrorContinuation, continuationBatches, exclusiveFolderActions, verifyObservedSchedule, parseContinuationJournal, observeDeferredSchedule } from "../scripts/operations/lib/uk_aq_retirement_mirror_continuation.mjs";
import { dropboxTransport, validateDropboxDeleteBatchOutcomes } from "../scripts/operations/lib/uk_aq_inactive_history_transport.mjs";
import { validateExplainedRetirementCheckpointProgress, validateRetiredCheckpointAdmission, readRetirementCheckpointEvidence, writeRetirementCheckpointEvidence, protectedCheckpoint } from "../scripts/backup_r2/lib/retired_observation_checkpoint.mjs";
import { observationMonthStateShardKey, stableJson } from "../scripts/backup_r2/lib/hierarchical_backup_v2.mjs";
import { buildDropboxSyncArguments, parseLockedHistoryBackupArgs, assertRetirementOutputPaths } from "../scripts/backup_r2/uk_aq_run_locked_history_backup.mjs";
import { parseDropboxSyncArgs, createSupervisedDropboxLockAdapter } from "../scripts/backup_r2/sync_history_to_dropbox.mjs";
import { buildR2HistoryV2ObservationsMonthManifest } from "../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";

const row = index => {
  const suffix = String(index).padStart(6, "0");
  return { key: `observations/day_utc=2026-01-01/connector_id=7/pollutant_code=no2/part-${suffix}.parquet`,
    id: `id:${String(index + 1).padStart(9, "0")}`, rev: "a".repeat(9), size: 17, hash: "b".repeat(64),
    byte_size: 17, dropbox_hash: "b".repeat(64) };
};
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function identify(metadata, expected) {
  const key = metadata.path_lower.slice("/archive/".length);
  void expected;
  return { key, id: metadata.id, rev: metadata.rev, size: metadata.size, hash: metadata.content_hash };
}

test("continuation batches cap exact schedules at 1,000 files", () => {
  const batches = continuationBatches(Array.from({ length: 1001 }, (_, index) => row(index)));
  assert.deepEqual(batches.map(batch => batch.length), [1000, 1]);
  assert.equal(new Set(batches.flat().map(entry => entry.key)).size, 1001);
  assert.throws(() => continuationBatches([row(1), row(1)]), /duplicate exact Dropbox continuation identity/);
  assert.throws(() => continuationBatches([row(1)], 1001), /within 1\.\.1000/);
});

test("mirror journal authority remains separate from the original R2 retirement chain", () => {
  const mirrorPlan = { input: { journal_path: "/r2/retirement.jsonl", approved_sha256: "a".repeat(64) },
    chain: [{ path: "/r2/retirement.jsonl", sha256: "b".repeat(64), plan_sha256: "a".repeat(64) }],
    destination: "dropbox:history", target: { bucket: "r2-history" }, source: { root_content_hash: "e".repeat(64) },
    deferred: [{ key: "history/day_utc=2026-01-01/file.parquet", byte_size: 17, dropbox_hash: "f".repeat(64) }] };
  const mirrorApprovedSha256 = digest(mirrorPlan);
  const mirrorOperation = { journal_path: "/dropbox/mirror.jsonl", journal_sha256: "c".repeat(64),
    approved_sha256: mirrorApprovedSha256, plan_sha256: mirrorApprovedSha256 };
  const keys = mirrorPlan.deferred.map(({ key, byte_size, dropbox_hash }) => ({ key, byte_size, dropbox_hash }));
  const continuation = { original_mirror: mirrorOperation,
    r2_retirement_evidence: { input: mirrorPlan.input, chain: mirrorPlan.chain },
    destination: mirrorPlan.destination, target: mirrorPlan.target, source: mirrorPlan.source,
    deferred_files: 1, deferred_keys_sha256: digest(keys) };
  assert.doesNotThrow(() => assertLinkedToMirrorContinuation(continuation, mirrorPlan, mirrorOperation));
  assert.throws(() => assertLinkedToMirrorContinuation({ ...continuation,
    original_mirror: { ...mirrorOperation, journal_sha256: "b".repeat(64) } }, mirrorPlan, mirrorOperation),
  /full approved deferred Parquet set/);
  assert.throws(() => assertLinkedToMirrorContinuation({ ...continuation,
    r2_retirement_evidence: { ...continuation.r2_retirement_evidence,
      input: { ...mirrorPlan.input, approved_sha256: "0".repeat(64) } } }, mirrorPlan, mirrorOperation),
  /full approved deferred Parquet set/);
});

test("partial checkpoint admission authenticates scoped day and shard progress", async () => {
  const rootPrefix = "_ops/checkpoints/r2_history_backup_state_v2/observation_generation=v3";
  const oldRoot = "1".repeat(64), nextRoot = "2".repeat(64), oldLatest = "3".repeat(64), nextLatest = "4".repeat(64);
  const oldDay = "5".repeat(64), nextDay = "6".repeat(64), oldMonth = "7".repeat(64);
  const nextMonthManifest = buildR2HistoryV2ObservationsMonthManifest({ basePrefix: "history", year: "2026", month: "01",
    dayManifests: [{ day_utc: "2026-01-02", manifest_key: "history/day_utc=2026-01-02/manifest.json", manifest_hash: nextDay }] });
  const nextMonth = nextMonthManifest.content_hash;
  const oldYear = "9".repeat(64), nextYear = "a".repeat(64), oldRun = "b".repeat(64);
  const oldRunText = JSON.stringify({ units: ["predecessor run"] });
  const monthKey = observationMonthStateShardKey(rootPrefix, "2026", "01");
  const previousShard = { schema_version: 1, kind: "uk_aq_r2_history_backup_state_observations_month", backup_version: "v2",
    domain: "observations", year: "2026", month: "01", processed_source_month_hash: oldMonth,
    days: [
      { day_utc: "2026-01-01", manifest_hash: oldDay, copied_at: "2026-12-16T00:00:00.000Z" },
      { day_utc: "2026-01-02", manifest_hash: oldDay, copied_at: "2026-12-16T00:00:00.000Z" },
    ] };
  const currentShard = { ...previousShard, processed_source_month_hash: nextMonth,
    days: [previousShard.days[0], { day_utc: "2026-01-02", manifest_hash: nextDay, copied_at: "2026-12-17T00:00:00.000Z" }] };
  const previousText = JSON.stringify(previousShard), currentText = JSON.stringify(currentShard);
  const sourceMonth = { schema_version: 1, kind: "uk_aq_r2_history_backup_inventory_observations_month", backup_version: "v2",
    domain: "observations", year: "2026", month: "01", source_month_manifest_key: "history/_manifests/year=2026/month=01/manifest.json",
    source_month_hash: nextMonth, days: [{ day_utc: "2026-01-02", relative_path: "day_utc=2026-01-02",
      manifest_key: "history/day_utc=2026-01-02/manifest.json", manifest_hash: nextDay,
      manifest_file_hash: nextDay, manifest_size: 10 }] };
  const previousSummary = { month: "01", state_shard_key: monthKey, processed_source_month_hash: oldMonth,
    state_shard_hash: digest(JSON.parse(previousText)) };
  const currentSummary = { month: "01", state_shard_key: monthKey, processed_source_month_hash: nextMonth,
    state_shard_hash: digest(JSON.parse(currentText)) };
  const unaffectedText = JSON.stringify({ days: [] });
  const priorUnchanged = { month: "02", state_shard_key: observationMonthStateShardKey(rootPrefix, "2026", "02"),
    processed_source_month_hash: oldMonth, state_shard_hash: createHash("sha256").update(unaffectedText).digest("hex") };
  const baseRoot = {
    schema_version: 1, kind: "uk_aq_r2_history_backup_state_v2_root", backup_version: "v2", observation_generation: "v3",
    observations: { processed_source_root_hash: oldRoot, years: [{ year: "2026", processed_source_year_hash: oldYear,
      months: [previousSummary, priorUnchanged] }] },
    global_units: { observation_run_manifests: { state_shard_key: `${rootPrefix}/global/runs.json`,
      processed_source_hash: oldRun, state_shard_hash: createHash("sha256").update(oldRunText).digest("hex") },
      observations_timeseries_latest: { source_relative_path: "history/_index_v3/observations_timeseries_latest.json",
        processed_source_sha256: oldLatest, byte_size: 10, copied_at: "2026-12-16T00:00:00.000Z", verified: true } },
  };
  const stateRoot = JSON.parse(JSON.stringify(baseRoot));
  stateRoot.observations.processed_source_root_hash = null;
  stateRoot.observations.years[0].processed_source_year_hash = nextYear;
  stateRoot.observations.years[0].months[0] = currentSummary;
  stateRoot.global_units.observations_timeseries_latest.processed_source_sha256 = nextLatest;
  stateRoot.global_units.observations_timeseries_latest.byte_size = 20;
  const plan = {
    prior_checkpoint: JSON.stringify(baseRoot),
    protected_checkpoint_sha256: digest({ ...(({ observations: _observations, global_units: { observations_timeseries_latest: _latest, ...globals }, ...domains }) =>
      ({ ...domains, global_units: globals }))(baseRoot) }),
    predecessor: { root_content_hash: oldRoot, checkpoint_sha256: digest(baseRoot) }, source: { root_content_hash: nextRoot,
      latest_global: { key: "history/_index_v3/observations_timeseries_latest.json", sha256: nextLatest, byte_size: 20 } },
    prior_checkpoint_shards: { "2026-01": { state: previousShard } },
    units: { days: ["2026-01-01"], months: [], years: [] },
    affected_listings: { "history/day_utc=2026-01-01/connector_id=7": "e".repeat(64) },
    successor_manifests: [
      { key: "history/day_utc=2026-01-02/manifest.json", sha256: nextDay },
      { key: "history/_manifests/year=2026/month=01/manifest.json", sha256: nextMonth },
      { key: "history/_manifests/year=2026/manifest.json", sha256: nextYear },
    ],
  };
  const inventory = { global_units: { observations_timeseries_latest: { sha256: nextLatest } }, observations: { source_root_hash: nextRoot, years: [{ year: "2026", content_hash: nextYear,
    months: [{ month: "01", manifest_key: "history/_manifests/year=2026/month=01/manifest.json", content_hash: nextMonth },
      { month: "02", manifest_key: "history/_manifests/year=2026/month=02/manifest.json", content_hash: oldMonth }] }] },
  };
  const options = { plan, stateRoot, stateRootPrefix: rootPrefix, inventory,
    observationsPrefix: "history", loadSourceMonthManifest: () => nextMonthManifest,
    loadInventoryMonth: () => sourceMonth, loadCheckpointMonth: () => currentText };
  await assert.doesNotReject(() => validateExplainedRetirementCheckpointProgress(options));
  const reads = [];
  const predecessorRead = key => {
    reads.push(key);
    return new Map([[monthKey, previousText], [priorUnchanged.state_shard_key, unaffectedText],
      [baseRoot.global_units.observation_run_manifests.state_shard_key, oldRunText]]).get(key);
  };
  const unchanged = { ...options, stateRoot: baseRoot, checkpointSha256: plan.predecessor.checkpoint_sha256,
    loadMonth: () => sourceMonth, loadCheckpointMonth: predecessorRead };
  await validateRetiredCheckpointAdmission(unchanged);
  assert.deepEqual(reads, [monthKey]);
  await assert.doesNotReject(validateRetiredCheckpointAdmission({ ...unchanged, loadCheckpointMonth: undefined }));
  await assert.doesNotReject(validateRetiredCheckpointAdmission({ ...unchanged, plan: { ...plan, prior_checkpoint: undefined } }));
  assert.deepEqual(reads, [monthKey]);
  // A child can drift without its root changing; scoped verification still rejects it.
  await assert.rejects(validateRetiredCheckpointAdmission({ ...unchanged, loadCheckpointMonth: () => "changed" }));
  reads.length = 0;
  await validateRetiredCheckpointAdmission({ ...unchanged, preparation: {
    checkpoint_sha256: plan.predecessor.checkpoint_sha256, protected_checkpoint_sha256: protectedCheckpoint(baseRoot) } });
  assert.deepEqual(new Set(reads), new Set([monthKey, priorUnchanged.state_shard_key,
    baseRoot.global_units.observation_run_manifests.state_shard_key]));

  const prepared = structuredClone(stateRoot);
  const runText = JSON.stringify({ units: ["new normal run manifest"] });
  const coreText = JSON.stringify({ units: ["new normal core day"] });
  prepared.global_units.observation_run_manifests.state_shard_hash = createHash("sha256").update(runText).digest("hex");
  prepared.core = { state_shard_key: rootPrefix + "/core.json", state_shard_hash: createHash("sha256").update(coreText).digest("hex") };
  const preparation = { protected_checkpoint_sha256: protectedCheckpoint(prepared) };
  const read = key => new Map([[monthKey, currentText], [priorUnchanged.state_shard_key, unaffectedText],
    [prepared.global_units.observation_run_manifests.state_shard_key, runText], [prepared.core.state_shard_key, coreText]]).get(key);
  await assert.rejects(() => validateExplainedRetirementCheckpointProgress({ ...options, stateRoot: prepared }),
    /non-observation checkpoint progress/);
  await assert.doesNotReject(() => validateExplainedRetirementCheckpointProgress({
    ...options, stateRoot: prepared, preparation, loadCheckpointMonth: read }));
  const advancedReads = [];
  const advanced = { ...options, stateRoot: prepared, checkpointSha256: digest(prepared),
    preparation: { ...preparation, checkpoint_sha256: digest(prepared) },
    loadMonth: () => sourceMonth, loadCheckpointMonth: key => { advancedReads.push(key); return read(key); } };
  await validateRetiredCheckpointAdmission(advanced);
  assert.deepEqual(new Set(advancedReads), new Set([monthKey, priorUnchanged.state_shard_key,
    prepared.global_units.observation_run_manifests.state_shard_key, prepared.core.state_shard_key]));
  await assert.rejects(validateRetiredCheckpointAdmission({ ...advanced, preparation: null }), /checkpoint drifted/i);
  await assert.rejects(validateRetiredCheckpointAdmission({ ...advanced, loadCheckpointMonth: undefined }));
  await assert.rejects(validateRetiredCheckpointAdmission({ ...advanced, plan: { ...plan, prior_checkpoint: undefined } }));
  await assert.rejects(validateRetiredCheckpointAdmission({ ...advanced,
    loadCheckpointMonth: key => key === priorUnchanged.state_shard_key ? "drift" : read(key) }), /Unaffected checkpoint shard changed/);

  await assert.rejects(() => validateExplainedRetirementCheckpointProgress({
    ...options, stateRoot: prepared, preparation, loadCheckpointMonth: key => key === prepared.core.state_shard_key ? "drift" : read(key) }),
  /Protected checkpoint shard differs/);
  await assert.rejects(() => validateExplainedRetirementCheckpointProgress({
    ...options, stateRoot: prepared, preparation, loadCheckpointMonth: key => key === priorUnchanged.state_shard_key ? "drift" : read(key) }),
  /Unaffected checkpoint shard changed/);
  const mismatchedLatest = JSON.parse(JSON.stringify(stateRoot));
  mismatchedLatest.global_units.observations_timeseries_latest.processed_source_sha256 = oldLatest;
  await assert.rejects(() => validateExplainedRetirementCheckpointProgress({ ...options, stateRoot: mismatchedLatest }),
    /latest-timeseries progress/);
  await assert.rejects(() => validateExplainedRetirementCheckpointProgress({ ...options,
    loadInventoryMonth: () => ({ ...sourceMonth, days: [{ ...sourceMonth.days[0], manifest_hash: oldDay }] }) }),
  /not authenticated by its canonical R2 manifest/);
  const unexplained = JSON.parse(JSON.stringify(stateRoot));
  unexplained.observations.years[0].months[1].state_shard_hash = "f".repeat(64);
  await assert.rejects(() => validateExplainedRetirementCheckpointProgress({ ...options, stateRoot: unexplained }),
    /Unaffected checkpoint month changed/);
  const missingRetiredDay = JSON.parse(JSON.stringify(stateRoot));
  const missingShardText = JSON.stringify({ ...currentShard, days: [currentShard.days[1]] });
  missingRetiredDay.observations.years[0].months[0].state_shard_hash = digest(JSON.parse(missingShardText));
  await assert.rejects(() => validateExplainedRetirementCheckpointProgress({ ...options, stateRoot: missingRetiredDay,
    loadCheckpointMonth: () => missingShardText }), /Predecessor checkpoint day disappeared/);
  const fakeProcessed = "e".repeat(64);
  const fakeShardText = JSON.stringify({ ...currentShard, processed_source_month_hash: fakeProcessed });
  const fakeRoot = JSON.parse(JSON.stringify(stateRoot));
  fakeRoot.observations.years[0].months[0].processed_source_month_hash = fakeProcessed;
  fakeRoot.observations.years[0].months[0].state_shard_hash = digest(JSON.parse(fakeShardText));
  await assert.rejects(() => validateExplainedRetirementCheckpointProgress({ ...options, stateRoot: fakeRoot,
    loadCheckpointMonth: () => fakeShardText }), /Checkpoint month progress is unexplained/);
});

test("Dropbox batch acknowledgements require complete ordered path and identity correspondence", () => {
  const rows = [row(1), row(2)];
  const success = file => ({ ".tag": "success", metadata: { ".tag": "file", path_lower: `/archive/${file.key}`,
    id: file.id, rev: file.rev, size: file.size, content_hash: file.hash } });
  assert.deepEqual(validateDropboxDeleteBatchOutcomes({ ".tag": "complete", entries: rows.map(success) }, rows, identify),
    [{ status: "deleted" }, { status: "deleted" }]);
  assert.throws(() => validateDropboxDeleteBatchOutcomes({ ".tag": "complete", entries: [success(rows[0])] }, rows, identify),
    /account for all scheduled files/);
  assert.throws(() => validateDropboxDeleteBatchOutcomes({ ".tag": "complete", entries: [success(rows[1]), success(rows[0])] }, rows, identify),
    /changed identity/);
  assert.deepEqual(validateDropboxDeleteBatchOutcomes({ ".tag": "complete", entries: [
    { ".tag": "failure", failure: { ".tag": "path_lookup" } }, success(rows[1]),
  ] }, rows, identify), [{ status: "failed", code: "path_lookup" }, { status: "deleted" }]);
});

test("locked backup accepts only paired continuation receipt inputs on a full run", () => {
  const required = ["--source-root", "fixture:source", "--dest-root", "fixture:mirror",
    "--inventory-report-out", "/fixture/inventory.json", "--backup-report-out", "/fixture/backup.json"];
  const mirror = ["--retirement-mirror-journal", "/fixture/mirror.jsonl", "--retirement-mirror-sha256", "a".repeat(64), "--retirement-mirror-journal-sha256", "c".repeat(64)];
  const continuation = ["--retirement-continuation-receipt", "/fixture/continuation.json",
    "--retirement-continuation-sha256", "b".repeat(64)];
  const publication = ["--retirement-checkpoint-evidence-out", "/fixture/checkpoint.json"];
  const parsed = parseLockedHistoryBackupArgs([...required, ...mirror, ...continuation, ...publication]);
  assert.equal(parsed.retirementMirrorJournal, "/fixture/mirror.jsonl");
  assert.equal(parsed.retirementContinuationReceipt, "/fixture/continuation.json");
  assert.throws(() => parseLockedHistoryBackupArgs([...required, ...mirror, ...continuation.slice(0, 2)]), /linked receipts/);
  assert.throws(() => parseLockedHistoryBackupArgs([...required, ...mirror, ...continuation, "--dry-run"]), /full normal backup/);
  assert.throws(() => parseLockedHistoryBackupArgs([...required, ...mirror, ...publication]), /independent cleanup receipt/);
  assert.equal(parseLockedHistoryBackupArgs([...required, ...mirror, ...publication, "--retirement-cleanup-receipt", "/fixture/cleanup.json",
    "--retirement-cleanup-sha256", "c".repeat(64)]).pruneStaleParquet, true);
  const preparation = parseLockedHistoryBackupArgs([...required, ...mirror, ...publication, "--no-prune-stale-parquet"]);
  assert.equal(preparation.pruneStaleParquet, false);
  const prepArgs = buildDropboxSyncArguments(preparation);
  assert.ok(prepArgs.includes("--no-prune-stale-parquet"));
  assert.deepEqual(prepArgs.slice(prepArgs.indexOf("--retirement-mirror-journal"),
    prepArgs.indexOf("--retirement-mirror-journal") + 4),
  ["--retirement-mirror-journal", "/fixture/mirror.jsonl", "--retirement-mirror-sha256", "a".repeat(64)]);
  assert.throws(() => parseLockedHistoryBackupArgs([...required, ...mirror, ...continuation, "--no-prune-stale-parquet"]),
    /reserved for pre-continuation/);
  const finalArgs = buildDropboxSyncArguments(parsed);
  assert.ok(!finalArgs.includes("--no-prune-stale-parquet"));
  assert.deepEqual(finalArgs.slice(finalArgs.indexOf("--retirement-continuation-receipt"),
    finalArgs.indexOf("--retirement-continuation-receipt") + 4),
  ["--retirement-continuation-receipt", "/fixture/continuation.json", "--retirement-continuation-sha256", "b".repeat(64)]);
});

// Retired scope is supplied by the authenticated mirror plan; no directory
// can be selected just because Dropbox currently has no retained files in it.
test("recursive folder actions cover only exclusive approved descendants", () => {
  const base = "observations/day_utc=2026-01-01";
  const directory = (key, id) => ({ key, id: `id:${id}`, size: 0, type: "directory" });
  const retired = `${base}/connector_id=7`;
  const kept = `${base}/connector_id=8`;
  const first = row(1), second = row(2);
  const pollutant = `${retired}/pollutant_code=no2`;
  const firstFile = { ...first, key: `${pollutant}/part-000001.parquet` };
  const secondFile = { ...second, key: `${pollutant}/part-000002.parquet` };
  const root = directory(base, "day"), connector = directory(retired, "retired"), pollutantDir = directory(pollutant, "pollutant");
  const sibling = directory(kept, "retained");
  const siblingFile = { ...row(3), key: `${kept}/manifest.json` };
  const approved = new Map([[firstFile.key, firstFile], [secondFile.key, secondFile]]);
  const owned = ancestorFolders(approved.keys());
  const retained = ancestorFolders([siblingFile.key]);
  const entries = [connector, pollutantDir, firstFile, secondFile, sibling, siblingFile];
  assert.deepEqual(exclusiveFolderActions({ root, entries }, approved, owned, retained).map(x => x.root.key), [retired]);
  assert.deepEqual(exclusiveFolderActions({ root, entries: entries.slice(0, 4) }, approved, owned, new Set()).map(x => x.root.key), [base]);
  const unknownEmpty = directory(`${retired}/unknown`, "unknown");
  assert.deepEqual(exclusiveFolderActions({ root, entries: [...entries, unknownEmpty] }, approved, owned, retained).map(x => x.root.key), [pollutant]);
  const unknownFile = { ...row(4), key: `${pollutant}/unexpected.parquet` };
  assert.deepEqual(exclusiveFolderActions({ root, entries: [...entries, unknownFile] }, approved, owned, retained), []);
  assert.deepEqual(exclusiveFolderActions({ root, entries: entries.slice(0, 4) }, approved, owned,
    ancestorFolders([`${pollutant}/retained-but-missing.parquet`])), []);
});

test("folder transport validates native delete acknowledgement and refuses a changed root", async t => {
  const key = "history/v2/observations/day_utc=2026-01-01/connector_id=7";
  const folder = { ".tag": "folder", path_lower: `/fixture/${key}`, id: "id:approved" };
  let current = folder, acknowledgement = folder, deletes = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("oauth2/token")) return Response.json({ access_token: "fixture", expires_in: 3600 });
    if (url.endsWith("files/get_metadata")) return Response.json(current);
    if (url.endsWith("files/delete_v2")) {
      deletes++;
      assert.equal(JSON.parse(options.body).path, folder.id);
      return Response.json({ metadata: acknowledgement });
    }
    assert.fail(`Unexpected fixture request: ${url}`);
  });
  const lock = { assertHeld() {}, async assertOwned() {}, signal: new AbortController().signal };
  const api = dropboxTransport("fixture:fixture", { DROPBOX_APP_KEY: "fixture", DROPBOX_APP_SECRET: "fixture",
    DROPBOX_REFRESH_TOKEN: "fixture" }, lock, { dropbox_requests: 0 });
  const pin = await api.lookupFolder(key);
  assert.deepEqual(await api.deleteFolder(pin), pin);
  current = { ...folder, id: "id:replacement" };
  await assert.rejects(api.deleteFolder(pin), /changed or disappeared/);
  assert.equal(deletes, 1);
  current = folder;
  acknowledgement = { ...folder, id: "id:other" };
  await assert.rejects(api.deleteFolder(pin), /acknowledgement changed identity/);
  assert.equal(deletes, 2);
});

test("strict mirror journal rejects contradictory, reordered, truncated and aliased evidence", async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "mirror-journal-boundary-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, "original.jsonl"), alias = path.join(directory, "alias.jsonl");
  const plan = { kind: "retirement_mirror", schema_version: 2, deletes: [{ key: "history/file", preservation: { kind: "archive" } }] };
  const approved = digest(plan);
  const event = (event, fields = {}) => ({ event, at_utc: "2026-12-22T00:00:00Z", ...fields });
  const header = event("approved_schedule", { journal_schema_version: 1, plan: { report: plan, approvedSha256: approved },
    original_operation: { lock: { backend_pid: 1 } }, execution_approval: "reviewed" });
  const intent = event("mirror_delete_attempt", { key: "history/file" });
  const verified = event("mirror_delete_verified", { key: "history/file" });
  const completed = event("mirror_completed", { approved_sha256: approved });
  const failure = event("mirror_failed", { key: "history/file", error: "failed" });
  const write = (records, newline = true) => writeFile(filename, records.map(record => JSON.stringify(record)).join("\n") + (newline ? "\n" : ""));
  await write([header, intent]);
  assert.equal((await readMirrorJournal(filename, approved)).terminal, undefined);
  for (const records of [[header, verified, completed], [header, intent, intent], [header, intent, failure, completed],
    [header, intent, verified, completed, failure], [header, header], [header, intent, verified, verified]]) {
    await write(records);
    await assert.rejects(readMirrorJournal(filename, approved));
  }
  await write([header, intent, verified, completed], false);
  await assert.rejects(readMirrorJournal(filename, approved), /truncated/);
  await write([header, intent, verified, completed]);
  assert.equal((await readMirrorJournal(filename, approved)).terminal, "mirror_completed");
  await assert.rejects(assertDistinctEvidenceFiles(filename, path.join(directory, ".", "original.jsonl")), /alias/);
  await symlink(filename, alias);
  await assert.rejects(assertDistinctEvidenceFiles(filename, alias), /unaliased/);
  await unlink(alias);
  await link(filename, alias);
  await assert.rejects(assertDistinctEvidenceFiles(filename, alias), /unaliased/);
});

test("residual recovery rejects unknown files, directories and changed or missing retained content", async () => {
  const file = row(1), base = path.posix.dirname(file.key);
  const wire = ({ key, id, rev, size, hash }) => ({ key, id, rev, size, hash });
  const root = { key: base, id: "id:folder", size: 0, type: "directory" };
  const retained = { ...wire(row(2)), key: base + "/retained.parquet" };
  const absent = { ...row(3), kind: "parquet", preservation: { kind: "archive", path: "/fixture/absent", sha256: "a".repeat(64) } };
  const approved = { ...file, kind: "parquet", preservation: { kind: "archive", path: "/fixture/approved", sha256: "a".repeat(64) } };
  const mirrorPlan = { deferred: [approved, absent], affected_listings: { [base]: "approved" } };
  const plan = { already_absent: [absent], inventories: { [base]: { root, entries: [wire(file), retained] } } };
  const actions = [{ type: "batch", rows: [approved] }];
  const check = (entries, records = [], current = null) => verifyObservedSchedule({ inventoryFolder: async () => ({ root, entries }) },
    { plan, actions, records, current }, mirrorPlan, { assertOwned() {} });
  await check([wire(file), retained]);
  for (const entries of [[wire(file), retained, wire(row(4))], [wire(file), retained, { ...root, key: base + "/unknown" }],
    [wire(file)], [wire(file), { ...retained, rev: "b".repeat(9) }], [wire(file), retained, wire(absent)]]) {
    await assert.rejects(check(entries));
  }
  const current = { index: 0, absent: false };
  await check([retained], [current], current);
  await check([retained], [{ index: 0, absent: true }]);
  await assert.rejects(check([wire(file), retained], [{ index: 0, absent: true }]));
});

test("preparation publication evidence binds the exact intended checkpoint and operation", async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "checkpoint-evidence-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const plan = { input: { journal_path: "/r2/journal" }, chain: [], target: { bucket: "fixture" },
    source: { root_content_hash: "a".repeat(64) }, destination: "dropbox:history",
    predecessor: { checkpoint_sha256: "b".repeat(64) } };
  const mirrorOperation = { journal_path: "/mirror/journal", approved_sha256: "c".repeat(64) };
  const protectedState = { observations: {}, global_units: { observations_timeseries_latest: {}, observation_run_manifests: {} }, core: { verified: true } };
  const report = { kind: "retirement_checkpoint_publication", schema_version: 1, phase: "preparation",
    original_mirror: mirrorOperation, r2_retirement_evidence: { input: plan.input, chain: plan.chain },
    predecessor_checkpoint_sha256: plan.predecessor.checkpoint_sha256, input_checkpoint_sha256: plan.predecessor.checkpoint_sha256,
    target: plan.target, source: plan.source, destination: plan.destination, destination_root_id: "id:fixture", generation: "v3",
    operation: { owner: "r2_history_dropbox_backup", run_id: "fixture", logical_identity: "lock", acquired: true, outcome: "held" },
    checkpoint_sha256: createHash("sha256").update(stableJson(protectedState)).digest("hex"), checkpoint_state: protectedState,
    protected_checkpoint_sha256: protectedCheckpoint(protectedState), cleanup: null, previous_preparation: null };
  const reference = writeRetirementCheckpointEvidence(path.join(directory, "preparation.json"), report);
  const options = { plan, mirrorOperation, destinationRootId: "id:fixture", checkpointSha256: report.checkpoint_sha256 };
  assert.deepEqual(readRetirementCheckpointEvidence(reference, options), report);
  assert.deepEqual(readRetirementCheckpointEvidence(reference, { ...options, allowPending: true,
    checkpointSha256: plan.predecessor.checkpoint_sha256 }), report);
  assert.throws(() => readRetirementCheckpointEvidence(reference, { ...options, checkpointSha256: "e".repeat(64) }));
  assert.throws(() => readRetirementCheckpointEvidence(reference, { ...options, destinationRootId: "id:other" }));
  assert.throws(() => readRetirementCheckpointEvidence({ ...reference, sha256: "f".repeat(64) }, options));
  assert.throws(() => writeRetirementCheckpointEvidence(reference.path, report), /EEXIST/);
  const cleanup = { kind: "continuation", path: "/fixture/cleanup.json", sha256: "e".repeat(64) };
  const partial = { ...report, phase: "final", cleanup, previous_preparation: reference,
    input_checkpoint_sha256: report.checkpoint_sha256, retirement_converged: false };
  const partialReference = writeRetirementCheckpointEvidence(path.join(directory, "partial-final.json"), partial);
  const final = { ...partial, previous_final: partialReference, retirement_converged: true };
  const finalReference = writeRetirementCheckpointEvidence(path.join(directory, "final.json"), final);
  assert.deepEqual(readRetirementCheckpointEvidence(finalReference, { ...options, phase: "final", cleanup }), final);
  assert.throws(() => readRetirementCheckpointEvidence(finalReference, { ...options, phase: "final", cleanup: { ...cleanup, sha256: "f".repeat(64) } }));
});

test("original cleanup receipt binds the immutable plan, journal, target and provider inventory", async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "cleanup-receipt-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const upstream = path.join(directory, "upstream.jsonl"), planPath = path.join(directory, "plan.json");
  const journalPath = path.join(directory, "mirror.jsonl"), receiptPath = path.join(directory, "verify.json");
  await writeFile(upstream, "{}\n");
  const plan = { schema_version: 2, kind: "retirement_mirror", deletes: [], deferred: [], input: {
    journal_path: upstream, approved_sha256: "a".repeat(64) }, chain: [{ path: upstream, sha256: "b".repeat(64), plan_sha256: "a".repeat(64) }],
    source: { root_content_hash: "c".repeat(64) }, target: { bucket: "fixture" }, destination: "dropbox:fixture",
    destination_root_id: "id:fixture", predecessor: { checkpoint_sha256: "d".repeat(64) }, affected_listings: {}, provider_inventories: {} };
  const approved = digest(plan), envelope = { report: plan, approvedSha256: approved };
  await writeFile(planPath, JSON.stringify(envelope));
  const operation = { lock: { backend_pid: 1 } };
  const event = (event, fields) => ({ at_utc: "2026-12-22T00:00:00Z", event, ...fields });
  await writeFile(journalPath, [event("approved_schedule", { journal_schema_version: 1, plan: envelope,
    original_operation: operation, execution_approval: "reviewed" }), event("mirror_completed", { approved_sha256: approved })]
    .map(record => JSON.stringify(record)).join("\n") + "\n");
  const journal = await readMirrorJournal(journalPath, approved);
  const report = { schema_version: 1, kind: "retirement_mirror_cleanup_verification", observation_generation: generation.version, ok: true, checkpoint_converged: false,
    plan_path: planPath, plan_sha256: approved, journal_path: journalPath, journal_sha256: journal.journal_sha256, operation,
    verification_operation: { owner: "observation_retirement_mirror", run_id: "verify", lock: { backend_pid: 2 } },
    r2_retirement_evidence: { input: plan.input, chain: plan.chain }, destination: plan.destination, target: plan.target,
    source: plan.source, destination_root_id: plan.destination_root_id, checkpoint_sha256: plan.predecessor.checkpoint_sha256,
    inventories: {}, current_root_identity: { key: generation.observations_root_key },
    current_latest_identity: { key: generation.observations_timeseries_latest_key } };
  const check = async candidate => {
    const approvedSha256 = digest(candidate);
    await writeFile(receiptPath, JSON.stringify({ report: candidate, approvedSha256 }));
    return readMirrorCleanupReceipt(receiptPath, approvedSha256, journal);
  };
  assert.deepEqual(await check(report), report);
  await assert.rejects(check({ ...report, journal_sha256: "e".repeat(64) }));
  await assert.rejects(check({ ...report, target: { bucket: "other" } }));
  await assert.rejects(check({ ...report, destination_root_id: "id:other" }));
  await assert.rejects(check({ ...report, inventories: { unknown: null } }));
});

test("continuation journal admits durable interruption and rejects duplicate or post-terminal events", async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "continuation-journal-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = path.join(directory, "mirror.jsonl"), upstream = path.join(directory, "r2.jsonl"),
    planPath = path.join(directory, "plan.json"), journalPath = path.join(directory, "continuation.jsonl");
  await writeFile(original, "{}\n");
  await writeFile(upstream, "{}\n");
  const absent = { key: row(1).key, byte_size: 17, dropbox_hash: "b".repeat(64),
    preservation: { kind: "archive", path: "/fixture/file", sha256: "a".repeat(64) } };
  const mirrorApproval = "a".repeat(64);
  const report = { schema_version: 4, kind: "retirement_mirror_continuation", observation_generation: generation.version,
    original_mirror: { journal_path: original, journal_sha256: "b".repeat(64), approved_sha256: mirrorApproval, plan_sha256: mirrorApproval },
    r2_retirement_evidence: { input: { journal_path: upstream, approved_sha256: "c".repeat(64) },
      chain: [{ path: upstream, sha256: "d".repeat(64), plan_sha256: "c".repeat(64) }] },
    archive_root: "/fixture/archive", checkpoint: { sha256: "e".repeat(64) }, code_sha256: "f".repeat(64),
    current_root_identity: { key: generation.observations_root_key }, current_latest_identity: { key: generation.observations_timeseries_latest_key },
    deferred_keys_sha256: digest([{ key: absent.key, byte_size: absent.byte_size, dropbox_hash: absent.dropbox_hash }]),
    deferred_files: 1, scheduled_files: 0, already_absent_files: 1, scheduled_bytes: 0, already_absent_bytes: 17,
    schedule: [], already_absent: [absent], folders: [], inventories: { [path.posix.dirname(absent.key)]: null } };
  const approved = digest(report), envelope = { report, approvedSha256: approved };
  await writeFile(planPath, JSON.stringify(envelope));
  const event = (event, fields) => ({ at_utc: "2026-12-22T00:00:00Z", event, ...fields });
  const header = event("continuation_approved_schedule", { journal_schema_version: 2,
    plan_path: planPath, approved_sha256: approved, execution_approval: "reviewed",
    original_operation: { owner: "observation_retirement_mirror_continuation", run_id: "fixture", lock: { backend_pid: 1 } } });
  const completion = event("continuation_completed", { approved_sha256: approved, acknowledged_deletions: 0,
    reconciled_absent_files: 0, already_absent_files: 1 });
  const parse = async (records, newline = true) => {
    await writeFile(journalPath, records.map(record => JSON.stringify(record)).join("\n") + (newline ? "\n" : ""));
    return parseContinuationJournal(journalPath, approved, envelope, planPath);
  };
  assert.equal((await parse([header])).completed, false);
  assert.equal((await parse([header, completion])).completed, true);
  await assert.rejects(parse([header, header]));
  await assert.rejects(parse([header, completion, completion]));
  await assert.rejects(parse([header, event("action_absence_verified", { action: 0 }), completion]));
  await assert.rejects(parse([header, completion], false));
  await assert.rejects(parseContinuationJournal(original, approved, envelope, planPath), /alias/);
});

test("residual planning explains missing directories only from exact prior folder action records", async () => {
  const file = row(1);
  const nested = path.posix.dirname(file.key);
  const base = path.posix.dirname(nested);
  const root = { key: base, id: "id:base", size: 0, type: "directory" };
  const directory = { key: nested, id: "id:nested", size: 0, type: "directory" };
  const { key, id, rev, size, hash } = file;
  const wire = { key, id, rev, size, hash };
  const deferred = { ...file, kind: "parquet", preservation: { kind: "archive", path: "/fixture/approved", sha256: "a".repeat(64) } };
  const plan = { affected_listings: { [base]: "approved" }, deferred: [deferred], deletes: [], archive: { objects: [] },
    settled_quarantine: [], retained_file_keys: [], successor_manifests: [],
    provider_inventories: { [base]: { root, entries: [directory, wire] } } };
  const graph = { committed: [] };
  const checked = { observed: new Map([[key, { byte_size: size, dropbox_hash: hash }]]), manifestStates: new Map() };
  let inventory = { root, entries: [] };
  const observe = prior => observeDeferredSchedule({ inventoryFolder: async () => structuredClone(inventory) },
    plan, graph, checked, null, prior);
  const action = { type: "folder", folder: { root: directory, entries: [wire] }, rows: [deferred] };
  const completed = { index: 0, absent: true };
  const pending = { index: 0, absent: false };
  await assert.rejects(observe(null), /Unexplained missing provider identity/);
  await assert.rejects(observe({ state: { actions: [{ type: "batch", rows: [deferred] }], records: [completed], current: null } }),
    /Unexplained missing provider identity/);
  await assert.rejects(observe({ state: { actions: [action], records: [], current: null } }), /Unexplained missing provider identity/);
  await assert.rejects(observe({ state: { actions: [{ ...action, folder: { ...action.folder, root: { ...directory, id: "id:different" } } }],
    records: [completed], current: null } }), /Unexplained missing provider identity/);
  const prior = { state: { actions: [action], records: [completed], current: null } };
  assert.deepEqual((await observe(prior)).already_absent.map(item => item.key), [key]);
  assert.deepEqual((await observe({ state: { actions: [action], records: [pending], current: pending } })).already_absent.map(item => item.key), [key]);
  assert.deepEqual((await observe({ state: { actions: [], records: [], current: null }, previous: prior })).already_absent.map(item => item.key), [key]);
  inventory = { root, entries: [directory, wire] };
  const first = await observe(null);
  assert.equal(first.schedule.length, 1);
  assert.deepEqual(first.inventories[base].entries, [directory, wire]);
  inventory = { root, entries: [directory, { ...wire, rev: "b".repeat(9) }] };
  await assert.rejects(observe(null), /Unexplained provider inventory change/);
  inventory = { root, entries: [directory, { ...wire, hash: "f".repeat(64) }] };
  await assert.rejects(observe(null), /disagrees with independently checked mirror file/);
  inventory = { root, entries: [directory, wire, { ...directory, key: nested + "/unexpected", id: "id:other" }] };
  await assert.rejects(observe(null), /Unexpected Dropbox directory/);
});

test("supervised Dropbox validation aborts in-flight requests and refuses further calls", async t => {
  const signals = new EventEmitter();
  const capability = { assertHeld: async () => 42, close() {} };
  await assert.rejects(createSupervisedDropboxLockAdapter(new EventEmitter()).assertOwned(),
    /original-session capability is unavailable/);
  const lock = createSupervisedDropboxLockAdapter(signals, { originalOperation: capability });
  t.after(() => lock.close());
  assert.doesNotThrow(lock.assertHeld);
  let requestSignal;
  let started;
  const requestStarted = new Promise(resolve => { started = resolve; });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(url.endsWith("oauth2/token"));
    requestSignal = options.signal;
    started();
    return new Promise((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
  });
  const api = dropboxTransport("fixture:fixture", { DROPBOX_APP_KEY: "fixture", DROPBOX_APP_SECRET: "fixture",
    DROPBOX_REFRESH_TOKEN: "fixture" }, lock, { dropbox_requests: 0 });
  const request = api.rootIdentity();
  await requestStarted;
  signals.emit("SIGTERM");
  await assert.rejects(request, /SIGTERM/);
  assert.equal(requestSignal.aborted, true);
  assert.throws(lock.assertHeld, /SIGTERM/);
  await assert.rejects(lock.assertOwned(), /SIGTERM/);
  await assert.rejects(api.rootIdentity(), /SIGTERM/);
  lock.close();
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.equal(signals.listenerCount("SIGINT"), 0);
  const interrupted = createSupervisedDropboxLockAdapter(signals, { originalOperation: { assertHeld: async () => 42 } });
  signals.emit("SIGINT");
  assert.throws(interrupted.assertHeld, /SIGINT/);
  interrupted.close();
});

test("sync retirement evidence flags enforce paired digests and phase-specific admission", () => {
  const env = { UK_AQ_R2_HISTORY_VERSION: "v3", UK_AQ_DROPBOX_ROOT: "fixture", UK_AQ_R2_HISTORY_DROPBOX_DIR: "mirror" };
  const base = ["--source-root", "fixture:source", "--dest-root", "fixture:mirror"];
  const mirror = ["--retirement-mirror-journal", "/fixture/mirror.jsonl", "--retirement-mirror-sha256", "a".repeat(64),
    "--retirement-mirror-journal-sha256", "b".repeat(64)];
  const publication = ["--retirement-checkpoint-evidence-out", "/fixture/checkpoint.json"];
  const cleanup = ["--retirement-cleanup-receipt", "/fixture/cleanup.json", "--retirement-cleanup-sha256", "c".repeat(64)];
  const prep = ["--retirement-preparation-evidence", "/fixture/prep.json", "--retirement-preparation-sha256", "d".repeat(64)];
  const resume = ["--retirement-final-resume-evidence", "/fixture/resume.json", "--retirement-final-resume-sha256", "e".repeat(64)];
  const continuation = ["--retirement-continuation-receipt", "/fixture/continuation.json", "--retirement-continuation-sha256", "f".repeat(64)];
  const parse = flags => parseDropboxSyncArgs([...base, ...flags], env);
  const preparation = parse([...mirror, ...publication, "--no-prune-stale-parquet", ...prep]);
  assert.equal(preparation.retirement_preparation_evidence, prep[1]);
  assert.equal(preparation.retirement_preparation_sha256, prep[3]);
  const final = parse([...mirror, ...publication, ...cleanup, ...resume]);
  assert.equal(final.retirement_cleanup_receipt, cleanup[1]);
  assert.equal(final.retirement_cleanup_sha256, cleanup[3]);
  assert.equal(final.retirement_final_resume_evidence, resume[1]);
  assert.equal(final.retirement_final_resume_sha256, resume[3]);
  assert.equal(final.retirement_checkpoint_evidence_out, publication[1]);
  assert.doesNotThrow(() => parse([...mirror, ...publication, ...continuation, ...resume]));
  for (const flags of [cleanup, prep, resume, publication, [...mirror, ...cleanup], [...mirror, ...publication],
    [...mirror, ...publication, ...cleanup, ...continuation], [...mirror, ...publication, ...cleanup, ...prep],
    [...mirror, ...publication, "--no-prune-stale-parquet", ...resume],
    [...mirror, ...publication, "--no-prune-stale-parquet", ...cleanup],
    [...mirror, ...publication, "--no-prune-stale-parquet", ...prep.slice(0, 2)],
    [...mirror, ...publication, ...cleanup.slice(0, 2)],
    [...mirror, ...publication, ...cleanup, ...resume.slice(0, 2)],
    [...mirror, ...publication, ...cleanup.slice(0, 3), "bad"]]) {
    assert.throws(() => parse(flags), /Retirement|retirement authority|Checkpoint evidence/);
  }
});

test("retirement wrapper requires distinct new canonical output paths before execution", async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "retirement-output-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const args = { retirementMirrorJournal: path.join(directory, "mirror.jsonl"),
    inventoryReportOut: path.join(directory, "inventory.json"), backupReportOut: path.join(directory, "backup.json"),
    packPublisherReportOut: path.join(directory, "pack.json"), retirementCheckpointEvidenceOut: path.join(directory, "checkpoint.json") };
  assert.doesNotThrow(() => assertRetirementOutputPaths(args));
  assert.throws(() => assertRetirementOutputPaths({ ...args, retirementCheckpointEvidenceOut: args.backupReportOut }), /separate new canonical/);
  await mkdir(path.join(directory, "child"));
  assert.throws(() => assertRetirementOutputPaths({ ...args, retirementCheckpointEvidenceOut: directory + "/child/../backup.json" }), /separate new canonical/);
  await writeFile(args.inventoryReportOut, "existing");
  assert.throws(() => assertRetirementOutputPaths(args), /separate new canonical/);
  await unlink(args.inventoryReportOut);
  await symlink(directory, path.join(directory, "alias"));
  assert.throws(() => assertRetirementOutputPaths({ ...args, retirementCheckpointEvidenceOut: path.join(directory, "alias", "new.json") }), /separate new canonical/);
  await symlink(path.join(directory, "missing"), args.backupReportOut);
  assert.throws(() => assertRetirementOutputPaths(args), /separate new canonical/);
  assert.doesNotThrow(() => assertRetirementOutputPaths({ ...args, retirementMirrorJournal: null }));
});

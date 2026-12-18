import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { ancestorFolders, assertLinkedToMirrorContinuation, continuationBatches, exclusiveFolderActions } from "../scripts/operations/lib/uk_aq_retirement_mirror_continuation.mjs";
import { dropboxTransport, validateDropboxDeleteBatchOutcomes } from "../scripts/operations/lib/uk_aq_inactive_history_transport.mjs";
import { validateExplainedRetirementCheckpointProgress } from "../scripts/backup_r2/lib/retired_observation_checkpoint.mjs";
import { observationMonthStateShardKey } from "../scripts/backup_r2/lib/hierarchical_backup_v2.mjs";
import { buildDropboxSyncArguments, parseLockedHistoryBackupArgs } from "../scripts/backup_r2/uk_aq_run_locked_history_backup.mjs";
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
  const priorUnchanged = { month: "02", state_shard_key: observationMonthStateShardKey(rootPrefix, "2026", "02"),
    processed_source_month_hash: oldMonth, state_shard_hash: "c".repeat(64) };
  const baseRoot = {
    schema_version: 1, kind: "uk_aq_r2_history_backup_state_v2_root", backup_version: "v2", observation_generation: "v3",
    observations: { processed_source_root_hash: oldRoot, years: [{ year: "2026", processed_source_year_hash: oldYear,
      months: [previousSummary, priorUnchanged] }] },
    global_units: { observation_run_manifests: { state_shard_key: `${rootPrefix}/global/runs.json`,
      processed_source_hash: oldRun, state_shard_hash: "d".repeat(64) },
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
    predecessor: { root_content_hash: oldRoot }, source: { root_content_hash: nextRoot,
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
  const inventory = { observations: { source_root_hash: nextRoot, years: [{ year: "2026", content_hash: nextYear,
    months: [{ month: "01", manifest_key: "history/_manifests/year=2026/month=01/manifest.json", content_hash: nextMonth },
      { month: "02", manifest_key: "history/_manifests/year=2026/month=02/manifest.json", content_hash: oldMonth }] }] },
  };
  const options = { plan, stateRoot, stateRootPrefix: rootPrefix, inventory,
    observationsPrefix: "history", loadSourceMonthManifest: () => nextMonthManifest,
    loadInventoryMonth: () => sourceMonth, loadCheckpointMonth: () => currentText };
  await assert.doesNotReject(() => validateExplainedRetirementCheckpointProgress(options));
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
  const mirror = ["--retirement-mirror-journal", "/fixture/mirror.jsonl", "--retirement-mirror-sha256", "a".repeat(64)];
  const continuation = ["--retirement-continuation-receipt", "/fixture/continuation.json",
    "--retirement-continuation-sha256", "b".repeat(64)];
  const parsed = parseLockedHistoryBackupArgs([...required, ...mirror, ...continuation]);
  assert.equal(parsed.retirementMirrorJournal, "/fixture/mirror.jsonl");
  assert.equal(parsed.retirementContinuationReceipt, "/fixture/continuation.json");
  assert.throws(() => parseLockedHistoryBackupArgs([...required, ...mirror, ...continuation.slice(0, 2)]), /linked receipts/);
  assert.throws(() => parseLockedHistoryBackupArgs([...required, ...mirror, ...continuation, "--dry-run"]), /full normal backup/);
  assert.equal(parseLockedHistoryBackupArgs([...required, ...mirror]).pruneStaleParquet, true);
  const preparation = parseLockedHistoryBackupArgs([...required, ...mirror, "--no-prune-stale-parquet"]);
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

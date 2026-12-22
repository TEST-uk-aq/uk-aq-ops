import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectDiagnostics, createOrigin, main, parseRetirementArgs } from "../scripts/operations/uk_aq_retire_connector_observation_history.mjs";
import {
  applyRetirement, authenticateRetirementPlan, buildRetirementPlan, generation, verifyRetirement,
} from "../scripts/operations/lib/uk_aq_connector_history_retirement.mjs";
import { applyMirror, mirrorCheckpointKey, planMirror, readMirrorReceipt, verifyMirror, verifyMirrorBeforeBackup } from "../scripts/operations/lib/uk_aq_retirement_mirror.mjs";
import { planMirrorContinuation, applyMirrorContinuation, verifyMirrorContinuation, recoverMirrorContinuation, readMirrorContinuationReceipt, ancestorFolders } from "../scripts/operations/lib/uk_aq_retirement_mirror_continuation.mjs";
import { finishRetiredCheckpoint, reconcileRetiredCheckpoint, validateRetiredCheckpointAdmission, writeRetirementCheckpointEvidence, protectedCheckpoint } from "../scripts/backup_r2/lib/retired_observation_checkpoint.mjs";
import { pruneStaleParquetForUnit } from "../scripts/backup_r2/lib/stale_parquet_prune.mjs";
import { observationMonthStateShardKey, stableJson, emptyHierarchicalStateRoot, emptyObservationMonthState,
  buildHierarchicalInventoryRoot, buildObservationMonthInventoryShard, validateHierarchicalStateRoot } from "../scripts/backup_r2/lib/hierarchical_backup_v2.mjs";
import { observationPruneAuditMonthShardKey, emptyObservationPruneAuditMonthState } from "../scripts/backup_r2/lib/observation_prune_audit.mjs";
import { parseLockedHistoryBackupArgs, runLockedHistoryBackup } from "../scripts/backup_r2/uk_aq_run_locked_history_backup.mjs";
import { parseDropboxSyncArgs } from "../scripts/backup_r2/sync_history_to_dropbox.mjs";
import { observationsGlobalOperationLockIdentity, OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV } from "../workers/shared/uk_aq_r2_history_writer.mjs";
import { verifyBaseline } from "../scripts/operations/uk_aq_manage_observation_history_v3_publication.mjs";
import {
  createV3PublicationState, encodeV3PublicationState, v3PublicationOperation,
} from "../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import {
  buildObservationHistoryExactLeafIndexV3Latest,
} from "../workers/shared/uk_aq_observation_history_exact_leaf_index_v3.mjs";
import {
  buildObservationHistoryV3SteadyStatePartition,
} from "../workers/shared/uk_aq_observation_history_steady_state_writer_v3.mjs";
import {
  buildHistoryV2ConnectorManifest, buildHistoryV2ConnectorManifestKey,
  buildHistoryV2DayManifest, buildHistoryV2DayManifestKey,
} from "../workers/shared/uk_aq_r2_history_canonical.mjs";
import {
  buildR2HistoryV2ObservationsMonthManifest, buildR2HistoryV2ObservationsMonthManifestKey,
  buildR2HistoryV2ObservationsYearManifest, buildR2HistoryV2ObservationsYearManifestKey,
  buildR2HistoryV2ObservationsRootManifest, serializeR2HistoryV2ObservationsAggregateManifest,
} from "../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";

const prefix = generation.observations_prefix;
const writerSha = "a".repeat(40);
const writerWorktreeSha256 = "b".repeat(64);
const backedUpAtUtc = "2026-03-25T00:00:00.000Z";
const controlKey = generation.observations_publication_state_key;
const latestKey = generation.observations_timeseries_latest_key;
const rootKey = generation.observations_root_key;
const hash = (body, algorithm = "sha256") => createHash(algorithm).update(body).digest("hex");
const missing = key => Object.assign(new Error(`Fixture object absent: ${key}`), { status: 404 });

function makePartition(day, connectorId, pollutantCode, timeseriesId) {
  return buildObservationHistoryV3SteadyStatePartition({
    source: "prune_daily", targetWriterGitSha: writerSha, backedUpAtUtc,
    rows: [{ connector_id: connectorId, station_id: timeseriesId, timeseries_id: timeseriesId,
      pollutant_code: pollutantCode, observed_at_utc: `${day}T01:00:00.000Z`, value: 5, verification_status: null }],
  });
}

const janDay = "2025-01-01";
const otherDay = "2026-03-01";
const lastDay = "2026-04-01";
const retainedDay = "2026-03-02";
const partitions = [
  makePartition(janDay, 7, "pm25", 701),
  makePartition(otherDay, 7, "pm25", 701),
  makePartition(otherDay, 7, "pm10", 702),
  makePartition(otherDay, 8, "pm25", 801),
  makePartition(lastDay, 7, "pm25", 701),
  makePartition(retainedDay, 8, "no2", 802),
];
const additional = makePartition("2026-02-02", 7, "no2", 703);
const selectedAll = { connector_id: 7, all_dates: true, all_pollutants: true };

async function fixture(t, { canonical = partitions, latest = canonical, extra = [] } = {}) {
  const archiveRoot = await mkdtemp(path.join(os.tmpdir(), "retirement-"));
  t.after(async () => rm(archiveRoot, { recursive: true, force: true }));
  const journalDirectory = await realpath(await mkdtemp(path.join(os.tmpdir(), "retirement-journal-")));
  t.after(async () => rm(journalDirectory, { recursive: true, force: true }));
  const objects = new Map(), writes = [], controlTransitions = [], reads = [];
  const hooks = {};
  let owned = true;
  const json = payload => Buffer.from(JSON.stringify(payload, null, 2));
  const set = (key, body) => {
    const bytes = Buffer.from(body);
    objects.set(key, { key, body: bytes, etag: `"${hash(bytes, "md5")}"`, last_modified: backedUpAtUtc });
  };
  for (const partition of new Set([...canonical, ...latest, ...extra])) {
    const { canonical_pollutant_manifest: manifest, file_intents, v3_hierarchy } = partition;
    set(manifest.key, manifest.body);
    for (const entry of [...file_intents, ...v3_hierarchy.publication_objects]) set(entry.key, entry.body);
  }
  const days = Map.groupBy(canonical, partition => partition.scope.day_utc);
  const dayManifests = [];
  for (const [dayUtc, parts] of days) {
    const connectors = Map.groupBy(parts, partition => partition.scope.connector_id);
    const connectorManifests = [];
    for (const [connectorId, scoped] of connectors) {
      const manifest = buildHistoryV2ConnectorManifest({ domain: "observations", dayUtc, connectorId,
        manifestKey: buildHistoryV2ConnectorManifestKey(prefix, dayUtc, connectorId),
        pollutantManifests: scoped.map(part => part.canonical_pollutant_manifest.payload), writerGitSha: writerSha, backedUpAtUtc,
      });
      connectorManifests.push(manifest);
      set(manifest.manifest_key, json(manifest));
    }
    const day = buildHistoryV2DayManifest({ domain: "observations", dayUtc,
      manifestKey: buildHistoryV2DayManifestKey(prefix, dayUtc), connectorManifests, writerGitSha: writerSha, backedUpAtUtc,
    });
    dayManifests.push(day);
    set(day.manifest_key, json(day));
  }
  const years = [];
  for (const [year, days] of Map.groupBy(dayManifests, day => Number(day.day_utc.slice(0, 4)))) {
    const months = [];
    for (const [month, dayManifests] of Map.groupBy(days, day => day.day_utc.slice(5, 7))) {
      const payload = buildR2HistoryV2ObservationsMonthManifest({ basePrefix: prefix, year, month, dayManifests });
      const key = buildR2HistoryV2ObservationsMonthManifestKey(prefix, year, month);
      months.push({ year, month, manifest_key: key, content_hash: payload.content_hash });
      set(key, serializeR2HistoryV2ObservationsAggregateManifest(payload, { basePrefix: prefix }));
    }
    const payload = buildR2HistoryV2ObservationsYearManifest({ basePrefix: prefix, year, monthManifests: months });
    const key = buildR2HistoryV2ObservationsYearManifestKey(prefix, year);
    years.push({ year, manifest_key: key, content_hash: payload.content_hash });
    set(key, serializeR2HistoryV2ObservationsAggregateManifest(payload, { basePrefix: prefix }));
  }
  const payload = buildR2HistoryV2ObservationsRootManifest({ basePrefix: prefix, yearManifests: years });
  set(rootKey, serializeR2HistoryV2ObservationsAggregateManifest(payload, { basePrefix: prefix }));
  set(latestKey, buildObservationHistoryExactLeafIndexV3Latest({ scopedHierarchies: latest.map(part => part.v3_hierarchy) }).body);
  set(`${generation.core_prefix}/connectors.json`, "core reference");
  set(`${generation.timeseries_binding_index_prefix}/binding.json`, "protected binding");
  set(`${generation.timeseries_binding_pack_prefix}/pack.json`, "protected binding pack");
  const archive = async key => {
    const filename = path.join(archiveRoot, key);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, objects.get(key).body);
  };
  for (const key of objects.keys()) if (key.startsWith(prefix) && key.includes("/connector_id=7/")) await archive(key);
  const getOptional = async key => objects.get(key) ?? null;
  const origin = {
    target: { endpoint: "https://fixture.invalid", bucket: "memory", region: "auto" },
    tracking: false,
    getOptional,
    async get(key) {
      reads.push({ get: key });
      return await getOptional(key) ?? Promise.reject(missing(key));
    },
    async *list(prefix, delimiter) {
      reads.push({ list: prefix, delimiter });
      const common = new Set();
      for (const key of [...objects.keys()].filter(key => key.startsWith(prefix)).sort()) {
        const slash = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
        if (slash !== -1) {
          const common_prefix = key.slice(0, slash + 1);
          if (!common.has(common_prefix)) yield { common_prefix };
          common.add(common_prefix);
        } else {
          const object = objects.get(key);
          yield { key, size: object.body.length, etag: object.etag.slice(1, -1), last_modified: object.last_modified };
        }
      }
    },
    async assertOwned() { assert.ok(owned, "original lock lost"); },
    async putConditional(request) {
      const { key, body, if_match, if_none_match } = request;
      const before = objects.get(key);
      if (if_none_match ? before : before?.etag !== if_match) {
        throw Object.assign(new Error("conditional conflict"), { code: "R2_PRECONDITION_FAILED" });
      }
      await hooks.beforePut?.(request);
      set(key, body);
      writes.push(key);
      if (key === controlKey) controlTransitions.push(JSON.parse(body));
      await hooks.afterPut?.(request);
      return { etag: objects.get(key).etag };
    },
    async head(key) {
      const object = objects.get(key);
      return object ? { key, exists: true, bytes: object.body.length, etag: object.etag, last_modified: object.last_modified }
        : { key, exists: false };
    },
    async deleteObjects(keys) {
      await hooks.beforeDelete?.(keys);
      const failed = hooks.failDeletes?.(keys) ?? [];
      const deleted = keys.filter(key => !failed.includes(key));
      for (const key of deleted) {
        if (!hooks.keepDeletedObject?.(key)) assert.ok(objects.delete(key));
        writes.push(key);
      }
      return { deleted_keys: deleted, deleted_count: deleted.length,
        errors: failed.map(key => ({ key, code: "ServiceUnavailable" })) };
    },
  };
  const state = createV3PublicationState({
    r2: {}, assertOwned: origin.assertOwned, assertMutationOwnership: true, getObject: ({ key }) => origin.get(key),
    putConditional: origin.putConditional,
  });
  const build = (selection = selectedAll, reason = "Retire approved historical observations") => buildRetirementPlan({
    origin, selection, archiveRoot, reason, writerSha, writerWorktreeSha256,
  });
  const journalPath = envelope => path.join(journalDirectory, `retirement-${envelope.approvedSha256}.jsonl`);
  const recover = (envelope, options = {}) => buildRetirementPlan({
    origin, writerSha, writerWorktreeSha256, recovery: { journal_path: journalPath(envelope),
      source_sha256: envelope.approvedSha256, settlement_evidence: "Verified previous writes settled", ...options },
  });
  const verify = envelope => verifyRetirement({ origin, envelope, approvedSha256: envelope.approvedSha256 });
  const apply = (envelope, options = {}) => applyRetirement({
    origin, envelope, approvedSha256: envelope.approvedSha256, executionApproval: "Reviewed fixture maintenance",
    journalDirectory, writerSha, writerWorktreeSha256,
    operationIdentity: v3PublicationOperation({ owner: "fixture", runId: "run", nonce: "locked", writerGitSha: writerSha }),
    lockEvidence: { backend_pid: 123 }, ...options,
  });
  const journal = async envelope => (await readFile(journalPath(envelope), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { archiveRoot, archive, origin, objects, set, state, writes, hooks, controlTransitions, reads, build, verify, apply, journal, journalPath, recover,
    loseLock: () => { owned = false; } };
}

test("R2 scoped listing reads top-level metadata after nested prefixes and validates pagination", async t => {
  const base = `${prefix}/day_utc=2026-11-27/connector_id=`;
  const first = Array.from({ length: 8 }, (_, index) => `${base}${index + 1}/`);
  const last = `${base}9/`;
  const key = `${base}marker&test`;
  let defect;
  t.mock.method(globalThis, "fetch", async request => {
    const params = new URL(request).searchParams;
    assert.equal(params.get("prefix"), base);
    assert.equal(params.get("delimiter"), "/");
    const next = params.get("continuation-token") === "page2";
    const prefixes = next ? [last] : first;
    return new Response(`<?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
      ${prefixes.map(key => `<CommonPrefixes><Prefix>${key}</Prefix></CommonPrefixes>`).join("")}
      <Name>fixture</Name><KeyCount>${prefixes.length + Number(next) + Number(defect === "count")}</KeyCount>
      <IsTruncated>${!next}</IsTruncated><Prefix>${defect === "prefix" ? first[0] : base}</Prefix>
      ${defect === "malformed" ? "<unexpected>" : ""}
      ${next ? `<Contents><Key>${base}marker&amp;test</Key><Size>${defect === "size" ? "1.5" : "1"}</Size>
        <ETag>&quot;fixture&quot;</ETag><LastModified>${backedUpAtUtc}</LastModified></Contents><NextContinuationToken/>`
        : "<NextContinuationToken>page2</NextContinuationToken>"}</ListBucketResult>`);
  });
  const origin = createOrigin({ endpoint: "https://fixture.invalid", bucket: "fixture", region: "auto",
    access_key_id: "fixture", secret_access_key: "fixture" }, false, {},
  { assertOwned: async () => {}, assertHeld: () => {} }, collectDiagnostics(), "verify");
  assert.deepEqual(await Array.fromAsync(origin.list(base, "/")), [
    ...[...first, last].map(common_prefix => ({ common_prefix })),
    { key, size: 1, etag: "fixture", last_modified: backedUpAtUtc },
  ]);
  for (defect of ["count", "prefix", "malformed", "size"]) {
    await assert.rejects(Array.fromAsync(origin.list(base, "/")), /Invalid R2 admission listing/);
  }
});

test("all-dates planning discovers a committed connector missing from every other authority", async t => {
  const f = await fixture(t, { canonical: [...partitions, additional], latest: partitions });
  const { day_utc, connector_id } = additional.scope;
  const connectorKey = buildHistoryV2ConnectorManifestKey(prefix, day_utc, connector_id);
  const connectorPath = `/day_utc=${day_utc}/connector_id=${connector_id}/`;
  for (const key of f.objects.keys()) if (key.includes(connectorPath)) f.objects.delete(key);
  await rm(path.join(f.archiveRoot, path.dirname(connectorKey)), { recursive: true });
  await assert.rejects(f.build(), error => error.status === 404 && error.message.endsWith(connectorKey));
  assert.ok(f.reads.some(read => read.get === buildHistoryV2DayManifestKey(prefix, day_utc)));
  assert.deepEqual(f.writes, []);

  f.reads.length = 0;
  const explicit = await f.build({ connector_id, start_day: otherDay, end_day: otherDay, pollutants: ["pm25"] });
  assert.deepEqual(explicit.report.blockers, []);
  assert.ok(!f.reads.some(read => (read.get ?? read.list).includes(day_utc)));
});

test("all dates and pollutants, last connector/day/month/year, and strict baseline compatibility", async t => {
  const f = await fixture(t);
  const plan = await f.build();
  assert.deepEqual(plan.report.blockers, []);
  assert.equal(plan.report.selected_canonical.length, 4);
  assert.equal(plan.report.canonical_day_discovery, "all_committed_days");
  assert.ok(f.reads.some(read => read.get === buildHistoryV2DayManifestKey(prefix, retainedDay)));
  assert.ok(!f.reads.some(read => read.get?.includes(`/day_utc=${retainedDay}/connector_id=`)));
  assert.equal(plan.report.totals.selected_canonical_rows, 4);
  assert.ok(plan.report.intended_deletes.some(object => object.kind === "year"));
  assert.ok(plan.report.intended_deletes.some(object => object.kind === "month"));
  assert.ok(plan.report.intended_deletes.some(object => object.kind === "day"));
  assert.equal(plan.report.intended_puts.filter(object => object.key === latestKey).length, 1);
  assert.equal((await f.build()).approvedSha256, plan.approvedSha256);
  assert.equal((await f.verify(plan)).ok, false);
  assert.ok((await f.apply(plan)).ok);
  assert.deepEqual(f.writes, [...plan.report.intended_puts, ...plan.report.intended_deletes].map(item => item.key));
  f.reads.length = 0;
  assert.equal((await f.verify(plan)).ok, true);
  assert.ok(!f.reads.some(read => read.get === buildHistoryV2DayManifestKey(prefix, retainedDay)));
  const strict = await verifyBaseline({ state: f.state, getObject: ({ key }) => f.origin.get(key), prior: null });
  assert.equal(strict.proof.verified_scoped_roots, 2);
  const repeat = await f.build();
  assert.deepEqual(repeat.report.intended_puts, []);
  assert.deepEqual(repeat.report.intended_deletes, []);
  assert.ok((await f.verify(repeat)).ok);
  assert.ok((await f.apply(repeat)).no_op);
  await assert.rejects(f.apply(plan), /Stale approved plan/);
});

test("inclusive dates and one pollutant preserve the same connector/day sibling", async t => {
  const f = await fixture(t);
  const plan = await f.build({ connector_id: 7, start_day: otherDay, end_day: otherDay, pollutants: ["pm25"] });
  assert.deepEqual(plan.report.blockers, []);
  assert.equal(plan.report.selected_canonical.length, 1);
  assert.ok(plan.report.archive.objects.every(entry => entry.key.includes("/pollutant_code=pm25/")));
  assert.equal(plan.report.intended_puts[0].stage, "connector");
  assert.ok((await f.apply(plan)).ok);
  assert.ok((await f.verify(plan)).ok);
  assert.ok(f.objects.has(partitions[0].canonical_pollutant_manifest.key));
  assert.ok(f.objects.has(partitions[2].canonical_pollutant_manifest.key));
  assert.ok(!f.reads.some(read => read.get?.includes(retainedDay) ||
    (read.get?.startsWith(`${generation.observations_timeseries_index_prefix}/`) && !read.get.includes("pollutant_code=pm25")) ||
    read.list?.startsWith(generation.core_prefix) || read.list?.includes(retainedDay)));
});

test("missing selected objects, index/canonical disagreement and physical orphans", async t => {
  const f = await fixture(t, { latest: [...partitions.slice(1), additional] });
  const lost = partitions[1];
  f.objects.delete(lost.file_intents[0].key);
  f.objects.delete(lost.v3_hierarchy.scoped_manifest.key);
  f.objects.delete(lost.v3_hierarchy.aligned_source_manifest.key);
  const leaf = partitions[2].v3_hierarchy.publication_objects.find(object => /\/timeseries_id=/.test(object.key));
  assert.ok(leaf);
  f.objects.delete(leaf.key);
  const orphan = lost.file_intents[0].key.replace(/part-[0-9]+/, "part-99999");
  f.set(orphan, "archived orphan");
  await f.archive(orphan);
  const plan = await f.build();
  assert.deepEqual(plan.report.blockers, []);
  assert.equal(plan.report.membership_disagreements.length, 2);
  assert.ok(plan.report.missing.some(object => object.key === lost.file_intents[0].key));
  assert.ok(plan.report.missing.some(object => object.key === lost.v3_hierarchy.scoped_manifest.key));
  assert.ok(plan.report.missing.some(object => object.key === lost.v3_hierarchy.aligned_source_manifest.key));
  assert.ok(plan.report.missing.some(object => object.key === leaf.key));
  assert.ok(plan.report.intended_deletes.some(object => object.orphan && object.key === orphan));
  assert.ok((await f.apply(plan)).ok);
  assert.ok((await f.verify(plan)).ok);
});

test("archive loss, empty generation, and invalid selector fail closed", async t => {
  const f = await fixture(t);
  const key = partitions[1].file_intents[0].key;
  await rm(path.join(f.archiveRoot, key));
  const blocked = await f.build();
  assert.ok(blocked.report.archive.gaps.some(gap => gap.key === key));
  await assert.rejects(f.apply(blocked), /unresolved blockers/);
  const empty = await fixture(t, { canonical: [partitions[0]] });
  assert.ok((await empty.build()).report.blockers.some(blocker => blocker.reason === "empty_generation_not_supported"));
  for (const args of [
    ["--connector-id", "07"], ["--connector-id", "7", "--connector-id", "8"], ["--connector-id", "7", "--start-day", janDay],
  ]) {
    assert.throws(() => parseRetirementArgs(["plan", "--environment", "TEST", "--all-dates", "--all-pollutants",
      "--archive-root", "/tmp/archive", "--output-dir", "/tmp/out", "--reason", "test", ...args]));
  }
});

test("reviewed digest, approved target and revision, stale predecessor and explicit approval", async t => {
  const f = await fixture(t);
  const plan = await f.build();
  assert.throws(() => authenticateRetirementPlan(plan, "0".repeat(64)), /approval digest/);
  assert.throws(() => authenticateRetirementPlan({ ...plan, report: { ...plan.report, reason: "changed" } },
    plan.approvedSha256), /approval digest/);
  const filename = path.join(f.archiveRoot, "reviewed.json");
  await writeFile(filename, JSON.stringify({ report: plan.report, approvedSha256: plan.approvedSha256 }));
  await assert.rejects(main(["apply", "--environment", "TEST", "--plan", filename, "--approved-sha256",
    plan.approvedSha256], {}), /explicit --execution-approval/);
  await assert.rejects(f.apply(plan, { writerWorktreeSha256: "1".repeat(64) }), /target or writer revision differs/);
  await assert.rejects(f.apply(plan, { origin: { ...f.origin, target: { ...f.origin.target, bucket: "other" } } }),
    /target or writer revision differs/);
  const selected = plan.report.intended_deletes.find(entry => entry.kind === "exact_child");
  f.objects.set(selected.key, { ...f.objects.get(selected.key), etag: '"different-selected-etag"' });
  await assert.rejects(f.apply(plan), /Stale approved plan/);
  assert.deepEqual(f.writes, []);
});

test("tracking requires current strict authority and successful cleanup before marking clean", async t => {
  const f = await fixture(t);
  f.origin.tracking = true;
  assert.match((await f.build()).report.admission, /requires_operator_recovery/);
  await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
  const prior = await f.state.inspect();
  const incremental = { ...prior.value, verification_mode: "incremental", activation_evidence_sha256: "c".repeat(64) };
  f.set(controlKey, encodeV3PublicationState(incremental));
  const rejected = await f.build();
  assert.equal(rejected.report.admission, "incremental_retirement_unaccepted");
  await assert.rejects(f.apply(rejected), /incremental_retirement_unaccepted/);
  f.set(controlKey, encodeV3PublicationState(prior.value));
  const plan = await f.build();
  assert.equal(plan.report.admission, "tracked_strict");
  f.origin.tracking = false;
  assert.equal((await f.build()).report.admission, "tracking_disabled_with_existing_control");
  f.origin.tracking = true;
  f.hooks.beforeDelete = () => {
    const record = JSON.parse(f.objects.get(controlKey).body);
    assert.equal(record.state, "dirty");
    assert.equal(record.pending.prepared.plan_sha256, plan.approvedSha256);
  };
  assert.ok((await f.apply(plan)).ok);
  assert.equal((await f.state.inspect()).value.state, "clean");
  assert.deepEqual(f.controlTransitions.map(record => record.state), ["clean", "dirty", "dirty", "clean"]);
  assert.ok((await f.verify(plan)).ok);
});


test("orphan connector manifest and children stay separate from exact pollutant scope tuples", async t => {
  const f = await fixture(t, { extra: [additional] });
  const { day_utc: dayUtc, connector_id: connectorId } = additional.scope;
  const key = buildHistoryV2ConnectorManifestKey(prefix, dayUtc, connectorId);
  f.set(key, JSON.stringify(buildHistoryV2ConnectorManifest({ domain: "observations", dayUtc, connectorId,
    manifestKey: key, pollutantManifests: [additional.canonical_pollutant_manifest.payload],
    writerGitSha: writerSha, backedUpAtUtc }), null, 2));
  await f.archive(key);
  await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
  f.origin.tracking = true;
  const plan = await f.build({ connector_id: 7, start_day: dayUtc, end_day: dayUtc, pollutants: ["no2"] });
  assert.deepEqual(plan.report.blockers, []);
  assert.deepEqual(plan.report.scopes.map(scope => scope.pollutant_code), ["no2"]);
  assert.ok(plan.report.scopes[0].evidence.includes("orphan_connector"));
  assert.deepEqual(plan.report.intended_puts, []);
  assert.ok(plan.report.intended_deletes.some(entry => entry.key === key && !Object.hasOwn(entry, "scope_id")));
  assert.ok((await f.apply(plan)).ok);
  assert.ok((await f.verify(plan)).ok);
  assert.ok(f.writes.indexOf(key) < f.writes.indexOf(additional.canonical_pollutant_manifest.key));
});

test("last pollutant removes its connector while retaining another connector on the same day", async t => {
  const f = await fixture(t);
  const plan = await f.build({ connector_id: 7, start_day: otherDay, end_day: otherDay, all_pollutants: true });
  assert.deepEqual(plan.report.blockers, []);
  assert.equal(plan.report.selected_canonical.length, 2);
  assert.ok(plan.report.intended_deletes.some(item => item.kind === "connector"));
  assert.ok(plan.report.intended_puts.some(item => item.stage === "day"));
  assert.ok((await f.apply(plan)).ok);
  assert.ok((await f.verify(plan)).ok);
  assert.ok(f.objects.has(partitions[3].canonical_pollutant_manifest.key));
});

test("immutable and unknown keys block deletion in both strict admission paths", async t => {
  const f = await fixture(t);
  const revision = partitions[0].v3_hierarchy.scoped_manifest.key.replace(/manifest\.json$/,
    `_exact_v2/timeseries_id=000000701/revision=${"a".repeat(64)}.json`);
  f.set(revision, "unreferenced revision");
  f.set(`${prefix}/day_utc=${janDay}/connector_id=7/pollutant_code=pm25/unfamiliar.json`, "unknown");
  const alias = `${prefix}/day_utc=${janDay}/connector_id=07`;
  f.set(`${alias}/manifest.json`, "ambiguous connector");
  const assertBlocked = async () => {
    const plan = await f.build();
    assert.ok(plan.report.blockers.some(item => item.key === revision && item.reason === "revisioned_index_key_unsupported"));
    assert.ok(plan.report.blockers.some(item => item.reason === "unsupported_selected_key"));
    assert.ok(plan.report.blockers.some(item => item.key === `${alias}/` && item.reason === "unsupported_selected_connector_layout"));
    await assert.rejects(f.apply(plan), /unresolved blockers/);
  };
  await assertBlocked();
  await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
  f.origin.tracking = true;
  await assertBlocked();
  assert.deepEqual(f.writes, [controlKey]);
});

for (const failure of ["lock loss", "partial publication", "conditional conflict", "uncertain PUT", "physical cleanup"]) {
  test(`${failure} leaves recovery evidence and rejects reuse of the old approval`, async t => {
    const f = await fixture(t);
    await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
    f.origin.tracking = true;
    const plan = await f.build();
    const firstPut = plan.report.intended_puts[0].key;
    f.hooks.beforePut = async ({ key }) => {
      const journal = await f.journal(plan);
      assert.equal(journal[0].event, "approved_schedule");
      assert.equal(journal[0].original_operation.lock.backend_pid, 123);
      assert.equal(journal[0].plan.approvedSha256, plan.approvedSha256);
      assert.ok(journal.at(-1).keys.includes(key));
      if (failure === "partial publication" && key === rootKey) throw new Error(failure);
      if (failure === "conditional conflict" && key === latestKey) {
        throw Object.assign(new Error(failure), { code: "R2_PRECONDITION_FAILED" });
      }
    };
    f.hooks.afterPut = ({ key }) => {
      if (failure === "lock loss" && key === firstPut) f.loseLock();
      if (failure === "uncertain PUT" && key === latestKey) throw Object.assign(new Error(failure), { code: "R2_WRITE_AMBIGUOUS" });
    };
    let mixedBatch = false;
    f.hooks.failDeletes = keys => {
      if (failure !== "physical cleanup" || keys.length < 2) return [];
      mixedBatch = true;
      return [keys[0]];
    };
    const expected = failure === "physical cleanup" ? /did not verify absence/ : new RegExp(failure === "lock loss" ? "original lock lost" : failure);
    await assert.rejects(f.apply(plan), expected);
    assert.equal(JSON.parse(f.objects.get(controlKey).body).state, "dirty");
    const journal = await f.journal(plan);
    assert.equal(journal.at(-1).event, "failed");
    const outcomes = journal.filter(record => record.event === "mutation_outcome").at(-1).outcomes;
    if (failure === "physical cleanup") {
      assert.ok(mixedBatch);
      assert.ok(outcomes.some(item => item.status === "completed"));
      assert.ok(outcomes.some(item => item.status === "failed"));
    } else assert.equal(outcomes[0].status, failure === "conditional conflict" ? "failed" : "uncertain");
    if (failure !== "lock loss") {
      const verification = await f.verify(plan);
      assert.equal(verification.ok, false);
      assert.equal(verification.physical_absence, false);
      assert.equal(verification.logical_absence, ["uncertain PUT", "physical cleanup"].includes(failure));
      assert.equal(verification.publication_control_consistent, false);
    }
    await assert.rejects(f.apply(plan));
  });
}

test("initial untracked timeout preserves a durable non-replayable journal even if no origin bytes changed", async t => {
  const f = await fixture(t);
  const plan = await f.build();
  assert.equal(plan.report.admission, "strict_initial_untracked");
  f.hooks.beforePut = () => { throw new Error("network timeout"); };
  await assert.rejects(f.apply(plan), /network timeout/);
  assert.equal(await f.origin.getOptional(controlKey), null);
  assert.deepEqual(f.writes, []);
  const journal = await f.journal(plan);
  assert.deepEqual(journal[0].plan.report.intended_deletes, plan.report.intended_deletes);
  assert.equal(journal[0].execution_approval, "Reviewed fixture maintenance");
  assert.equal(journal.at(-2).outcomes[0].status, "uncertain");
  await assert.rejects(f.apply(plan), /EEXIST/);
});

test("changed archive and ETag predecessor reject revalidation before the first write", async t => {
  const f = await fixture(t);
  const plan = await f.build();
  const latest = f.objects.get(latestKey);
  latest.etag = '"provider-revision"';
  await assert.rejects(f.apply(plan), /Stale approved plan/);
  latest.etag = `"${hash(latest.body, "md5")}"`;
  const key = partitions[0].file_intents[0].key;
  await writeFile(path.join(f.archiveRoot, key), "changed archive");
  await assert.rejects(f.apply(plan), /Stale approved plan/);
  assert.deepEqual(f.writes, []);
});

test("changed final retained references block physical cleanup", async t => {
  const f = await fixture(t);
  await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
  f.origin.tracking = true;
  const plan = await f.build();
  const changed = plan.report.intended_puts.find(entry => entry.stage === "day").key;
  f.hooks.afterPut = ({ key }) => {
    if (key === latestKey) f.set(changed, "invalid changed parent");
  };
  f.hooks.beforeDelete = () => assert.fail("cleanup must wait for scoped predecessor verification");
  await assert.rejects(f.apply(plan), /JSON|manifest/i);
  assert.equal((await f.state.inspect()).value.state, "dirty");
  assert.equal((await f.journal(plan)).at(-1).stage, "pre_cleanup_verification");
});

test("successful per-key DELETE acknowledgement still requires independent HEAD absence", async t => {
  const f = await fixture(t);
  await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
  f.origin.tracking = true;
  const plan = await f.build();
  const key = plan.report.intended_deletes[0].key;
  f.hooks.keepDeletedObject = candidate => key === candidate;
  await assert.rejects(f.apply(plan), /did not verify absence/);
  assert.equal((await f.state.inspect()).value.state, "dirty");
  assert.ok((await f.verify(plan)).outstanding.includes(key));
  const outcome = (await f.journal(plan)).at(-2).outcomes.find(outcome => outcome.key === key);
  assert.deepEqual(outcome, { key, status: "uncertain", absent: false });
});

for (const tracking of [false, true]) {
  test(`recovery completes partial ancestor cleanup in ${tracking ? "tracked" : "untracked"} strict mode`, async t => {
    const f = await fixture(t);
    if (tracking) await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
    f.origin.tracking = tracking;
    const original = await f.build();
    const days = original.report.intended_deletes.filter(item => item.kind === "day");
    assert.equal(days.length, 2);
    f.hooks.failDeletes = keys => keys.includes(days[0].key) ? [days[0].key] : [];
    await assert.rejects(f.apply(original), /did not verify absence/);
    assert.ok(f.objects.has(days[0].key));
    assert.ok(!f.objects.has(days[1].key));
    const ordinary = await f.build();
    assert.ok(ordinary.report.blockers.some(item => item.key === days[0].key && item.reason === "uncommitted_day_manifest_in_selected_dates"));
    if (tracking) {
      await assert.rejects(verifyBaseline({ state: f.state, getObject: ({ key }) => f.origin.get(key),
        prior: await f.state.inspect(), settlement: "reviewed", scoped: true }), /canonical manifest outside the committed catalogue/);
    }
    const writes = f.writes.length;
    const extra = `${prefix}/day_utc=2026-04-05/connector_id=7/pollutant_code=pm25/part-99999.parquet`;
    f.set(extra, "unexpected selected object");
    await assert.rejects(f.recover(original), /Unexpected scoped object/);
    f.objects.delete(extra);
    const originalDay = f.objects.get(days[0].key);
    f.set(days[0].key, "different ancestor bytes");
    await assert.rejects(f.recover(original), /Scheduled cleanup identity changed/);
    f.objects.set(days[0].key, originalDay);
    await assert.rejects(f.recover(original, { source_sha256: "0".repeat(64) }), /approval digest/);
    const recovered = await f.recover(original);
    assert.equal(f.writes.length, writes);
    assert.notEqual(recovered.approvedSha256, original.approvedSha256);
    assert.deepEqual(recovered.report.intended_puts, []);
    assert.ok(recovered.report.intended_deletes.some(item => item.key === days[0].key));
    assert.ok(!recovered.report.intended_deletes.some(item => item.key === days[1].key));
    await assert.rejects(f.apply(recovered, { executionApproval: "" }), /Explicit reviewed execution approval/);
    await appendFile(f.journalPath(original), '{"event":"torn');
    await assert.rejects(f.apply(recovered), /Stale approved plan/);
    f.hooks.failDeletes = undefined;
    const fresh = await f.recover(original);
    assert.ok((await f.apply(fresh)).ok);
    assert.ok((await f.verify(fresh)).ok);
    if (tracking) assert.equal((await f.state.inspect()).value.state, "clean");
    const baseline = await verifyBaseline({ state: f.state, getObject: ({ key }) => f.origin.get(key),
      prior: await f.state.inspect(), settlement: "reviewed" });
    assert.equal(baseline.proof.closure_coverage, "generation");
    assert.deepEqual((await f.build()).report.intended_deletes, []);
  });

  test(`recovery conditionally publishes missing latest with final canonical authority in ${tracking ? "tracked" : "untracked"} strict mode`, async t => {
    const f = await fixture(t);
    if (tracking) await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
    f.origin.tracking = tracking;
    const original = await f.build();
    f.hooks.beforePut = ({ key }) => {
      if (key === latestKey) throw Object.assign(new Error("conditional conflict"), { code: "R2_PRECONDITION_FAILED" });
    };
    await assert.rejects(f.apply(original), /conditional conflict/);
    const latestBefore = f.objects.get(latestKey);
    f.set(latestKey, "unexpected latest");
    await assert.rejects(f.recover(original));
    f.objects.set(latestKey, latestBefore);
    const recovered = await f.recover(original);
    assert.deepEqual(recovered.report.intended_puts.map(item => item.key), [latestKey]);
    f.hooks.beforePut = ({ key, if_match }) => {
      if (key === latestKey) assert.equal(if_match, latestBefore.etag);
    };
    assert.ok((await f.apply(recovered)).ok);
    assert.ok((await f.verify(recovered)).ok);
  });
}

test("recovery closes a still-dirty control after settled cleanup without new object mutations", async t => {
  const f = await fixture(t);
  await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
  f.origin.tracking = true;
  const original = await f.build();
  f.hooks.beforePut = ({ key, body }) => {
    if (key === controlKey && JSON.parse(body).state === "clean") {
      throw Object.assign(new Error("uncertain clean write"), { code: "R2_WRITE_AMBIGUOUS" });
    }
  };
  await assert.rejects(f.apply(original), /uncertain clean write/);
  assert.equal((await f.verify(original)).physical_absence, true);
  const recovered = await f.recover(original);
  assert.deepEqual(recovered.report.intended_deletes, []);
  assert.deepEqual(recovered.report.intended_puts, []);
  const writes = f.writes.length;
  f.hooks.beforePut = undefined;
  assert.ok((await f.apply(recovered)).ok);
  assert.deepEqual(f.writes.slice(writes), [controlKey, controlKey, controlKey]);
  assert.ok((await f.verify(recovered)).ok);
});

test("recovery permits a fresh ordinary PLAN after a settled pre-mutation stop", async t => {
  const f = await fixture(t);
  const original = await f.build();
  f.hooks.beforePut = () => { throw new Error("stopped before dispatch"); };
  await assert.rejects(f.apply(original), /stopped before dispatch/);
  assert.deepEqual(f.writes, []);
  await assert.rejects(f.recover(original), /incomplete canonical publication/);
  const fresh = await f.build(selectedAll, "Retirement reapproved after verified pre-dispatch settlement");
  f.hooks.beforePut = undefined;
  assert.ok((await f.apply(fresh)).ok);
  assert.ok((await f.verify(fresh)).ok);
});

test("recovery refuses a partial canonical hierarchy", async t => {
  const f = await fixture(t);
  const original = await f.build();
  f.hooks.beforePut = ({ key }) => {
    if (key === rootKey) throw new Error("partial canonical publication");
  };
  await assert.rejects(f.apply(original), /partial canonical publication/);
  assert.ok(f.writes.length);
  await assert.rejects(f.recover(original), /incomplete canonical publication/);
});

test("recovery of a landed clean transition uses independent VERIFY only", async t => {
  const f = await fixture(t);
  await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
  f.origin.tracking = true;
  const original = await f.build();
  const get = f.origin.get;
  let unreadable = false;
  f.origin.get = key => {
    if (key === controlKey && unreadable) throw new Error("readback unavailable");
    return get(key);
  };
  f.hooks.afterPut = ({ key, body }) => {
    if (key === controlKey && JSON.parse(body).state === "clean") {
      unreadable = true;
      throw Object.assign(new Error("lost clean response"), { code: "R2_WRITE_AMBIGUOUS" });
    }
  };
  await assert.rejects(f.apply(original), /readback unavailable/);
  unreadable = false;
  const writes = f.writes.length;
  assert.ok((await f.verify(original)).ok);
  await assert.rejects(f.recover(original), /use VERIFY if already clean/);
  assert.equal(f.writes.length, writes);
});

async function mirrorFixture(t, selection = selectedAll) {
  const f = await fixture(t);
  const quarantineDirectory = await mkdtemp(path.join(os.tmpdir(), "mirror-quarantine-"));
  t.after(() => rm(quarantineDirectory, { recursive: true, force: true }));
  const objects = new Map([...f.objects].filter(([key]) => !key.startsWith(`${generation.observations_timeseries_index_prefix}/`))
    .map(([key, object]) => [key, Buffer.from(object.body)]));
  const set = (key, data) => objects.set(key, Buffer.isBuffer(data) ? data : Buffer.from(stableJson(data)));
  const checkpoint = emptyHierarchicalStateRoot(generation.backup_state_prefix, generation);
  const materialiseCheckpoint = source => {
    const root = JSON.parse(source.get(rootKey).body);
    checkpoint.observations.processed_source_root_hash = root.content_hash;
    checkpoint.observations.years = root.children.map(({ year, manifest_key, content_hash }) => ({ year: String(year),
      processed_source_year_hash: content_hash, months: JSON.parse(source.get(manifest_key).body).children.map(monthRef => {
        const month = monthRef.month;
        const value = JSON.parse(source.get(monthRef.manifest_key).body);
        const stateKey = observationMonthStateShardKey(generation.backup_state_prefix, year, month);
        const state = { ...emptyObservationMonthState(year, month), processed_source_month_hash: value.content_hash,
          days: value.children.map(day => ({ day_utc: day.day_utc, manifest_hash: day.manifest_hash, copied_at: backedUpAtUtc })) };
        return { year, month, value, stateKey, state };
      }) }));
    checkpoint.global_units.observations_timeseries_latest = { source_relative_path: latestKey,
      processed_source_sha256: hash(source.get(latestKey).body), byte_size: source.get(latestKey).body.length,
      copied_at: backedUpAtUtc, verified: true };
  };
  materialiseCheckpoint(f.objects);
  for (const year of checkpoint.observations.years) {
    year.months = year.months.map(({ month, value, stateKey, state }) => {
      set(stateKey, state);
      const audit = emptyObservationPruneAuditMonthState(year.year, month);
      audit.days = state.days.map(({ day_utc, manifest_hash }) => ({ day_utc, manifest_hash, last_successful_audit_at: backedUpAtUtc }));
      set(observationPruneAuditMonthShardKey(year.year, month), audit);
      return { month, state_shard_key: stateKey, state_shard_hash: hash(objects.get(stateKey)), processed_source_month_hash: value.content_hash };
    });
  }
  set(mirrorCheckpointKey, checkpoint);
  const actions = [];
  let failOn;
  const stat = key => objects.has(key) ? { Path: path.posix.basename(key), IsDir: false,
    ModTime: backedUpAtUtc, Size: objects.get(key).length,
    Hashes: { dropbox: hash(createHash("sha256").update(objects.get(key)).digest()) } } : null;
  const mirror = { target: "fixture:normal-mirror", stat,
    read(key) { assert.ok(objects.has(key), key); return objects.get(key).toString(); },
    list(base) { return [...objects.keys()].filter(key => key.startsWith(`${base}/`)).sort()
      .map(key => ({ ...stat(key), Path: key.slice(base.length + 1) })); },
    download(key, filename) { actions.push(`download:${key}`); return writeFile(filename, objects.get(key)); },
    remove(key) {
      if (key === failOn) throw new Error("fixture delete interrupted");
      assert.ok(objects.delete(key));
      actions.push(`delete:${key}`);
    },
  };
  const original = await f.build(selection);
  await f.apply(original);
  const verification = await f.verify(original);
  assert.ok(verification.ok);
  const options = { origin: f.origin, mirror, verification, quarantineDirectory,
    input: { journal_path: f.journalPath(original), approved_sha256: original.approvedSha256 } };
  return { ...f, mirror, mirrorObjects: objects, checkpoint, actions, options, makePlan: extra => planMirror({ ...options, ...extra }),
    applyPlan: (envelope, options = {}) => applyMirror({ origin: f.origin, mirror, verification, envelope,
      approvedSha256: envelope.approvedSha256, journalDirectory: path.dirname(f.journalPath(original)),
      operation: { lock: { backend_pid: 42 } }, executionApproval: "Reviewed fixture mirror cleanup", ...options }),
    failOn: key => { failOn = key; }, setMirror: set };
}

function normalMirrorPrune(f, day) {
  const base = `${prefix}/day_utc=${day}`;
  const destination = f.mirror.list(base);
  const source = [...f.objects].filter(([key]) => key.startsWith(`${base}/`));
  const manifestEntries = source.filter(([key]) => key.endsWith("manifest.json"))
    .map(([key, object]) => ({ relative_path: key.slice(base.length + 1), text: object.body.toString() }));
  for (const [key, object] of source) f.setMirror(key, object.body);
  const destinationManifestEntries = f.mirror.list(base).filter(row => row.Path.endsWith("manifest.json"))
    .map(row => ({ relative_path: row.Path, text: f.mirror.read(`${base}/${row.Path}`) }));
  return pruneStaleParquetForUnit({ unitRelativePath: base, destUnitPath: `fixture:${base}`, manifestEntries, destinationManifestEntries,
    actualFileEntries: destination, deleteFile: (_rclone, key) => f.mirror.remove(key.slice("fixture:".length)) });
}

for (const allPollutants of [false, true]) {
  test(`mirror convergence removes the reviewed ${allPollutants ? "connector" : "pollutant"} manifest before ordinary prune`, async t => {
    const f = await mirrorFixture(t, { connector_id: 7, start_day: otherDay, end_day: otherDay,
      ...(allPollutants ? { all_pollutants: true } : { pollutants: ["pm25"] }) });
    const plan = await f.makePlan();
    assert.deepEqual(plan.report.units.days, []);
    assert.ok(plan.report.deferred.length);
    assert.ok(plan.report.deletes.every(item => item.kind !== "parquet"));
    const connectorBase = `${prefix}/day_utc=${otherDay}/connector_id=7`;
    assert.deepEqual(Object.keys(plan.report.affected_listings), [allPollutants ? connectorBase : `${connectorBase}/pollutant_code=pm25`]);
    if (!allPollutants) {
      const annotated = await f.makePlan({ verification: { ...f.options.verification, diagnostics: { elapsed_ms: 999 } } });
      assert.equal(annotated.approvedSha256, plan.approvedSha256);
    }
    const obsolete = plan.report.deletes[0].key;
    const saved = f.mirrorObjects.get(obsolete);
    assert.throws(() => normalMirrorPrune(f, otherDay), { code: "MANIFEST_BACKED_DESTINATION_DIVERGENCE" });
    // The failed backup wrote new parents, so start the reviewed mirror action
    // from its still-accepted populated predecessor in a fresh fixture.
    const next = await mirrorFixture(t, plan.report.selection);
    const extra = `${prefix}/day_utc=${otherDay}/connector_id=7/pollutant_code=${allPollutants ? "extra" : "pm25"}/extra.json`;
    next.setMirror(extra, saved);
    await assert.rejects(next.makePlan(), /Unexplained destination key/);
    next.mirrorObjects.delete(extra);
    const reviewed = await next.makePlan();
    const applied = await next.applyPlan(reviewed);
    assert.ok(applied.ok);
    assert.equal((await readMirrorReceipt(applied.journal_path, reviewed.approvedSha256)).deletes.length, reviewed.report.deletes.length);
    assert.ok(!next.mirrorObjects.has(obsolete));
    const extraParquet = `${prefix}/day_utc=${otherDay}/connector_id=7/pollutant_code=${allPollutants ? "extra" : "pm25"}/part-99999.parquet`;
    next.setMirror(extraParquet, Buffer.from("unexpected orphan after receipt"));
    await assert.rejects(verifyMirrorBeforeBackup(reviewed.report, next.mirror), /Unexpected destination payload before backup/);
    next.mirrorObjects.delete(extraParquet);
    await assert.rejects(verifyMirrorBeforeBackup(reviewed.report, { ...next.mirror, continuationReady: true }),
      /retained destination manifest still references deferred Parquet/);
    for (const entry of reviewed.report.successor_manifests.filter(item => item.key.startsWith(`${prefix}/day_utc=${otherDay}/`))) {
      next.setMirror(entry.key, next.objects.get(entry.key).body);
    }
    await verifyMirrorBeforeBackup(reviewed.report, { ...next.mirror, continuationReady: true });
    assert.equal(next.actions.filter(action => action.startsWith("download:")).length, 0);
    assert.doesNotThrow(() => normalMirrorPrune(next, otherDay));
    assert.ok(next.mirrorObjects.has(partitions[3].canonical_pollutant_manifest.key));
  });
}

test("mirror convergence recovers partial exact cleanup and converges absent day, month and year checkpoint membership", async t => {
  const f = await mirrorFixture(t);
  const original = await f.makePlan();
  assert.ok(original.report.units.days.includes(janDay));
  assert.ok(original.report.units.months.includes("2025-01"));
  assert.ok(original.report.units.years.includes("2025"));
  const first = original.report.deletes[0].key, second = original.report.deletes[1].key;
  const checkpointBefore = f.mirrorObjects.get(mirrorCheckpointKey);
  f.failOn(second);
  await assert.rejects(f.applyPlan(original), /fixture delete interrupted/);
  assert.ok(!f.mirrorObjects.has(first));
  assert.ok(f.mirrorObjects.has(second));
  assert.deepEqual(f.mirrorObjects.get(mirrorCheckpointKey), checkpointBefore);
  await assert.rejects(f.applyPlan(original), /Stale approved mirror proposal/);
  const recovered = await f.makePlan({ settlement: "Reviewed fixture request settled" });
  const current = f.mirrorObjects.get(second);
  f.setMirror(second, Buffer.from("unexpected new bytes"));
  await assert.rejects(f.applyPlan(recovered), /manifest differs/);
  f.setMirror(second, current);
  f.failOn(null);
  const result = await f.applyPlan(recovered);
  assert.ok(result.ok);
  const plan = await readMirrorReceipt(result.journal_path, recovered.approvedSha256);
  assert.ok(!plan.deletes.some(entry => entry.key === first));
  assert.ok(plan.settled_quarantine.some(entry => entry.key === first));
  for (const day of plan.units.days) {
    const base = `${prefix}/day_utc=${day}`;
    const deferred = plan.deferred.filter(entry => entry.key.startsWith(`${base}/`));
    assert.deepEqual(f.mirror.list(base).map(row => `${base}/${row.Path}`).sort(), deferred.map(entry => entry.key).sort());
    // The continuation retires this independently preserved subtree before the checkpoint owner runs.
    for (const entry of deferred) f.mirror.remove(entry.key);
    assert.deepEqual(f.mirror.list(base), []);
  }
  normalMirrorPrune(f, otherDay);
  const stateRoot = JSON.parse(f.mirror.read(mirrorCheckpointKey));
  const currentRoot = JSON.parse(f.objects.get(rootKey).body);
  const yearManifests = currentRoot.children.map(ref => ({ ...ref, monthRefs: JSON.parse(f.objects.get(ref.manifest_key).body).children }));
  const inventory = { observations: { source_root_hash: currentRoot.content_hash, years: yearManifests.map(ref => ({ year: String(ref.year), months: ref.monthRefs })) },
    global_units: { observations_timeseries_latest: { sha256: hash(f.objects.get(latestKey).body) } } };
  const retirement = await validateRetiredCheckpointAdmission({ plan, inventory, stateRoot, checkpointSha256: hash(checkpointBefore),
    loadMonth: month => { const { content_hash, children } = JSON.parse(f.objects.get(month.manifest_key).body);
      return { source_month_hash: content_hash, days: children }; } });
  const order = [];
  const read = key => f.mirrorObjects.has(key) ? JSON.parse(f.mirror.read(key)) : null;
  const write = (key, payload) => { order.push(key); f.setMirror(key, payload); return { hash: hash(f.mirrorObjects.get(key)) }; };
  const completion = { retirement, stateRoot, stateRootPrefix: generation.backup_state_prefix,
    sourceHash: currentRoot.content_hash, read, write,
    copyRoot() {
      order.push(rootKey);
      for (const item of plan.successor_manifests) f.setMirror(item.key, f.objects.get(item.key).body);
    },
    writeRoot(payload) { write(mirrorCheckpointKey, payload); },
  };
  assert.throws(() => finishRetiredCheckpoint({ ...completion, stateRoot: structuredClone(stateRoot),
    write() { throw new Error("child write failed"); } }), /child write failed/);
  assert.deepEqual(f.mirrorObjects.get(mirrorCheckpointKey), checkpointBefore);
  assert.deepEqual(order, []);
  f.setMirror(latestKey, f.objects.get(latestKey).body);
  stateRoot.global_units.observations_timeseries_latest.processed_source_sha256 = hash(f.objects.get(latestKey).body);
  stateRoot.global_units.observations_timeseries_latest.byte_size = f.objects.get(latestKey).body.length;
  finishRetiredCheckpoint(completion);
  assert.equal(order.at(-2), rootKey);
  assert.equal(order.at(-1), mirrorCheckpointKey);
  assert.ok(order.some(key => key.includes("observation_prune_audit")));
  assert.ok((await verifyMirror({ origin: f.origin, mirror: f.mirror, plan })).ok);
  assert.deepEqual((await f.makePlan()).report.deletes, []);
});

test("mirror convergence blocks changed source, contradictory archive and unapproved quarantine", async t => {
  const f = await mirrorFixture(t);
  await assert.rejects(f.makePlan({ quarantineDirectory: null }), /Independent quarantine/);
  const plan = await f.makePlan();
  const entry = [...plan.report.deletes, ...plan.report.deferred].find(item => item.preservation.kind === "archive");
  const bytes = await readFile(entry.preservation.path);
  await writeFile(entry.preservation.path, "contradictory archive");
  await assert.rejects(f.makePlan(), /Archive contradicts/);
  await writeFile(entry.preservation.path, bytes);
  f.set(rootKey, "changed source");
  await assert.rejects(f.applyPlan(plan), /Current R2 retirement verification failed/);
  assert.deepEqual(f.actions, []);
});

test("mirror convergence removes an absent day's checkpoint and audit entries from a retained month", async () => {
  const statePrefix = generation.backup_state_prefix;
  const monthKey = observationMonthStateShardKey(statePrefix, "2026", "03");
  const auditKey = observationPruneAuditMonthShardKey("2026", "03");
  const removedDay = "2026-03-01", keptDay = "2026-03-02";
  const monthHash = "a".repeat(64), newRoot = "b".repeat(64), latestHash = "c".repeat(64);
  const kept = { day_utc: keptDay, manifest_hash: "d".repeat(64), copied_at: backedUpAtUtc };
  const removed = { ...kept, day_utc: removedDay };
  const state = { ...emptyObservationMonthState("2026", "03"), days: [removed, kept], processed_source_month_hash: monthHash };
  const audit = { ...emptyObservationPruneAuditMonthState("2026", "03"), days: [removed, kept].map(({ day_utc, manifest_hash }) =>
    ({ day_utc, manifest_hash, last_successful_audit_at: backedUpAtUtc })) };
  const stateRoot = emptyHierarchicalStateRoot(statePrefix, generation);
  const summary = { month: "03", state_shard_key: monthKey, state_shard_hash: hash(stableJson(state)), processed_source_month_hash: monthHash };
  stateRoot.observations.years = [{ year: "2026", processed_source_year_hash: monthHash, months: [summary] }];
  const plan = { units: { days: [removedDay], months: [], years: [] }, source: { root_content_hash: newRoot,
    latest_global: { sha256: latestHash } }, predecessor: { checkpoint_sha256: "old" } };
  const inventory = { observations: { source_root_hash: newRoot, years: [{ year: "2026", months: [{ month: "03", content_hash: monthHash }] }] },
    global_units: { observations_timeseries_latest: { sha256: latestHash } } };
  const admit = days => validateRetiredCheckpointAdmission({ plan, stateRoot, inventory, checkpointSha256: "old",
    loadMonth: () => ({ source_month_hash: monthHash, days }) });
  await assert.rejects(admit([removed, kept]), /Retired day remains in inventory/);
  const objects = new Map([[monthKey, state], [auditKey, audit]]);
  const writes = [];
  reconcileRetiredCheckpoint({ retirement: await admit([kept]), stateRoot, stateRootPrefix: statePrefix, read: key => objects.get(key),
    write(key, payload) { writes.push(key); objects.set(key, payload); return { hash: hash(stableJson(payload)) }; } });
  assert.deepEqual(writes, [monthKey, auditKey]);
  assert.deepEqual(objects.get(monthKey).days, [kept]);
  assert.equal(objects.get(monthKey).processed_source_month_hash, monthHash);
  assert.equal(summary.state_shard_hash, hash(stableJson(objects.get(monthKey))));
  assert.deepEqual(objects.get(auditKey).days.map(entry => entry.day_utc), [keptDay]);
});


test("mirror convergence receipt reaches only the regular locked backup checkpoint owner", () => {
  const args = ["--source-root", "uk_aq_r2:fixture", "--dest-root", "uk_aq_dropbox:fixture/mirror",
    "--inventory-report-out", "/fixture/inventory.json", "--backup-report-out", "/fixture/backup.json"];
  const approved = "a".repeat(64);
  const receipt = ["--retirement-mirror-journal", "/fixture/mirror.jsonl", "--retirement-mirror-sha256", approved, "--retirement-mirror-journal-sha256", "c".repeat(64)];
  assert.throws(() => parseLockedHistoryBackupArgs([...args, ...receipt, "--force-prune-recheck"]), /full normal backup/);
  assert.throws(() => parseLockedHistoryBackupArgs([...args, ...receipt, "--max-days-per-run", "1"]), /full normal backup/);
  const identity = observationsGlobalOperationLockIdentity();
  const keys = OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV;
  const env = { UK_AQ_R2_HISTORY_VERSION: "v3", UK_AQ_DROPBOX_ROOT: "fixture", UK_AQ_R2_HISTORY_DROPBOX_DIR: "mirror",
    [keys.held]: "true",
    [keys.owner]: "r2_history_dropbox_backup", [keys.runId]: "fixture-mirror",
    [keys.logicalIdentity]: identity.logical_identity, [keys.classId]: String(identity.class_id), [keys.objectId]: String(identity.object_id),
    [keys.nonce]: "fixture-mirror-lock", [keys.acquired]: "true", [keys.waitMs]: "0", [keys.outcome]: "held" };
  const continuation = ["--retirement-continuation-receipt", "/fixture/continuation.json",
    "--retirement-continuation-sha256", "b".repeat(64)];
  const invoke = (options, pack = false) => {
    const calls = [];
    const packArgs = pack ? ["--timeseries-binding-backup-mode", "pack", "--allow-experimental-pack-only"] : [];
    const result = runLockedHistoryBackup({ args: parseLockedHistoryBackupArgs([...args, ...packArgs, ...options], env), env,
      run: (_cmd, argv, childOptions) => {
        assert.equal(childOptions.env[keys.owner], "r2_history_dropbox_backup");
        assert.equal(childOptions.env[keys.nonce], env[keys.nonce]);
        calls.push(argv);
        return { status: 0 };
      }, log() {} });
    assert.equal(calls.length, pack ? 3 : 2);
    if (pack) assert.ok(calls[0][0].endsWith("publish_timeseries_binding_backup_packs.mjs"));
    assert.ok(calls.at(-2)[0].endsWith("build_backup_inventory.mjs"));
    assert.ok(calls.at(-1)[0].endsWith("sync_history_to_dropbox.mjs"));
    for (const earlier of calls.slice(0, -1)) {
      assert.ok(!earlier.includes(receipt[0]) && !earlier.includes(continuation[0]) && !earlier.includes("--no-prune-stale-parquet"));
    }
    const sync = calls.at(-1).slice(1);
    return { result, sync, parsed: parseDropboxSyncArgs(sync, env) };
  };
  const ordinary = invoke([]);
  assert.equal(ordinary.parsed.prune_stale_parquet, true);
  assert.equal(ordinary.parsed.retirement_mirror_journal, undefined);
  assert.equal(ordinary.parsed.retirement_continuation_receipt, undefined);
  assert.equal(ordinary.parsed.max_days_per_run, 0);
  assert.equal(ordinary.result.retirement_preparation, undefined);

  const ordinaryPacked = invoke([], true);
  assert.equal(ordinaryPacked.parsed.timeseries_binding_backup_mode, "pack");
  assert.equal(ordinaryPacked.parsed.prune_stale_parquet, true);
  assert.equal(ordinaryPacked.parsed.retirement_mirror_journal, undefined);

  const publication = ["--retirement-checkpoint-evidence-out", "/fixture/checkpoint-evidence.json"];
  const preparation = invoke([...receipt, ...publication, "--no-prune-stale-parquet"], true);
  assert.equal(preparation.parsed.prune_stale_parquet, false);
  assert.equal(preparation.parsed.retirement_mirror_journal, receipt[1]);
  assert.equal(preparation.parsed.retirement_mirror_sha256, approved);
  assert.equal(preparation.parsed.retirement_continuation_receipt, undefined);
  assert.equal(preparation.result.retirement_preparation, true);
  assert.equal(preparation.result.complete, false);

  const final = invoke([...receipt, ...publication, ...continuation], true);
  assert.equal(final.parsed.prune_stale_parquet, true);
  assert.equal(final.parsed.retirement_mirror_journal, receipt[1]);
  assert.equal(final.parsed.retirement_mirror_sha256, approved);
  assert.equal(final.parsed.retirement_continuation_receipt, continuation[1]);
  assert.equal(final.parsed.retirement_continuation_sha256, continuation[3]);
  assert.equal(final.result.retirement_preparation, undefined);
  assert.equal(final.result.observations_global_operation_lock.run_id, env[keys.runId]);

  assert.throws(() => parseLockedHistoryBackupArgs([...args, ...receipt, ...continuation.slice(0, -1), "invalid"], env), /linked receipts/);
  assert.throws(() => parseDropboxSyncArgs(final.sync.map(value => value === continuation[3] ? "invalid" : value), env), /completed journal/);
  assert.throws(() => parseDropboxSyncArgs([...ordinary.sync, "--retirement-continuation-receipt", "--no-prune-stale-parquet"], env), /requires a value/);
  assert.throws(() => parseLockedHistoryBackupArgs([...args, ...receipt, "--generation", "v2"], env), /requires generation v3/);
  let spawned = false;
  assert.throws(() => runLockedHistoryBackup({ args: parseLockedHistoryBackupArgs([...args, ...receipt, ...publication, ...continuation], env),
    env: { ...env, UK_AQ_R2_HISTORY_VERSION: "v2" }, run() { spawned = true; return { status: 0 }; }, log() {} }), /requires generation v3/);
  assert.equal(spawned, false);
});

test("schema v4 continuation plans, applies, verifies and reauthenticates a prepared fixture", async t => {
  const f = await mirrorFixture(t, { connector_id: 7, start_day: otherDay, end_day: otherDay, pollutants: ["pm25"] });
  // An in-memory provider retaining empty directories after exact-file cleanup.
  const directories = ancestorFolders([...f.mirrorObjects.keys()]);
  const directoryRow = key => ({ key, id: "id:" + hash(key), size: 0, type: "directory" });
  const fileRow = key => {
    const stat = f.mirror.stat(key);
    return stat && { key, id: "id:" + hash(key), rev: hash(f.mirrorObjects.get(key)).slice(0, 12), size: stat.Size, hash: stat.Hashes.dropbox };
  };
  let rootId = "id:fixture-provider";
  let folderDeletes = 0;
  const api = {
    rootIdentity: async () => ({ folder_id: rootId }),
    head: async key => fileRow(key),
    read: async key => f.mirror.read(key),
    lookupFolder: async key => directories.has(key) ? directoryRow(key) : null,
    async inventoryFolder(base) {
      if (!directories.has(base)) return null;
      return { root: directoryRow(base), entries: [
        ...[...directories].filter(key => key.startsWith(base + "/")).map(directoryRow),
        ...[...f.mirrorObjects.keys()].filter(key => key.startsWith(base + "/")).map(fileRow),
      ] };
    },
    async deleteFolder(folder) {
      folderDeletes++;
      for (const key of [...directories]) if (key === folder.key || key.startsWith(folder.key + "/")) directories.delete(key);
      for (const key of [...f.mirrorObjects.keys()]) if (key.startsWith(folder.key + "/")) f.mirrorObjects.delete(key);
      return folder;
    },
  };
  f.mirror.api = api;
  const original = await f.makePlan();
  const cleaned = await f.applyPlan(original);
  const mirrorJournalPath = cleaned.journal_path;
  const mirrorJournalSha256 = hash(await readFile(mirrorJournalPath));
  const directory = path.dirname(mirrorJournalPath);
  for (const item of original.report.successor_manifests) f.setMirror(item.key, f.objects.get(item.key).body);

  const inventoryPrefix = generation.backup_inventory_prefix;
  const currentRoot = JSON.parse(f.objects.get(rootKey).body);
  const years = currentRoot.children.map(year => ({ ...year, months: JSON.parse(f.objects.get(year.manifest_key).body).children.map(month => {
    const manifest = JSON.parse(f.objects.get(month.manifest_key).body);
    const inventory_shard_key = `${inventoryPrefix}/observations/${year.year}-${month.month}.json`;
    const shard = buildObservationMonthInventoryShard({ observationsPrefix: prefix, year: String(year.year),
      month: month.month, sourceMonthManifestKey: month.manifest_key, sourceMonthHash: month.content_hash,
      days: manifest.children.map(day => ({ ...day, manifest_file_hash: hash(f.objects.get(day.manifest_key).body),
        manifest_size: f.objects.get(day.manifest_key).body.length })) });
    f.set(inventory_shard_key, stableJson(shard));
    return { ...month, inventory_shard_key };
  }) }));
  const inventory = { ...buildHierarchicalInventoryRoot({ observationsRootManifestKey: rootKey, observationsRootHash: currentRoot.content_hash,
    years, runManifestInventoryShardKey: inventoryPrefix + "/run.json", runManifestInventoryShardHash: "a".repeat(64),
    runManifestUnitCount: 0, latestTimeseries: { relative_path: latestKey, sha256: hash(f.objects.get(latestKey).body),
      byte_size: f.objects.get(latestKey).body.length } }),
    observation_generation: generation.version, core: { source_prefix: generation.core_prefix, inventory_shard_key: inventoryPrefix + "/core.json" },
    timeseries_binding: { source_manifest_root_key: generation.timeseries_binding_index_prefix + "/_manifests/root.json",
      inventory_root_key: inventoryPrefix + "/binding.json", ranges: [] } };
  f.set(inventoryPrefix + "/root.json", stableJson(inventory));
  const checkpointText = f.mirror.read(mirrorCheckpointKey);
  const checkpointState = JSON.parse(checkpointText);
  const mirrorEnvelope = JSON.parse((await readFile(mirrorJournalPath, "utf8")).split("\n")[0]);
  const mirrorOperation = { journal_path: mirrorJournalPath, journal_sha256: mirrorJournalSha256,
    approved_sha256: original.approvedSha256, plan_sha256: original.approvedSha256, operation: mirrorEnvelope.original_operation };
  const preparationEvidence = writeRetirementCheckpointEvidence(path.join(directory, "prepared.json"), {
    kind: "retirement_checkpoint_publication", schema_version: 1, phase: "preparation", original_mirror: mirrorOperation,
    r2_retirement_evidence: { input: original.report.input, chain: original.report.chain },
    target: original.report.target, source: original.report.source, destination: original.report.destination,
    destination_root_id: rootId, generation: "v3", operation: { owner: "r2_history_dropbox_backup", run_id: "fixture-prep",
      logical_identity: "fixture-lock", acquired: true, outcome: "held" },
    predecessor_checkpoint_sha256: original.report.predecessor.checkpoint_sha256,
    input_checkpoint_sha256: hash(checkpointText), checkpoint_sha256: hash(checkpointText), checkpoint_state: checkpointState,
    protected_checkpoint_sha256: protectedCheckpoint(validateHierarchicalStateRoot(checkpointState, generation.backup_state_prefix, generation)),
    inventory_sha256: hash(stableJson(inventory)), cleanup: null, previous_preparation: null,
  });
  // Count exact checkpoint child reads at the public PLAN boundary.
  const shardReads = [];
  const readMirror = f.mirror.read;
  f.mirror.read = key => { if (key.startsWith(generation.backup_state_prefix + "/") && key !== mirrorCheckpointKey) shardReads.push(key); return readMirror(key); };
  const args = { origin: f.origin, mirror: f.mirror, api, mirrorJournalPath,
    mirrorApprovedSha256: original.approvedSha256, mirrorJournalSha256, diagnostics: { dropbox_requests: 0 } };
  const fast = await planMirrorContinuation(args);
  const unaffected = checkpointState.observations.years.find(year => year.year === "2025").months[0].state_shard_key;
  assert.ok(shardReads.length > 0);
  assert.ok(!shardReads.includes(unaffected));
  shardReads.length = 0;
  const planned = await planMirrorContinuation({ ...args, preparationEvidence });
  assert.ok(shardReads.includes(unaffected));
  const envelope = { report: planned.report, approvedSha256: planned.approvedSha256 };
  assert.equal(envelope.report.schema_version, 4);
  assert.deepEqual(envelope.report.preparation_evidence, preparationEvidence);
  assert.ok(envelope.report.folders.length > 0);
  assert.ok(envelope.report.inventories[envelope.report.folders[0].root.key]);
  assert.notEqual(fast.approvedSha256, planned.approvedSha256);
  const planPath = path.join(directory, "continuation-plan.json");
  await writeFile(planPath, JSON.stringify(envelope));
  const operation = { owner: "observation_retirement_mirror_continuation", run_id: "fixture-apply", lock: { backend_pid: 42 } };
  const applied = await applyMirrorContinuation({ ...args, envelope, approvedSha256: envelope.approvedSha256,
    executionApproval: "fixture reviewed", journalDirectory: directory, operation, planPath });
  assert.ok(applied.ok);
  assert.equal(folderDeletes, envelope.report.folders.length);
  const verifiedArgs = { ...args, envelope, approvedSha256: envelope.approvedSha256, journalPath: applied.journal_path, planPath,
    operation: { ...operation, run_id: "fixture-recover" }, verificationOperation: { ...operation, run_id: "fixture-verify" },
    outputDirectory: directory, saveJson: async (dir, filename, content) => {
      const target = path.join(dir, filename); await writeFile(target, JSON.stringify(content), { flag: "wx" }); return target;
    } };
  const verified = await verifyMirrorContinuation(verifiedArgs);
  const receipt = await readMirrorContinuationReceipt(verified.receipt_path, verified.approvedSha256, {
    mirrorPlan: original.report, mirrorJournalPath, mirrorJournalSha256 });
  assert.deepEqual(receipt.plan.preparation_evidence, preparationEvidence);
  assert.equal(receipt.report.verified_absent_files, envelope.report.deferred_files);
  for (const folder of envelope.report.folders) assert.equal(receipt.cleanupInventories[folder.root.key], null);
  assert.ok((await recoverMirrorContinuation(verifiedArgs)).already_completed);
  const inconsistent = { ...verified.report, preparation_evidence: { ...preparationEvidence, sha256: "0".repeat(64) } };
  const inconsistentPath = path.join(directory, "contradictory-receipt.json");
  const inconsistentDigest = hash(JSON.stringify(inconsistent));
  await writeFile(inconsistentPath, JSON.stringify({ report: inconsistent, approvedSha256: inconsistentDigest }));
  await assert.rejects(readMirrorContinuationReceipt(inconsistentPath, inconsistentDigest), /does not authenticate/);
  await assert.rejects(readMirrorContinuationReceipt(verified.receipt_path, verified.approvedSha256, {
    mirrorJournalSha256: "0".repeat(64) }), /different original mirror journal digest/);
  rootId = "id:changed-provider";
  await assert.rejects(verifyMirrorContinuation(verifiedArgs), /provider root identity changed/);
  await assert.rejects(recoverMirrorContinuation(verifiedArgs), /provider root identity changed/);
  rootId = "id:fixture-provider";
  f.setMirror(mirrorCheckpointKey, Buffer.from(checkpointText + " "));
  await assert.rejects(verifyMirrorContinuation(verifiedArgs), /checkpoint publication evidence differs/i);
  await assert.rejects(recoverMirrorContinuation(verifiedArgs), /checkpoint publication evidence differs/i);
  f.setMirror(mirrorCheckpointKey, Buffer.from(checkpointText));
  const folder = envelope.report.folders[0].root.key;
  directories.add(folder);
  await assert.rejects(verifyMirrorContinuation(verifiedArgs), /unexpected or changed Dropbox inventory/i);
  await assert.rejects(recoverMirrorContinuation(verifiedArgs), /unexpected or changed Dropbox inventory/i);
  assert.equal(folderDeletes, envelope.report.folders.length);
});

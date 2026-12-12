import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { main, parseRetirementArgs } from "../scripts/operations/uk_aq_retire_connector_observation_history.mjs";
import {
  applyRetirement, authenticateRetirementPlan, buildRetirementPlan, generation, verifyRetirement,
} from "../scripts/operations/lib/uk_aq_connector_history_retirement.mjs";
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
  const journalDirectory = await mkdtemp(path.join(os.tmpdir(), "retirement-journal-"));
  t.after(async () => rm(journalDirectory, { recursive: true, force: true }));
  const objects = new Map(), writes = [], controlTransitions = [];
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
    async get(key) { return await getOptional(key) ?? Promise.reject(missing(key)); },
    async *list(prefix) {
      for (const key of [...objects.keys()].filter(key => key.startsWith(prefix)).sort()) {
        const object = objects.get(key);
        yield { key, size: object.body.length, etag: object.etag.slice(1, -1), last_modified: object.last_modified };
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
  return { archiveRoot, archive, origin, objects, set, state, writes, hooks, controlTransitions, build, verify, apply, journal, journalPath, recover,
    loseLock: () => { owned = false; } };
}

test("all dates and pollutants, last connector/day/month/year, and strict baseline compatibility", async t => {
  const f = await fixture(t);
  const plan = await f.build();
  assert.deepEqual(plan.report.blockers, []);
  assert.equal(plan.report.selected_canonical.length, 4);
  assert.equal(plan.report.totals.selected_canonical_rows, 4);
  assert.ok(plan.report.intended_deletes.some(object => object.kind === "year"));
  assert.ok(plan.report.intended_deletes.some(object => object.kind === "month"));
  assert.ok(plan.report.intended_deletes.some(object => object.kind === "day"));
  assert.equal(plan.report.intended_puts.filter(object => object.key === latestKey).length, 1);
  assert.equal((await f.build()).approvedSha256, plan.approvedSha256);
  assert.equal((await f.verify(plan)).ok, false);
  assert.ok((await f.apply(plan)).ok);
  assert.deepEqual(f.writes, [...plan.report.intended_puts, ...plan.report.intended_deletes].map(item => item.key));
  assert.equal((await f.verify(plan)).ok, true);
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
  assert.equal(plan.report.intended_puts[0].stage, "connector");
  assert.ok((await f.apply(plan)).ok);
  assert.ok((await f.verify(plan)).ok);
  assert.ok(f.objects.has(partitions[0].canonical_pollutant_manifest.key));
  assert.ok(f.objects.has(partitions[2].canonical_pollutant_manifest.key));
  f.set(`${generation.core_prefix}/connectors.json`, "changed");
  assert.equal((await f.verify(plan)).protected_inventory_preserved, false);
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

test("archive loss, retained corruption, empty generation, and invalid selector fail closed", async t => {
  const f = await fixture(t);
  const key = partitions[1].file_intents[0].key;
  await rm(path.join(f.archiveRoot, key));
  const blocked = await f.build();
  assert.ok(blocked.report.archive.gaps.some(gap => gap.key === key));
  await assert.rejects(f.apply(blocked), /unresolved blockers/);
  f.objects.delete(partitions[3].file_intents[0].key);
  await assert.rejects(f.build(), /Retained canonical Parquet is missing/);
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
  f.set(`${generation.timeseries_binding_index_prefix}/binding.json`, "intervening change");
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
  const assertBlocked = async () => {
    const plan = await f.build();
    assert.ok(plan.report.blockers.some(item => item.key === revision && item.reason === "revisioned_index_key_unsupported"));
    assert.ok(plan.report.blockers.some(item => item.reason === "unsupported_selected_key"));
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

test("protected inventory drift after publication blocks all physical cleanup", async t => {
  const f = await fixture(t);
  await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
  f.origin.tracking = true;
  const plan = await f.build();
  f.hooks.afterPut = ({ key }) => {
    if (key === latestKey) f.set(`${generation.timeseries_binding_pack_prefix}/pack.json`, "drifted pack");
  };
  f.hooks.beforeDelete = () => assert.fail("cleanup must wait for protected inventory verification");
  await assert.rejects(f.apply(plan), /protected inventory drift before cleanup/);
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
    const extraDay = buildHistoryV2DayManifestKey(prefix, "2026-04-05");
    f.set(extraDay, f.objects.get(days[0].key).body);
    await assert.rejects(f.recover(original), /protected inventory drift/);
    f.objects.delete(extraDay);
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

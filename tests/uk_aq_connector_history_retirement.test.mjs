import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { main, parseRetirementArgs } from "../scripts/operations/uk_aq_retire_connector_observation_history.mjs";
import {
  authenticateRetirementPlan, buildRetirementPlan, generation, verifyRetirement,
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
  const objects = new Map(), writes = [];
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
  const archive = async key => {
    const filename = path.join(archiveRoot, key);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, objects.get(key).body);
  };
  for (const key of objects.keys()) if (key.startsWith(prefix) && key.includes("/connector_id=7/")) await archive(key);
  const getOptional = async key => objects.get(key) ?? null;
  const origin = {
    target: { environment: "TEST", endpoint: "fixture", bucket: "memory" },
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
  };
  const state = createV3PublicationState({
    r2: {}, assertOwned: origin.assertOwned, assertMutationOwnership: true, getObject: ({ key }) => origin.get(key),
    putConditional: async ({ key, body, if_match, if_none_match }) => {
      assert.ok(if_none_match ? !objects.has(key) : objects.get(key).etag === if_match);
      set(key, body);
      writes.push(key);
      return await origin.get(key);
    },
  });
  const build = (selection = selectedAll) => buildRetirementPlan({
    origin, selection, archiveRoot, reason: "Retire approved historical observations", writerSha,
  });
  const verify = envelope => verifyRetirement({ origin, envelope, approvedSha256: envelope.approvedSha256 });
  return { archiveRoot, archive, origin, objects, set, state, writes, build, verify, loseLock: () => { owned = false; } };
}

// Rehearse only on the Map from fixture(). No R2 mutation client is available.
async function rehearse(fixture, plan, { onMutation = () => {} } = {}) {
  authenticateRetirementPlan(plan, plan.approvedSha256);
  const rebuilt = await fixture.build(plan.report.selection);
  assert.equal(rebuilt.approvedSha256, plan.approvedSha256, "stale approved plan");
  assert.deepEqual(plan.report.blockers, []);
  const { origin, objects, state, set, writes } = fixture;
  const run = async (key, perform) => {
    await origin.assertOwned();
    await onMutation(key);
    await origin.assertOwned();
    await perform();
    await origin.assertOwned();
  };
  const { intended_deletes: deletions, scopes } = plan.report;
  if (!rebuilt.puts.length && !deletions.length) return;
  if (origin.tracking) {
    await state.begin(v3PublicationOperation({ owner: "fixture", runId: "one", writerGitSha: writerSha }),
      { kind: "scopes", scopes: scopes.map(({ day_utc, connector_id, pollutant_code }) => ({ day_utc, connector_id, pollutant_code })) });
  }
  for (const entry of rebuilt.puts) {
    const write = async () => { set(entry.key, entry.body); writes.push(entry.key); };
    if (entry.key === latestKey && origin.tracking) {
      const root = await origin.get(rootKey);
      await state.prepare({ canonical_root: { key: rootKey, sha256: hash(root.body), byte_size: root.body.length },
        latest_global: { key: entry.key, body: entry.body, sha256: hash(entry.body), byte_size: entry.body.length },
        plan_sha256: plan.approvedSha256 });
      await run(entry.key, () => state.publishLatest({ key: entry.key,
        sha256: hash(entry.body), byte_size: entry.body.length, body: entry.body }));
    } else {
      await run(entry.key, origin.tracking ? () => state.mutate([entry.key], write, { body: entry.body }) : write);
    }
    assert.deepEqual((await origin.get(entry.key)).body, entry.body);
  }
  if (origin.tracking && !rebuilt.puts.some(entry => entry.key === latestKey)) {
    const pinned = await state.pin();
    await state.prepare({ ...pinned, plan_sha256: plan.approvedSha256 });
  }
  for (const entry of deletions) {
    const remove = async () => { assert.ok(objects.delete(entry.key)); writes.push(entry.key); };
    await run(entry.key, origin.tracking ? () => state.mutate([entry.key], remove, { body: null }) : remove);
    assert.equal(await origin.getOptional(entry.key), null);
  }
  if (origin.tracking) await state.finish();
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
  await rehearse(f, plan);
  assert.equal((await f.verify(plan)).ok, true);
  const strict = await verifyBaseline({ state: f.state, getObject: ({ key }) => f.origin.get(key), prior: null });
  assert.equal(strict.proof.verified_scoped_roots, 2);
  const repeat = await f.build();
  assert.deepEqual(repeat.report.intended_puts, []);
  assert.deepEqual(repeat.report.intended_deletes, []);
  assert.ok((await f.verify(repeat)).ok);
});

test("inclusive dates and one pollutant preserve the same connector/day sibling", async t => {
  const f = await fixture(t);
  const plan = await f.build({ connector_id: 7, start_day: otherDay, end_day: otherDay, pollutants: ["pm25"] });
  assert.deepEqual(plan.report.blockers, []);
  assert.equal(plan.report.selected_canonical.length, 1);
  assert.equal(plan.report.intended_puts[0].stage, "connector");
  await rehearse(f, plan);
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
  const revision = lost.v3_hierarchy.scoped_manifest.key.replace(/manifest\.json$/,
    `_exact_v2/timeseries_id=000000701/revision=${"a".repeat(64)}.json`);
  f.set(revision, "unreferenced revision");
  const plan = await f.build();
  assert.deepEqual(plan.report.blockers, []);
  assert.equal(plan.report.membership_disagreements.length, 2);
  assert.ok(plan.report.missing.some(object => object.key === lost.file_intents[0].key));
  assert.ok(plan.report.missing.some(object => object.key === lost.v3_hierarchy.scoped_manifest.key));
  assert.ok(plan.report.missing.some(object => object.key === lost.v3_hierarchy.aligned_source_manifest.key));
  assert.ok(plan.report.missing.some(object => object.key === leaf.key));
  assert.ok(plan.report.intended_deletes.some(object => object.orphan && object.key === orphan));
  assert.ok(plan.report.intended_deletes.some(object => object.kind === "revisioned_index" && object.key === revision));
  await rehearse(f, plan);
  assert.ok((await f.verify(plan)).ok);
});

test("archive loss, retained corruption, empty generation, and invalid selector fail closed", async t => {
  const f = await fixture(t);
  const key = partitions[1].file_intents[0].key;
  await rm(path.join(f.archiveRoot, key));
  assert.ok((await f.build()).report.archive.gaps.some(gap => gap.key === key));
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

test("reviewed digest, stale predecessor, and real APPLY denial", async t => {
  const f = await fixture(t);
  const plan = await f.build();
  assert.throws(() => authenticateRetirementPlan(plan, "0".repeat(64)), /approval digest/);
  assert.throws(() => authenticateRetirementPlan({ ...plan, report: { ...plan.report, reason: "changed" } },
    plan.approvedSha256), /approval digest/);
  const filename = path.join(f.archiveRoot, "reviewed.json");
  await writeFile(filename, JSON.stringify({ report: plan.report, approvedSha256: plan.approvedSha256 }));
  await assert.rejects(main(["apply", "--environment", "TEST", "--plan", filename, "--approved-sha256",
    plan.approvedSha256], {}), /requires approved operator-retirement/);
  f.set(`${generation.timeseries_binding_index_prefix}/binding.json`, "intervening change");
  await assert.rejects(rehearse(f, plan), /stale approved plan/);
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
  assert.equal((await f.build()).report.admission, "incremental_retirement_unaccepted");
  f.set(controlKey, encodeV3PublicationState(prior.value));
  const plan = await f.build();
  assert.equal(plan.report.admission, "tracked_strict");
  f.origin.tracking = false;
  assert.equal((await f.build()).report.admission, "tracking_disabled_with_existing_control");
  f.origin.tracking = true;
  await rehearse(f, plan);
  assert.equal((await f.state.inspect()).value.state, "clean");
  assert.ok((await f.verify(plan)).ok);
});

for (const failure of ["lock loss", "partial publication", "physical cleanup"]) {
  test(`${failure} retains dirty state and cannot be replayed against the old approval`, async t => {
    const f = await fixture(t);
    await f.state.acceptBaseline(null, await f.state.pin(), "b".repeat(64));
    f.origin.tracking = true;
    const plan = await f.build();
    const key = failure === "physical cleanup" ? plan.report.intended_deletes[1].key : rootKey;
    await assert.rejects(rehearse(f, plan, { onMutation: async pending => {
      if (pending !== key) return;
      if (failure === "lock loss") f.loseLock();
      else throw new Error(failure);
    } }), new RegExp(failure === "lock loss" ? "original lock lost" : failure));
    assert.equal(JSON.parse(f.objects.get(controlKey).body).state, "dirty");
    if (failure !== "lock loss") {
      const verification = await f.verify(plan);
      assert.equal(verification.ok, false);
      assert.equal(verification.physical_absence, false);
      assert.equal(verification.logical_absence, failure === "physical cleanup");
      assert.equal(verification.publication_control_consistent, false);
    }
    await assert.rejects(rehearse(f, plan));
  });
}

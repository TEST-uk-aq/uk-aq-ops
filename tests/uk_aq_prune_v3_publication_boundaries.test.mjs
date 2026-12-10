import assert from "node:assert/strict";
import test from "node:test";
import { publishApprovedLatest, verifyAddOnlyLatestDiff } from "../scripts/operations/uk_aq_repair_observation_history_v3_latest.mjs";
import { r2GetObject, r2PutObjectConditional, sha256Hex } from "../workers/shared/r2_sigv4.mjs";
import {
  DEFAULT_OBSERVATION_HISTORY_EXACT_LEAF_INDEX_V3_LATEST_KEY as latestKey,
  DEFAULT_OBSERVATION_HISTORY_EXACT_LEAF_INDEX_V3_ROOT as indexRoot,
  latestArtifactFromRoots,
  validateObservationHistoryExactLeafIndexV3LatestRegistry,
} from "../workers/shared/uk_aq_observation_history_exact_leaf_index_v3.mjs";
import { publicationObjectIdentity } from "../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { getObservationHistoryGeneration } from "../workers/shared/uk_aq_observation_history_generation.mjs";
import { createV3ParentPublicationBatch } from "../workers/uk_aq_prune_daily/v3_parent_publication_batch.mjs";
import { createPhaseBRunBudgetForTest } from "../workers/uk_aq_prune_daily/phase_b_history_r2.mjs";
import { createWorkerBudget, pruneR2AllowanceMs } from "../workers/uk_aq_prune_daily/worker_budget.mjs";

const dayUtc = "2026-06-01";
function scope(connectorId, day = dayUtc) {
  return { day_utc: day, connector_id: connectorId, pollutant_code: "no2",
    key: `${indexRoot}/day_utc=${day}/connector_id=${connectorId}/pollutant_code=no2/manifest.json`,
    byte_size: 12, sha256: sha256Hex(`${day}/${connectorId}`), row_count: 7,
    timeseries_count: 1, child_shard_count: 1, physical_leaf_count: 1, physical_file_count: 1,
    min_observed_at_utc: `${day}T00:00:00.000Z`, max_observed_at_utc: `${day}T06:00:00.000Z` };
}

function latest(roots) {
  return validateObservationHistoryExactLeafIndexV3LatestRegistry({ artifact: latestArtifactFromRoots(roots, indexRoot, latestKey) });
}

test("approved repair preserves all existing scopes and sends only a conditional latest PUT", async () => {
  const sameDay = scope(2);
  const otherDay = scope(1, "2026-06-02");
  const selected = scope(1);
  const before = latest([sameDay, otherDay]);
  const after = latest([selected, sameDay, otherDay]);
  assert.equal(verifyAddOnlyLatestDiff(before, after, [selected], dayUtc, 1).added_row_count, 7);
  assert.throws(() => verifyAddOnlyLatestDiff(before, latest([selected, { ...sameDay, row_count: 8 }, otherDay]),
    [selected], dayUtc, 1), /Existing registry entry changed/);

  const original = Buffer.from(before.artifact.body);
  const proposed = after.artifact;
  const plan = { day_utc: dayUtc, connector_id: 1, backup_key: "backup", predecessor: { ...before.artifact, etag: '"original"' } };
  const approvedPlanSha = "plan";
  const verified = { plan, planSha: approvedPlanSha, before, proposed, scopes: [selected], recheck: async () => {} };
  let backupBody = Buffer.from("incorrect backup");
  let current = original;
  let status = 412;
  const writes = [];
  const options = { verified, approvedPlanSha, assertOwned: async () => {}, onAttempt() {},
    getObject: async ({ key }) => {
      const body = key === plan.backup_key ? backupBody : current;
      return { key, body, bytes: body.length, etag: '"stored"' };
    },
    putConditional: args => r2PutObjectConditional({ ...args, r2: { adapter: {
      putObjectConditional: async mutation => {
        writes.push(mutation);
        if (status === 200) current = mutation.body;
        return { status, etag: '"published"' };
      },
    } } }),
  };
  await assert.rejects(publishApprovedLatest({ ...options, approvedPlanSha: "different" }), /differs from the approved plan/);
  await assert.rejects(publishApprovedLatest(options), /Durable backup does not match/);
  assert.equal(writes.length, 0);
  backupBody = original;
  await assert.rejects(publishApprovedLatest(options), { code: "R2_PRECONDITION_FAILED" });
  assert.equal(writes.length, 1);
  assert.deepEqual(current, original);
  status = 200;
  const applied = await publishApprovedLatest(options);
  assert.equal(applied.sha256, proposed.sha256);
  assert.deepEqual(writes.map(({ key, if_match }) => [key, if_match]), [[latestKey, '"original"'], [latestKey, '"original"']]);
});

function parentPublicationFixture({ unchanged = false, loseLock = false, phaseBudget, publicationState } = {}) {
  const parentKeys = ["day", "month", "year", "root"];
  const stored = new Map([...parentKeys, latestKey].map(key => [key, Buffer.from(`old ${key}`)]));
  const writes = [];
  const reads = [];
  const verifiedKeys = [];
  const budgets = [];
  const put = async ({ key, body }) => { writes.push(key); stored.set(key, body); };
  let allowance = Infinity;
  const batch = createV3ParentPublicationBatch({ parentKeys, latestKey, publicationState,
    getObject: async ({ key }) => { reads.push(key); return { key, body: stored.get(key) }; },
    putIfChanged: async object => {
      await put(object);
      return { key: object.key, byte_size: object.byte_size, sha256: object.sha256,
        status: "succeeded", verified: true, post_put_get_verified: true };
    },
    putObject: put,
    assertOwned: async () => { if (loseLock && writes.length) throw new Error("original lock lost"); },
    admit: (requests, lockChecks, conditionalPuts = 0, defaultRequests = 0) => {
      budgets.push([requests, lockChecks, conditionalPuts, defaultRequests]);
      if (phaseBudget && phaseBudget.now_ms() + pruneR2AllowanceMs(requests - conditionalPuts - defaultRequests,
        { conditionalPuts, defaultRequests, lockChecks }) >= phaseBudget.deadline_ms) {
        throw new Error("stopped_budget");
      }
      if (requests > allowance) throw new Error("stopped_budget");
    },
    log: (event, fields) => { if (event === "parent_verified") verifiedKeys.push(fields.key); },
  });
  const artifact = key => {
    const body = Buffer.from(`${unchanged ? "old" : "new"} ${key}`);
    return { key, body, byte_size: body.length, sha256: sha256Hex(body) };
  };
  const prepare = async () => {
    for (const key of [...parentKeys, latestKey]) await batch.getObject({ key });
    await batch.putIfChanged(artifact("day"));
    // Unchanged aggregates are already suppressed by the hierarchy planner.
    if (!unchanged) for (const key of parentKeys.slice(1)) await batch.putObject(artifact(key));
    for (const key of parentKeys) assert.deepEqual((await batch.getObject({ key })).body, artifact(key).body);
  };
  return { batch, artifact, prepare, parentKeys, stored, writes, reads, verifiedKeys, budgets,
    setAllowance: value => { allowance = value; } };
}

test("startup and Phase A consume the all-changed parent/latest allowance before the first parent PUT", async () => {
  const launch = 100_000;
  let now = launch + 300_000;
  const workerBudget = createWorkerBudget(launch, () => now);
  const phaseBudget = createPhaseBRunBudgetForTest({ nowMs: workerBudget.nowMs, workerBudget });
  assert.equal(phaseBudget.limiting_clock, "worker_wide");
  assert.equal(phaseBudget.elapsed_worker_before_phase_b_ms, 300_010);
  assert.equal(phaseBudget.local_deadline_ms - phaseBudget.deadline_ms, 300_010);
  const fixture = parentPublicationFixture({ phaseBudget });
  await fixture.prepare();
  now = workerBudget.deadlineMs - 3_250_500 - 10;
  await assert.rejects(fixture.batch.publishParents(fixture.artifact(latestKey)), /stopped_budget/);
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.budgets, [[13, 5, 0, 3]]);
  assert.equal(fixture.batch.lastVerified, null);
});

test("v3 preparation reaches complete batch admission before the first parent PUT", async () => {
  const f = parentPublicationFixture();
  await f.prepare();
  f.setAllowance(12);
  await assert.rejects(f.batch.publishParents(f.artifact(latestKey)), /stopped_budget/);
  assert.deepEqual(f.budgets, [[13, 5, 0, 3]]);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.verifiedKeys, []);
  assert.deepEqual(f.parentKeys.map(key => f.stored.get(key).toString()), f.parentKeys.map(key => `old ${key}`));

  f.setAllowance(13);
  f.reads.length = 0;
  await f.batch.publishParents(f.artifact(latestKey));
  assert.deepEqual(f.reads, [...f.parentKeys, latestKey, "month", "year", "root"]);
  const result = await f.batch.putIfChanged(f.artifact(latestKey));
  await f.batch.finishLatest({ ok: true, objects: [{ ...result, durable: true }] });
  assert.deepEqual(f.writes, [...f.parentKeys, latestKey]);
  assert.deepEqual(f.verifiedKeys, f.parentKeys);
  assert.equal(f.batch.lastVerified, latestKey);
});

test("tracked changed v3 batch admits ordinary requests and single-attempt control PUTs before publication", async () => {
  let now = 0;
  const control = [];
  const publicationState = {
    incremental: true,
    assertPredecessorObject() {},
    async assertParentDelta() {},
    async prepare() { control.push("prepare"); now += 340_000; },
    async mutate(_keys, write) { return write(); },
  };
  const fixture = parentPublicationFixture({
    publicationState, phaseBudget: { now_ms: () => now, deadline_ms: 3_880_000 },
  });
  await fixture.prepare();
  await assert.rejects(fixture.batch.publishParents(fixture.artifact(latestKey)), /stopped_budget/);
  assert.deepEqual(fixture.budgets, [[16, 16, 3, 0]]);
  assert.deepEqual(control, []);
  assert.deepEqual(fixture.writes, []);

  // One more millisecond admits the full batch. Preparation consumes a
  // conditional PUT, its GET, four ownership checks and the inter-stage check.
  now = -1;
  await fixture.batch.publishParents(fixture.artifact(latestKey));
  assert.deepEqual(fixture.budgets.slice(1), [[16, 16, 3, 0], [14, 11, 2, 0]]);
  assert.deepEqual(control, ["prepare"]);
  assert.deepEqual(fixture.writes, fixture.parentKeys);
});

test("exact unchanged parents and latest avoid PUT and keep live latest verification", async () => {
  const f = parentPublicationFixture({ unchanged: true });
  await f.prepare();
  f.reads.length = 0;
  await f.batch.publishParents(f.artifact(latestKey));
  const result = await f.batch.putIfChanged(f.artifact(latestKey));
  assert.equal(result.status, "skipped_unchanged");
  assert.equal(result.post_put_get_verified, true);
  // The real finaliser performs this independent durability GET after the
  // adapter has verified the unchanged latest on the origin.
  await f.batch.getObject({ key: latestKey });
  await f.batch.finishLatest({ ok: true, objects: [{ ...result, durable: true }] });
  assert.deepEqual(f.budgets, [[2, 1, 0, 0]]);
  assert.deepEqual(f.reads, [...f.parentKeys, latestKey, latestKey, latestKey]);
  assert.deepEqual(f.writes, []);
});

test("v3 batch fails closed on a changed predecessor or original lock loss between writes", async () => {
  const drifted = parentPublicationFixture();
  await drifted.prepare();
  drifted.stored.set("month", Buffer.from("changed month"));
  await assert.rejects(drifted.batch.publishParents(drifted.artifact(latestKey)), /predecessor changed/);
  assert.deepEqual(drifted.writes, []);

  const inconsistent = parentPublicationFixture();
  await inconsistent.batch.getObject({ key: "month" });
  inconsistent.stored.set("month", Buffer.from("transiently changed month"));
  await assert.rejects(inconsistent.batch.getObject({ key: "month" }), /changed during preparation/);
  inconsistent.stored.set("month", Buffer.from("old month"));
  await assert.rejects(inconsistent.batch.publishParents(inconsistent.artifact(latestKey)), /changed during preparation/);
  assert.deepEqual(inconsistent.writes, []);

  const interrupted = parentPublicationFixture({ loseLock: true });
  await interrupted.prepare();
  await assert.rejects(interrupted.batch.publishParents(interrupted.artifact(latestKey)), /original lock lost/);
  assert.deepEqual(interrupted.writes, ["day"]);
  assert.equal(interrupted.batch.lastVerified, "day");
  await assert.rejects(interrupted.batch.putIfChanged(interrupted.artifact(latestKey)), /outside the admitted/);
});

test("tracked publication durably declares mutations, rejects expansion, and leaves uncertain writes dirty", async () => {
  const { PUBLICATION_STATE_KEY, createV3PublicationState, v3PublicationOperation } =
    await import("../workers/shared/uk_aq_observation_history_publication_state_v3.mjs");
  const { buildR2HistoryV2ObservationsRootManifest, serializeR2HistoryV2ObservationsAggregateManifest } =
    await import("../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs");
  const { getObservationHistoryGeneration } = await import("../workers/shared/uk_aq_observation_history_generation.mjs");
  const generation = getObservationHistoryGeneration("v3");
  const rootKey = generation.observations_root_key;
  const basePrefix = generation.observations_prefix;
  const rootBody = serializeR2HistoryV2ObservationsAggregateManifest(buildR2HistoryV2ObservationsRootManifest({
    basePrefix, yearManifests: [{ year: 2026, content_hash: "a".repeat(64) }],
  }), { basePrefix });
  const before = latest([scope(2)]).artifact;
  const objects = new Map();
  const calls = [];
  const put = (key, body) => objects.set(key, { key, body: Buffer.from(body), etag: `"${sha256Hex(body)}"` });
  put(rootKey, rootBody);
  put(latestKey, before.body);
  const io = {
    r2: {}, assertOwned: async () => {},
    getObject: async ({ key }) => objects.get(key) ?? { key, exists: false },
    putConditional: async ({ key, body, if_match, if_none_match }) => {
      calls.push({ key, if_match, if_none_match });
      if (if_none_match) assert.equal(objects.has(key), false);
      else assert.equal(if_match, objects.get(key).etag);
      put(key, body);
      return objects.get(key);
    },
  };
  const state = createV3PublicationState(io);
  const op = v3PublicationOperation({ owner: "prune_daily", runId: "a", writerGitSha: "b".repeat(40) });
  const declared = { kind: "scopes", scopes: [{ day_utc: dayUtc, connector_id: 1 }] };
  await assert.rejects(state.begin(op, declared), /baseline acceptance/);
  await state.acceptBaseline(null, await state.pin(), "c".repeat(64));
  await state.begin(op, declared);
  let mutationCalls = 0;
  await assert.rejects(state.mutate([scope(3).key], async () => mutationCalls++), /exceeds declared/);
  assert.equal(mutationCalls, 0);
  await state.extend([{ day_utc: dayUtc, connector_id: 3 }]);
  await state.mutate([scope(3).key], async () => {
    assert.equal(JSON.parse(objects.get(PUBLICATION_STATE_KEY).body).state, "dirty");
    mutationCalls++;
  });
  assert.equal(mutationCalls, 1);
  const after = latest([scope(2), scope(3)]).artifact;
  await state.prepare({ canonical_root: state.predecessor.canonical_root, latest_global: after, plan_sha256: "d".repeat(64) });
  await state.publishLatest(after);
  await state.finish();
  assert.equal((await state.inspect()).value.state, "clean");
  assert.equal(calls.filter(call => call.key === latestKey).length, 1);
  assert(calls.find(call => call.key === latestKey).if_match);
  const retry = createV3PublicationState(io);
  await retry.begin(op, declared);
  await assert.rejects(retry.mutate([scope(1).key], async () => { throw new Error("lost R2 response"); }), /lost R2 response/);
  await assert.rejects(retry.closeWithoutMutation(), /potentially mutated/);
  await assert.rejects(createV3PublicationState(io).begin(op, declared), /locked recovery/);
});

test("tracked Prune pins and rereads parent and latest authority with strong origin ETags", async (t) => {
  const rootKey = getObservationHistoryGeneration("v3").observations_root_key;
  const dayKey = "history/v3/observations/day_utc=2026-06-01/manifest.json";
  const parentKeys = [dayKey, rootKey];
  const r2 = { endpoint: "https://r2.example.com", bucket: "history", region: "auto",
    access_key_id: "synthetic-access-key", secret_access_key: "synthetic-secret-key" };
  const stored = new Map([...parentKeys, latestKey].map(key => [key, Buffer.from(`old ${key}`)]));
  const reads = [];
  const writes = [];
  const strongETag = '"origin"';
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    const key = new URL(url).pathname.slice("/history/".length);
    const encoding = new Headers(headers).get("accept-encoding");
    reads.push([key, encoding]);
    return new Response(stored.get(key), { headers: { etag: encoding === "identity" ? strongETag : `W/${strongETag}` } });
  });
  const read = async ({ key, accept_encoding_identity }) => r2GetObject({ r2, key, accept_encoding_identity });
  const put = async ({ key, body }) => { writes.push(key); stored.set(key, body); };
  const putIfChanged = async (object) => {
    await put(object);
    return { ...object, verified: true, post_put_get_verified: true };
  };
  const predecessor = new Map();
  let prepared;
  let closed = false;
  const batch = createV3ParentPublicationBatch({
    parentKeys, latestKey, getObject: read, putObject: put, putIfChanged, assertOwned: async () => {},
    admit: () => {}, log: () => {},
    publicationState: {
      assertPredecessorObject(object) {
        if (object.key !== dayKey) assert.deepEqual(publicationObjectIdentity(object, object.key), predecessor.get(object.key));
      },
      assertParentDelta: async () => {},
      prepare: async (value) => { prepared = value; },
      mutate: async (_keys, operation) => operation(),
      publishLatest: putIfChanged,
      finish: async () => { closed = true; },
    },
  });
  const artifact = key => {
    const body = Buffer.from(`new ${key}`);
    return { key, body, byte_size: body.length, sha256: sha256Hex(body) };
  };
  for (const key of [...parentKeys, latestKey]) {
    const object = await batch.getObject({ key });
    if (key !== dayKey) predecessor.set(key, { ...publicationObjectIdentity(object, key, false), etag: strongETag });
  }
  await batch.putIfChanged(artifact(dayKey));
  await batch.putObject(artifact(rootKey));
  for (const key of parentKeys) await batch.getObject({ key });
  const latest = artifact(latestKey);
  await batch.publishParents(latest, { planSha: "synthetic-plan" });
  assert.equal(prepared.canonical_root.sha256, artifact(rootKey).sha256);
  await batch.putIfChanged(latest);
  assert.equal(publicationObjectIdentity(await batch.getObject({ key: latestKey }), latestKey).sha256, latest.sha256);
  await batch.finishLatest({ ok: true, objects: [{ ...latest, verified: true, durable: true }] });
  assert.equal(closed, true);
  assert.deepEqual(writes, [dayKey, rootKey, latestKey]);
  assert.deepEqual(reads.filter(([key]) => key === rootKey), Array(3).fill([rootKey, "identity"]));
  assert.deepEqual(reads.filter(([key]) => key === latestKey), Array(3).fill([latestKey, "identity"]));
  assert.ok(reads.filter(([key]) => key === dayKey).every(([, encoding]) => encoding !== "identity"));
});

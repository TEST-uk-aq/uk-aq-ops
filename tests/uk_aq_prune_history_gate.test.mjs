import assert from "node:assert/strict";
import test from "node:test";
import {
  createPhaseBRunBudgetForTest,
  buildHistoryV2ConnectorManifest,
  buildHistoryV2DayManifest,
  buildHistoryV2PollutantManifest,
  computeDayGateState,
  derivePhaseBPgTimeoutsForTest,
  filterDayCandidatesForSelectedGeneration,
  isAcceptedPruneHistoryDayManifestKey,
  markCandidateAndConnectorGateCompleteForTest,
  populateBackupCandidatesForTest,
  resolvePhaseBRuntimeConfig,
  runCandidateAqilevelsStageForTest,
  runPhaseBBackup,
  runBudgetedPhaseBStageForTest,
  stopPhaseBForBudgetForTest,
  summarizeVerifiedMergedDayManifestForGate,
} from "../workers/uk_aq_prune_daily/phase_b_history_r2.mjs";
import * as phaseBHistoryModule from "../workers/uk_aq_prune_daily/phase_b_history_r2.mjs";
import {
  executePruneDaily,
  reportPruneDailyError,
  filterBucketsByConnectorHistoryGate,
  runPruneForTest,
} from "../workers/uk_aq_prune_daily/server.mjs";
import {
  runPruneDailyJob,
  runPruneDailyJobWithGlobalLock,
} from "../workers/uk_aq_prune_daily/job.mjs";
import { createWorkerBudget } from "../workers/uk_aq_prune_daily/worker_budget.mjs";
import {
  OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV,
  observationsGlobalOperationLockIdentity,
} from "../workers/shared/uk_aq_r2_history_writer.mjs";
import {
  canonicalObservationConnectorManifestKey,
  connectorDayGateKey,
  isValidConnectorHistoryGateEvidence,
  normalizeConnectorDayPair,
  setConnectorDayGateIncomplete,
} from "../workers/shared/uk_aq_connector_day_gate.mjs";
import { computePruneConnectorSourceIdentity } from "../workers/shared/uk_aq_prune_connector_source_identity.mjs";
import { pruneR2AllowanceMs } from "../workers/uk_aq_prune_daily/worker_budget.mjs";

test("connector-day pairs accept canonical text and UTC-midnight Date values only", () => {
  assert.deepEqual(
    normalizeConnectorDayPair("2026-07-23", "2"),
    { day_utc: "2026-07-23", connector_id: 2 },
  );
  assert.deepEqual(
    normalizeConnectorDayPair(new Date("2026-07-23T00:00:00.000Z"), 2),
    { day_utc: "2026-07-23", connector_id: 2 },
  );
  assert.throws(
    () => normalizeConnectorDayPair(new Date("2026-07-22T23:00:00.000Z"), 2),
    /Invalid connector-day UTC date/,
  );
  assert.throws(
    () => normalizeConnectorDayPair("Thu Jul 23 2026 00:00:00 GMT+0100", 2),
    /Invalid connector-day UTC date/,
  );
  assert.throws(() => normalizeConnectorDayPair("2026-07-23", "two"), /Invalid.*connector_id/);
});

test("Phase B runtime config has no staging maintenance fields", () => {
  const runtime = resolvePhaseBRuntimeConfig({
    UK_AQ_R2_HISTORY_VERSION: "v2",
  });
  assert.equal(Object.keys(runtime).some((key) => key.startsWith("staging_")), false);
});

test("prune history day manifest gate accepts v1 observation day manifests", () => {
  assert.equal(
    isAcceptedPruneHistoryDayManifestKey("history/v1/observations/day_utc=2026-06-12/manifest.json"),
    true,
  );
});

test("prune history day manifest gate accepts v2 observation day manifests", () => {
  assert.equal(
    isAcceptedPruneHistoryDayManifestKey("history/v2/observations/day_utc=2026-06-12/manifest.json"),
    true,
  );
});

test("prune history day manifest gate rejects missing or empty keys", () => {
  assert.equal(isAcceptedPruneHistoryDayManifestKey(null), false);
  assert.equal(isAcceptedPruneHistoryDayManifestKey(undefined), false);
  assert.equal(isAcceptedPruneHistoryDayManifestKey(""), false);
  assert.equal(isAcceptedPruneHistoryDayManifestKey("   "), false);
});

test("prune history day manifest gate rejects non-day and malformed paths", () => {
  assert.equal(isAcceptedPruneHistoryDayManifestKey("history/v2/observations/manifest.json"), false);
  assert.equal(isAcceptedPruneHistoryDayManifestKey("history/v2/observations/day_utc=2026-6-12/manifest.json"), false);
  assert.equal(isAcceptedPruneHistoryDayManifestKey("history/v2/observations/day_utc=2026-06-12/not-manifest.json"), false);
  assert.equal(isAcceptedPruneHistoryDayManifestKey("history/v3/observations/day_utc=2026-06-12/manifest.json"), true);
});

test("prune history day manifest gate rejects connector and pollutant manifests", () => {
  assert.equal(
    isAcceptedPruneHistoryDayManifestKey("history/v2/observations/day_utc=2026-06-12/connector_id=1/manifest.json"),
    false,
  );
  assert.equal(
    isAcceptedPruneHistoryDayManifestKey("history/v2/observations/day_utc=2026-06-12/connector_id=1/pollutant_code=no2/manifest.json"),
    false,
  );
});

test("connector-day gate is exact Prune Daily deletion authority", async () => {
  const dayUtc = "2026-06-12";
  const completeConnectorTwo = {
    day_utc: dayUtc,
    connector_id: 2,
    history_done: true,
    history_manifest_key: canonicalObservationConnectorManifestKey(dayUtc, 2),
    history_manifest_hash: "a".repeat(64),
    history_row_count: 10,
    history_file_count: 1,
    history_total_bytes: 100,
    history_completed_at: "2026-06-13T01:02:03.000Z",
    source_content_hash: "b".repeat(64),
    source_content_hash_contract_version: 1,
    source_content_hash_row_count: 10,
    completion_source: "prune_daily_phase_b",
  };
  assert.equal(isValidConnectorHistoryGateEvidence(completeConnectorTwo), true);
  for (const missingField of [
    "history_manifest_key",
    "history_manifest_hash",
    "history_completed_at",
    "history_row_count",
    "history_file_count",
    "history_total_bytes",
    "source_content_hash",
    "source_content_hash_contract_version",
    "source_content_hash_row_count",
    "completion_source",
  ]) {
    assert.equal(
      isValidConnectorHistoryGateEvidence({ ...completeConnectorTwo, [missingField]: null }),
      false,
      `${missingField} must fail closed`,
    );
  }
  assert.equal(
    isValidConnectorHistoryGateEvidence({ ...completeConnectorTwo, completion_source: "history_integrity" }),
    false,
    "Integrity-created evidence must not authorise deletion",
  );
  assert.equal(
    isValidConnectorHistoryGateEvidence({ ...completeConnectorTwo, completion_source: "historical_adoption" }),
    false,
    "legacy/adoption evidence must not authorise deletion",
  );
  for (const malformedCounts of [
    { history_row_count: -1 },
    { history_file_count: "one" },
    { history_total_bytes: "" },
    { history_row_count: 10, history_file_count: 0 },
    { history_row_count: 0, history_file_count: 1, history_total_bytes: 100 },
  ]) {
    assert.equal(
      isValidConnectorHistoryGateEvidence({ ...completeConnectorTwo, ...malformedCounts }),
      false,
      `malformed count evidence must fail closed: ${JSON.stringify(malformedCounts)}`,
    );
  }
  for (const missingZeroCount of ["history_row_count", "history_file_count", "history_total_bytes"]) {
    assert.equal(
      isValidConnectorHistoryGateEvidence({
        ...completeConnectorTwo,
        history_row_count: 0,
        history_file_count: 0,
        history_total_bytes: 0,
        [missingZeroCount]: null,
      }),
      false,
      `${missingZeroCount} must not be coerced to zero`,
    );
  }

  const gateMap = new Map([
    [connectorDayGateKey(dayUtc, 2), true],
  ]);
  const buckets = [1, 2].map((connectorId) => ({
    connector_id: String(connectorId),
    hour_start: `${dayUtc}T05:00:00.000Z`,
    observation_count: 10n,
  }));
  const preRepair = filterBucketsByConnectorHistoryGate(buckets, gateMap);
  const postRepair = filterBucketsByConnectorHistoryGate(buckets, gateMap);
  const aggregateDayHistoryDone = false;
  assert.equal(aggregateDayHistoryDone, false);
  for (const result of [preRepair, postRepair]) {
    assert.deepEqual(result.allowedBuckets.map((bucket) => bucket.connector_id), ["2"]);
    assert.deepEqual(result.blockedBuckets.map((bucket) => bucket.connector_id), ["1"]);
    assert.equal(result.blockedBuckets[0].day_utc, dayUtc);
    assert.equal(result.blockedBuckets[0].reason, "history_not_complete_for_connector_day");
  }

  // Aggregate day truth is deliberately absent from the connector map and
  // therefore cannot grant connector 1 deletion authority.
  const aggregateDayGate = new Map([[dayUtc, true]]);
  assert.equal(aggregateDayGate.get(dayUtc), true);
  assert.equal(preRepair.blockedBuckets.some((bucket) => bucket.connector_id === "1"), true);

  const simulatedGateState = new Map([
    [connectorDayGateKey(dayUtc, 1), true],
    [connectorDayGateKey(dayUtc, 2), true],
  ]);
  const fakeClient = {
    async query(_sql, params) {
      simulatedGateState.set(connectorDayGateKey(params[0], params[1]), false);
      return { rowCount: 1, rows: [] };
    },
  };
  await setConnectorDayGateIncomplete(fakeClient, { day_utc: dayUtc, connector_id: 1 });
  assert.equal(simulatedGateState.get(connectorDayGateKey(dayUtc, 1)), false);
  assert.equal(simulatedGateState.get(connectorDayGateKey(dayUtc, 2)), true);

});

test("aggregate day-gate totals include connectors preserved in the merged day manifest", () => {
  const dayUtc = "2026-07-21";
  const connectorManifests = [
    { connectorId: 1, rows: 10, bytes: 100 },
    { connectorId: 2, rows: 20, bytes: 200 },
  ].map(({ connectorId, rows, bytes }) => {
    const pollutantCode = "no2";
    const pollutantManifest = buildHistoryV2PollutantManifest({
      domain: "observations",
      dayUtc,
      connectorId,
      pollutantCode,
      manifestKey: `history/v2/observations/day_utc=${dayUtc}/connector_id=${connectorId}/pollutant_code=${pollutantCode}/manifest.json`,
      sourceRowCount: rows,
      fileEntries: [{
        key: `history/v2/observations/day_utc=${dayUtc}/connector_id=${connectorId}/pollutant_code=${pollutantCode}/part-00000.parquet`,
        row_count: rows,
        bytes,
      }],
      observationContentHash: { observation_content_hash_row_count: rows },
      backedUpAtUtc: "2026-07-22T00:00:00.000Z",
    });
    return buildHistoryV2ConnectorManifest({
      domain: "observations",
      dayUtc,
      connectorId,
      manifestKey: canonicalObservationConnectorManifestKey(dayUtc, connectorId),
      pollutantManifests: [pollutantManifest],
      backedUpAtUtc: "2026-07-22T00:00:00.000Z",
    });
  });
  const manifestKey = `history/v2/observations/day_utc=${dayUtc}/manifest.json`;
  const dayManifest = buildHistoryV2DayManifest({
    domain: "observations",
    dayUtc,
    manifestKey,
    connectorManifests,
    backedUpAtUtc: "2026-07-22T00:00:00.000Z",
  });
  const totals = summarizeVerifiedMergedDayManifestForGate({ manifest: dayManifest, manifestKey, dayUtc });
  assert.equal(totals.history_row_count, 30n);
  assert.equal(totals.history_file_count, 2);
  assert.equal(totals.history_total_bytes, 300n);
});

test("candidate and connector gate completion persist identical source identity", async () => {
  const dayUtc = "2026-07-21";
  const sourceIdentity = computePruneConnectorSourceIdentity(
    canonicalCandidateRows(dayUtc, 7, 2),
  );
  const calls = [];
  const client = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (/update uk_aq_ops\.history_candidates/i.test(sql)) {
        return { rowCount: 1, rows: [{
          day_utc: dayUtc, connector_id: 7, status: 'complete', run_id: 'run-1',
          last_error: 'PRUNE_FIRST_DELETE_READY:v1', expected_row_count: '2',
          manifest_key: canonicalObservationConnectorManifestKey(dayUtc, 7),
          history_row_count: '2', history_file_count: 1, history_total_bytes: '100',
          history_completed_at: '2026-07-21 00:00:00+00',
          ...sourceIdentity,
        }] };
      }
      if (/insert into uk_aq_ops\.prune_connector_day_gates/i.test(sql)) {
        return { rowCount: 1, rows: [{
          day_utc: dayUtc, connector_id: 7, history_done: true,
          history_run_id: 'run-1',
          history_manifest_key: canonicalObservationConnectorManifestKey(dayUtc, 7),
          history_manifest_hash: 'a'.repeat(64),
          history_row_count: '2', history_file_count: 1, history_total_bytes: '100',
          history_completed_at: '2026-07-21 00:00:00+00',
          completion_source: 'prune_daily_phase_b', ...sourceIdentity,
        }] };
      }
      if (sql === 'commit') return { command: 'COMMIT', rows: [], rowCount: null };
      return { rows: [], rowCount: 1 };
    },
  };
  await markCandidateAndConnectorGateCompleteForTest(client, {
    dayUtc,
    connectorId: 7,
    runId: "run-1",
    manifestKey: canonicalObservationConnectorManifestKey(dayUtc, 7),
    manifestHash: "a".repeat(64),
    historyRowCount: 2n,
    historyFileCount: 1,
    historyTotalBytes: 100n,
    sourceIdentity,
  });
  const candidateWrite = calls.find(({ sql }) => /update uk_aq_ops\.history_candidates/i.test(sql));
  const gateWrite = calls.find(({ sql }) => /insert into uk_aq_ops\.prune_connector_day_gates/i.test(sql));
  assert.deepEqual(candidateWrite.params.slice(7, 10), [
    sourceIdentity.source_content_hash,
    sourceIdentity.source_content_hash_contract_version,
    sourceIdentity.source_content_hash_row_count,
  ]);
  assert.deepEqual(gateWrite.params.slice(8, 11), candidateWrite.params.slice(7, 10));
  assert.equal(candidateWrite.params[10], "PRUNE_FIRST_DELETE_READY:v1");
  assert.match(candidateWrite.sql, /last_error = \$11/);

  const completedGateCallCount = calls.length;
  const aqiResult = await runCandidateAqilevelsStageForTest({
    client,
    runtime: { phase_b_calculate_aqi_from_observations_enabled: false },
    candidate: { day_utc: dayUtc, connector_id: 7 },
    observationResult: { verified: true },
    summary: { aggregate_day_failures: [] },
    withConnectorDayHistoryLockAdapter: async () => assert.fail("disabled AQI must not acquire its connector lock"),
    exportCandidateAqiAdapter: async () => assert.fail("disabled AQI must not run after connector-gate completion"),
  });
  assert.deepEqual(aqiResult, { status: "skipped", reason: "aqilevels_disabled" });
  assert.equal(calls.length, completedGateCallCount, "disabled AQI must not revoke the completed observation gate");
});

function originalGateCompletionFixture({ candidateRows = 1, gateOverride = {},
  outboxError = null, savepointRecoveryError = null, commitError = null, commitCommand = 'COMMIT' } = {}) {
  const dayUtc = '2026-10-10';
  const connectorId = 1;
  const runId = 'ca2a2ad8-c46c-4d65-9ee0-7147f03684eb';
  const sourceIdentity = computePruneConnectorSourceIdentity(canonicalCandidateRows(dayUtc, connectorId, 2));
  const manifestKey = canonicalObservationConnectorManifestKey(dayUtc, connectorId);
  const input = { dayUtc, connectorId, runId, manifestKey, manifestHash: 'a'.repeat(64),
    historyRowCount: 2n, historyFileCount: 1, historyTotalBytes: 100n,
    sourceIdentity, writerGitSha: '4'.repeat(40) };
  const completedAt = '2026-10-10 00:00:00+00';
  const candidate = { day_utc: dayUtc, connector_id: connectorId, status: 'complete',
    run_id: runId, last_error: 'PRUNE_FIRST_DELETE_READY:v1', expected_row_count: '2',
    manifest_key: manifestKey, history_row_count: '2', history_file_count: 1,
    history_total_bytes: '100', history_completed_at: completedAt, ...sourceIdentity };
  const gate = { day_utc: dayUtc, connector_id: connectorId, history_done: true,
    history_run_id: runId, history_manifest_key: manifestKey,
    history_manifest_hash: input.manifestHash, history_row_count: '2',
    history_file_count: 1, history_total_bytes: '100',
    history_completed_at: completedAt, completion_source: 'prune_daily_phase_b',
    ...sourceIdentity, ...gateOverride };
  const calls = [];
  const client = { async query(sql, params = []) {
    calls.push({ sql, params });
    if (/update uk_aq_ops\.history_candidates/i.test(sql)) {
      return { rowCount: candidateRows, rows: candidateRows === 1 ? [candidate] : [] };
    }
    if (/insert into uk_aq_ops\.prune_connector_day_gates/i.test(sql)) {
      return { rowCount: 1, rows: [gate] };
    }
    if (/select uk_aq_ops\.insert_prune_jsongen_gate_acceptance/i.test(sql) && outboxError) {
      throw outboxError;
    }
    if (/rollback to savepoint/i.test(sql) && savepointRecoveryError) {
      throw savepointRecoveryError;
    }
    if (sql === 'commit') {
      if (commitError) throw commitError;
      return { command: commitCommand, rows: [], rowCount: null };
    }
    return { rowCount: 0, rows: [] };
  } };
  return { client, calls, input };
}

test('optional Prune outbox insert uses the protected connection after mandatory returned-row checks', async () => {
  const { client, calls, input } = originalGateCompletionFixture();
  const evidence = { pending_disposition: 'not_attempted',
    original_source_status_provenance: 'not_captured', final_evidence_state: 'not_captured' };
  const outcome = await markCandidateAndConnectorGateCompleteForTest(client,
    { ...input, outbox: { evidence, bytes: null } });
  assert.equal(outcome.gate_state, 'committed');
  assert.equal(outcome.outbox_state, 'inserted');
  assert.equal(outcome.outbox_reason, null);
  // A v2-shaped fixture cannot be promoted to a v3 reference, even after a
  // successful mocked insert. The real v2 path never requests an outbox.
  const isV3 = input.manifestKey.startsWith('history/v3/');
  assert.equal(outcome.post_commit_handover.state, isV3 ? 'reference_prepared' : 'reference_unavailable');
  if (isV3) assert.equal(outcome.post_commit_handover.message.readiness, 'incomplete_pending_source');
  assert.equal(outcome.post_commit_handover.delivery_state, 'not_attempted');
  assert.equal(outcome.post_commit_handover.ready_for_independent_authentication, false);
  assert.deepEqual(calls.map(({ sql }) => sql.trim().split(/\s+/)[0].toLowerCase()),
    ['begin', 'update', 'insert', 'savepoint', 'select', 'release', 'commit']);
  assert.match(calls[1].sql, /and run_id = \$3[\s\S]*and status = 'in_progress'/);
  assert.match(calls[1].sql, /and expected_row_count = \$5::bigint[\s\S]*returning/);
  assert.equal(calls[4].params.length, 6);
  assert.deepEqual(calls[4].params.slice(0, 4),
    [input.dayUtc, input.connectorId, input.runId, input.writerGitSha]);
  assert.deepEqual(JSON.parse(calls[4].params[4]), evidence);
  assert.equal(calls[4].params[5], null);
});

test('optional evidence constraint failure rolls back only the savepoint and commits the valid gate', async () => {
  for (const error of [
    Object.assign(new Error('evidence check failed'), { code: '23514' }),
    Object.assign(new Error('Prune JSONgen final preparation identity disagrees with accepted gate'),
      { code: 'P0001' }),
  ]) {
    const { client, calls, input } = originalGateCompletionFixture({ outboxError: error });
    const outcome = await markCandidateAndConnectorGateCompleteForTest(client,
      { ...input, outbox: { evidence: { pending_disposition: 'not_attempted' } } });
    assert.equal(outcome.gate_state, 'committed');
    assert.equal(outcome.outbox_state, 'outbox_missing');
    assert.equal(outcome.outbox_reason, `insert_${error.code}`);
    assert.equal(outcome.post_commit_handover.state, 'not_prepared');
    assert.deepEqual(calls.slice(-3).map(({ sql }) => sql.toLowerCase()),
      ['rollback to savepoint jsongen_outbox', 'release savepoint jsongen_outbox', 'commit']);
  }
});

test('a duplicate immutable event stays unresolved without overwriting it or blocking the gate', async () => {
  const error = Object.assign(new Error('duplicate event'), { code: '23505' });
  const { client, calls, input } = originalGateCompletionFixture({ outboxError: error });
  const outcome = await markCandidateAndConnectorGateCompleteForTest(client,
    { ...input, outbox: { evidence: { pending_disposition: 'not_attempted' } } });
  assert.equal(outcome.gate_state, 'committed');
  assert.equal(outcome.outbox_state, 'outbox_unresolved');
  assert.equal(outcome.outbox_reason, 'insert_23505');
  assert.equal(outcome.post_commit_handover.state, 'not_prepared');
  assert.doesNotMatch(calls.find(({ sql }) => /insert_prune_jsongen_gate_acceptance/i.test(sql)).sql,
    /on conflict/i);
  assert.equal(calls.at(-1).sql, 'commit');
});

test('candidate mismatch and returned-gate mismatch fail closed before an optional savepoint', async () => {
  for (const options of [{ candidateRows: 0 }, { gateOverride: { history_run_id: 'another-run' } }]) {
    const { client, calls, input } = originalGateCompletionFixture(options);
    await assert.rejects(markCandidateAndConnectorGateCompleteForTest(client,
      { ...input, outbox: { evidence: { pending_disposition: 'not_attempted' } } }),
    /Original Prune candidate/);
    assert.equal(calls.some(({ sql }) => /savepoint|insert_prune_jsongen_gate_acceptance|^commit$/i.test(sql)), false);
    assert.equal(calls.at(-1).sql, 'rollback');
  }
});

test('unrecoverable outbox or failed savepoint recovery cannot commit the original gate', async () => {
  for (const options of [
    { outboxError: Object.assign(new Error('connection lost'), { code: '08006' }) },
    { outboxError: Object.assign(new Error('invalid evidence'), { code: '23514' }),
      savepointRecoveryError: new Error('rollback to savepoint failed') },
    { outboxError: Object.assign(new Error('Prune JSONgen acceptance is not bound to the original candidate/gate transaction'),
      { code: 'P0001' }) },
  ]) {
    const { client, calls, input } = originalGateCompletionFixture(options);
    await assert.rejects(markCandidateAndConnectorGateCompleteForTest(client,
      { ...input, outbox: { evidence: { pending_disposition: 'not_attempted' } } }));
    assert.equal(calls.some(({ sql }) => sql === 'commit'), false);
    assert.equal(calls.at(-1).sql, 'rollback');
  }
});

test('default-off Prune completion never calls the schema-only outbox interface', async () => {
  const { client, calls, input } = originalGateCompletionFixture();
  const outcome = await markCandidateAndConnectorGateCompleteForTest(client, input);
  assert.equal(outcome.gate_state, 'committed');
  assert.equal(outcome.outbox_state, 'disabled');
  assert.equal(outcome.outbox_reason, null);
  assert.equal(outcome.post_commit_handover.state, 'not_prepared');
  assert.equal(calls.some(({ sql }) => /savepoint|insert_prune_jsongen_gate_acceptance/i.test(sql)), false);
  assert.equal(calls.at(-1).sql, 'commit');
});

test('lost or ROLLBACK COMMIT acknowledgement cannot return a successful original handover', async () => {
  for (const options of [
    { commitError: Object.assign(new Error('connection lost at commit'), { code: '08006' }) },
    { commitCommand: 'ROLLBACK' },
  ]) {
    const { client, calls, input } = originalGateCompletionFixture(options);
    await assert.rejects(markCandidateAndConnectorGateCompleteForTest(client,
      { ...input, outbox: { evidence: { pending_disposition: 'not_attempted' } } }),
    error => error.original_gate_state === 'unconfirmed');
    assert.equal(calls.at(-1).sql, 'rollback');
  }
});

test('original-session assertions surround the separate protected COMMIT and remain mandatory on optional failure', async () => {
  for (const optionalFailure of [false, true]) {
    const { client, calls, input } = originalGateCompletionFixture(optionalFailure
      ? { outboxError: Object.assign(new Error('optional evidence rejected'), { code: '23514' }) } : {});
    const boundaries = [];
    const outcome = await markCandidateAndConnectorGateCompleteForTest(client, { ...input,
      outbox: { evidence: { pending_disposition: 'not_attempted' } },
      assertOriginalOperationHeld: async stage => {
        boundaries.push(stage);
        if (stage === 'gate_begin') assert.equal(calls.length, 0);
        if (stage === 'gate_commit') assert.notEqual(calls.at(-1)?.sql, 'commit');
        if (stage === 'gate_committed') assert.equal(calls.at(-1)?.sql, 'commit');
      },
    });
    assert.equal(outcome.gate_state, 'committed');
    assert.deepEqual(boundaries, ['gate_begin', 'gate_commit', 'gate_committed']);
    if (optionalFailure) assert.equal(outcome.outbox_state, 'outbox_missing');
  }
  for (const lostAt of ['gate_begin', 'gate_commit', 'gate_committed']) {
    const { client, calls, input } = originalGateCompletionFixture();
    await assert.rejects(markCandidateAndConnectorGateCompleteForTest(client, { ...input,
      outbox: { evidence: { pending_disposition: 'not_attempted' } },
      assertOriginalOperationHeld: async stage => {
        if (stage === lostAt) throw Object.assign(new Error('original owner lost'), { code: 'UK_AQ_PRUNE_ORIGINAL_OPERATION_LOST' });
      },
    }), error => error.code === 'UK_AQ_PRUNE_ORIGINAL_OPERATION_LOST'
      && (lostAt !== 'gate_committed' || error.original_gate_state === 'unconfirmed'));
    assert.equal(calls.some(c => c.sql === 'commit'), lostAt === 'gate_committed');
    if (lostAt === 'gate_begin') assert.equal(calls.length, 0);
  }
});

test("incomplete connector gate clears all source identity fields", async () => {
  let statement = "";
  await setConnectorDayGateIncomplete({
    async query(sql) {
      statement = sql;
      return { rows: [], rowCount: 1 };
    },
  }, { day_utc: "2026-07-21", connector_id: 7 });
  assert.match(statement, /source_content_hash = null/);
  assert.match(statement, /source_content_hash_contract_version = null/);
  assert.match(statement, /source_content_hash_row_count = null/);
});

function canonicalCandidateRows(dayUtc, connectorId, count) {
  return Array.from({ length: count }, (_, index) => ({
    connector_id: connectorId,
    station_id: connectorId * 10,
    timeseries_id: connectorId * 1000 + index + 1,
    pollutant_code: "no2",
    observed_at_utc: `${dayUtc}T${String(index % 24).padStart(2, "0")}:00:00.000Z`,
    value: index + 0.5,
    status: index % 2 === 0 ? "P" : "R",
  }));
}

function completeCandidate(dayUtc, connectorId, expectedRowCount, minObservedAt, maxObservedAt) {
  const sourceIdentity = computePruneConnectorSourceIdentity(
    canonicalCandidateRows(dayUtc, connectorId, expectedRowCount),
  );
  return {
    day_utc: dayUtc,
    connector_id: connectorId,
    expected_row_count: String(expectedRowCount),
    min_observed_at: minObservedAt,
    max_observed_at: maxObservedAt,
    status: "complete",
    run_id: "previous-run",
    last_error: "PRUNE_FIRST_DELETE_READY:v1",
    manifest_key: canonicalObservationConnectorManifestKey(dayUtc, connectorId, "v2"),
    history_row_count: String(expectedRowCount),
    history_file_count: 1,
    history_total_bytes: "100",
    ...sourceIdentity,
    resume_last_timeseries_id: null,
    resume_last_observed_at: null,
    resume_part_index: 0,
    resume_exported_row_count: "0",
    resume_parts_json: [],
  };
}

function candidatePopulationClient({ candidates, gates, sourceRows, canonicalRowsByConnectorDay = new Map() }) {
  return {
    async query(sql, params = []) {
      const normalized = sql.trim().replace(/\s+/g, " ");
      if (/select distinct op\.code/i.test(sql)) return { rows: [] };
      if (/^begin isolation level repeatable read$/i.test(sql.trim()) || /^(commit|rollback)$/i.test(sql.trim())) {
        return { rows: [] };
      }
      if (/from uk_aq_ops\.history_candidates[\s\S]+for update/i.test(sql)) {
        assert.match(sql, /day_utc::text as day_utc/i);
        return { rows: [candidates.get(connectorDayGateKey(params[0], params[1]))] };
      }
      if (/uk_aq_phase_b_history_rows_v2/i.test(sql)) {
        const key = connectorDayGateKey(params[1].slice(0, 10), params[0]);
        assert.ok(canonicalRowsByConnectorDay.has(key), `Unexpected canonical source query for ${key}`);
        return { rows: canonicalRowsByConnectorDay.get(key) };
      }
      if (/^update uk_aq_ops\.history_candidates set status = 'pending', run_id = null, last_error = \$3,/i.test(normalized)) {
        assert.match(normalized, /where day_utc = \$1::date and connector_id = \$2::integer and status = 'complete'$/i);
        const key = connectorDayGateKey(params[0], params[1]);
        const previous = candidates.get(key);
        assert.equal(previous?.status, "complete");
        candidates.set(key, {
          ...previous,
          status: "pending",
          run_id: null,
          last_error: params[2],
          manifest_key: null,
          history_row_count: null,
          history_file_count: null,
          history_total_bytes: null,
          history_completed_at: null,
          source_content_hash: null,
          source_content_hash_contract_version: null,
          source_content_hash_row_count: null,
          resume_last_timeseries_id: null,
          resume_last_observed_at: null,
          resume_part_index: 0,
          resume_exported_row_count: "0",
          resume_parts_json: [],
        });
        return { rows: [], rowCount: 1 };
      }
      if (/^insert into uk_aq_ops\.prune_connector_day_gates \( day_utc, connector_id, history_done, updated_at \)/i.test(normalized)) {
        assert.match(normalized, /values \(\$1::date, \$2::integer, false, now\(\)\) on conflict \(day_utc, connector_id\) do update set history_done = false,/i);
        assert.equal(params.length, 2);
        gates.set(connectorDayGateKey(params[0], params[1]), false);
        return { rows: [], rowCount: 1 };
      }
      assert.match(normalized, /^with source_aggregates as \(/i);
      assert.match(sql, /source_changes as materialized/i);
      assert.match(sql, /invalidated_connector_gates as/i);
      assert.match(sql, /on conflict \(day_utc, connector_id\)/i);
      const rows = sourceRows.map((source) => {
        const key = connectorDayGateKey(source.day_utc, source.connector_id);
        const previous = candidates.get(key);
        const changed = previous?.status === "complete" && (
          String(previous.expected_row_count) !== String(source.expected_row_count)
          || previous.min_observed_at !== source.min_observed_at
          || previous.max_observed_at !== source.max_observed_at
        );
        const next = changed
          ? {
            ...previous,
            ...source,
            expected_row_count: String(source.expected_row_count),
            status: "pending",
            run_id: null,
            manifest_key: null,
            history_row_count: null,
            history_file_count: null,
            history_total_bytes: null,
          }
          : previous;
        candidates.set(key, next);
        if (changed) gates.set(key, false);
        return {
          ...next,
          source_row_count: String(source.expected_row_count),
          excluded_row_count: "0",
          excluded_pollutant_counts: {},
          source_changed_connector_gate_invalidated: changed,
          previous_expected_row_count: previous.expected_row_count,
          current_expected_row_count: String(source.expected_row_count),
          previous_min_observed_at: previous.min_observed_at,
          current_min_observed_at: source.min_observed_at,
          previous_max_observed_at: previous.max_observed_at,
          current_max_observed_at: source.max_observed_at,
        };
      });
      return { rows };
    },
  };
}

test("real candidate population invalidates only the connector gate whose completed source identity changed", async () => {
  const dayUtc = "2026-07-21";
  const unrelatedDayUtc = "2026-07-20";
  const changedKey = connectorDayGateKey(dayUtc, 1);
  const unchangedKey = connectorDayGateKey(dayUtc, 2);
  const unrelatedKey = connectorDayGateKey(unrelatedDayUtc, 1);
  const changed = completeCandidate(dayUtc, 1, 10, `${dayUtc}T00:00:00.000Z`, `${dayUtc}T09:00:00.000Z`);
  const unchanged = completeCandidate(dayUtc, 2, 20, `${dayUtc}T00:00:00.000Z`, `${dayUtc}T19:00:00.000Z`);
  const unrelated = completeCandidate(unrelatedDayUtc, 1, 1, `${unrelatedDayUtc}T00:00:00.000Z`, `${unrelatedDayUtc}T00:00:00.000Z`);
  const candidates = new Map([
    [changedKey, { ...changed }],
    [unchangedKey, { ...unchanged }],
    [unrelatedKey, { ...unrelated }],
  ]);
  const gates = new Map([
    [changedKey, true],
    [unchangedKey, true],
    [unrelatedKey, true],
  ]);
  const sourceRows = [changed, unchanged].map(({
    day_utc, connector_id, expected_row_count, min_observed_at, max_observed_at,
  }) => ({ day_utc, connector_id, expected_row_count, min_observed_at, max_observed_at }));
  // A value-only change leaves the population query's counts and time bounds unchanged.
  const changedRows = canonicalCandidateRows(dayUtc, 1, 10);
  changedRows[0].value += 1;
  const canonicalRowsByConnectorDay = new Map([
    [changedKey, changedRows],
    [unchangedKey, canonicalCandidateRows(dayUtc, 2, 20)],
  ]);

  const [invalidated, preserved] = await populateBackupCandidatesForTest({
    client: candidatePopulationClient({ candidates, gates, sourceRows, canonicalRowsByConnectorDay }),
    latestEligibleWindowEndIso: "2026-07-22T00:00:00.000Z",
    runtime: { history_write_version: "v2" },
  });

  assert.equal(candidates.get(changedKey).status, "pending");
  assert.equal(candidates.get(changedKey).last_error, "source_identity_mismatch");
  assert.equal(candidates.get(changedKey).manifest_key, null);
  assert.equal(candidates.get(changedKey).source_content_hash, null);
  assert.deepEqual(candidates.get(unchangedKey), unchanged);
  assert.deepEqual(candidates.get(unrelatedKey), unrelated);
  assert.deepEqual(gates, new Map([[changedKey, false], [unchangedKey, true], [unrelatedKey, true]]));
  assert.equal(invalidated.source_changed_connector_gate_invalidated, true);
  assert.equal(invalidated.source_identity_failure_reason, "source_identity_mismatch");
  assert.equal(preserved.source_changed_connector_gate_invalidated, false);
  assert.equal(preserved.source_identity_match, true);

  const { allowedBuckets, blockedBuckets } = filterBucketsByConnectorHistoryGate(
    [1, 2].map(connector_id => ({ connector_id, hour_start: `${dayUtc}T00:00:00.000Z`, observation_count: 1n })),
    new Map([...gates, [dayUtc, true]]),
  );
  assert.deepEqual(allowedBuckets.map(bucket => bucket.connector_id), [2]);
  assert.deepEqual(blockedBuckets.map(bucket => bucket.connector_id), [1]);
  assert.equal(blockedBuckets[0].reason, "history_not_complete_for_connector_day");
});

test("identical legacy completed source is blocked when first-deletion state is unknown", async () => {
  const dayUtc = "2026-07-21";
  const candidate = completeCandidate(dayUtc, 7, 2, `${dayUtc}T00:00:00.000Z`, `${dayUtc}T01:00:00.000Z`);
  candidate.last_error = null;
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/select distinct op\.code/i.test(sql)) return { rows: [] };
      if (/source_aggregates as/i.test(sql)) return { rows: [{
        ...candidate, source_row_count: "2", excluded_row_count: "0", excluded_pollutant_counts: {},
      }] };
      if (/^begin isolation level repeatable read$|^commit$|^rollback$/i.test(sql.trim())) return { rows: [] };
      if (/from uk_aq_ops\.history_candidates[\s\S]+for update/i.test(sql)) return { rows: [candidate] };
      if (/select history_manifest_hash/i.test(sql)) return { rows: [{ history_manifest_hash: "a".repeat(64) }] };
      if (/^update uk_aq_ops\.history_candidates/im.test(sql)) return { rows: [], rowCount: 1 };
      if (/insert into uk_aq_ops\.prune_connector_day_gates/i.test(sql)) return { rows: [], rowCount: 1 };
      throw new Error(`Unexpected candidate query: ${sql.slice(0, 80)}`);
    },
  };
  const [blocked] = await populateBackupCandidatesForTest({
    client, latestEligibleWindowEndIso: "2026-07-27T00:00:00.000Z",
    runtime: { history_write_version: "v2" },
  });
  assert.equal(blocked.status, "failed");
  assert.match(blocked.last_error, /^PRUNE_FIRST_DELETE_UNPROVEN:/);
  assert.equal(JSON.parse(blocked.last_error.split("PRUNE_FIRST_DELETE_UNPROVEN:")[1]).previous_authority,
    `${candidate.manifest_key}#${"a".repeat(64)}`);
  assert.equal(queries.some(({ sql }) => /uk_aq_phase_b_history_rows_v2/i.test(sql)), false);
  assert.equal(queries.some(({ sql }) => /insert into uk_aq_ops\.prune_connector_day_gates/i.test(sql)), true);
});

test("v3 candidate population reopens an old complete v2 row only when current source exists", async () => {
  const dayUtc = "2026-08-31";
  const connectorId = 2;
  const canonicalRows = canonicalCandidateRows(dayUtc, connectorId, 2);
  const oldCandidate = {
    day_utc: dayUtc,
    connector_id: connectorId,
    expected_row_count: "2",
    min_observed_at: `${dayUtc}T00:00:00.000Z`,
    max_observed_at: `${dayUtc}T01:00:00.000Z`,
    status: "complete",
    run_id: "historical-v2-run",
    last_error: "PRUNE_FIRST_DELETE_READY:v1",
    manifest_key: canonicalObservationConnectorManifestKey(dayUtc, connectorId, "v2"),
    history_row_count: "2",
    history_file_count: 1,
    history_total_bytes: "100",
    ...computePruneConnectorSourceIdentity(canonicalRows),
    resume_part_index: 0,
    resume_exported_row_count: "0",
    resume_parts_json: [],
    source_row_count: "2",
    excluded_row_count: "0",
    excluded_pollutant_counts: {},
  };
  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      const normalized = sql.trim();
      if (/select distinct op\.code/i.test(sql)) return { rows: [] };
      if (/^begin isolation level repeatable read$|^commit$|^rollback$/i.test(normalized)) {
        return { rows: [] };
      }
      if (/from uk_aq_ops\.history_candidates[\s\S]+for update/i.test(sql)) {
        return { rows: [oldCandidate] };
      }
      if (/uk_aq_phase_b_history_rows_v2/i.test(sql)) return { rows: canonicalRows };
      if (/source_aggregates as/i.test(sql)) return { rows: [oldCandidate] };
      return { rows: [], rowCount: 1 };
    },
  };

  const [candidate] = await populateBackupCandidatesForTest({
    client,
    latestEligibleWindowEndIso: "2026-09-02T00:00:00.000Z",
    runtime: { history_write_version: "v3" },
  });

  const populationSql = queries.find(({ sql }) => /source_aggregates as/i.test(sql))?.sql || "";
  assert.match(populationSql, /from source_aggregates sa/i);
  assert.doesNotMatch(populationSql, /existing_complete\.day_utc is null/i);
  assert.equal(candidate.status, "pending");
  assert.equal(candidate.source_identity_failure_reason, "history_generation_changed");
  assert.equal(candidate.source_changed_connector_gate_invalidated, true);
  assert.equal(
    queries.some(({ sql, params }) =>
      /^update uk_aq_ops\.history_candidates/im.test(sql)
      && params[2] === "history_generation_changed"
    ),
    true,
  );
  assert.equal(
    queries.some(({ sql }) => /insert into uk_aq_ops\.prune_connector_day_gates/i.test(sql)),
    true,
  );

  const historicalOnlyQueries = [];
  const historicalOnly = await populateBackupCandidatesForTest({
    client: {
      async query(sql) {
        historicalOnlyQueries.push(sql);
        return { rows: [] };
      },
    },
    latestEligibleWindowEndIso: "2026-09-02T00:00:00.000Z",
    runtime: { history_write_version: "v3" },
  });
  assert.deepEqual(historicalOnly, []);
  assert.equal(historicalOnlyQueries.length, 2);
  assert.match(historicalOnlyQueries[1], /from source_aggregates sa/i);
  assert.doesNotMatch(historicalOnlyQueries[1], /existing_complete\.day_utc is null/i);
});

test("v3 rediscovery reports a completed deletion when identical historical rows reappear", async () => {
  const marker = "PRUNE_FIRST_DELETE_CONSUMED:" + JSON.stringify({
    previous_authority: "history/v3/observations/connector-manifest#hash",
    reason: "Original connector-day source was already deleted",
    next_action: "review_reappeared_historical_rows_before_authorising_deletion",
  });
  const replayed = {
    day_utc: "2026-08-31", connector_id: 2, expected_row_count: "2",
    min_observed_at: "2026-08-31T00:00:00.000Z",
    max_observed_at: "2026-08-31T01:00:00.000Z",
    status: "failed", run_id: "original-v3-run", last_error: marker,
    source_row_count: "2", excluded_row_count: "0", excluded_pollutant_counts: {},
    resume_part_index: 0, resume_exported_row_count: "0", resume_parts_json: [],
  };
  const client = {
    async query(sql) {
      if (/select distinct op\.code/i.test(sql)) return { rows: [] };
      if (/source_aggregates as/i.test(sql)) {
        assert.match(sql, /from source_aggregates sa/);
        assert.doesNotMatch(sql, /existing_complete\.day_utc is null/);
        assert.match(sql, /status = 'complete'[\s\S]*PRUNE_FIRST_DELETE_CONSUMED/);
        assert.match(sql, /when \([\s\S]*PRUNE_FIRST_DELETE_CONSUMED[\s\S]*then 'failed'/);
        return { rows: [replayed] };
      }
      throw new Error(`Unexpected fake PostgreSQL query: ${sql.slice(0, 80)}`);
    },
  };
  const [candidate] = await populateBackupCandidatesForTest({
    client,
    latestEligibleWindowEndIso: "2026-09-02T00:00:00.000Z",
    runtime: { history_write_version: "v3" },
  });
  assert.equal(candidate.status, "failed");
  assert.equal(candidate.last_error, marker);
});

test("selected day finalization excludes exact retired v1 and historical v2 completions", () => {
  const dayUtc = "2026-08-31";
  const currentComplete = {
    day_utc: dayUtc,
    connector_id: 8,
    status: "complete",
    manifest_key: canonicalObservationConnectorManifestKey(dayUtc, 8, "v3"),
  };
  const historicalComplete = {
    day_utc: dayUtc,
    connector_id: 2,
    status: "complete",
    manifest_key: canonicalObservationConnectorManifestKey(dayUtc, 2, "v2"),
  };
  const retiredComplete = {
    day_utc: dayUtc,
    connector_id: 1,
    status: "complete",
    manifest_key: `history/v1/observations/day_utc=${dayUtc}/connector_id=1/manifest.json`,
  };
  const currentOnly = filterDayCandidatesForSelectedGeneration(
    [retiredComplete, historicalComplete, currentComplete],
    "v3",
  );
  assert.deepEqual(currentOnly.map(({ connector_id }) => connector_id), [8]);
  assert.equal(computeDayGateState(currentOnly).all_complete, true);
  assert.deepEqual(
    filterDayCandidatesForSelectedGeneration([retiredComplete, historicalComplete, currentComplete], "v2")
      .map(({ connector_id }) => connector_id),
    [2],
    "the rule is symmetric and selected-generation based",
  );

  const incomplete = [
    { day_utc: dayUtc, connector_id: 3, status: "pending", manifest_key: null },
    {
      day_utc: dayUtc,
      connector_id: 4,
      status: "failed",
      manifest_key: canonicalObservationConnectorManifestKey(dayUtc, 4, "v2"),
    },
    { day_utc: dayUtc, connector_id: 5, status: "in_progress", manifest_key: null },
  ];
  const withIncomplete = filterDayCandidatesForSelectedGeneration(
    [retiredComplete, historicalComplete, currentComplete, ...incomplete],
    "v3",
  );
  assert.deepEqual(withIncomplete.map(({ connector_id }) => connector_id), [8, 3, 4, 5]);
  assert.deepEqual(computeDayGateState(withIncomplete), {
    total: 4,
    complete: 1,
    failed: 1,
    pending: 1,
    in_progress: 1,
    all_complete: false,
  });

  const malformedComplete = {
    day_utc: dayUtc,
    connector_id: 6,
    status: "complete",
    manifest_key: "history/v2/observations/not-canonical/manifest.json",
  };
  assert.deepEqual(
    filterDayCandidatesForSelectedGeneration([malformedComplete], "v3"),
    [malformedComplete],
    "unrecognised completion evidence must remain visible and fail closed later",
  );

  const unsafeRetired = [
    { ...retiredComplete, status: "pending" },
    { ...retiredComplete, status: "failed" },
    { ...retiredComplete, status: "in_progress" },
    { ...retiredComplete, connector_id: 9 },
    { ...retiredComplete, day_utc: "2026-09-01" },
    { ...retiredComplete, manifest_key: `history/v1/observations/day_utc=${dayUtc}/connector_id=1/other.json` },
    { ...retiredComplete, manifest_key: `history/v4/observations/day_utc=${dayUtc}/connector_id=1/manifest.json` },
  ];
  assert.deepEqual(filterDayCandidatesForSelectedGeneration(unsafeRetired, "v3"), unsafeRetired);
  assert.equal(computeDayGateState(filterDayCandidatesForSelectedGeneration(
    [retiredComplete, currentComplete, unsafeRetired[0]], "v3",
  )).all_complete, false);
  assert.throws(() => filterDayCandidatesForSelectedGeneration([retiredComplete], "v1"));
  assert.equal(isValidConnectorHistoryGateEvidence({
    day_utc: dayUtc, connector_id: 1, history_done: true,
    history_manifest_key: retiredComplete.manifest_key,
  }), false, "retired candidate bookkeeping cannot supply deletion-gate authority");
});

test("insufficient Phase B budget prevents AQI and Dropbox adapters and reports a controlled stop", async () => {
  let nowMs = 1_000_000;
  const runBudget = createPhaseBRunBudgetForTest({
    nowMs: () => nowMs,
    startedAtMs: nowMs,
    maxSecondsPerRun: 1_740,
    stopBeforeTimeoutSeconds: 60,
  });
  const runtime = { run_budget: runBudget };
  assert.equal(runBudget.max_ms, 1_740_000);
  assert.equal(runBudget.stop_before_timeout_ms, 60_000);
  assert.equal(runBudget.deadline_ms - runBudget.started_at_ms, 1_680_000);
  nowMs = runBudget.deadline_ms - 179_999;
  let aqiCalls = 0;
  let dropboxCalls = 0;
  let connectorGateComplete = false;
  let preexistingValidConnectorGate = true;

  const aqi = await runBudgetedPhaseBStageForTest({
    runtime,
    operation: "aqi_calculation",
    minMs: 180_000,
    adapter: async () => {
      aqiCalls += 1;
      connectorGateComplete = true;
      preexistingValidConnectorGate = false;
    },
  });
  const dropbox = await runBudgetedPhaseBStageForTest({
    runtime,
    operation: "dropbox_comparison",
    minMs: 180_000,
    adapter: async () => {
      dropboxCalls += 1;
      connectorGateComplete = true;
      preexistingValidConnectorGate = false;
    },
  });
  const summary = stopPhaseBForBudgetForTest({
    summary: { enabled: true },
    runtime,
    operation: "aqi_calculation",
    candidate: { day_utc: "2026-07-21", connector_id: 7 },
  });

  assert.equal(aqi.status, "stopped_budget");
  assert.equal(dropbox.status, "stopped_budget");
  assert.equal(aqiCalls, 0);
  assert.equal(dropboxCalls, 0);
  assert.equal(connectorGateComplete, false);
  assert.equal(preexistingValidConnectorGate, true);
  assert.equal(summary.status, "stopped_budget");
  assert.equal(summary.stopped_for_budget, true);
  assert.equal(summary.budget_stop.remaining_budget_ms, 179_999);
});

function frozenObservationRow(overrides = {}) {
  return {
    connector_id: 7,
    station_id: 71,
    timeseries_id: 7101,
    pollutant_code: "pm25",
    observed_at_utc: "2026-07-21T00:00:00.000Z",
    value: 12.5,
    status: null,
    ...overrides,
  };
}

test("v2 frozen-source replay stops on the controlled Phase B budget before starting the writer", async () => {
  assert.equal(
    typeof phaseBHistoryModule.writeFrozenCandidateObservationsToV2ForTest,
    "function",
    "the production replay/write boundary must expose its deterministic test seam",
  );
  let nowMs = 0;
  const runtime = {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => nowMs,
      startedAtMs: 0,
      maxSecondsPerRun: 1_740,
      stopBeforeTimeoutSeconds: 60,
    }),
    sos_connector_id: 1,
    history_write_version: "v2",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v2/observations",
    r2: {},
    environment: "TEST",
  };
  const frozen = {
    temp: { root: "/tmp/fake-frozen-source", ndjsonPath: "/tmp/fake-frozen-source/rows.ndjson" },
    counts: { frozen_source_row_count: 2 },
    sourceIdentity: {},
  };
  let writerCalls = 0;
  let cleanupCalls = 0;
  async function* rows() {
    yield frozenObservationRow();
    nowMs = runtime.run_budget.deadline_ms - 59_999;
    yield frozenObservationRow({
      timeseries_id: 7102,
      observed_at_utc: "2026-07-21T01:00:00.000Z",
    });
  }

  await assert.rejects(
    phaseBHistoryModule.writeFrozenCandidateObservationsToV2ForTest({
      candidate: { day_utc: "2026-07-21", connector_id: 7, expected_row_count: 2n },
      runtime,
      streamClient: {},
      frozen,
      backedUpAtUtc: "2026-07-22T00:00:00.000Z",
      readFrozenRows: () => rows(),
      connectorPublisher: async () => {
        writerCalls += 1;
        return { ok: true, connector_results: [] };
      },
      cleanupFrozenSource: () => { cleanupCalls += 1; },
    }),
    (error) => {
      assert.equal(error.code, "PHASE_B_HISTORY_BUDGET_EXHAUSTED");
      assert.equal(error.operation, "frozen_source_replay");
      return true;
    },
  );
  assert.equal(writerCalls, 0);
  assert.equal(cleanupCalls, 1);
});

test("v2 writer is not invoked when its completion allowance no longer fits the Phase B budget", async () => {
  assert.equal(
    typeof phaseBHistoryModule.writeFrozenCandidateObservationsToV2ForTest,
    "function",
    "the production replay/write boundary must expose its deterministic test seam",
  );
  let nowMs = 0;
  const runtime = {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => nowMs,
      startedAtMs: 0,
      maxSecondsPerRun: 1_740,
      stopBeforeTimeoutSeconds: 60,
    }),
    sos_connector_id: 1,
    history_write_version: "v2",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v2/observations",
    r2: {},
    environment: "TEST",
  };
  const candidate = { day_utc: "2026-07-21", connector_id: 7, expected_row_count: 1n };
  const frozen = {
    temp: { root: "/tmp/fake-frozen-source", ndjsonPath: "/tmp/fake-frozen-source/rows.ndjson" },
    counts: { frozen_source_row_count: 1 },
    sourceIdentity: {},
  };
  let writerCalls = 0;
  let cleanupCalls = 0;
  let connectorGateComplete = false;
  async function* rows() {
    yield frozenObservationRow();
    nowMs = runtime.run_budget.deadline_ms - 179_999;
  }

  let budgetError;
  try {
    await phaseBHistoryModule.writeFrozenCandidateObservationsToV2ForTest({
      candidate,
      runtime,
      streamClient: {},
      frozen,
      backedUpAtUtc: "2026-07-22T00:00:00.000Z",
      readFrozenRows: () => rows(),
      connectorPublisher: async () => {
        writerCalls += 1;
        connectorGateComplete = true;
        return { ok: true, connector_results: [] };
      },
      cleanupFrozenSource: () => { cleanupCalls += 1; },
    });
  } catch (error) {
    budgetError = error;
  }
  assert.equal(budgetError?.code, "PHASE_B_HISTORY_BUDGET_EXHAUSTED");
  assert.equal(budgetError?.operation, "observation_connector_publication");
  const summary = stopPhaseBForBudgetForTest({
    summary: { enabled: true },
    runtime,
    operation: budgetError.operation,
    candidate,
  });
  assert.equal(writerCalls, 0);
  assert.equal(connectorGateComplete, false);
  assert.equal(cleanupCalls, 1);
  assert.equal(summary.status, "stopped_budget");
  assert.equal(summary.stopped_for_budget, true);
  assert.equal(summary.budget_stop.operation, "observation_connector_publication");
});

function v2FinalizationResult(days) {
  return {
    ok: true, affected_days_utc: days,
    observations_manifest_hierarchy: { ok: true },
    index_finalization: { observations_timeseries: { warning_count: 0, updated_latest_index: true } },
  };
}

async function reproduceCandidateSizedV2RunFinalization({ candidates, counts }) {
  const runtime = {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => 0,
      startedAtMs: 0,
      maxSecondsPerRun: 1_740,
      stopBeforeTimeoutSeconds: 60,
    }),
    sos_connector_id: 1,
    history_write_version: "v2",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v2/observations",
    r2: {},
    environment: "TEST",
  };
  const connectorPublisher = async ({ candidate, rows }) => {
    counts.connector_publication++;
    return {
      manifest_key: `history/v2/observations/day_utc=${candidate.day_utc}/connector_id=${candidate.connector_id}/manifest.json`,
      connector_manifest: {}, files: [], parquet_object_keys: [],
      written_row_count: BigInt(rows.length), total_bytes: 1n, file_count: 1,
    };
  };

  const publishedCandidates = [];
  for (const candidate of candidates) {
    const row = frozenObservationRow({
      connector_id: candidate.connector_id,
      station_id: candidate.connector_id * 10,
      timeseries_id: candidate.connector_id * 100 + 1,
      observed_at_utc: `${candidate.day_utc}T00:00:00.000Z`,
    });
    const exportResult = await phaseBHistoryModule.writeFrozenCandidateObservationsToV2ForTest({
      candidate: { ...candidate, expected_row_count: 1n },
      runtime,
      streamClient: {},
      frozen: {
        temp: { root: "/tmp/fake-frozen-source", ndjsonPath: "/tmp/fake-frozen-source/rows.ndjson" },
        counts: { frozen_source_row_count: 1 },
        sourceIdentity: {},
      },
      backedUpAtUtc: "2026-08-29T00:00:00.000Z",
      readFrozenRows: async function* () { yield row; },
      connectorPublisher,
      cleanupFrozenSource: () => {},
    });
    publishedCandidates.push({
      candidate: { ...candidate, expected_row_count: 1n },
      exportResult,
      connectorGateEvidence: {
        history_manifest_key: exportResult.manifest_key,
        history_manifest_hash: "b".repeat(64),
        history_row_count: 1,
        history_file_count: 1,
        history_total_bytes: 1,
      },
    });
  }
  const affectedDays = [...new Set(candidates.map((candidate) => candidate.day_utc))].sort();
  await phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
    client: {},
    runtime,
    runId: "run-finalization-regression",
    publishedCandidates,
    runFinalizer: async (args) => await phaseBHistoryModule.finalizeObservationV2RunForTest({
      ...args,
      dayFinalizer: async ({ dayUtc }) => { counts.day_finalization.push(dayUtc); },
      globalFinalizer: async ({ affectedDaysUtc }) => {
        counts.aggregate_global_finalization++; counts.latest_publication++;
        return v2FinalizationResult(affectedDaysUtc);
      },
    }),
    completeCandidateAndGate: async () => {},
  });
}

test("one Prune v2 run finalizes two same-day connector publications only once", async () => {
  const counts = {
    connector_publication: 0,
    day_finalization: [],
    aggregate_global_finalization: 0,
    latest_publication: 0,
  };
  await reproduceCandidateSizedV2RunFinalization({
    candidates: [
      { day_utc: "2026-08-28", connector_id: 1 },
      { day_utc: "2026-08-28", connector_id: 2 },
    ],
    counts,
  });
  assert.deepEqual(counts, {
    connector_publication: 2,
    day_finalization: ["2026-08-28"],
    aggregate_global_finalization: 1,
    latest_publication: 1,
  });
});

test("one Prune v2 run finalizes two affected days and shared parents once", async () => {
  const counts = {
    connector_publication: 0,
    day_finalization: [],
    aggregate_global_finalization: 0,
    latest_publication: 0,
  };
  await reproduceCandidateSizedV2RunFinalization({
    candidates: [
      { day_utc: "2026-08-27", connector_id: 1 },
      { day_utc: "2026-08-28", connector_id: 2 },
    ],
    counts,
  });
  assert.deepEqual(counts, {
    connector_publication: 2,
    day_finalization: ["2026-08-27", "2026-08-28"],
    aggregate_global_finalization: 1,
    latest_publication: 1,
  });
});

function publishedCandidateForFinalizationTest(dayUtc = "2026-08-28", connectorId = 1) {
  return {
    candidate: { day_utc: dayUtc, connector_id: connectorId, expected_row_count: 1n },
    exportResult: {
      source_identity: {
        source_content_hash: "c".repeat(64),
        source_content_hash_contract_version: 1,
        source_content_hash_row_count: 1,
      },
    },
    connectorGateEvidence: {
      history_manifest_key: `history/v2/observations/day_utc=${dayUtc}/connector_id=${connectorId}/manifest.json`,
      history_manifest_hash: "b".repeat(64),
      history_row_count: 1,
      history_file_count: 1,
      history_total_bytes: 1,
    },
  };
}

function finalizationValidationRuntime(historyWriteVersion) {
  return {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => 0,
      startedAtMs: 0,
      maxSecondsPerRun: 3_540,
      stopBeforeTimeoutSeconds: 60,
    }),
    history_write_version: historyWriteVersion,
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v2/observations",
    r2: {},
    environment: "TEST",
  };
}

function v3FinalizationResult(days, exactScopeCount = 1) {
  return {
    ok: true,
    affected_days_utc: days,
    canonical_aggregate_result: {
      affected_days_utc: days,
      aggregate_manifests: [],
      canonical_aggregate_authority_verified: true,
      parent_state_reread_under_lock: true,
    },
    v3_publication: {
      exact_scopes: Array.from(
        { length: exactScopeCount },
        () => ({ ok: true, status: "succeeded" }),
      ),
      latest_global: { ok: true, status: "succeeded" },
    },
  };
}

test("Phase B preserves the successful v2 finalization result contract", async () => {
  const gated = [];
  const published = publishedCandidateForFinalizationTest();
  const finalized = await phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
    client: {},
    runtime: finalizationValidationRuntime("v2"),
    runId: "v2-finalization-contract",
    publishedCandidates: [published],
    runFinalizer: async () => v2FinalizationResult([published.candidate.day_utc]),
    completeCandidateAndGate: async (_client, evidence) => gated.push(evidence.connectorId),
  });

  assert.equal(finalized.finalized, true);
  assert.deepEqual(gated, [published.candidate.connector_id]);
});

test("Phase B rejects an incomplete v2 finalization result before connector gating", async () => {
  let gateCalls = 0;
  const incomplete = v2FinalizationResult(["2026-08-28"]);
  incomplete.index_finalization.observations_timeseries.updated_latest_index = false;

  await assert.rejects(
    phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
      client: {},
      runtime: finalizationValidationRuntime("v2"),
      runId: "v2-incomplete-finalization",
      publishedCandidates: [publishedCandidateForFinalizationTest()],
      runFinalizer: async () => incomplete,
      completeCandidateAndGate: async () => { gateCalls += 1; },
    }),
    /Phase B v2 run finalization did not establish complete parent\/latest authority/,
  );
  assert.equal(gateCalls, 0);
});

test("Phase B accepts the real v3 finalization shape before connector gating", async () => {
  const publishedCandidates = [
    publishedCandidateForFinalizationTest("2026-08-28", 1),
    publishedCandidateForFinalizationTest("2026-08-28", 2),
  ];
  publishedCandidates[0].exportResult.jsongen_pending_source = {
    state: "put_acknowledged_unverified",
  };
  publishedCandidates[0].connectorGateEvidence.jsongen_connector_snapshot = { marker: "original" };
  const events = [];
  const result = v3FinalizationResult(["2026-08-28"], 2);
  assert.equal(Object.hasOwn(result, "observations_manifest_hierarchy"), false);
  assert.equal(Object.hasOwn(result, "index_finalization"), false);

  const runtime = finalizationValidationRuntime('v3');
  runtime.jsongen_pending_source = { enabled: true };
  const finalized = await phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
    client: {},
    runtime,
    runId: "v3-finalization-contract",
    publishedCandidates,
    runFinalizer: async () => {
      events.push("run_finalization");
      return result;
    },
    completeCandidateAndGate: async (_client, evidence) => {
      if (evidence.connectorId === 2) assert.equal(evidence.outbox, null);
      events.push(`connector_gate:${evidence.connectorId}`);
    },
    prepareJsonGenFinalEvidence: ({ pending, connector, finalization }) => {
      assert.equal(pending, publishedCandidates[0].exportResult.jsongen_pending_source);
      assert.equal(connector, publishedCandidates[0].connectorGateEvidence.jsongen_connector_snapshot);
      assert.equal(finalization, result);
      events.push("final_evidence:1");
      return { sha256: "a".repeat(64) };
    },
  });

  assert.equal(finalized.finalized, true);
  assert.deepEqual(events, [
    "run_finalization",
    "final_evidence:1",
    "connector_gate:1",
    "connector_gate:2",
  ]);
  assert.equal(finalized.completed[0].jsongen_final_evidence_preparation.sha256, "a".repeat(64));
});

test('default-off v3 finalization does not prepare or insert JSONgen evidence', async () => {
  const published = publishedCandidateForFinalizationTest();
  published.exportResult.jsongen_pending_source = { state: 'put_acknowledged_unverified' };
  const finalized = await phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
    client: {}, runtime: finalizationValidationRuntime('v3'), runId: 'default-off-v3',
    publishedCandidates: [published],
    runFinalizer: async () => v3FinalizationResult([published.candidate.day_utc]),
    prepareJsonGenFinalEvidence: () => assert.fail('default-off cannot prepare JSONgen final evidence'),
    completeCandidateAndGate: async (_client, evidence) => {
      assert.equal(evidence.outbox, null);
      return { outbox_state: 'disabled', outbox_reason: null };
    },
  });
  assert.equal(finalized.completed.length, 1);
  assert.equal(finalized.completed[0].jsongen_outbox.outbox_state, 'disabled');
});

test("Phase B v3 finalization validation fails closed before connector gating", async (t) => {
  const expectedMessage = /Phase B v3 run finalization did not establish complete canonical\/latest authority/;
  const cases = [
    ["top-level success is absent", (result) => { result.ok = false; }],
    ["affected days disagree", (result) => { result.affected_days_utc = ["2026-08-27"]; }],
    ["canonical aggregate authority is missing", (result) => {
      delete result.canonical_aggregate_result;
    }],
    ["canonical aggregate verification is unsuccessful", (result) => {
      result.canonical_aggregate_result.canonical_aggregate_authority_verified = false;
    }],
    ["canonical aggregate authority is incomplete", (result) => {
      result.canonical_aggregate_result.parent_state_reread_under_lock = false;
    }],
    ["canonical aggregate affected days disagree", (result) => {
      result.canonical_aggregate_result.affected_days_utc = ["2026-08-27"];
    }],
    ["latest-global publication is unsuccessful", (result) => {
      result.v3_publication.latest_global.ok = false;
    }],
    ["latest-global publication is missing", (result) => {
      delete result.v3_publication.latest_global;
    }],
    ["a required exact-scope publication is unsuccessful", (result) => {
      result.v3_publication.exact_scopes[0].ok = false;
    }],
    ["a required exact-scope publication result is missing", (result) => {
      result.v3_publication.exact_scopes = [];
    }],
  ];

  for (const [name, mutate] of cases) {
    await t.test(name, async () => {
      let gateCalls = 0;
      const result = v3FinalizationResult(["2026-08-28"]);
      mutate(result);
      await assert.rejects(
        phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
          client: {},
          runtime: finalizationValidationRuntime("v3"),
          runId: "v3-incomplete-finalization",
          publishedCandidates: [publishedCandidateForFinalizationTest()],
          runFinalizer: async () => result,
          completeCandidateAndGate: async () => { gateCalls += 1; },
        }),
        (error) => {
          assert.match(error.message, expectedMessage);
          assert.doesNotMatch(error.message, /Phase B v2 run finalization/);
          return true;
        },
      );
      assert.equal(gateCalls, 0);
    });
  }
});

test("Phase B preserves an underlying v3 finalizer error", async () => {
  let gateCalls = 0;
  const finalizerError = new Error("fixture latest-global publication failed");
  await assert.rejects(
    phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
      client: {},
      runtime: finalizationValidationRuntime("v3"),
      runId: "v3-finalizer-error",
      publishedCandidates: [publishedCandidateForFinalizationTest()],
      runFinalizer: async () => { throw finalizerError; },
      completeCandidateAndGate: async () => { gateCalls += 1; },
    }),
    (error) => error === finalizerError,
  );
  assert.equal(gateCalls, 0);
});

test("v2 run-finalization failure cannot create connector deletion authority", async () => {
  const runtime = {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => 0,
      startedAtMs: 0,
      maxSecondsPerRun: 1_740,
      stopBeforeTimeoutSeconds: 60,
    }),
    history_write_version: "v2",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v2/observations",
    r2: {},
    environment: "TEST",
  };
  let gateCalls = 0;
  await assert.rejects(
    phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
      client: {},
      runtime,
      runId: "failed-finalization",
      publishedCandidates: [publishedCandidateForFinalizationTest()],
      runFinalizer: async () => { throw new Error("latest publication failed"); },
      completeCandidateAndGate: async () => { gateCalls += 1; },
    }),
    /latest publication failed/,
  );
  assert.equal(gateCalls, 0);
});

test("v2 run finalization is not invoked when its conservative allowance no longer fits", async () => {
  let nowMs = 0;
  const runtime = {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => nowMs,
      startedAtMs: 0,
      maxSecondsPerRun: 1_740,
      stopBeforeTimeoutSeconds: 60,
    }),
    history_write_version: "v2",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v2/observations",
    r2: {},
    environment: "TEST",
  };
  nowMs = runtime.run_budget.deadline_ms - 119_999;
  let finalizerCalls = 0;
  let gateCalls = 0;
  await assert.rejects(
    phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
      client: {},
      runtime,
      runId: "budget-finalization",
      publishedCandidates: [publishedCandidateForFinalizationTest()],
      runFinalizer: async () => { finalizerCalls += 1; },
      completeCandidateAndGate: async () => { gateCalls += 1; },
    }),
    (error) => {
      assert.equal(error.code, "PHASE_B_HISTORY_BUDGET_EXHAUSTED");
      assert.equal(error.operation, "observation_run_finalization");
      return true;
    },
  );
  assert.equal(finalizerCalls, 0);
  assert.equal(gateCalls, 0);
});

test("v3 run-finalization admission exhaustion propagates before connector gating", async () => {
  let nowMs = 0;
  const runtime = {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => nowMs,
      startedAtMs: 0,
      maxSecondsPerRun: 1_740,
      stopBeforeTimeoutSeconds: 60,
    }),
    history_write_version: "v3",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v3/observations",
    r2: {},
    environment: "TEST",
    run_id: "v3-budget-finalization",
    original_operation: { run_id: "v3-budget-finalization", assertHeld: async () => {} },
  };
  nowMs = runtime.run_budget.deadline_ms - 125_000;
  const published = publishedCandidateForFinalizationTest();
  published.exportResult.v3_connector_publication = {
    ok: true,
    status: "connector_publication_complete",
    source: "prune_daily",
    connector_publication_complete: true,
    connector_results: [{
      day_utc: published.candidate.day_utc,
      connector_id: published.candidate.connector_id,
      partitions: [{ scope: {}, scoped_root: {} }],
      canonical: {
        connector_scope_verified: true,
        parent_state_reread_under_lock: true,
      },
      v3_exact_publication: { ok: true, status: "written" },
    }],
    complete_day_replacement_results: [],
  };
  let gateCalls = 0;

  await assert.rejects(
    phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
      client: { query: async () => ({ rows: [] }) },
      runtime,
      runId: "v3-budget-finalization",
      publishedCandidates: [published],
      completeCandidateAndGate: async () => { gateCalls += 1; },
    }),
    (error) => {
      assert.equal(error.code, "PHASE_B_HISTORY_BUDGET_EXHAUSTED");
      assert.equal(error.operation, "v3_run_finalization_start");
      return true;
    },
  );
  assert.equal(gateCalls, 0);
});

test("a later connector failure does not prevent a verified earlier connector from finalizing and gating", async () => {
  const runtime = {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => 0,
      startedAtMs: 0,
      maxSecondsPerRun: 1_740,
      stopBeforeTimeoutSeconds: 60,
    }),
    history_write_version: "v2",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v2/observations",
    r2: {},
    environment: "TEST",
  };
  const successful = publishedCandidateForFinalizationTest("2026-08-28", 1);
  const gated = [];
  const finalized = await phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
    client: {},
    runtime,
    runId: "partial-connector-failure",
    publishedCandidates: [successful],
    runFinalizer: async ({ publishedCandidates }) => {
      assert.deepEqual(publishedCandidates, [successful]);
      return v2FinalizationResult(["2026-08-28"]);
    },
    completeCandidateAndGate: async (_client, evidence) => {
      gated.push(evidence.connectorId);
    },
  });
  assert.equal(finalized.completed.length, 1);
  assert.deepEqual(gated, [1]);
});

test("v3 day boundary finalizes and clears the completed day before the next day starts", async () => {
  const publishedCandidates = [
    publishedCandidateForFinalizationTest("2026-08-28", 1),
    publishedCandidateForFinalizationTest("2026-08-28", 2),
  ];
  const events = [];
  const boundary = await phaseBHistoryModule.finalizeV3DayBoundaryIfNeededForTest({
    historyWriteVersion: "v3",
    publishedCandidates,
    nextCandidate: { day_utc: "2026-08-29", connector_id: 1 },
    finalizeBatch: async ({ trigger, finalized_day_utc, next_day_utc }) => {
      events.push(`finalize:${finalized_day_utc}:${trigger}`);
      assert.equal(next_day_utc, "2026-08-29");
      publishedCandidates.splice(0);
      return { can_continue: true };
    },
  });
  events.push("publish:2026-08-29");

  assert.equal(boundary.finalized, true);
  assert.equal(boundary.can_continue, true);
  assert.deepEqual(publishedCandidates, []);
  assert.deepEqual(events, [
    "finalize:2026-08-28:utc_day_boundary",
    "publish:2026-08-29",
  ]);
});

test("v2 does not use the v3 UTC-day boundary finalization path", async () => {
  let finalizerCalls = 0;
  const result = await phaseBHistoryModule.finalizeV3DayBoundaryIfNeededForTest({
    historyWriteVersion: "v2",
    publishedCandidates: [publishedCandidateForFinalizationTest("2026-08-28", 1)],
    nextCandidate: { day_utc: "2026-08-29", connector_id: 1 },
    finalizeBatch: async () => {
      finalizerCalls += 1;
      return { can_continue: true };
    },
  });

  assert.deepEqual(result, { finalized: false, can_continue: true });
  assert.equal(finalizerCalls, 0);
});

test("a stopped candidate loop still finalizes published v3 work and establishes gates once", async () => {
  const runtime = {
    run_budget: createPhaseBRunBudgetForTest({
      nowMs: () => 0,
      startedAtMs: 0,
      maxSecondsPerRun: 3_540,
      stopBeforeTimeoutSeconds: 60,
    }),
    history_write_version: "v3",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v3/observations",
    r2: {},
    environment: "TEST",
  };
  const published = publishedCandidateForFinalizationTest("2026-08-28", 1);
  published.startedAtMs = 0;
  published.exportResult = {
    ...published.exportResult,
    written_row_count: 1n,
    total_bytes: 7n,
    file_count: 1,
    manifest_key: published.connectorGateEvidence.history_manifest_key,
  };
  const summary = {
    status: "stopped_budget",
    stopped_for_budget: true,
    completed_candidates: 0,
    failed_candidates: 0,
    failures: [],
    aggregate_day_failures: [],
  };
  const dayResults = new Map();
  const events = [];
  const outcome = await phaseBHistoryModule.finalizeAndRecordPublishedPhaseBBatchForTest({
    client: {},
    runtime,
    runId: "budget-stop-finalization",
    publishedCandidates: [published],
    summary,
    dayResults,
    logStructured: (_severity, event) => events.push(event),
    batchTrigger: "candidate_loop_budget_stop",
    finalizePublished: async (args) =>
      await phaseBHistoryModule.finalizePublishedPhaseBConnectorsForTest({
        ...args,
        runFinalizer: async () => {
          events.push("run_finalizer");
          return v3FinalizationResult(["2026-08-28"]);
        },
        completeCandidateAndGate: async () => {
          events.push("connector_gate");
        },
      }),
    finalizeDayGate: async () => {
      events.push("aggregate_day_gate");
      return { day_utc: "2026-08-28", history_done: true };
    },
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.can_continue, false);
  assert.equal(outcome.completed_written_rows, 1n);
  assert.equal(outcome.completed_written_bytes, 7n);
  assert.equal(summary.completed_candidates, 1);
  assert.equal(summary.failed_candidates, 0);
  assert.deepEqual(dayResults.get("2026-08-28"), {
    day_utc: "2026-08-28",
    history_done: true,
  });
  assert.equal(events.filter((event) => event === "run_finalizer").length, 1);
  assert.equal(events.filter((event) => event === "connector_gate").length, 1);
  assert.equal(events.filter((event) => event === "aggregate_day_gate").length, 1);
  assert.ok(events.indexOf("run_finalizer") < events.indexOf("connector_gate"));
  assert.ok(events.indexOf("connector_gate") < events.indexOf("aggregate_day_gate"));
});

test("failed PostgreSQL gate completion retains an explicit unproven-recovery marker", async () => {
  const published = publishedCandidateForFinalizationTest("2026-08-28", 1);
  published.exportResult.source_identity = {
    source_content_hash: "a".repeat(64),
    source_content_hash_contract_version: 1,
    source_content_hash_row_count: 1,
  };
  const summary = {
    status: "completed", stopped_for_budget: false,
    completed_candidates: 0, failed_candidates: 0, failures: [], aggregate_day_failures: [],
  };
  let failureEvidence = null;
  const result = await phaseBHistoryModule.finalizeAndRecordPublishedPhaseBBatchForTest({
    client: {},
    runtime: { history_write_version: "v3" },
    runId: "original-prune-run",
    publishedCandidates: [published], summary, dayResults: new Map(),
    logStructured: () => {}, batchTrigger: "candidate_loop_complete",
    finalizePublished: async () => ({
      completed: [], gate_failures: [{ published, error: new Error("gate transaction interrupted") }],
      result: { affected_days_utc: ["2026-08-28"] }, lock_diagnostics: [],
    }),
    markFailed: async (_client, value) => { failureEvidence = value; },
    finalizeDayGate: async () => ({ day_utc: "2026-08-28", history_done: false }),
  });
  assert.equal(result.attempted, true);
  assert.equal(summary.failed_candidates, 1);
  assert.equal(summary.failures[0].next_action, "review_original_publication_evidence_before_gate_only_recovery");
  assert.match(failureEvidence.errorText, /^PRUNE_GATE_ONLY_RECOVERY_UNPROVEN:/);
  const evidence = JSON.parse(failureEvidence.errorText.slice("PRUNE_GATE_ONLY_RECOVERY_UNPROVEN:".length));
  assert.equal(evidence.original_run_id, "original-prune-run");
  assert.equal(evidence.original_source_identity.source_content_hash, "a".repeat(64));
  assert.match(evidence.reason, /gate transaction interrupted/);
});

function phaseBConfig() {
  return {
    enabled: true,
    supabase_db_url: "postgresql://test.invalid/database",
    r2: {
      endpoint: "https://r2.invalid",
      bucket: "test-bucket",
      region: "auto",
      access_key_id: "test-access-key",
      secret_access_key: "test-secret-key",
    },
    history_write_version: "v2",
    writer_git_sha: "4".repeat(40),
    committed_prefix: "history/v2/observations",
    committed_prefix_v1: "history/v1/observations",
    committed_prefix_v2: "history/v2/observations",
    aqilevels_prefix: "history/v2/aqilevels/hourly/data",
    aqilevels_prefix_v1: "history/v1/aqilevels/hourly",
    aqilevels_hourly_data_prefix_v2: "history/v2/aqilevels/hourly/data",
    aqilevels_hourly_debug_prefix_v2: "history/v2/aqilevels/hourly/debug",
    aqilevels_timeseries_index_prefix: "history/_index_v2/aqilevels_hourly_data_timeseries",
    runs_prefix: "history/v2/_ops/observations/runs",
    runs_prefix_v1: "history/v1/_ops/observations/runs",
    runs_prefix_v2: "history/v2/_ops/observations/runs",
    max_candidates_per_run: 500,
    max_seconds_per_run: 1_740,
    stop_before_timeout_seconds: 60,
    prune_check_dropbox: { enabled: false, required: false },
  };
}

test("persisted historical block remains visible on rediscovery without a pending writer claim", async () => {
  for (const generation of ["v2", "v3"]) {
    for (const marker of [
      "PRUNE_HISTORY_AUTHORITY_BLOCKED:",
      "PRUNE_FIRST_DELETE_CONSUMED:",
      "PRUNE_FIRST_DELETE_UNPROVEN:",
    ]) {
      const blocked = {
        day_utc: "2026-07-21", connector_id: 1, expected_row_count: "1",
        min_observed_at: "2026-07-21T00:00:00.000Z",
        max_observed_at: "2026-07-21T00:00:00.000Z",
        status: "failed", run_id: "original-run",
        last_error: marker + JSON.stringify({
          previous_authority: "canonical-connector#hash",
          reason: "later IngestDB row conflicts with committed history",
          next_action: "authorised_canonical_reconciliation_required",
        }),
        source_row_count: "1", excluded_row_count: "0", excluded_pollutant_counts: {},
        resume_part_index: 0, resume_exported_row_count: "0", resume_parts_json: [],
      };
      let pendingFetches = 0;
      let writerClaims = 0;
      const r2Calls = { listedPrefixes: [], putKeys: [], headKeys: [] };
      const client = {
        async connect() {}, async end() {},
        async query(sql) {
          if (/^set (timezone|statement_timeout)/i.test(sql.trim())) return { rows: [] };
          if (/select distinct op\.code/i.test(sql)) return { rows: [] };
          if (/source_aggregates as/i.test(sql)) {
            assert.match(sql, /last_error = case[\s\S]*PRUNE_HISTORY_AUTHORITY_BLOCKED/);
            assert.match(sql, /status = 'complete'[\s\S]*PRUNE_FIRST_DELETE_CONSUMED/);
            return { rows: [blocked] };
          }
          if (/insert into uk_aq_ops\.prune_day_gates/i.test(sql)) return { rows: [] };
          if (/where c\.status = 'pending'/i.test(sql)) {
            pendingFetches++;
            return { rows: [] };
          }
          if (/set status = 'in_progress'/i.test(sql)) writerClaims++;
          throw new Error(`Unexpected fake PostgreSQL query: ${sql.slice(0, 80)}`);
        },
      };
      const phaseB = {
        ...phaseBConfig(), history_write_version: generation,
        committed_prefix: `history/${generation}/observations`,
        runs_prefix: `history/${generation}/_ops/observations/runs`,
        r2: {
          endpoint: "https://r2.invalid", bucket: "test-bucket", region: "auto",
          access_key_id: "test-access", secret_access_key: "test-secret",
          adapter: {
            async listAllObjects({ prefix }) {
              r2Calls.listedPrefixes.push(prefix);
              return [];
            },
            async putObject({ key }) {
              r2Calls.putKeys.push(key);
            },
            async headObject({ key }) {
              r2Calls.headKeys.push(key);
              return { exists: true };
            },
          },
        },
      };
      const summary = await runPhaseBBackup({
        dryRun: false, phaseB, ingestRetentionDays: 5, logStructured: () => {},
        runId: `rediscovery-${generation}`, nowUtc: "2026-07-27T12:00:00.000Z",
        createPgClient: () => client,
      });
      assert.equal(summary.status, "partial_attention_required");
      assert.equal(summary.blocked_scope_count, 1);
      assert.equal(summary.blocked_scopes_preview[0].previous_authority, "canonical-connector#hash");
      assert.equal(summary.pending_candidates, 0);
      assert.equal(pendingFetches, 1);
      assert.equal(writerClaims, 0);
      assert.equal(Object.hasOwn(summary, "staging_cleanup"), false);
      assert.equal(r2Calls.listedPrefixes.some((prefix) => /_ops\/observations\/staging/.test(prefix)), false);
      assert.ok(r2Calls.putKeys.includes(`${phaseB.runs_prefix}/run_id=rediscovery-${generation}/run_manifest.json`));
      assert.ok(r2Calls.headKeys.includes(`${phaseB.runs_prefix}/run_id=rediscovery-${generation}/run_manifest.json`));
    }
  }
});

test("source-change invalidation survives a real Phase B candidate-start budget stop without R2 candidate work", async () => {
  const dayUtc = "2026-07-21";
  let nowMs = 0;
  const deadlineMs = 1_680_000;
  const key = connectorDayGateKey(dayUtc, 1);
  const candidates = new Map([
    [key, completeCandidate(dayUtc, 1, 10, `${dayUtc}T00:00:00.000Z`, `${dayUtc}T23:00:00.000Z`)],
  ]);
  const gates = new Map([[key, true]]);
  const sourceRows = [
    { day_utc: dayUtc, connector_id: 1, expected_row_count: "11", min_observed_at: `${dayUtc}T00:00:00.000Z`, max_observed_at: `${dayUtc}T23:30:00.000Z` },
  ];
  const populationClient = candidatePopulationClient({ candidates, gates, sourceRows });
  let candidateClaimed = false;
  const fakeClient = {
    async connect() {},
    async end() {},
    async query(sql, params) {
      if (/^set (timezone|statement_timeout)/i.test(sql.trim())) return { rows: [] };
      if (/select distinct op\.code|source_changes as materialized/i.test(sql)) {
        return populationClient.query(sql, params);
      }
      if (/insert into uk_aq_ops\.prune_day_gates/i.test(sql)) return { rows: [] };
      if (/where c\.status = 'pending'/i.test(sql)) {
        nowMs = deadlineMs - 299_999;
        return { rows: [candidates.get(key)] };
      }
      if (/set status = 'in_progress'/i.test(sql)) candidateClaimed = true;
      throw new Error(`Unexpected fake PostgreSQL query: ${sql.slice(0, 80)}`);
    },
  };

  const summary = await runPhaseBBackup({
    dryRun: false,
    phaseB: phaseBConfig(),
    ingestRetentionDays: 5,
    logStructured: () => {},
    runId: "budget-stop-run",
    nowUtc: "2026-07-27T12:00:00.000Z",
    nowMs: () => nowMs,
    createPgClient: () => fakeClient,
  });

  assert.equal(candidates.get(key).status, "pending");
  assert.equal(gates.get(key), false);
  assert.equal(candidateClaimed, false);
  assert.equal(summary.status, "stopped_budget");
  assert.equal(summary.stopped_for_budget, true);
  assert.equal(summary.budget_stop.operation, "candidate_start");
  assert.equal(summary.source_changed_connector_gate_invalidated_count, 1);
  assert.deepEqual(summary.run_manifest, { skipped: true, reason: "reserved_for_final_reporting" });
  assert.equal(summary.total_written_rows, "0");
  assert.equal(summary.total_written_bytes, "0");
});

test("v3 candidate admission preserves the real run-finalization reserve without changing v2", async () => {
  const v3RunFinalizationReserveMs = pruneR2AllowanceMs(3);
  const v3CandidateStartMinimumMs = 180_000 + v3RunFinalizationReserveMs;

  assert.equal(v3RunFinalizationReserveMs, 860_000);
  assert.equal(
    phaseBHistoryModule.phaseBCandidateStartMinimumMsForTest("v2"),
    300_000,
  );
  assert.equal(
    phaseBHistoryModule.phaseBCandidateStartMinimumMsForTest("v3"),
    v3CandidateStartMinimumMs,
  );

  const dayUtc = "2026-07-21";
  const key = connectorDayGateKey(dayUtc, 1);
  const candidates = new Map([
    [key, completeCandidate(dayUtc, 1, 10, `${dayUtc}T00:00:00.000Z`, `${dayUtc}T23:00:00.000Z`)],
  ]);
  const gates = new Map([[key, true]]);
  const populationClient = candidatePopulationClient({
    candidates,
    gates,
    sourceRows: [
      { day_utc: dayUtc, connector_id: 1, expected_row_count: "11", min_observed_at: `${dayUtc}T00:00:00.000Z`, max_observed_at: `${dayUtc}T23:30:00.000Z` },
    ],
  });
  const phaseB = {
    ...phaseBConfig(),
    history_write_version: "v3",
    committed_prefix: "history/v3/observations",
    runs_prefix: "history/v3/_ops/observations/runs",
  };
  const deadlineMs = (phaseB.max_seconds_per_run - phaseB.stop_before_timeout_seconds) * 1000;
  let nowMs = 0;
  let candidateClaimed = false;
  const fakeClient = {
    async connect() {},
    async end() {},
    async query(sql, params) {
      if (/^set (timezone|statement_timeout)/i.test(sql.trim())) return { rows: [] };
      if (/select distinct op\.code|source_changes as materialized/i.test(sql)) {
        return populationClient.query(sql, params);
      }
      if (/insert into uk_aq_ops\.prune_day_gates/i.test(sql)) return { rows: [] };
      if (/where c\.status = 'pending'/i.test(sql)) {
        nowMs = deadlineMs - v3CandidateStartMinimumMs;
        return { rows: [candidates.get(key)] };
      }
      if (/set status = 'in_progress'/i.test(sql)) candidateClaimed = true;
      throw new Error(`Unexpected fake PostgreSQL query: ${sql.slice(0, 80)}`);
    },
  };

  const summary = await runPhaseBBackup({
    dryRun: false,
    phaseB,
    ingestRetentionDays: 5,
    logStructured: () => {},
    runId: "v3-finalization-reserve-run",
    nowUtc: "2026-07-27T12:00:00.000Z",
    nowMs: () => nowMs,
    createPgClient: () => fakeClient,
  });

  assert.equal(candidateClaimed, false);
  assert.equal(summary.status, "stopped_budget");
  assert.equal(summary.budget_stop.operation, "candidate_start");
});

test("top-level stopped-budget path skips every downstream adapter, finishes task health, and writes the normal report", async () => {
  const calls = {
    prune: 0,
    late: 0,
  };
  const stoppedPhaseB = {
    enabled: true,
    run_id: "stopped-run",
    failed_candidates: 0,
    failures: [],
    aggregate_day_failures: [],
    status: "stopped_budget",
    stopped_for_budget: true,
  };
  let healthSummary = null;
  const config = {
    dryRun: false,
    maxHoursPerRun: 24,
    ingestDbRetentionDays: 5,
    phaseB: { enabled: true, history_write_version: "v2" },
  };
  const adapters = {
    runPhaseBBackup: async () => stoppedPhaseB,
    runPruneSingleWindow: async () => { calls.prune += 1; },
    runLateArrivalCleanup: async () => { calls.late += 1; },
    withDailyTaskRun: async (input, fn) => {
      const result = await fn();
      healthSummary = input.buildFinishedSummary(result);
      return result;
    },
  };

  const summary = await executePruneDaily(config, adapters);
  assert.deepEqual(calls, { prune: 0, late: 0 });
  assert.equal(summary.deletion_attempted, false);
  assert.equal(summary.normal_prune.reason, "phase_b_stopped_budget");
  assert.equal(summary.late_arrival.reason, "phase_b_stopped_budget");
  assert.equal(healthSummary.phase_b_history.status, "stopped_budget");
  assert.equal(healthSummary.phase_b_history.stopped_for_budget, true);
  assert.match(healthSummary.warnings[0], /controlled internal budget/i);

  let reportPayload = null;
  const jobResult = await runPruneDailyJob({
    env: {},
    buildRunConfigAdapter: () => config,
    executePruneDailyAdapter: async () => summary,
    writeReportAdapter: async (payload) => { reportPayload = payload; },
    setExitCode: () => assert.fail("successful stopped-budget report path must not set a failure exit code"),
  });
  assert.equal(jobResult.ok, true);
  assert.equal(reportPayload.ok, true);
  assert.equal(reportPayload.summary.phase_b_history.status, "stopped_budget");
});

test("real Phase B failures override budget stops and reach the job error report before downstream deletion", async (t) => {
  // Exercise the real error-report formatter without contacting an external service.
  t.mock.method(globalThis, "fetch", async () => { throw new Error("external access disabled in local test"); });
  const config = { dryRun: false, maxHoursPerRun: 24, ingestDbRetentionDays: 5, phaseB: { enabled: true } };
  for (const evidence of [
    { failed_candidates: 20, failures: [{ day_utc: "2026-08-27", connector_id: 1, error: "Checksum-aware R2 byte-size verification unavailable: manifest.json" }] },
    { failures: [{ error: "connector publication failed" }] },
    { aggregate_day_failures: [{ day_utc: "2026-08-27", error: "global finalization failed" }] },
    { error_count: 1 },
  ]) {
    for (const status of ["stopped_budget", "completed"]) {
      const phaseB = { enabled: true, run_id: "failed-phase-b", status, failed_candidates: 0, failures: [], aggregate_day_failures: [], ...evidence };
      let pruneCalls = 0, lateCalls = 0, exitCode = null, report = null, healthFailure = null;
      const result = await runPruneDailyJob({
        env: {}, buildRunConfigAdapter: () => config,
        executePruneDailyAdapter: () => executePruneDaily(config, {
          runPhaseBBackup: async () => phaseB,
          runPruneSingleWindow: async () => { pruneCalls++; },
          runLateArrivalCleanup: async () => { lateCalls++; },
          withDailyTaskRun: async (input, fn) => {
            try { return await fn(); }
            catch (error) { healthFailure = input.buildFailedSummary(error); throw error; }
          },
        }),
        reportPruneDailyErrorAdapter: reportPruneDailyError,
        writeReportAdapter: async payload => { report = payload; },
        setExitCode: code => { exitCode = code; },
      });
      assert.equal(result.ok, false);
      assert.equal(exitCode, 1);
      assert.equal(pruneCalls, 0); assert.equal(lateCalls, 0);
      assert.equal(report.summary.deletion_attempted, false);
      assert.deepEqual(report.summary.phase_b_history, phaseB);
      assert.deepEqual(healthFailure.phase_b_history, phaseB);
      assert.equal(report.summary.normal_prune.reason, "phase_b_failed");
      assert.equal(report.summary.late_arrival.reason, "phase_b_failed");
    }
  }
});

test("completed Phase B proceeds directly to normal prune and late-arrival stages", async () => {
  const calls = [];
  const config = {
    dryRun: false,
    maxHoursPerRun: 24,
    ingestDbRetentionDays: 5,
    phaseB: { enabled: true, history_write_version: "v2" },
  };
  const summary = await runPruneForTest(config, {
    runPhaseBBackup: async () => ({ enabled: true, status: "completed", stopped_for_budget: false }),
    runPruneSingleWindow: async () => {
      calls.push("prune");
      return { mode: "delete", deletion_attempted: true };
    },
    runLateArrivalCleanup: async () => {
      calls.push("late");
      return { enabled: true };
    },
  });
  assert.deepEqual(calls, ["prune", "late"]);
  assert.equal(summary.deletion_attempted, true);
  assert.equal(summary.phase_b_history.status, "completed");
});

test("isolated historical scope permits both deletion stages but finishes attention-required", async () => {
  const calls = [];
  const blocked = {
    day_utc: "2026-08-27", connector_id: 1,
    previous_authority: "history/v2/observations/day_utc=2026-08-27/connector_id=1/manifest.json#abc",
    reason: "frozen observations differ from committed pollutant=pm25",
    next_action: "authorised_canonical_reconciliation_required",
  };
  const config = { dryRun: false, maxHoursPerRun: 24, ingestDbRetentionDays: 5, phaseB: { enabled: true } };
  await assert.rejects(runPruneForTest(config, {
    runPhaseBBackup: async () => ({
      enabled: true, status: "partial_attention_required", failed_candidates: 0,
      failures: [], aggregate_day_failures: [], blocked_scope_count: 1,
      blocked_scopes_preview: [blocked],
    }),
    runPruneSingleWindow: async () => {
      calls.push("normal_connector_2_day_D");
      return { deletion_attempted: true, deleted_bucket_count: 1 };
    },
    runLateArrivalCleanup: async () => {
      calls.push("late_connector_3_day_D_minus_1");
      return { enabled: true, deleted_bucket_count: 1 };
    },
  }), (error) => {
    assert.equal(error.code, "UK_AQ_PRUNE_PARTIAL_ATTENTION_REQUIRED");
    assert.equal(error.prune_summary.status, "partial_attention_required");
    assert.equal(error.prune_summary.blocked_scope_count, 1);
    assert.deepEqual(error.prune_summary.blocked_scopes_preview, [blocked]);
    return true;
  });
  assert.deepEqual(calls, ["normal_connector_2_day_D", "late_connector_3_day_D_minus_1"]);
});

test("blocked historical day does not grant its own gate or veto another day of the same connector", () => {
  const buckets = [
    { connector_id: 1, hour_start: "2026-08-27T00:00:00.000Z", observation_count: 1n },
    { connector_id: 1, hour_start: "2026-08-26T00:00:00.000Z", observation_count: 10n },
    { connector_id: 2, hour_start: "2026-08-27T00:00:00.000Z", observation_count: 20n },
  ];
  const gates = new Map([
    [connectorDayGateKey("2026-08-27", 1), false],
    [connectorDayGateKey("2026-08-26", 1), true],
    [connectorDayGateKey("2026-08-27", 2), true],
  ]);
  const result = filterBucketsByConnectorHistoryGate(buckets, gates);
  assert.deepEqual(result.allowedBuckets, [buckets[1], buckets[2]]);
  assert.equal(result.blockedBuckets.length, 1);
  assert.equal(result.blockedBuckets[0].day_utc, "2026-08-27");
  assert.equal(result.blockedBuckets[0].connector_id, 1);
});

test("budget stop with retained blocked scope reports attention without entering deletion", async () => {
  let deletionCalls = 0;
  const config = { dryRun: false, maxHoursPerRun: 24, ingestDbRetentionDays: 5, phaseB: { enabled: true } };
  await assert.rejects(runPruneForTest(config, {
    runPhaseBBackup: async () => ({
      enabled: true, status: "stopped_budget", failed_candidates: 0,
      failures: [], aggregate_day_failures: [], blocked_scope_count: 1,
      blocked_scopes_preview: [{ day_utc: "2026-08-27", connector_id: 1 }],
    }),
    runPruneSingleWindow: async () => { deletionCalls++; },
    runLateArrivalCleanup: async () => { deletionCalls++; },
  }), (error) => {
    assert.equal(error.code, "UK_AQ_PRUNE_PARTIAL_ATTENTION_REQUIRED");
    assert.equal(error.prune_summary.normal_prune.deletion_attempted, false);
    assert.equal(error.prune_summary.late_arrival.skipped, true);
    return true;
  });
  assert.equal(deletionCalls, 0);
});

test("Phase B control PostgreSQL timeout is deadline-bounded and only deadline cancellation becomes stopped_budget", async () => {
  const runBudget = createPhaseBRunBudgetForTest({
    nowMs: () => 0,
    startedAtMs: 0,
    maxSecondsPerRun: 1_740,
    stopBeforeTimeoutSeconds: 60,
  });
  const derived = derivePhaseBPgTimeoutsForTest({ run_budget: runBudget });
  assert.ok(derived.statement_timeout_ms <= derived.remaining_budget_ms);
  assert.ok(derived.statement_timeout_ms > 0);
  assert.ok(derived.connection_timeout_ms > 0);

  const runWithPopulationError = async ({ errorCode, errorMessage, expireBudget }) => {
    let nowMs = 0;
    let connectionConfig = null;
    let configuredStatementTimeout = null;
    const fakeClient = {
      async connect() {},
      async end() {},
      async query(sql) {
        const normalized = sql.trim();
        if (/^set timezone/i.test(normalized)) return { rows: [] };
        if (/^set statement_timeout/i.test(normalized)) {
          configuredStatementTimeout = Number(normalized.match(/'(\d+)ms'/)[1]);
          return { rows: [] };
        }
        if (/select distinct op\.code/i.test(normalized)) return { rows: [] };
        if (/source_changes as materialized/i.test(normalized)) {
          if (expireBudget) nowMs = 1_679_500;
          throw Object.assign(new Error(errorMessage), { code: errorCode });
        }
        throw new Error(`Unexpected fake PostgreSQL query: ${normalized.slice(0, 80)}`);
      },
    };
    const promise = runPhaseBBackup({
      dryRun: false,
      phaseB: phaseBConfig(),
      ingestRetentionDays: 5,
      logStructured: () => {},
      runId: `sql-${errorCode}`,
      nowUtc: "2026-07-27T12:00:00.000Z",
      nowMs: () => nowMs,
      createPgClient: (config) => {
        connectionConfig = config;
        return fakeClient;
      },
    });
    return { promise, getConnectionConfig: () => connectionConfig, getStatementTimeout: () => configuredStatementTimeout };
  };

  const deadlineCase = await runWithPopulationError({
    errorCode: "57014",
    errorMessage: "canceling statement due to statement timeout",
    expireBudget: true,
  });
  const stopped = await deadlineCase.promise;
  assert.equal(stopped.status, "stopped_budget");
  assert.equal(stopped.budget_stop.operation, "control_database_statement");
  assert.ok(deadlineCase.getStatementTimeout() <= 1_680_000);
  assert.ok(deadlineCase.getConnectionConfig().connectionTimeoutMillis <= 15_000);

  const sqlDefectCase = await runWithPopulationError({
    errorCode: "42601",
    errorMessage: "syntax error at or near source_aggregates",
    expireBudget: false,
  });
  await assert.rejects(sqlDefectCase.promise, /syntax error/);
});

test("Prune Daily CLI orchestration delegates the whole job to the retained global lock", async () => {
  let lockedOptions = null;
  let jobCalls = 0;
  const result = await runPruneDailyJobWithGlobalLock({
    env: {
      SUPABASE_DB_URL: "postgresql://direct-session",
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "2",
    },
    runLockedCommand: async (options) => {
      lockedOptions = options;
      return 0;
    },
    runJob: async () => { jobCalls += 1; },
  });
  assert.equal(result.delegated, true);
  assert.equal(result.exitCode, 0);
  assert.equal(jobCalls, 0);
  assert.equal(lockedOptions.databaseUrl, "postgresql://direct-session");
  assert.equal(lockedOptions.owner, "prune_daily");
  assert.match(lockedOptions.runId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const identity = observationsGlobalOperationLockIdentity();
  const inherited = {
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.held]: 'true',
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.owner]: 'prune_daily',
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.runId]: lockedOptions.runId,
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.logicalIdentity]: identity.logical_identity,
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.classId]: String(identity.class_id),
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.objectId]: String(identity.object_id),
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.nonce]: 'test-nonce',
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.acquired]: 'true',
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.waitMs]: '0',
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.outcome]: 'held',
  };
  assert.equal(phaseBHistoryModule.resolvePrunePhaseBRunId(inherited), lockedOptions.runId);
  assert.match(lockedOptions.commandArgs[0], /workers\/uk_aq_prune_daily\/job\.mjs$/);
});

test("Prune Daily locked child executes the preserved job path without reacquiring", async () => {
  const identity = observationsGlobalOperationLockIdentity();
  const env = {
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.held]: "true",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.owner]: "prune_daily",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.runId]: "prune-daily:123:2",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.logicalIdentity]: identity.logical_identity,
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.classId]: String(identity.class_id),
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.objectId]: String(identity.object_id),
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.nonce]: "test-nonce",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.acquired]: "true",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.waitMs]: "0",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.outcome]: "held",
  };
  let jobCalls = 0;
  let lockCalls = 0;
  const result = await runPruneDailyJobWithGlobalLock({
    env,
    runLockedCommand: async () => { lockCalls += 1; },
    runJob: async ({ env: receivedEnv }) => {
      jobCalls += 1;
      assert.equal(receivedEnv, env);
      return { ok: true };
    },
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(jobCalls, 1);
  assert.equal(lockCalls, 0);
});

test("supervised Prune rejects missing, invalid and future timing before invoking the lock or job", async () => {
  const env = { GITHUB_ACTIONS: "true", GITHUB_WORKFLOW: "UK AQ Prune Daily" };
  for (const argv of [[], ["--actions-worker-origin", "garbage"], ["--actions-worker-origin", "9999999999.00"]]) {
    await assert.rejects(runPruneDailyJobWithGlobalLock({
      env, argv,
      runLockedCommand: () => assert.fail("invalid timing must precede lock acquisition"),
      runJob: () => assert.fail("invalid timing must precede job execution"),
    }), { code: "UK_AQ_PRUNE_WORKER_TIMING_AUTHORITY_INVALID" });
  }
});

test("late successful Phase B defers the unfunded run manifest and leaves downstream adapters idle", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("unfunded manifest must not use R2"));
  let clock = 1_000_000;
  const workerBudget = createWorkerBudget(clock, () => clock);
  const phaseB = phaseBConfig();
  phaseB.max_seconds_per_run = 10_740;
  const phaseBSummary = await runPhaseBBackup({
    dryRun: false, phaseB, workerBudget, logStructured: () => {},
    createPgClient: () => ({
      connect: async () => {},
      query: async () => ({ rows: [] }),
      end: async () => { clock = workerBudget.deadlineMs - 20_000; },
    }),
  });
  assert.equal(phaseBSummary.status, "completed");
  assert.equal(phaseBSummary.run_manifest.status, "deferred_budget");
  assert.equal(phaseBSummary.run_manifest_key, null);
  const published = { ...phaseBSummary, completed_candidates: 1 };
  const summary = await runPruneForTest({ dryRun: false, maxHoursPerRun: 24, ingestDbRetentionDays: 5, phaseB }, {
    workerBudget,
    runPhaseBBackup: async () => published,
    runPruneSingleWindow: () => assert.fail("unfunded deletion cannot start"),
    runLateArrivalCleanup: () => assert.fail("unfunded late-arrival work cannot start"),
  });
  assert.equal(summary.status, "deferred_budget");
  assert.equal(summary.deletion_attempted, false);
  assert.equal(summary.phase_b_history, published);
  assert.equal(summary.phase_b_history.completed_candidates, 1);
  assert.equal(summary.late_arrival.status, "deferred_budget");
});

test("a short worker budget still calls Phase B once with no earlier deferral", async () => {
  const origin = 1_000_000;
  const workerBudget = createWorkerBudget(origin, () => origin + 10_680_000 - 30_000);
  assert.ok(workerBudget.deadlineMs - workerBudget.nowMs() <= 30_000);
  const deferredBeforePhaseB = [];
  let healthSummary = null;
  const summary = await executePruneDaily(
    { dryRun: false, maxHoursPerRun: 24, ingestDbRetentionDays: 5, phaseB: { enabled: true } },
    {
      workerBudget,
      runPhaseBBackup: async () => {
        deferredBeforePhaseB.push(workerBudget.report().deferred);
        return { enabled: true, status: "completed" };
      },
      runPruneSingleWindow: () => assert.fail("unfunded deletion cannot start"),
      runLateArrivalCleanup: () => assert.fail("unfunded late-arrival work cannot start"),
      withDailyTaskRun: async (input, fn) => {
        const result = await fn();
        healthSummary = input.buildFinishedSummary(result);
        return result;
      },
    },
  );
  assert.deepEqual(deferredBeforePhaseB, [null]);
  assert.equal(summary.status, "deferred_budget");
  assert.equal(Object.hasOwn(summary, "phase_a_recent"), false);
  assert.equal(Object.hasOwn(healthSummary, "phase_a_recent"), false);
});

test("the supervised job saves the local report before optional bounded terminal health", async () => {
  const identity = observationsGlobalOperationLockIdentity();
  const env = {
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.held]: "true",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.owner]: "prune_daily",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.runId]: "original-test-run",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.logicalIdentity]: identity.logical_identity,
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.classId]: String(identity.class_id),
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.objectId]: String(identity.object_id),
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.nonce]: "test-nonce",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.acquired]: "true",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.waitMs]: "0",
    [OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.outcome]: "held",
  };
  const calls = [];
  const workerBudget = createWorkerBudget(100, () => 200);
  const result = await runPruneDailyJob({
    env, workerBudget,
    createOriginalOperationAdapter: () => ({
      assertHeld: async () => { calls.push("lock"); }, close() { calls.push("close"); },
    }),
    createHealthClientAdapter: ({ requestTimeoutMs }) => {
      assert.equal(requestTimeoutMs, 10_000);
      return {
        dailyTaskStarted: async () => { calls.push("start"); return "health-id"; },
        dailyTaskFinished: async () => { calls.push("finish"); throw new Error("reporting unavailable"); },
      };
    },
    buildRunConfigAdapter: () => ({}),
    executePruneDailyAdapter: (_, { withDailyTaskRun }) => withDailyTaskRun({
      buildFinishedSummary: (summary) => summary,
    }, async () => ({ status: "deferred_budget" })),
    writeReportAdapter: async () => { calls.push("local"); },
    setExitCode: () => assert.fail("optional reporting must preserve the saved outcome"),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["lock", "start", "local", "finish", "close"]);
});

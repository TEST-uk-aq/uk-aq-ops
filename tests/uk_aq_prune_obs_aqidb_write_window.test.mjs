import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAtomicConnectorDayDeletionPlan,
  buildRunConfig,
  checkObservationHourTimestamps,
  observationHourTimestampsValid,
} from "../workers/uk_aq_prune_daily/server.mjs";

const NOW = "2026-11-09T12:00:00.000Z";
const FAILURE_REASON = "observation_timestamp_check_failed";

function bucket(hour, connector = "7", overrides = {}) {
  return {
    key: `${connector}|${hour}`,
    connector_id: connector,
    hour_start: hour,
    min_observed_at: hour,
    max_observed_at: hour,
    observation_count: 2n,
    fingerprint: "source",
    ...overrides,
  };
}

test("timestamp check passes valid boundaries and hours of any age", () => {
  const valid = [
    bucket("2026-11-09T01:00:00.000Z", "7", { max_observed_at: "2026-11-09T01:59:59.999Z" }),
    bucket("2026-11-09T23:00:00.000Z", "7", { max_observed_at: "2026-11-09T23:59:59.999Z" }),
    bucket("2026-11-06T00:00:00.000Z"),
    bucket("2026-05-01T00:00:00.000Z"),
  ];
  for (const row of valid) {
    assert.equal(observationHourTimestampsValid(row, NOW), true, row.hour_start);
    assert.equal(observationHourTimestampsValid(row, new Date(NOW)), true, row.hour_start);
  }
  const result = checkObservationHourTimestamps(valid, NOW);
  assert.equal(result.checkedHourCount, 4);
  assert.deepEqual(result.blockedHours, []);
  assert.deepEqual(result.eligibleBuckets, valid);
});

test("each timestamp rule fails on its own", () => {
  const hour = "2026-11-09T01:00:00.000Z";
  const inHour = "2026-11-09T01:45:00.000Z";
  const failures = {
    "hour start is not a whole hour": bucket("2026-11-09T01:30:00.000Z", "7", {
      min_observed_at: inHour, max_observed_at: inHour,
    }),
    "hour start is not a valid time": bucket(hour, "7", { hour_start: "invalid" }),
    "earliest is not a valid time": bucket(hour, "7", { min_observed_at: "invalid" }),
    "latest is not a valid time": bucket(hour, "7", { max_observed_at: "invalid" }),
    "earliest is before the hour": bucket(hour, "7", { min_observed_at: "2026-11-09T00:59:59.999Z" }),
    "earliest is after latest": bucket(hour, "7", {
      min_observed_at: "2026-11-09T01:30:00.000Z", max_observed_at: "2026-11-09T01:15:00.000Z",
    }),
    "latest is at the next hour": bucket(hour, "7", { max_observed_at: "2026-11-09T02:00:00.000Z" }),
    "latest is at the next UTC midnight": bucket("2026-11-10T00:00:00.000Z"),
  };
  for (const [name, row] of Object.entries(failures)) {
    assert.equal(observationHourTimestampsValid(row, NOW), false, name);
  }
  for (const now of ["invalid", new Date("invalid"), null]) {
    assert.equal(observationHourTimestampsValid(bucket(hour), now), false, String(now));
  }
});

test("one bad hour blocks its whole connector-day and no other connector or day", () => {
  const good = bucket("2026-11-08T01:00:00.000Z");
  const bad = bucket("2026-11-08T02:00:00.000Z", "7", { max_observed_at: "invalid" });
  const otherConnector = bucket("2026-11-08T01:00:00.000Z", "8");
  const otherDay = bucket("2026-11-07T01:00:00.000Z");
  const current = [good, bad, otherConnector, otherDay];
  const result = checkObservationHourTimestamps(current, NOW);
  assert.equal(result.checkedHourCount, 4);
  assert.deepEqual(result.blockedHours, [{
    connector_id: "7",
    hour_start: bad.hour_start,
    min_observed_at: bad.min_observed_at,
    max_observed_at: "invalid",
    reason: FAILURE_REASON,
  }]);
  assert.deepEqual(result.eligibleBuckets, [otherConnector, otherDay]);
  const plan = buildAtomicConnectorDayDeletionPlan({
    currentBuckets: current,
    eligibleBuckets: result.eligibleBuckets,
    unresolvedBuckets: result.blockedHours,
  });
  assert.deepEqual(plan.plannedBuckets, [otherDay, otherConnector]);
  assert.deepEqual(plan.blockedBuckets.map((row) => row.hour_start), [good.hour_start, bad.hour_start]);
});

const BASE_ENV = Object.freeze({
  UK_AQ_R2_HISTORY_VERSION: "v3",
  SUPABASE_URL: "https://ingest.invalid",
  SB_SECRET_KEY: "test-placeholder",
  OBS_AQIDB_SUPABASE_URL: "https://health.invalid",
  OBS_AQIDB_SECRET_KEY: "test-placeholder",
});

function withEnv(env, callback) {
  const previous = process.env;
  process.env = { ...env };
  try {
    return callback();
  } finally {
    process.env = previous;
  }
}

test("run config requires both ObsAQIDB values for task health records", () => {
  for (const name of ["OBS_AQIDB_SUPABASE_URL", "OBS_AQIDB_SECRET_KEY"]) {
    const env = { ...BASE_ENV };
    delete env[name];
    withEnv(env, () => assert.throws(
      () => buildRunConfig(new URL("http://localhost/")),
      new RegExp(`Missing required environment variable: one of ${name}`),
    ));
  }
});

test("removed Prune settings have no effect on run config", () => {
  const baseline = withEnv(BASE_ENV, () => buildRunConfig(new URL("http://localhost/")));
  const withRemovedSettings = withEnv({
    ...BASE_ENV,
    REPAIR_ONE_MISMATCH_BUCKET: "false",
    INGESTDB_PRUNE_PHASE_A_ENABLED: "false",
    INGESTDB_PRUNE_PHASE_A_RECENT_DAYS: "9",
  }, () => buildRunConfig(new URL(
    "http://localhost/?repairOneMismatchBucket=false&phaseAEnabled=false&phaseARecentDays=9"
    + "&obsAqidbObservsRetentionDays=99",
  )));
  assert.deepEqual(withRemovedSettings, baseline);
  assert.deepEqual(Object.keys(baseline).sort(), [
    "deleteBatchSize", "dryRun", "ingestDbRetentionDays", "ingestSecretKey",
    "maxDeleteBatchesPerHour", "maxHoursPerRun", "phaseB", "supabaseUrl",
  ]);
});

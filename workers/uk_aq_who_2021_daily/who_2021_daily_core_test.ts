import assert from "node:assert/strict";
import {
  addDays,
  buildDayChunks,
  buildR2PublishPlan,
  buildRunConfig,
  buildSummaryRefreshPayload,
  daysBetweenInclusive,
  latestCompleteDayUtc,
  mergeDailyRefreshRows,
  parsePollutantCodes,
  resolveDatabaseSettings,
  shouldRunReadinessGate,
  stableJson,
  summarizeReadinessRows,
} from "./who_2021_daily_core.ts";
import {
  assessIngestCoverage,
  checkIdentityAlignment,
  IdentityCheckFailedError,
  IdentityMismatchError,
  ingestReadinessRows,
  IngestSourceReadError,
  parseIngestSourceDay,
} from "./ingest_source.ts";
import type { RpcResult } from "./supabase_rpc.ts";

Deno.test("latest complete day is always yesterday in UTC", () => {
  assert.equal(
    latestCompleteDayUtc(new Date("2026-07-07T14:00:00.000Z"), 3),
    "2026-07-06",
  );
  assert.equal(
    latestCompleteDayUtc(new Date("2026-07-07T02:59:00.000Z"), 3),
    "2026-07-06",
  );
  assert.equal(
    latestCompleteDayUtc(new Date("2026-07-07T03:01:00.000Z"), 3),
    "2026-07-06",
  );
});

Deno.test("daily mode builds a latest-complete lookback window", () => {
  const config = buildRunConfig({
    runMode: "daily",
    triggerMode: "scheduler",
    now: new Date("2026-07-07T14:00:00.000Z"),
    lookbackDays: 2,
    maturityDelayHours: 3,
    connectorId: 1,
    sourceNetworkCode: "GOV_UK_AURN",
    pollutantCodes: ["pm25", "pm10", "no2"],
    minValidHoursPerDay: 18,
    minValidDays: 274,
    minFinalHourCoverageRatio: 0.9,
    readinessGateEnabled: true,
    summaryRefreshEnabled: true,
    chunkDays: 31,
  });

  assert.equal(config.startDayUtc, "2026-07-05");
  assert.equal(config.endDayUtc, "2026-07-06");
  assert.equal(config.latestCompleteDayUtc, "2026-07-06");
  assert.equal(config.sourceNetworkCode, "gov_uk_aurn");
  assert.equal(config.dryRun, false);
  assert.equal(config.minValidDays, 274);
  assert.equal(config.minFinalHourCoverageRatio, 0.9);
  assert.equal(shouldRunReadinessGate(config), true);
});

Deno.test("backfill requires explicit range and chunks inclusively", () => {
  const config = buildRunConfig({
    runMode: "backfill",
    triggerMode: "manual",
    now: new Date("2026-07-07T14:00:00.000Z"),
    explicitStartDayUtc: "2026-07-01",
    explicitEndDayUtc: "2026-07-05",
    lookbackDays: 2,
    maturityDelayHours: 3,
    connectorId: 1,
    sourceNetworkCode: "gov_uk_aurn",
    pollutantCodes: ["pm25"],
    minValidHoursPerDay: 18,
    minValidDays: 274,
    minFinalHourCoverageRatio: 0.9,
    readinessGateEnabled: true,
    summaryRefreshEnabled: true,
    chunkDays: 2,
  });
  const chunks = buildDayChunks(
    config.startDayUtc,
    config.endDayUtc,
    config.chunkDays,
  );

  assert.deepEqual(chunks, [
    { startDayUtc: "2026-07-01", endDayUtc: "2026-07-02" },
    { startDayUtc: "2026-07-03", endDayUtc: "2026-07-04" },
    { startDayUtc: "2026-07-05", endDayUtc: "2026-07-05" },
  ]);
  assert.equal(daysBetweenInclusive("2026-07-01", "2026-07-05"), 5);
  assert.equal(addDays("2026-07-05", 1), "2026-07-06");
});

Deno.test("dry_run normalises pollutants and skips the readiness gate", () => {
  const config = buildRunConfig({
    runMode: "dry_run",
    triggerMode: "test",
    now: new Date("2026-07-07T14:00:00.000Z"),
    explicitStartDayUtc: "2026-07-02",
    explicitEndDayUtc: "2026-07-02",
    lookbackDays: 1,
    maturityDelayHours: 3,
    connectorId: 1,
    sourceNetworkCode: "gov_uk_aurn",
    pollutantCodes: parsePollutantCodes("PM25, pm10, no2, pm25"),
    minValidHoursPerDay: 18,
    minValidDays: 274,
    minFinalHourCoverageRatio: 0.95,
    readinessGateEnabled: true,
    summaryRefreshEnabled: true,
    chunkDays: 31,
  });
  assert.deepEqual(config.pollutantCodes, ["pm25", "pm10", "no2"]);
  assert.equal(config.dryRun, true);
  assert.equal(shouldRunReadinessGate(config), false);
});

Deno.test("summary payload uses phase 3 settings", () => {
  const config = buildRunConfig({
    runMode: "daily",
    triggerMode: "scheduler",
    now: new Date("2026-07-07T14:00:00.000Z"),
    explicitStartDayUtc: "2026-07-02",
    explicitEndDayUtc: "2026-07-02",
    lookbackDays: 1,
    maturityDelayHours: 3,
    connectorId: 1,
    sourceNetworkCode: "gov_uk_aurn",
    pollutantCodes: ["pm25", "pm10", "no2"],
    minValidHoursPerDay: 18,
    minValidDays: 274,
    minFinalHourCoverageRatio: 0.95,
    readinessGateEnabled: true,
    summaryRefreshEnabled: true,
    chunkDays: 31,
  });

  assert.deepEqual(buildSummaryRefreshPayload(config), {
    p_as_of_day_utc: "2026-07-06",
    p_connector_id: 1,
    p_source_network_code: "gov_uk_aurn",
    p_pollutant_codes: ["pm25", "pm10", "no2"],
    p_min_valid_days: 274,
    p_min_valid_hours_per_day: 18,
    p_dry_run: false,
  });
});

Deno.test("readiness summary defers until every pollutant is ready", () => {
  const rows = [
    {
      as_of_day_utc: "2026-07-02",
      connector_id: 1,
      source_network_code: "gov_uk_aurn",
      pollutant_code: "pm25",
      eligible_timeseries_count: 145,
      final_hour_timeseries_count: 145,
      final_hour_coverage_ratio: 1,
      final_hour_observed_at: "2026-07-03T00:00:00Z",
      pollutant_ready: true,
      all_pollutants_ready: false,
      already_completed: false,
    },
    {
      as_of_day_utc: "2026-07-02",
      connector_id: 1,
      source_network_code: "gov_uk_aurn",
      pollutant_code: "pm10",
      eligible_timeseries_count: 135,
      final_hour_timeseries_count: 100,
      final_hour_coverage_ratio: 0.7407,
      final_hour_observed_at: "2026-07-03T00:00:00Z",
      pollutant_ready: false,
      all_pollutants_ready: false,
      already_completed: false,
    },
  ];

  assert.deepEqual(
    summarizeReadinessRows(rows, "2026-07-02", ["pm25", "pm10"]),
    {
      checked: true,
      ready: false,
      already_completed: false,
      as_of_day_utc: "2026-07-02",
      final_hour_observed_at: "2026-07-03T00:00:00Z",
      pollutant_rows: rows,
    },
  );
  // A ready row for only some configured pollutants is not ready.
  assert.equal(
    summarizeReadinessRows([rows[0]], "2026-07-02", ["pm25", "pm10"]).ready,
    false,
  );
});

const ingestScope = {
  dayUtc: "2026-07-02",
  connectorId: 1,
  sourceNetworkCode: "gov_uk_aurn",
  pollutantCodes: ["pm25"],
  minFinalHourCoverageRatio: 0.5,
};

function sourceDayPayload() {
  const start = "2026-07-02T00:00:00+00:00";
  const end = "2026-07-03T00:00:00+00:00";
  const identity = { pollutant_code: "pm25" };
  return {
    contract: "who_2021_source_day",
    version: 1,
    complete: true,
    read_at_utc: "2026-07-03T04:30:00.000000+00:00",
    day_utc: "2026-07-02",
    connector_id: 1,
    source_network_code: "gov_uk_aurn",
    pollutant_codes: ["pm25"],
    window_start_exclusive_utc: start,
    window_end_inclusive_utc: end,
    eligible_timeseries_count: 2,
    timeseries: [
      {
        ...identity,
        timeseries_id: 1,
        station_id: 10,
        valid_hour_count: 24,
        daily_mean_ugm3: 8,
      },
      {
        ...identity,
        timeseries_id: 2,
        station_id: 11,
        valid_hour_count: 0,
        daily_mean_ugm3: null,
      },
    ],
    pollutants: [{
      ...identity,
      eligible_timeseries_count: 2,
      stored_timeseries_count: 1,
      recent_eligible_timeseries_count: 2,
      final_hour_timeseries_count: 1,
      final_hour_coverage_ratio: 0.5,
      final_hour_observed_at: end,
      pollutant_ready: true,
    }],
    hour_coverage: Array.from({ length: 24 }, (_, index) => ({
      ...identity,
      hour_ending_utc: new Date(Date.parse(start) + (index + 1) * 3_600_000)
        .toISOString(),
      stored_timeseries_count: 1,
    })),
    boundary_row_count: 1,
    boundary_rows: [{
      ...identity,
      timeseries_id: 1,
      station_id: 10,
      observed_at: end,
      value: 7,
    }],
    prune_evidence: ["2026-07-02", "2026-07-03"].map((day) => ({
      day_utc: day,
      first_delete_state: "none",
      published_row_count: null,
      stored_row_count: null,
    })),
  };
}

Deno.test("database settings stay separate and errors name variables", () => {
  const env = {
    SUPABASE_URL: "https://ingest.example.test/",
    SB_SECRET_KEY: "ingest-placeholder",
    OBS_AQIDB_SUPABASE_URL: "https://obs.example.test",
    OBS_AQIDB_SECRET_KEY: "obs-placeholder",
  };
  const resolve = (overrides: Record<string, string>) =>
    resolveDatabaseSettings((name) =>
      ({ ...env, ...overrides } as Record<string, string>)[name]
    );

  assert.equal(resolve({}).ingest.url, "https://ingest.example.test");
  assert.equal(resolve({}).obs.url, "https://obs.example.test");
  assert.throws(() => resolve({ SB_SECRET_KEY: "" }), /SB_SECRET_KEY/);
  assert.throws(
    () => resolve({ SUPABASE_URL: env.OBS_AQIDB_SUPABASE_URL }),
    /different hosts/,
  );
  assert.throws(
    () => resolve({ SB_SECRET_KEY: env.OBS_AQIDB_SECRET_KEY }),
    /must differ/,
  );
  assert.throws(
    () => resolve({ SUPABASE_URL: "http://ingest.example.test" }),
    /plain https/,
  );
});

Deno.test("partial IngestDB responses and wrong boundary instants fail", () => {
  const payload = sourceDayPayload();
  assert.equal(
    parseIngestSourceDay(payload, ingestScope).series.length,
    2,
  );
  for (
    const broken of [
      { complete: false },
      { eligible_timeseries_count: 3 },
      { boundary_row_count: 2 },
      { hour_coverage: payload.hour_coverage.slice(1) },
      { pollutants: [] },
      {
        boundary_rows: [{
          ...payload.boundary_rows[0],
          observed_at: "2026-07-03T01:00:00+00:00",
        }],
      },
    ]
  ) {
    assert.throws(
      () => parseIngestSourceDay({ ...payload, ...broken }, ingestScope),
      IngestSourceReadError,
    );
  }
});

Deno.test("coverage needs stored rows and honours the Prune marker", () => {
  const source = parseIngestSourceDay(sourceDayPayload(), ingestScope);
  assert.equal(assessIngestCoverage(source, "full_day").covered, true);
  assert.equal(assessIngestCoverage(source, "boundary").covered, true);
  assert.deepEqual(
    assessIngestCoverage({ ...source, boundaryRows: [] }, "boundary").reasons,
    ["boundary_timeseries_below_half:pm25"],
  );
  const consumed = {
    ...source,
    pruneEvidence: [
      { ...source.pruneEvidence[0], firstDeleteState: "consumed" },
      source.pruneEvidence[1],
    ],
  };
  assert.deepEqual(assessIngestCoverage(consumed, "full_day").reasons, [
    "prune_consumed:2026-07-02",
  ]);
  // Only D+1 matters for the boundary instant.
  assert.equal(assessIngestCoverage(consumed, "boundary").covered, true);
  const [readiness] = ingestReadinessRows(source, null);
  assert.equal(readiness.eligible_timeseries_count, 2);
  assert.equal(
    summarizeReadinessRows([readiness], "2026-07-02", ["pm25"])
      .already_completed,
    null,
  );
});

Deno.test("a mirror difference is distinct from a failed identity call", async () => {
  const source = parseIngestSourceDay(sourceDayPayload(), ingestScope);
  const reply = (count: number): RpcResult<unknown> => ({
    data: [{
      candidate_timeseries_count: count,
      prepared_row_count: count,
    }],
    error: null,
  });
  const failure = (code: string | null): RpcResult<unknown> => ({
    data: null,
    error: { message: "rejected", code, status: 400 },
  });
  const run = (replies: RpcResult<unknown>[]) =>
    checkIdentityAlignment({
      client: {
        post: <T>() => Promise.resolve(replies.shift() as RpcResult<T>),
      },
      rpcName: "prepared_upsert",
      source,
      minValidHoursPerDay: 18,
    });

  await run([reply(2), reply(2)]);
  await assert.rejects(run([reply(3)]), IdentityMismatchError);
  await assert.rejects(
    run([reply(2), failure("P0001")]),
    IdentityMismatchError,
  );
  await assert.rejects(run([failure("P0001")]), IdentityCheckFailedError);
  await assert.rejects(
    run([reply(2), failure(null)]),
    IdentityCheckFailedError,
  );
});

Deno.test("refresh summaries merge chunk rows", () => {
  const summary = mergeDailyRefreshRows([
    {
      start_day_utc: "2026-07-01",
      end_day_utc: "2026-07-01",
      connector_id: 1,
      source_network_code: "gov_uk_aurn",
      pollutant_codes: ["pm25"],
      candidate_timeseries_count: 10,
      candidate_timeseries_days: 10,
      source_hour_rows: 200,
      valid_timeseries_days: 8,
      not_enough_data_timeseries_days: 2,
      rows_upserted: 10,
      dry_run: false,
    },
    {
      start_day_utc: "2026-07-02",
      end_day_utc: "2026-07-02",
      connector_id: 1,
      source_network_code: "gov_uk_aurn",
      pollutant_codes: ["pm25"],
      candidate_timeseries_count: 12,
      candidate_timeseries_days: 12,
      source_hour_rows: 220,
      valid_timeseries_days: 9,
      not_enough_data_timeseries_days: 3,
      rows_upserted: 12,
      dry_run: false,
    },
  ]);

  assert.deepEqual(summary, {
    chunks: 2,
    candidate_timeseries_count: 12,
    candidate_timeseries_days: 22,
    source_hour_rows: 420,
    valid_timeseries_days: 17,
    not_enough_data_timeseries_days: 5,
    rows_upserted: 22,
  });
});

Deno.test("phase 4 R2 publish plan uses agreed summary and archive prefixes", () => {
  const plan = buildR2PublishPlan({
    outputPrefix: "history/v2/who_2021/",
    asOfDayUtc: "2026-07-02",
    connectorId: 1,
    pollutantCodes: ["pm25", "pm10", "no2"],
    calendarYear: 2025,
  });

  assert.deepEqual(plan, {
    datedSummaryKey:
      "history/v2/who_2021/summaries/as_of_day_utc=2026-07-02/who_2021_summary.json",
    latestSummaryKey: "history/v2/who_2021/latest_who_2021.json",
    dailyCacheQuery: "?as_of=2026-07-02",
    parquetPrefixes: {
      dailyStatus:
        "history/v2/who_2021/daily_status/day_utc=<YYYY-MM-DD>/connector_id=1/pollutant_code=<pollutant>/",
      rollingYearStatus:
        "history/v2/who_2021/rolling_year_status/as_of_day_utc=2026-07-02/connector_id=1/pollutant_code=<pollutant>/",
      calendarYearStatus:
        "history/v2/who_2021/calendar_year_status/calendar_year=2025/period_type=complete_year/connector_id=1/pollutant_code=<pollutant>/",
    },
  });
  const moved = buildR2PublishPlan({
    outputPrefix: "who_2021/", asOfDayUtc: "2026-07-02",
    connectorId: 1, pollutantCodes: ["pm25", "pm10", "no2"], calendarYear: 2025,
  });
  assert.equal(moved.datedSummaryKey, "who_2021/summaries/as_of_day_utc=2026-07-02/who_2021_summary.json");
  assert.equal(moved.latestSummaryKey, "who_2021/latest_who_2021.json");
  assert.equal(moved.parquetPrefixes.calendarYearStatus, "who_2021/calendar_year_status/calendar_year=2025/period_type=complete_year/connector_id=1/pollutant_code=<pollutant>/");
  assert.throws(() => buildR2PublishPlan({
    outputPrefix: "", asOfDayUtc: "2026-07-02", connectorId: 1,
    pollutantCodes: ["pm25"], calendarYear: 2025,
  }));

});

Deno.test("stable JSON sorts object keys recursively", () => {
  assert.equal(
    stableJson({ z: 1, a: { b: 2, a: 1 }, list: [{ y: 2, x: 1 }] }),
    '{\n  "a": {\n    "a": 1,\n    "b": 2\n  },\n  "list": [\n    {\n      "x": 1,\n      "y": 2\n    }\n  ],\n  "z": 1\n}\n',
  );
});

import test from "node:test";
import assert from "node:assert/strict";

import {
  runPruneSingleWindow,
} from "../workers/uk_aq_prune_daily/server.mjs";
import { connectorDayGateKey } from "../workers/shared/uk_aq_connector_day_gate.mjs";

const FINGERPRINT_RPC = "uk_aq_rpc_observations_hourly_fingerprint";
const FAILURE_REASON = "observation_timestamp_check_failed";
const WINDOW = Object.freeze({
  window_start: "2026-07-21T00:00:00.000Z",
  window_end: "2026-07-22T00:00:00.000Z",
});

function hourRow(connectorId, hour, overrides = {}) {
  const hourStart = `2026-07-21T${hour}:00:00.000Z`;
  return {
    connector_id: connectorId,
    hour_start: hourStart,
    observation_count: "2",
    fingerprint: "source",
    min_observed_at: hourStart,
    max_observed_at: hourStart,
    ...overrides,
  };
}

function gateMap(connectorDays) {
  return new Map(connectorDays.map(({ day_utc, connector_id }) => (
    [connectorDayGateKey(day_utc, connector_id), true]
  )));
}

// rowsForRead receives the 1-based number of the fingerprint read.
function harness(t, {
  rowsForRead,
  dryRun = false,
  fetchConnectorDayGates = async ({ connectorDays }) => gateMap(connectorDays),
}) {
  t.mock.method(globalThis, "fetch", () => assert.fail("Prune must not use fetch"));
  const rpcCalls = [];
  const deleteCalls = [];
  const ingestClient = {
    schema(schemaName) {
      assert.equal(schemaName, "uk_aq_public");
      return {
        rpc(name, params) {
          rpcCalls.push({ name, ...params });
          const data = rowsForRead(rpcCalls.length).filter((row) => (
            row.hour_start >= params.window_start && row.hour_start < params.window_end
          ));
          return Promise.resolve({ data, error: null });
        },
      };
    },
  };
  const deleteBuckets = async ({ buckets }) => {
    deleteCalls.push(buckets);
    return [...new Set(buckets.map((bucket) => bucket.connector_id))].map((connectorId) => ({
      ok: true,
      day_utc: "2026-07-21",
      connector_id: Number(connectorId),
      diagnostics: { connector_day_atomic_delete_committed: true },
      blocked_buckets: [],
      bucket_results: buckets.filter((bucket) => bucket.connector_id === connectorId).map((bucket) => ({
        connector_id: bucket.connector_id,
        hour_start: bucket.hour_start,
        deleted_rows: bucket.observation_count,
        batches_run: 1,
        drained: true,
        max_batches_reached_with_remaining_rows: false,
      })),
    }));
  };
  const config = {
    dryRun,
    ingestDbRetentionDays: 5,
    deleteBatchSize: 50_000,
    maxDeleteBatchesPerHour: 10,
    phaseB: { enabled: true, supabase_db_url: "postgres://unused", history_write_version: "v3" },
  };
  return {
    rpcCalls,
    deleteCalls,
    run: (window = WINDOW) => runPruneSingleWindow(config, window, {}, {
      ingestClient,
      fetchConnectorDayGates,
      deleteBuckets,
      currentTime: () => new Date("2026-07-30T12:00:00.000Z"),
    }),
  };
}

const hoursOf = (buckets) => buckets.map((bucket) => `${bucket.connector_id}|${bucket.hour_start.slice(11, 13)}`);

test("a valid complete connector-day reaches deletion once, with every hour", async (t) => {
  const rows = [hourRow(7, "01"), hourRow(7, "02"), hourRow(7, "23")];
  const h = harness(t, { rowsForRead: () => rows });
  const summary = await h.run({
    window_start: WINDOW.window_start,
    window_end: "2026-07-21T02:00:00.000Z",
  });
  assert.equal(h.deleteCalls.length, 1);
  assert.deepEqual(hoursOf(h.deleteCalls[0]), ["7|01", "7|02", "7|23"]);
  assert.equal(summary.deleted_bucket_count, 3);
  assert.equal(summary.total_deleted_rows, "6");
  assert.equal(summary.timestamp_check_hour_count, 3);
  assert.equal(summary.timestamp_check_blocked_hour_count, 0);
  assert.equal(summary.timestamp_check_final_hour_count, 3);
  assert.equal(summary.timestamp_check_final_blocked_hour_count, 0);
  assert.equal(summary.connector_day_atomic_delete_committed_count, 1);
  assert.equal(summary.alert_condition_count, 0);
  // The window read, then both complete connector-day re-reads.
  assert.equal(h.rpcCalls.length, 3);
  assert.deepEqual([...new Set(h.rpcCalls.map((call) => call.name))], [FINGERPRINT_RPC]);
});

test("an hour turning bad on the final read blocks only its connector-day", async (t) => {
  const errors = [];
  t.mock.method(console, "error", (line) => errors.push(JSON.parse(line)));
  const rows = [hourRow(7, "01"), hourRow(7, "02"), hourRow(8, "01")];
  const finalRows = [
    rows[0],
    hourRow(7, "02", { max_observed_at: "2026-07-21T03:00:00.000Z" }),
    rows[2],
  ];
  const h = harness(t, { rowsForRead: (read) => read < 3 ? rows : finalRows });
  const summary = await h.run();
  assert.equal(h.deleteCalls.length, 1);
  assert.deepEqual(hoursOf(h.deleteCalls[0]), ["8|01"]);
  assert.equal(summary.timestamp_check_blocked_hour_count, 0);
  assert.equal(summary.timestamp_check_final_blocked_hour_count, 1);
  assert.equal(summary.timestamp_check_final_blocked_preview[0].reason, FAILURE_REASON);
  assert.equal(summary.connector_day_atomic_delete_blocked_bucket_count, 2);
  assert.equal(summary.deleted_bucket_count, 1);
  assert.equal(summary.alert_condition_count, 3);
  assert.deepEqual(errors.map((entry) => [entry.event, entry.check_stage, entry.reason]), [
    ["hour_bucket_timestamp_check_failed", "final", FAILURE_REASON],
  ]);
});

test("a gate revoked between the two lookups blocks deletion", async (t) => {
  let lookups = 0;
  const h = harness(t, {
    rowsForRead: () => [hourRow(7, "01")],
    fetchConnectorDayGates: async ({ connectorDays }) => (
      ++lookups === 1 ? gateMap(connectorDays) : new Map()
    ),
  });
  const summary = await h.run();
  assert.equal(lookups, 2);
  assert.deepEqual(h.deleteCalls, [[]]);
  assert.equal(summary.deletable_bucket_count, 1);
  assert.equal(summary.connector_history_gate_blocked_bucket_count, 0);
  assert.equal(summary.connector_history_gate_final_blocked_bucket_count, 1);
  assert.equal(
    summary.connector_day_atomic_delete_plan_preview[0].connector_day_atomic_delete_failure_reason,
    "history_not_complete_for_connector_day",
  );
  assert.equal(summary.deleted_bucket_count, 0);
});

test("dry-run never deletes and still reports blocked hours", async (t) => {
  const h = harness(t, {
    dryRun: true,
    rowsForRead: () => [
      hourRow(7, "01"),
      hourRow(7, "02", { max_observed_at: "2026-07-21T03:00:00.000Z" }),
      hourRow(8, "01"),
    ],
  });
  const summary = await h.run();
  assert.equal(summary.mode, "dry-run");
  assert.equal(h.deleteCalls.length, 0);
  assert.equal(summary.timestamp_check_hour_count, 3);
  assert.equal(summary.timestamp_check_blocked_hour_count, 1);
  assert.equal(summary.timestamp_check_blocked_preview[0].reason, FAILURE_REASON);
  assert.equal(summary.deletable_bucket_count, 1);
  assert.equal(Object.hasOwn(summary, "timestamp_check_final_hour_count"), false);
  assert.deepEqual(h.rpcCalls.map((call) => call.name), [FINGERPRINT_RPC]);
});

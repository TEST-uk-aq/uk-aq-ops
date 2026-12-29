import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import {
  fetchBackupDoneConnectorDays,
  resolvePhaseBRuntimeConfig,
  runPhaseBBackup,
  resolvePrunePhaseBRunId,
} from "./phase_b_history_r2.mjs";
import { connectorDayGateKey } from "../shared/uk_aq_connector_day_gate.mjs";
import { deletePruneBucketsWithSourceIdentity } from "./source_identity_deletion.mjs";
import { openLateArrivalProgress } from "./late_arrival_progress.mjs";
import { createLateArrivalReader, discoverAndProcessLateArrivals, LATE_ARRIVAL_LIMITS } from "./late_arrival_discovery.mjs";
import { withDailyTaskRun } from "../shared/daily_task_health.mjs";
import { PruneWorkBudgetDeferred, requirePruneWork } from "./worker_budget.mjs";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_DRY_RUN = true;
const DEFAULT_MAX_HOURS_PER_RUN = 48;
const DEFAULT_INGESTDB_RETENTION_DAYS = 5;
// Keep Prune's UTC-midnight deletion cutoff at or before the start of
// Nodes' maximum rolling 48-hour recovery window (no extra safety margin).
const MIN_INGESTDB_RETENTION_DAYS = 2;
const DEFAULT_DELETE_BATCH_SIZE = 50_000;
const DEFAULT_MAX_DELETE_BATCHES_PER_HOUR = 10;
const DEFAULT_MAX_HOURS_PER_BATCH = 24;
const DEFAULT_FINGERPRINT_RPC_RETRIES = 1;
const DEFAULT_FINGERPRINT_RPC_RETRY_BASE_MS = 1_000;
const PRUNE_RPC_MS = LATE_ARRIVAL_LIMITS.requestMilliseconds;
const FINGERPRINT_ALLOWANCE_MS = (1 + DEFAULT_FINGERPRINT_RPC_RETRIES) * PRUNE_RPC_MS
  + DEFAULT_FINGERPRINT_RPC_RETRY_BASE_MS * DEFAULT_FINGERPRINT_RPC_RETRIES
    * (DEFAULT_FINGERPRINT_RPC_RETRIES + 1) / 2 + 1_000;
const GATE_LOOKUP_ALLOWANCE_MS = 15_000 + 3 * 20_000 + 5_000;
const PROGRESS_OPEN_ALLOWANCE_MS = 15_000 + 7 * 20_000 + 5_000;
const PREVIEW_LIMIT = 25;
const RPC_SCHEMA = "uk_aq_public";

const RPC_HOURLY_FINGERPRINT = "uk_aq_rpc_observations_hourly_fingerprint";
const TIMESTAMP_CHECK_FAILURE_REASON = "observation_timestamp_check_failed";
const DROPBOX_TOKEN_URL = "https://api.dropbox.com/oauth2/token";
const DROPBOX_UPLOAD_URL = "https://content.dropboxapi.com/2/files/upload";
const UPSTREAM_AUTH_HEADER = "x-uk-aq-upstream-auth";

function nowIso() {
  return new Date().toISOString();
}

function logStructured(severity, event, details = {}) {
  const entry = {
    severity,
    event,
    timestamp: nowIso(),
    ...details,
  };
  const line = JSON.stringify(entry);
  if (severity === "ERROR") {
    console.error(line);
    return;
  }
  if (severity === "WARNING") {
    console.warn(line);
    return;
  }
  console.log(line);
}

function validateUpstreamAuth(req) {
  const expected = String(process.env.UK_AQ_EDGE_UPSTREAM_SECRET || "").trim();
  if (!expected) {
    return { ok: false, status: 500, error: "Missing UK_AQ_EDGE_UPSTREAM_SECRET." };
  }

  const supplied = String(req.headers[UPSTREAM_AUTH_HEADER] || "").trim();
  if (supplied !== expected) {
    return { ok: false, status: 403, error: "Forbidden." };
  }

  return { ok: true };
}

function parseBoolean(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const value = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(value)) {
    return true;
  }
  if (["0", "false", "no", "n", "off"].includes(value)) {
    return false;
  }
  return fallback;
}

function parsePositiveInt(raw, fallback, min = 1, max = 1_000_000) {
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    return fallback;
  }
  const intValue = Math.trunc(value);
  if (intValue < min) {
    return min;
  }
  if (intValue > max) {
    return max;
  }
  return intValue;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compactPruneHealthSummary(summary = {}) {
  return {
    mode: summary.mode,
    status: summary.status,
    budget_deferred: summary.budget_deferred,
    deletion_attempted: summary.deletion_attempted,
    dry_run: summary.mode === "dry-run" || undefined,
    window_start_utc: summary.window_start,
    window_end_utc: summary.window_end,
    ingest_bucket_count: summary.ingest_bucket_count,
    deletable_bucket_count: summary.deletable_bucket_count,
    deleted_bucket_count: summary.deleted_bucket_count,
    deleted_rows: summary.total_deleted_rows,
    timestamp_check_hour_count: summary.timestamp_check_hour_count,
    timestamp_check_blocked_hour_count: summary.timestamp_check_blocked_hour_count,
    timestamp_check_blocked_preview: summary.timestamp_check_blocked_preview,
    timestamp_check_final_hour_count: summary.timestamp_check_final_hour_count,
    timestamp_check_final_blocked_hour_count: summary.timestamp_check_final_blocked_hour_count,
    timestamp_check_final_blocked_preview: summary.timestamp_check_final_blocked_preview,
    connector_history_gate_blocked_bucket_count:
      Number(summary.connector_history_gate_blocked_bucket_count || 0)
      + Number(summary.connector_history_gate_final_blocked_bucket_count || 0),
    delete_error_count: summary.delete_error_count,
    alert_condition_count: summary.alert_condition_count,
    connector_day_atomic_delete_planned_count:
      summary.connector_day_atomic_delete_planned_count,
    connector_day_atomic_delete_committed_count:
      summary.connector_day_atomic_delete_committed_count,
    connector_day_atomic_delete_rolled_back_count:
      summary.connector_day_atomic_delete_rolled_back_count,
    connector_day_atomic_delete_blocked_bucket_count:
      summary.connector_day_atomic_delete_blocked_bucket_count,
    connector_day_atomic_delete_plan_preview:
      summary.connector_day_atomic_delete_plan_preview,
    connector_day_atomic_delete_result_preview:
      summary.connector_day_atomic_delete_result_preview,
    phase_b_history: summary.phase_b_history
      ? {
        enabled: summary.phase_b_history.enabled,
        ok: summary.phase_b_history.ok,
        run_id: summary.phase_b_history.run_id,
        status: summary.phase_b_history.status,
        outcome: summary.phase_b_history.outcome,
        deletion_disposition: summary.phase_b_history.deletion_disposition,
        publication_started: summary.phase_b_history.publication_started,
        v3_finalization_batches: summary.phase_b_history.v3_finalization_batches,
        aggregate_day_failures: summary.phase_b_history.aggregate_day_failures,
        timing: summary.phase_b_history.timing,
        run_manifest: summary.phase_b_history.run_manifest,
        stopped_for_budget: summary.phase_b_history.stopped_for_budget,
        error_count: summary.phase_b_history.error_count,
        blocked_scope_count: summary.phase_b_history.blocked_scope_count,
        blocked_scopes_preview: summary.phase_b_history.blocked_scopes_preview,
      }
      : undefined,
    late_arrival: summary.late_arrival
      ? {
        enabled: summary.late_arrival.enabled,
        status: summary.late_arrival.status,
        attention_required: summary.late_arrival.attention_required,
        stop_reason: summary.late_arrival.stop_reason,
        next_day_utc: summary.late_arrival.next_day_utc,
        cutoff_window_start: summary.late_arrival.cutoff_window_start,
        deferred_day_count: summary.late_arrival.deferred_day_count,
        remaining_calendar_day_count: summary.late_arrival.remaining_calendar_day_count,
        blocked_day_count: summary.late_arrival.blocked_day_count,
        failed_day_count: summary.late_arrival.failed_day_count,
        examined_day_count: summary.late_arrival.examined_day_count,
        absent_day_count: summary.late_arrival.absent_day_count,
        discovery_request_count: summary.late_arrival.discovery_request_count,
        scanned_page_count: summary.late_arrival.scanned_page_count,
        wraparound: summary.late_arrival.wraparound,
        progress_persisted: summary.late_arrival.progress_persisted,
        skipped: summary.late_arrival.skipped,
        discovered_day_count: summary.late_arrival.discovered_day_count,
        target_day_count: summary.late_arrival.target_day_count,
        processed_day_count: summary.late_arrival.processed_day_count,
        error_count: summary.late_arrival.error_count,
        timestamp_check_hour_count: summary.late_arrival.timestamp_check_hour_count,
        timestamp_check_blocked_hour_count: summary.late_arrival.timestamp_check_blocked_hour_count,
        timestamp_check_blocked_preview: summary.late_arrival.timestamp_check_blocked_preview,
        timestamp_check_final_hour_count: summary.late_arrival.timestamp_check_final_hour_count,
        timestamp_check_final_blocked_hour_count:
          summary.late_arrival.timestamp_check_final_blocked_hour_count,
        timestamp_check_final_blocked_preview:
          summary.late_arrival.timestamp_check_final_blocked_preview,
        connector_day_atomic_delete_planned_count:
          summary.late_arrival.connector_day_atomic_delete_planned_count,
        connector_day_atomic_delete_committed_count:
          summary.late_arrival.connector_day_atomic_delete_committed_count,
        connector_day_atomic_delete_rolled_back_count:
          summary.late_arrival.connector_day_atomic_delete_rolled_back_count,
        connector_day_atomic_delete_blocked_bucket_count:
          summary.late_arrival.connector_day_atomic_delete_blocked_bucket_count,
        connector_day_atomic_delete_plan_preview:
          summary.late_arrival.connector_day_atomic_delete_plan_preview,
        connector_day_atomic_delete_result_preview:
          summary.late_arrival.connector_day_atomic_delete_result_preview,
      }
      : undefined,
    warnings: [
      summary.phase_b_history?.status === "stopped_budget"
        ? "Phase B stopped at its controlled internal budget; downstream prune work was skipped"
        : null,
      summary.cap_warning_count ? `delete cap warnings: ${summary.cap_warning_count}` : null,
    ].filter(Boolean),
  };
}

function githubActionsTaskRunMetadata() {
  if (process.env.GITHUB_ACTIONS !== "true") {
    return {};
  }

  const repository = String(process.env.GITHUB_REPOSITORY || "").trim();
  const workflow = String(process.env.GITHUB_WORKFLOW || "").trim();
  const runId = String(process.env.GITHUB_RUN_ID || "").trim();
  if (!(repository && workflow && runId)) {
    return {};
  }

  return {
    source_repo: repository,
    source_worker: workflow,
    platform_run_id: runId,
    log_url: `https://github.com/${repository}/actions/runs/${runId}`,
  };
}

function isStatementTimeoutError(message) {
  return /statement timeout|canceling statement due to statement timeout/i.test(message);
}

function normalizeDropboxPath(raw) {
  const value = (raw || "").trim();
  if (!value) {
    return "";
  }
  const withSlash = value.startsWith("/") ? value : `/${value}`;
  return withSlash.replace(/\/+$/, "");
}

function dropboxWithRoot(path) {
  const root = normalizeDropboxPath(process.env.UK_AQ_DROPBOX_ROOT || "");
  const cleaned = normalizeDropboxPath(path);
  if (!root) {
    return cleaned;
  }
  if (!cleaned) {
    return root;
  }
  if (cleaned === root || cleaned.startsWith(`${root}/`)) {
    return cleaned;
  }
  return `${root}${cleaned}`;
}

function errorDropboxFolderPath() {
  const configured = (process.env.UK_AIR_ERROR_DROPBOX_FOLDER || "/error_log").trim();
  let folder = dropboxWithRoot(configured);
  if (!folder) {
    return "/error_log";
  }
  if (folder.endsWith("/error_log")) {
    return folder;
  }
  return `${folder}/error_log`;
}

function formatCompactUtc(ts) {
  return ts.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function buildDropboxErrorFileName(createdAt, errorId) {
  return `uk_aq_error_cloud_run_ingestdb_prune_${formatCompactUtc(createdAt)}_${errorId}.json`;
}

async function readResponseText(response, limit = 1000) {
  const raw = await response.text();
  return raw.length <= limit ? raw : raw.slice(0, limit);
}

function shouldUploadErrorDropbox() {
  const allowedUrl = (process.env.UK_AIR_ERROR_DROPBOX_ALLOWED_SUPABASE_URL || "").trim();
  if (!allowedUrl) {
    return true;
  }
  const supabaseUrl = (process.env.SUPABASE_URL || process.env.SB_URL || "").trim();
  return supabaseUrl === allowedUrl;
}

async function dropboxRefreshAccessToken() {
  const appKey = (process.env.DROPBOX_APP_KEY || "").trim();
  const appSecret = (process.env.DROPBOX_APP_SECRET || "").trim();
  const refreshToken = (process.env.DROPBOX_REFRESH_TOKEN || "").trim();

  if (!(appKey && appSecret && refreshToken)) {
    return null;
  }

  const tokenBody = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: appKey,
    client_secret: appSecret,
  });
  const tokenResp = await fetch(DROPBOX_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenBody.toString(),
  });
  if (!tokenResp.ok) {
    const text = await readResponseText(tokenResp);
    throw new Error(`Dropbox token request failed (${tokenResp.status}): ${text}`);
  }
  const tokenJson = await tokenResp.json();
  const accessToken = String(tokenJson?.access_token || "");
  if (!accessToken) {
    throw new Error("Dropbox token response missing access_token.");
  }
  return accessToken;
}

async function uploadErrorPayloadToDropbox(payload, createdAt, errorId) {
  if (!shouldUploadErrorDropbox()) {
    return { uploaded: false, reason: "allowlist_mismatch" };
  }

  const accessToken = await dropboxRefreshAccessToken();
  if (!accessToken) {
    return { uploaded: false, reason: "missing_credentials" };
  }

  const dateFolder = createdAt.slice(0, 10);
  const folder = errorDropboxFolderPath();
  const fileName = buildDropboxErrorFileName(createdAt, errorId);
  const dropboxPath = `${folder}/${dateFolder}/${fileName}`;
  const uploadResp = await fetch(DROPBOX_UPLOAD_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Dropbox-API-Arg": JSON.stringify({
        path: dropboxPath,
        mode: "add",
        autorename: true,
        mute: false,
      }),
      "Content-Type": "application/octet-stream",
    },
    body: JSON.stringify(payload, null, 2),
  });

  if (!uploadResp.ok) {
    const text = await readResponseText(uploadResp);
    throw new Error(`Dropbox upload failed (${uploadResp.status}): ${text}`);
  }

  return { uploaded: true, dropbox_path: dropboxPath };
}

function requiredEnvAny(names) {
  for (const name of names) {
    const value = (process.env[name] || "").trim();
    if (value) {
      return value;
    }
  }
  throw new Error(`Missing required environment variable: one of ${names.join(", ")}`);
}

function toIso(value, fieldName) {
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp for ${fieldName}: ${String(value)}`);
  }
  return date.toISOString();
}

function toBigInt(value, fieldName) {
  if (typeof value === "bigint") {
    return value;
  }
  if (value === null || value === undefined) {
    return 0n;
  }
  try {
    return BigInt(String(value));
  } catch {
    throw new Error(`Invalid bigint for ${fieldName}: ${String(value)}`);
  }
}

function toBigIntString(value, fieldName) {
  if (value === null || value === undefined || value === "") {
    throw new Error(`Missing bigint for ${fieldName}`);
  }
  return toBigInt(value, fieldName).toString();
}

function buildWindow(maxHoursPerRun, retentionDays) {
  const now = new Date();
  const utcMidnightMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    0,
    0,
    0,
    0,
  );
  const windowEndMs = utcMidnightMs - (retentionDays * DAY_MS);
  const windowStartMs = windowEndMs - (maxHoursPerRun * HOUR_MS);
  return {
    window_start: new Date(windowStartMs).toISOString(),
    window_end: new Date(windowEndMs).toISOString(),
  };
}

function buildUtcDayWindow(dayUtc) {
  const startDate = new Date(`${String(dayUtc).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(startDate.getTime())) {
    throw new Error(`Invalid day_utc for day window: ${String(dayUtc)}`);
  }
  return {
    day_utc: startDate.toISOString().slice(0, 10),
    window_start: startDate.toISOString(),
    window_end: new Date(startDate.getTime() + DAY_MS).toISOString(),
  };
}

function splitWindowIntoBatches(windowStartIso, windowEndIso, maxHoursPerBatch = DEFAULT_MAX_HOURS_PER_BATCH) {
  const windowStartMs = Date.parse(windowStartIso);
  const windowEndMs = Date.parse(windowEndIso);
  if (Number.isNaN(windowStartMs) || Number.isNaN(windowEndMs)) {
    throw new Error(`Invalid window for batching: ${windowStartIso} -> ${windowEndIso}`);
  }
  if (windowEndMs <= windowStartMs) {
    throw new Error(`window_end must be greater than window_start: ${windowStartIso} -> ${windowEndIso}`);
  }
  const batchMs = maxHoursPerBatch * HOUR_MS;
  const batches = [];
  let cursorMs = windowStartMs;
  while (cursorMs < windowEndMs) {
    const batchEndMs = Math.min(cursorMs + batchMs, windowEndMs);
    const batchHours = Math.max(1, Math.trunc((batchEndMs - cursorMs) / HOUR_MS));
    batches.push({
      batch_index: batches.length + 1,
      window_start: new Date(cursorMs).toISOString(),
      window_end: new Date(batchEndMs).toISOString(),
      batch_hours: batchHours,
    });
    cursorMs = batchEndMs;
  }
  return batches;
}

function buildBucketKey(connectorId, hourStartIso) {
  return `${connectorId}|${hourStartIso}`;
}

function sampleRows(rows, limit = PREVIEW_LIMIT) {
  return rows.slice(0, limit);
}

function toSafeInt(value) {
  const parsed = Number(value ?? 0);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return Math.trunc(parsed);
}

function toSafeBigInt(value) {
  if (value === null || value === undefined || value === "") {
    return 0n;
  }
  try {
    return BigInt(String(value));
  } catch {
    return 0n;
  }
}

function sumIntField(rows, field) {
  return rows.reduce((total, row) => total + toSafeInt(row?.[field]), 0);
}

function sumBigIntField(rows, field) {
  return rows.reduce((total, row) => total + toSafeBigInt(row?.[field]), 0n);
}

function mergePreviewField(rows, field) {
  const merged = [];
  for (const row of rows) {
    const previewRows = Array.isArray(row?.[field]) ? row[field] : [];
    for (const preview of previewRows) {
      merged.push(preview);
      if (merged.length >= PREVIEW_LIMIT) {
        return merged;
      }
    }
  }
  return merged;
}

export function aggregateAtomicDeletionSummaryForTest(rows) {
  const summaries = Array.isArray(rows) ? rows : [];
  return {
    connector_day_atomic_delete_planned_count: sumIntField(
      summaries,
      "connector_day_atomic_delete_planned_count",
    ),
    connector_day_atomic_delete_committed_count: sumIntField(
      summaries,
      "connector_day_atomic_delete_committed_count",
    ),
    connector_day_atomic_delete_rolled_back_count: sumIntField(
      summaries,
      "connector_day_atomic_delete_rolled_back_count",
    ),
    connector_day_atomic_delete_blocked_bucket_count: sumIntField(
      summaries,
      "connector_day_atomic_delete_blocked_bucket_count",
    ),
    connector_day_atomic_delete_plan_preview: mergePreviewField(
      summaries,
      "connector_day_atomic_delete_plan_preview",
    ),
    connector_day_atomic_delete_result_preview: mergePreviewField(
      summaries,
      "connector_day_atomic_delete_result_preview",
    ),
  };
}

function aggregateBatchSummary(config, overallWindow, batches, batchSummaries, parentRunId) {
  const summaryBase = {
    run_id: parentRunId,
    mode: config.dryRun ? "dry-run" : "delete",
    window_start: overallWindow.window_start,
    window_end: overallWindow.window_end,
    ingestdb_retention_days: config.ingestDbRetentionDays,
    max_hours_per_run: config.maxHoursPerRun,
    ingest_bucket_count: sumIntField(batchSummaries, "ingest_bucket_count"),
    deletable_bucket_count: sumIntField(batchSummaries, "deletable_bucket_count"),
    deletable_bucket_count_before_history_gate: sumIntField(
      batchSummaries,
      "deletable_bucket_count_before_history_gate",
    ),
    total_deletable_rows: sumBigIntField(batchSummaries, "total_deletable_rows").toString(),
    timestamp_check_hour_count: sumIntField(batchSummaries, "timestamp_check_hour_count"),
    timestamp_check_blocked_hour_count: sumIntField(batchSummaries, "timestamp_check_blocked_hour_count"),
    timestamp_check_blocked_preview: mergePreviewField(batchSummaries, "timestamp_check_blocked_preview"),
    connector_history_gate_enabled: Boolean(config.phaseB?.enabled),
    connector_history_gate_allowed_bucket_count: sumIntField(
      batchSummaries,
      "connector_history_gate_allowed_bucket_count",
    ),
    connector_history_gate_blocked_bucket_count: sumIntField(
      batchSummaries,
      "connector_history_gate_blocked_bucket_count",
    ),
    duplicate_connector_day_skipped_count: sumIntField(
      batchSummaries,
      "duplicate_connector_day_skipped_count",
    ),
    duplicate_connector_day_skipped_preview: mergePreviewField(
      batchSummaries,
      "duplicate_connector_day_skipped_preview",
    ),
    batch_count: batches.length,
    batch_window_hours: DEFAULT_MAX_HOURS_PER_BATCH,
    batch_windows_preview: sampleRows(batches),
    batch_run_ids_preview: sampleRows(batchSummaries.map((summary) => summary.run_id)),
  };

  if (config.dryRun) {
    return {
      ...summaryBase,
      deletable_buckets_preview: mergePreviewField(batchSummaries, "deletable_buckets_preview"),
      connector_history_gate_blocked_buckets_preview: mergePreviewField(
        batchSummaries,
        "connector_history_gate_blocked_buckets_preview",
      ),
    };
  }

  return {
    ...summaryBase,
    ...aggregateAtomicDeletionSummaryForTest(batchSummaries),
    timestamp_check_final_hour_count: sumIntField(batchSummaries, "timestamp_check_final_hour_count"),
    timestamp_check_final_blocked_hour_count: sumIntField(
      batchSummaries,
      "timestamp_check_final_blocked_hour_count",
    ),
    timestamp_check_final_blocked_preview: mergePreviewField(
      batchSummaries,
      "timestamp_check_final_blocked_preview",
    ),
    connector_history_gate_final_blocked_bucket_count: sumIntField(
      batchSummaries,
      "connector_history_gate_final_blocked_bucket_count",
    ),
    deleted_bucket_count: sumIntField(batchSummaries, "deleted_bucket_count"),
    total_deleted_rows: sumBigIntField(batchSummaries, "total_deleted_rows").toString(),
    delete_error_count: sumIntField(batchSummaries, "delete_error_count"),
    cap_warning_count: sumIntField(batchSummaries, "cap_warning_count"),
    source_identity_blocked_bucket_count: sumIntField(
      batchSummaries,
      "source_identity_blocked_bucket_count",
    ),
    source_identity_invalidated_connector_days: sumIntField(
      batchSummaries,
      "source_identity_invalidated_connector_days",
    ),
    alert_condition_count: sumIntField(batchSummaries, "alert_condition_count"),
    deleted_buckets_preview: mergePreviewField(batchSummaries, "deleted_buckets_preview"),
    connector_history_gate_final_blocked_buckets_preview: mergePreviewField(
      batchSummaries,
      "connector_history_gate_final_blocked_buckets_preview",
    ),
    delete_errors_preview: mergePreviewField(batchSummaries, "delete_errors_preview"),
    cap_warnings_preview: mergePreviewField(batchSummaries, "cap_warnings_preview"),
    source_identity_blocked_buckets_preview: mergePreviewField(
      batchSummaries,
      "source_identity_blocked_buckets_preview",
    ),
  };
}

function normalizeFingerprintRows(rows, sourceName) {
  const normalized = [];

  for (const row of rows) {
    const connectorId = toBigIntString(row.connector_id, `${sourceName}.connector_id`);
    const hourStart = toIso(row.hour_start, `${sourceName}.hour_start`);
    const observationCount = toBigInt(row.observation_count, `${sourceName}.observation_count`);
    const fingerprint = String(row.fingerprint || "").trim();
    if (!fingerprint) {
      throw new Error(
        `${sourceName}: empty fingerprint for connector_id=${connectorId}, hour_start=${hourStart}`,
      );
    }

    normalized.push({
      key: buildBucketKey(connectorId, hourStart),
      connector_id: connectorId,
      hour_start: hourStart,
      observation_count: observationCount,
      fingerprint,
      min_observed_at: toIso(row.min_observed_at, `${sourceName}.min_observed_at`),
      max_observed_at: toIso(row.max_observed_at, `${sourceName}.max_observed_at`),
    });
  }

  normalized.sort((left, right) => {
    if (left.hour_start < right.hour_start) return -1;
    if (left.hour_start > right.hour_start) return 1;
    const leftConnector = BigInt(left.connector_id);
    const rightConnector = BigInt(right.connector_id);
    if (leftConnector < rightConnector) return -1;
    if (leftConnector > rightConnector) return 1;
    return 0;
  });

  return normalized;
}

function observationPollutantCodesForPrune(config) {
  if (config.phaseB?.history_write_version !== "v2") {
    return null;
  }
  const codes = Array.from(new Set(
    (Array.isArray(config.phaseB?.observations_pollutant_codes)
      ? config.phaseB.observations_pollutant_codes
      : [])
      .map((code) => String(code || "").trim().toLowerCase())
      .filter(Boolean),
  ));
  return codes.length > 0 ? codes : null;
}

function pruneRpc(client, rpc, params, work) {
  const request = client.schema(RPC_SCHEMA).rpc(rpc, params);
  return work?.budget ? request.abortSignal(AbortSignal.timeout(PRUNE_RPC_MS)) : request;
}

async function fetchHourlyFingerprints(client, windowStart, windowEnd, sourceName, pollutantCodes = null, work) {
  requirePruneWork(work?.budget, work?.stage, FINGERPRINT_ALLOWANCE_MS);
  let retryCount = 0;

  while (true) {
    const { data, error } = await pruneRpc(client, RPC_HOURLY_FINGERPRINT, {
      window_start: windowStart,
      window_end: windowEnd,
      p_pollutant_codes: pollutantCodes,
    }, work);

    if (!error) {
      const rows = Array.isArray(data) ? data : [];
      return normalizeFingerprintRows(rows, sourceName);
    }

    const message = error instanceof Error ? error.message : String(error.message || error);
    if (!isStatementTimeoutError(message) || retryCount >= DEFAULT_FINGERPRINT_RPC_RETRIES) {
      throw new Error(`${sourceName} fingerprint RPC failed: ${message}`);
    }

    retryCount += 1;
    const retryDelayMs = DEFAULT_FINGERPRINT_RPC_RETRY_BASE_MS * retryCount;
    logStructured("WARNING", "fingerprint_rpc_statement_timeout_retry", {
      source_name: sourceName,
      window_start: windowStart,
      window_end: windowEnd,
      retry_attempt: retryCount,
      max_retries: DEFAULT_FINGERPRINT_RPC_RETRIES,
      retry_delay_ms: retryDelayMs,
    });
    await sleep(retryDelayMs);
  }
}

function utcTimestampMs(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : null;
}

export function observationHourTimestampsValid(bucket, now = new Date()) {
  const currentMs = now instanceof Date ? now.getTime() : utcTimestampMs(now);
  const hourMs = utcTimestampMs(bucket?.hour_start);
  const minMs = utcTimestampMs(bucket?.min_observed_at);
  const maxMs = utcTimestampMs(bucket?.max_observed_at);
  if (!Number.isFinite(currentMs) || hourMs === null || minMs === null || maxMs === null
      || hourMs % HOUR_MS !== 0 || minMs < hourMs || minMs > maxMs || maxMs >= hourMs + HOUR_MS) {
    return false;
  }
  const current = new Date(currentMs);
  const nextUtcMidnightMs = Date.UTC(
    current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate(),
  ) + DAY_MS;
  return Number.isFinite(nextUtcMidnightMs) && maxMs < nextUtcMidnightMs;
}

export function checkObservationHourTimestamps(ingestBuckets, now = new Date()) {
  const buckets = Array.isArray(ingestBuckets) ? ingestBuckets : [];
  const blockedHours = buckets
    .filter((bucket) => !observationHourTimestampsValid(bucket, now))
    .map((bucket) => ({
      connector_id: bucket.connector_id,
      hour_start: bucket.hour_start,
      min_observed_at: bucket.min_observed_at ?? null,
      max_observed_at: bucket.max_observed_at ?? null,
      reason: TIMESTAMP_CHECK_FAILURE_REASON,
    }));
  // One failing hour blocks its whole connector-day.
  const blockedDays = new Set(blockedHours.map(bucketConnectorDayPlanKey));
  return {
    checkedHourCount: buckets.length,
    blockedHours,
    eligibleBuckets: buckets.filter((bucket) => !blockedDays.has(bucketConnectorDayPlanKey(bucket))),
  };
}

function logTimestampCheckFailures(runId, checkStage, blockedHours) {
  for (const blockedHour of blockedHours) {
    logStructured("ERROR", "hour_bucket_timestamp_check_failed", {
      run_id: runId,
      check_stage: checkStage,
      ...blockedHour,
    });
  }
}

function connectorDayPlanKey(dayUtc, connectorId) {
  return `${String(dayUtc).slice(0, 10)}|${Number(connectorId)}`;
}

function bucketConnectorDayPlanKey(bucket) {
  return connectorDayPlanKey(toBucketDayUtc(bucket), bucket.connector_id);
}

export function claimConnectorDaysForParentRun(buckets, processedConnectorDays = new Set()) {
  const discoveredKeys = Array.from(new Set(
    (Array.isArray(buckets) ? buckets : []).map(bucketConnectorDayPlanKey),
  )).sort();
  const claimedKeys = new Set();
  const duplicateConnectorDays = [];
  for (const key of discoveredKeys) {
    if (processedConnectorDays.has(key)) {
      const [dayUtc, connectorId] = key.split("|");
      duplicateConnectorDays.push({ day_utc: dayUtc, connector_id: Number(connectorId) });
      continue;
    }
    processedConnectorDays.add(key);
    claimedKeys.add(key);
  }
  return {
    claimedBuckets: (Array.isArray(buckets) ? buckets : []).filter((bucket) => (
      claimedKeys.has(bucketConnectorDayPlanKey(bucket))
    )),
    duplicateConnectorDays,
    processedConnectorDays,
  };
}

export async function recheckCompleteConnectorDays(
  ingestClient,
  initialIngestBuckets,
  pollutantCodes = null,
  work,
) {
  const connectorIdsByDay = new Map();
  for (const bucket of initialIngestBuckets) {
    const dayUtc = toBucketDayUtc(bucket);
    if (!connectorIdsByDay.has(dayUtc)) connectorIdsByDay.set(dayUtc, new Set());
    connectorIdsByDay.get(dayUtc).add(Number(bucket.connector_id));
  }

  const finalIngestBuckets = [];
  for (const [dayUtc, connectorIds] of Array.from(connectorIdsByDay.entries()).sort()) {
    const windowStart = `${dayUtc}T00:00:00.000Z`;
    const windowEnd = new Date(Date.parse(windowStart) + DAY_MS).toISOString();
    const ingestRows = await fetchHourlyFingerprints(
      ingestClient, windowStart, windowEnd, "ingest_final_connector_day_recheck", pollutantCodes, work,
    );
    finalIngestBuckets.push(...ingestRows.filter((row) => connectorIds.has(Number(row.connector_id))));
  }

  return { finalIngestBuckets };
}

export function buildAtomicConnectorDayDeletionPlan({
  currentBuckets,
  eligibleBuckets,
  unresolvedBuckets = [],
  gateBlockedBuckets = [],
  pollutantCodes = null,
}) {
  const currentGroups = new Map();
  for (const bucket of Array.isArray(currentBuckets) ? currentBuckets : []) {
    const key = bucketConnectorDayPlanKey(bucket);
    if (!currentGroups.has(key)) currentGroups.set(key, []);
    currentGroups.get(key).push(bucket);
  }
  const eligibleByKey = new Map(
    (Array.isArray(eligibleBuckets) ? eligibleBuckets : [])
      .map((bucket) => [buildBucketKey(bucket.connector_id, bucket.hour_start), bucket]),
  );
  const unresolvedDays = new Set(
    (Array.isArray(unresolvedBuckets) ? unresolvedBuckets : []).map(bucketConnectorDayPlanKey),
  );
  const gateBlockedDays = new Set(
    (Array.isArray(gateBlockedBuckets) ? gateBlockedBuckets : []).map(bucketConnectorDayPlanKey),
  );
  const hasPollutantSubset = Array.isArray(pollutantCodes) && pollutantCodes.length > 0;
  const plannedBuckets = [];
  const blockedBuckets = [];
  const connectorDays = [];

  for (const [key, group] of Array.from(currentGroups.entries()).sort()) {
    const eligible = group.filter((bucket) => {
      const planned = eligibleByKey.get(buildBucketKey(bucket.connector_id, bucket.hour_start));
      return planned && planned.observation_count === bucket.observation_count;
    });
    let failureReason = null;
    if (hasPollutantSubset) failureReason = "connector_day_scope_mismatch";
    else if (unresolvedDays.has(key)) failureReason = "connector_day_not_fully_eligible";
    else if (gateBlockedDays.has(key)) failureReason = "history_not_complete_for_connector_day";
    else if (eligible.length !== group.length) failureReason = "connector_day_not_fully_eligible";

    const [dayUtc, connectorId] = key.split("|");
    connectorDays.push({
      day_utc: dayUtc,
      connector_id: Number(connectorId),
      connector_day_current_bucket_count: group.length,
      connector_day_eligible_bucket_count: eligible.length,
      connector_day_atomic_delete_planned: failureReason === null,
      connector_day_atomic_delete_failure_reason: failureReason,
    });
    if (!failureReason) {
      plannedBuckets.push(...group);
      continue;
    }
    blockedBuckets.push(...group.map((bucket) => ({
      connector_id: bucket.connector_id,
      hour_start: bucket.hour_start,
      day_utc: dayUtc,
      observation_count: bucket.observation_count.toString(),
      reason: failureReason,
    })));
  }

  return { plannedBuckets, blockedBuckets, connectorDays };
}

export function buildRunConfig(url) {
  const params = url.searchParams;

  const dryRun = parseBoolean(
    params.get("dryRun") ?? process.env.INGESTDB_PRUNE_DRY_RUN,
    DEFAULT_DRY_RUN,
  );
  const maxHoursPerRun = parsePositiveInt(
    params.get("maxHours") ?? process.env.MAX_HOURS_PER_RUN,
    DEFAULT_MAX_HOURS_PER_RUN,
    1,
    24 * 31,
  );
  const ingestDbRetentionDays = parsePositiveInt(
    params.get("retentionDays") ?? process.env.INGESTDB_RETENTION_DAYS,
    DEFAULT_INGESTDB_RETENTION_DAYS,
    1,
    3650,
  );
  if (ingestDbRetentionDays < MIN_INGESTDB_RETENTION_DAYS) {
    // Reject rather than silently clamp: explicit overrides must not
    // accidentally prune or publish any part of the recovery window.
    throw new Error(
      `Prune Daily requires at least ${MIN_INGESTDB_RETENTION_DAYS} UTC calendar days of IngestDB retention; received ${ingestDbRetentionDays}.`,
    );
  }
  const deleteBatchSize = parsePositiveInt(
    params.get("deleteBatchSize") ?? process.env.DELETE_BATCH_SIZE,
    DEFAULT_DELETE_BATCH_SIZE,
    1,
    500_000,
  );
  const maxDeleteBatchesPerHour = parsePositiveInt(
    params.get("maxDeleteBatchesPerHour") ?? process.env.MAX_DELETE_BATCHES_PER_HOUR,
    DEFAULT_MAX_DELETE_BATCHES_PER_HOUR,
    1,
    100,
  );

  const phaseB = resolvePhaseBRuntimeConfig(process.env);
  phaseB.enabled = parseBoolean(
    params.get("historyEnabled") ?? process.env.UK_AQ_R2_HISTORY_PHASE_B_ENABLED,
    phaseB.enabled,
  );
  phaseB.part_max_rows = parsePositiveInt(
    params.get("historyPartMaxRows") ?? phaseB.part_max_rows,
    phaseB.part_max_rows,
    1,
    5_000_000,
  );
  phaseB.cursor_fetch_rows = parsePositiveInt(
    params.get("historyCursorFetchRows") ?? phaseB.cursor_fetch_rows,
    phaseB.cursor_fetch_rows,
    1_000,
    500_000,
  );
  phaseB.row_group_size = parsePositiveInt(
    params.get("historyRowGroupSize") ?? phaseB.row_group_size,
    phaseB.row_group_size,
    10_000,
    2_000_000,
  );
  phaseB.max_candidates_per_run = parsePositiveInt(
    params.get("historyMaxCandidates") ?? phaseB.max_candidates_per_run,
    phaseB.max_candidates_per_run,
    1,
    50_000,
  );
  const historyDbUrlOverride = (params.get("historyDbUrl") || "").trim();
  if (historyDbUrlOverride) {
    phaseB.supabase_db_url = historyDbUrlOverride;
  }
  const historyBucketOverride = (params.get("historyR2Bucket") || "").trim();
  if (historyBucketOverride) {
    phaseB.r2.bucket = historyBucketOverride;
  }
  const historyEndpointOverride = (params.get("historyR2Endpoint") || "").trim();
  if (historyEndpointOverride) {
    phaseB.r2.endpoint = historyEndpointOverride;
  }

  // Task health runs are written to ObsAQIDB. Require both values here so that
  // a missing one fails visibly instead of health records silently moving to
  // IngestDB.
  requiredEnvAny(["OBS_AQIDB_SUPABASE_URL"]);
  requiredEnvAny(["OBS_AQIDB_SECRET_KEY"]);

  return {
    supabaseUrl: requiredEnvAny(["SUPABASE_URL", "SB_URL"]),
    ingestSecretKey: requiredEnvAny(["SB_SECRET_KEY"]),
    dryRun,
    maxHoursPerRun,
    ingestDbRetentionDays,
    deleteBatchSize,
    maxDeleteBatchesPerHour,
    phaseB,
  };
}

function jsonResponse(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function toBucketOutput(bucket) {
  return {
    connector_id: bucket.connector_id,
    hour_start: bucket.hour_start,
    observation_count: bucket.observation_count.toString(),
  };
}

function toBucketDayUtc(bucket) {
  return String(bucket.hour_start || "").slice(0, 10);
}

export function filterBucketsByConnectorHistoryGate(buckets, connectorGateMap) {
  const allowedBuckets = [];
  const blockedBuckets = [];
  for (const bucket of Array.isArray(buckets) ? buckets : []) {
    const dayUtc = toBucketDayUtc(bucket);
    let gateComplete = false;
    try {
      gateComplete = connectorGateMap.get(
        connectorDayGateKey(dayUtc, bucket.connector_id),
      ) === true;
    } catch (_error) {
      gateComplete = false;
    }
    if (gateComplete) {
      allowedBuckets.push(bucket);
      continue;
    }
    blockedBuckets.push({
      connector_id: bucket.connector_id,
      hour_start: bucket.hour_start,
      day_utc: dayUtc,
      observation_count: bucket.observation_count.toString(),
      reason: "history_not_complete_for_connector_day",
    });
  }
  return { allowedBuckets, blockedBuckets };
}

async function applyConnectorHistoryGateFilter(
  config,
  runId,
  buckets,
  gateStage,
  fetchGates = fetchBackupDoneConnectorDays,
) {
  if (!config.phaseB?.enabled || !Array.isArray(buckets) || buckets.length === 0) {
    return {
      allowedBuckets: Array.isArray(buckets) ? buckets : [],
      blockedBuckets: [],
      connectorGateMap: new Map(),
    };
  }

  requirePruneWork(config.workerBudget, gateStage, GATE_LOOKUP_ALLOWANCE_MS);
  const connectorGateMap = await fetchGates({
    supabaseDbUrl: config.phaseB.supabase_db_url,
    bounded: Boolean(config.workerBudget),
    connectorDays: buckets.map((bucket) => ({
      day_utc: toBucketDayUtc(bucket),
      connector_id: bucket.connector_id,
    })),
  });

  const { allowedBuckets, blockedBuckets } = filterBucketsByConnectorHistoryGate(
    buckets,
    connectorGateMap,
  );

  if (blockedBuckets.length > 0) {
    logStructured("WARNING", "connector_history_gate_blocked_buckets", {
      run_id: runId,
      gate_stage: gateStage,
      connector_history_gate_allowed_bucket_count: allowedBuckets.length,
      connector_history_gate_blocked_bucket_count: blockedBuckets.length,
      connector_history_gate_blocked_buckets_preview: sampleRows(blockedBuckets),
    });
  } else {
    logStructured("INFO", "connector_history_gate_allows_all_buckets", {
      run_id: runId,
      gate_stage: gateStage,
      connector_history_gate_allowed_bucket_count: allowedBuckets.length,
    });
  }

  return {
    allowedBuckets,
    blockedBuckets,
    connectorGateMap,
  };
}

async function deleteBucketsWithConnectorSourceIdentity(
  config,
  runId,
  buckets,
  pollutantCodes,
  deleteStage,
  deleteBuckets = deletePruneBucketsWithSourceIdentity,
) {
  const bucketResults = [];
  const errors = [];
  const capWarnings = [];
  const blockedBuckets = [];
  let totalDeletedRows = 0n;
  let sourceIdentityInvalidatedConnectorDays = 0;
  const transactionResults = await deleteBuckets({
    databaseUrl: config.phaseB?.supabase_db_url,
    buckets,
    deleteBatchSize: config.deleteBatchSize,
    maxDeleteBatchesPerHour: config.maxDeleteBatchesPerHour,
    pollutantCodes,
    workerBudget: config.workerBudget,
    budgetStage: deleteStage,
    assertOriginalLock: () => config.originalOperation.assertHeld("publication"),
  });
  for (const transactionResult of transactionResults) {
    logStructured(
      transactionResult.ok ? "INFO" : "WARNING",
      "connector_day_source_identity_delete_result",
      {
        run_id: runId,
        delete_stage: deleteStage,
        day_utc: transactionResult.day_utc,
        connector_id: transactionResult.connector_id,
        ...transactionResult.diagnostics,
      },
    );
    if (!transactionResult.ok) {
      sourceIdentityInvalidatedConnectorDays += Number(
        transactionResult.diagnostics.source_identity_invalidated_connector_days || 0,
      );
      blockedBuckets.push(...transactionResult.blocked_buckets);
      errors.push({
        day_utc: transactionResult.day_utc,
        connector_id: transactionResult.connector_id,
        reason: transactionResult.diagnostics.source_identity_failure_reason,
        retained_bucket_count: transactionResult.blocked_buckets.length,
      });
      continue;
    }
    for (const result of transactionResult.bucket_results) {
      totalDeletedRows += result.deleted_rows;
      const bucketResult = {
        connector_id: result.connector_id,
        hour_start: result.hour_start,
        deleted_rows: result.deleted_rows.toString(),
        batches_run: result.batches_run,
        drained: result.drained,
      };
      bucketResults.push(bucketResult);
      if (result.max_batches_reached_with_remaining_rows) {
        capWarnings.push({
          connector_id: result.connector_id,
          hour_start: result.hour_start,
          deleted_rows: result.deleted_rows.toString(),
          batches_run: result.batches_run,
          max_delete_batches_per_hour: config.maxDeleteBatchesPerHour,
          reason: "max_batches_reached_before_drain",
          alert_condition: true,
        });
      }
    }
  }
  return {
    bucketResults,
    errors,
    capWarnings,
    blockedBuckets,
    totalDeletedRows,
    sourceIdentityInvalidatedConnectorDays,
    transactionResults,
  };
}

// The optional adapters are test seams only; no production caller passes them.
export async function runPruneSingleWindow(config, window, runContext = {}, adapters = {}) {
  const work = { budget: config.workerBudget, stage: runContext.budget_stage ?? "normal_prune" };
  const runId = randomUUID();
  const ingestClient = adapters.ingestClient || createClient(config.supabaseUrl, config.ingestSecretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: RPC_SCHEMA },
  });
  const currentTime = adapters.currentTime ?? (() => new Date());

  const windowStart = toIso(window.window_start, "window_start");
  const windowEnd = toIso(window.window_end, "window_end");
  const batchWindowHours = Math.max(1, Math.trunc((Date.parse(windowEnd) - Date.parse(windowStart)) / HOUR_MS));
  const dryRunMode = config.dryRun;
  const modeLabel = dryRunMode ? "dry-run" : "delete";
  const historyGateEnabled = Boolean(config.phaseB?.enabled);
  const deleteEligiblePollutantCodes = observationPollutantCodesForPrune(config);
  logStructured("INFO", "ingestdb_prune_run_start", {
    run_id: runId,
    parent_run_id: runContext.parent_run_id ?? null,
    batch_index: runContext.batch_index ?? 1,
    batch_count: runContext.batch_count ?? 1,
    batch_window_hours: batchWindowHours,
    mode: modeLabel,
    window_start: windowStart,
    window_end: windowEnd,
    ingestdb_retention_days: config.ingestDbRetentionDays,
    max_hours_per_run: batchWindowHours,
    delete_batch_size: config.deleteBatchSize,
    max_delete_batches_per_hour: config.maxDeleteBatchesPerHour,
    connector_history_gate_enabled: historyGateEnabled,
    delete_filter_mode: deleteEligiblePollutantCodes ? "pollutant_allow_list" : "all_observations",
    delete_eligible_pollutant_codes: deleteEligiblePollutantCodes,
    phase: "prune",
  });

  let ingestBuckets = await fetchHourlyFingerprints(
    ingestClient, windowStart, windowEnd, "ingest", deleteEligiblePollutantCodes, work,
  );

  let duplicateConnectorDaysSkipped = [];
  if (!dryRunMode) {
    const claimed = claimConnectorDaysForParentRun(
      ingestBuckets,
      runContext.processed_connector_days instanceof Set
        ? runContext.processed_connector_days
        : new Set(),
    );
    duplicateConnectorDaysSkipped = claimed.duplicateConnectorDays;
    if (claimed.claimedBuckets.length > 0) {
      const completeInitialState = await recheckCompleteConnectorDays(
        ingestClient,
        claimed.claimedBuckets,
        deleteEligiblePollutantCodes,
        work,
      );
      ingestBuckets = completeInitialState.finalIngestBuckets;
    } else {
      ingestBuckets = [];
    }
  }

  const initialCheck = checkObservationHourTimestamps(ingestBuckets, currentTime());
  const initialGate = await applyConnectorHistoryGateFilter(
    config,
    runId,
    initialCheck.eligibleBuckets,
    "initial_connector_day_plan",
    adapters.fetchConnectorDayGates,
  );
  const gatedDeletableBuckets = initialGate.allowedBuckets;
  const historyGateBlockedBuckets = initialGate.blockedBuckets;
  logTimestampCheckFailures(runId, "initial", initialCheck.blockedHours);

  const totalDeletableRows = gatedDeletableBuckets.reduce((total, row) => total + row.observation_count, 0n);
  const batchSummaryMeta = runContext.batch_count && runContext.batch_count > 1
    ? {
      parent_run_id: runContext.parent_run_id ?? null,
      batch_index: runContext.batch_index ?? 1,
      batch_count: runContext.batch_count,
      batch_window_hours: batchWindowHours,
    }
    : {};
  const summaryBase = {
    run_id: runId,
    ...batchSummaryMeta,
    mode: modeLabel,
    window_start: windowStart,
    window_end: windowEnd,
    ingestdb_retention_days: config.ingestDbRetentionDays,
    ingest_bucket_count: ingestBuckets.length,
    deletable_bucket_count: gatedDeletableBuckets.length,
    deletable_bucket_count_before_history_gate: initialCheck.eligibleBuckets.length,
    total_deletable_rows: totalDeletableRows.toString(),
    timestamp_check_hour_count: initialCheck.checkedHourCount,
    timestamp_check_blocked_hour_count: initialCheck.blockedHours.length,
    timestamp_check_blocked_preview: sampleRows(initialCheck.blockedHours),
    connector_history_gate_enabled: historyGateEnabled,
    delete_filter_mode: deleteEligiblePollutantCodes ? "pollutant_allow_list" : "all_observations",
    delete_eligible_pollutant_codes: deleteEligiblePollutantCodes,
    connector_history_gate_allowed_bucket_count: gatedDeletableBuckets.length,
    connector_history_gate_blocked_bucket_count: historyGateBlockedBuckets.length,
    connector_history_gate_blocked_buckets_preview: sampleRows(historyGateBlockedBuckets),
    duplicate_connector_day_skipped_count: duplicateConnectorDaysSkipped.length,
    duplicate_connector_day_skipped_preview: sampleRows(duplicateConnectorDaysSkipped),
    phase: "prune",
  };

  if (dryRunMode) {
    for (const bucket of gatedDeletableBuckets) {
      logStructured("INFO", "hour_bucket_deletable_plan", {
        run_id: runId,
        connector_id: bucket.connector_id,
        hour_start: bucket.hour_start,
        observation_count: bucket.observation_count.toString(),
      });
    }
    logStructured("INFO", "ingestdb_prune_dry_run_summary", {
      ...summaryBase,
      deletable_buckets_preview: sampleRows(gatedDeletableBuckets.map(toBucketOutput)),
    });
    return {
      ...summaryBase,
      deletable_buckets_preview: sampleRows(gatedDeletableBuckets.map(toBucketOutput)),
    };
  }

  const { finalIngestBuckets } = await recheckCompleteConnectorDays(
    ingestClient,
    ingestBuckets,
    deleteEligiblePollutantCodes,
    work,
  );
  const finalGate = await applyConnectorHistoryGateFilter(
    config,
    runId,
    finalIngestBuckets,
    "final_connector_day_plan",
    adapters.fetchConnectorDayGates,
  );
  // Last check, after the asynchronous gate lookup: UTC midnight may have
  // passed. Nothing is awaited between here and the deletion call.
  const finalCheck = checkObservationHourTimestamps(finalIngestBuckets, currentTime());
  logTimestampCheckFailures(runId, "final", finalCheck.blockedHours);
  const allowedKeys = new Set(finalGate.allowedBuckets.map(
    (bucket) => buildBucketKey(bucket.connector_id, bucket.hour_start),
  ));
  const atomicDeletionPlan = buildAtomicConnectorDayDeletionPlan({
    currentBuckets: finalIngestBuckets,
    eligibleBuckets: finalCheck.eligibleBuckets.filter(
      (bucket) => allowedKeys.has(buildBucketKey(bucket.connector_id, bucket.hour_start)),
    ),
    unresolvedBuckets: finalCheck.blockedHours,
    gateBlockedBuckets: finalGate.blockedBuckets,
    pollutantCodes: deleteEligiblePollutantCodes,
  });

  const finalDeletion = await deleteBucketsWithConnectorSourceIdentity(
    config,
    runId,
    atomicDeletionPlan.plannedBuckets,
    deleteEligiblePollutantCodes,
    "final_connector_day_atomic_delete",
    adapters.deleteBuckets,
  );
  const deletedBucketResults = finalDeletion.bucketResults;
  const deleteErrors = finalDeletion.errors;
  const capWarnings = finalDeletion.capWarnings;
  const totalDeletedRows = finalDeletion.totalDeletedRows;

  const runSummary = {
    ...summaryBase,
    ...(work.budget ? { deletion_attempted: finalDeletion.transactionResults.length > 0,
      ...(work.budget.report().deferred ? { status: "deferred_budget", budget_deferred: work.budget.report().deferred } : {}) } : {}),
    timestamp_check_final_hour_count: finalCheck.checkedHourCount,
    timestamp_check_final_blocked_hour_count: finalCheck.blockedHours.length,
    timestamp_check_final_blocked_preview: sampleRows(finalCheck.blockedHours),
    connector_history_gate_final_blocked_bucket_count: finalGate.blockedBuckets.length,
    deleted_bucket_count: deletedBucketResults.length,
    total_deleted_rows: totalDeletedRows.toString(),
    delete_error_count: deleteErrors.length,
    cap_warning_count: capWarnings.length,
    source_identity_blocked_bucket_count:
      finalDeletion.blockedBuckets.length,
    source_identity_invalidated_connector_days:
      finalDeletion.sourceIdentityInvalidatedConnectorDays,
    final_connector_day_ingest_bucket_count: finalIngestBuckets.length,
    connector_day_atomic_delete_planned_count: atomicDeletionPlan.connectorDays.filter(
      (row) => row.connector_day_atomic_delete_planned,
    ).length,
    connector_day_atomic_delete_committed_count: finalDeletion.transactionResults.filter(
      (row) => row.diagnostics.connector_day_atomic_delete_committed,
    ).length,
    connector_day_atomic_delete_rolled_back_count: finalDeletion.transactionResults.filter(
      (row) => row.diagnostics.connector_day_atomic_delete_rolled_back,
    ).length,
    connector_day_atomic_delete_blocked_bucket_count: atomicDeletionPlan.blockedBuckets.length,
    alert_condition_count:
      finalCheck.blockedHours.length +
      deleteErrors.length +
      atomicDeletionPlan.blockedBuckets.length +
      finalDeletion.blockedBuckets.length,
    deleted_buckets_preview: sampleRows(deletedBucketResults),
    connector_history_gate_final_blocked_buckets_preview: sampleRows(finalGate.blockedBuckets),
    delete_errors_preview: sampleRows(deleteErrors),
    cap_warnings_preview: sampleRows(capWarnings),
    source_identity_blocked_buckets_preview: sampleRows([
      ...atomicDeletionPlan.blockedBuckets,
      ...finalDeletion.blockedBuckets,
    ]),
    connector_day_atomic_delete_plan_preview: sampleRows(atomicDeletionPlan.connectorDays),
    connector_day_atomic_delete_result_preview: sampleRows(finalDeletion.transactionResults.map((row) => ({
      day_utc: row.day_utc,
      connector_id: row.connector_id,
      ...row.diagnostics,
    }))),
  };
  logStructured("INFO", "ingestdb_prune_delete_summary", runSummary);
  return runSummary;
}

export async function runLateArrivalCleanup(config, overallWindow, runContext = {}, adapters = {}) {
  const runId = randomUUID();
  const ingestClient = adapters.ingestClient || createClient(config.supabaseUrl, config.ingestSecretKey, {
    auth: { persistSession: false, autoRefreshToken: false }, db: { schema: RPC_SCHEMA },
  });
  const processedConnectorDays = runContext.processed_connector_days instanceof Set
    ? runContext.processed_connector_days : new Set();
  let progress;
  let result;
  try {
    requirePruneWork(config.workerBudget, "late_arrival_open_progress", PROGRESS_OPEN_ALLOWANCE_MS);
    progress = await (adapters.openProgress || openLateArrivalProgress)({
      databaseUrl: config.phaseB?.supabase_db_url, dryRun: config.dryRun,
    });
    result = await discoverAndProcessLateArrivals({
      cutoff: toIso(overallWindow.window_start, "late_arrival.window_start"),
      dryRun: config.dryRun, progress, runId,
      reader: adapters.reader || createLateArrivalReader(ingestClient),
      workerBudget: config.workerBudget,
      processDay: async (dayUtc, index) => (adapters.pruneSingleWindow || runPruneSingleWindow)(
        config, buildUtcDayWindow(dayUtc), {
          parent_run_id: runId, batch_index: index,
          budget_stage: "late_arrival_reconciliation",
          processed_connector_days: processedConnectorDays,
        },
      ),
    });
  } catch (error) {
    const report = error instanceof PruneWorkBudgetDeferred
      ? { status: "deferred_budget", stop_reason: "worker_cutoff" }
      : { status: "failed", attention_required: true, error_count: 1,
        error: String(error.message || error).slice(0, 1000), stop_reason: "progress_failure" };
    result = { report: { enabled: true, run_id: runId, ...report }, batchSummaries: [] };
  } finally {
    if (progress) {
      try { await progress.close(); } catch (error) {
        result.report.status = "failed";
        result.report.attention_required = true;
        result.report.error_count = (result.report.error_count || 0) + 1;
        result.report.close_error = String(error.message || error).slice(0, 1000);
      }
    }
  }
  const { report: discoverySummary, batchSummaries } = result;
  const summary = {
    enabled: true,
    skipped: false,
    run_id: runId,
    ...discoverySummary,
    delete_error_count: sumIntField(batchSummaries, "delete_error_count"),
    connector_history_gate_blocked_bucket_count:
      sumIntField(batchSummaries, "connector_history_gate_blocked_bucket_count") +
      sumIntField(batchSummaries, "connector_history_gate_final_blocked_bucket_count"),
    connector_history_gate_final_blocked_bucket_count: sumIntField(
      batchSummaries,
      "connector_history_gate_final_blocked_bucket_count",
    ),
    timestamp_check_hour_count: sumIntField(batchSummaries, "timestamp_check_hour_count"),
    timestamp_check_blocked_hour_count: sumIntField(batchSummaries, "timestamp_check_blocked_hour_count"),
    timestamp_check_blocked_preview: mergePreviewField(batchSummaries, "timestamp_check_blocked_preview"),
    ...(config.dryRun ? {} : {
      timestamp_check_final_hour_count: sumIntField(batchSummaries, "timestamp_check_final_hour_count"),
      timestamp_check_final_blocked_hour_count: sumIntField(
        batchSummaries,
        "timestamp_check_final_blocked_hour_count",
      ),
      timestamp_check_final_blocked_preview: mergePreviewField(
        batchSummaries,
        "timestamp_check_final_blocked_preview",
      ),
    }),
    total_deleted_rows: sumBigIntField(batchSummaries, "total_deleted_rows").toString(),
    alert_condition_count: sumIntField(batchSummaries, "alert_condition_count")
      + Number(discoverySummary.error_count || 0) + (discoverySummary.status === "deferred" ? 1 : 0),
    duplicate_connector_day_skipped_count: sumIntField(
      batchSummaries,
      "duplicate_connector_day_skipped_count",
    ),
    duplicate_connector_day_skipped_preview: mergePreviewField(
      batchSummaries,
      "duplicate_connector_day_skipped_preview",
    ),
    ...aggregateAtomicDeletionSummaryForTest(batchSummaries),
    batch_summaries_preview: sampleRows(batchSummaries),
  };
  logStructured("INFO", "ingestdb_late_arrival_cleanup_summary", summary);
  return summary;
}

async function runPrune(config, adapters = {}) {
  const runPhaseBBackupAdapter = adapters.runPhaseBBackup || runPhaseBBackup;
  const runPruneSingleWindowAdapter = adapters.runPruneSingleWindow || runPruneSingleWindow;
  const runLateArrivalCleanupAdapter = adapters.runLateArrivalCleanup || runLateArrivalCleanup;
  const workerBudget = adapters.workerBudget;
  if (workerBudget) config = { ...config, workerBudget, originalOperation: adapters.originalOperation };

  const phaseBRunId = resolvePrunePhaseBRunId();
  const phaseBHistorySummary = await runPhaseBBackupAdapter({
    dryRun: config.dryRun,
    phaseB: config.phaseB,
    ingestRetentionDays: config.ingestDbRetentionDays,
    logStructured,
    runId: phaseBRunId,
    ...(workerBudget ? { workerBudget } : {}),
    ...(adapters.originalOperation ? { originalOperation: adapters.originalOperation } : {}),
  });
  // Budget exhaustion never erases failures recorded earlier in Phase B.
  const phaseBFailed = Number(phaseBHistorySummary?.failed_candidates || 0) > 0
    || (phaseBHistorySummary?.failures?.length || 0) > 0
    || (phaseBHistorySummary?.aggregate_day_failures?.length || 0) > 0
    || Number(phaseBHistorySummary?.error_count || 0) > 0
    || phaseBHistorySummary?.ok === false
    || phaseBHistorySummary?.outcome === "failed"
    || phaseBHistorySummary?.status === "failed";
  if (phaseBFailed) {
    const error = new Error(
      `Prune Daily Phase B failed: ${Number(phaseBHistorySummary.failed_candidates || 0)} failed candidates; `
      + `${phaseBHistorySummary.aggregate_day_failures?.length || 0} aggregate day failures; `
      + `status=${phaseBHistorySummary.status || "unknown"}. Downstream deletion skipped.`,
    );
    error.code = "UK_AQ_PRUNE_PHASE_B_FAILED";
    error.prune_summary = {
      mode: config.dryRun ? "dry-run" : "delete",
      reason: "phase_b_failed",
      deletion_attempted: false,
      normal_prune: { skipped: true, reason: "phase_b_failed", deletion_attempted: false },
      late_arrival: { skipped: true, reason: "phase_b_failed", deletion_attempted: false },
      phase_b_history: phaseBHistorySummary,
    };
    logStructured("ERROR", "ingestdb_prune_stopped_after_phase_b_failure", error.prune_summary);
    throw error;
  }
  if (phaseBHistorySummary?.status === "stopped_budget") {
    const overallWindow = buildWindow(
      config.maxHoursPerRun,
      config.ingestDbRetentionDays,
    );
    const skipped = (extra = {}) => ({
      enabled: false,
      skipped: true,
      reason: "phase_b_stopped_budget",
      ...extra,
    });
    const summary = {
      mode: config.dryRun ? "dry-run" : "delete",
      status: "stopped_budget",
      window_start: overallWindow.window_start,
      window_end: overallWindow.window_end,
      skipped: true,
      reason: "phase_b_stopped_budget",
      deletion_attempted: false,
      normal_prune: skipped({ deletion_attempted: false }),
      phase_b_history: phaseBHistorySummary,
      late_arrival: skipped(),
    };
    if (Number(phaseBHistorySummary.blocked_scope_count || 0) > 0) {
      summary.status = "partial_attention_required";
      summary.attention_required = true;
      summary.blocked_scope_count = phaseBHistorySummary.blocked_scope_count;
      summary.blocked_scopes_preview = phaseBHistorySummary.blocked_scopes_preview;
      const error = new Error(`Prune Daily stopped for budget with ${summary.blocked_scope_count} historical connector/day scopes requiring attention`);
      error.code = "UK_AQ_PRUNE_PARTIAL_ATTENTION_REQUIRED";
      error.prune_summary = summary;
      throw error;
    }
    logStructured("WARNING", "ingestdb_prune_stopped_after_phase_b_budget", {
      phase_b_history_run_id: phaseBHistorySummary.run_id || phaseBRunId,
      phase_b_history_status: phaseBHistorySummary.status,
      stopped_for_budget: phaseBHistorySummary.stopped_for_budget === true,
      downstream_skip_reason: "phase_b_stopped_budget",
    });
    return summary;
  }
  const overallWindow = buildWindow(
    config.maxHoursPerRun,
    config.ingestDbRetentionDays,
  );
  const batches = splitWindowIntoBatches(
    overallWindow.window_start,
    overallWindow.window_end,
    DEFAULT_MAX_HOURS_PER_BATCH,
  );
  const processedConnectorDays = new Set();
  const manifestDeferred = phaseBHistorySummary?.run_manifest?.status === "deferred_budget";
  const budgetDeferredSummary = () => ({
    status: "deferred_budget", skipped: true, reason: "worker_cutoff",
    budget_deferred: workerBudget?.report().deferred,
  });
  async function runNormalBatch(batch, context) {
    if (workerBudget && !workerBudget.admit("normal_prune", FINGERPRINT_ALLOWANCE_MS)) {
      return budgetDeferredSummary();
    }
    try {
      return await runPruneSingleWindowAdapter(config, batch, context);
    } catch (error) {
      if (!(error instanceof PruneWorkBudgetDeferred)) throw error;
      return budgetDeferredSummary();
    }
  }

  let pruneWindowSummary;
  if (batches.length <= 1) {
    pruneWindowSummary = await runNormalBatch(batches[0] ?? overallWindow, {
      processed_connector_days: processedConnectorDays,
    });
  } else {
    const parentRunId = randomUUID();
    logStructured("INFO", "ingestdb_prune_batch_plan", {
      run_id: parentRunId,
      mode: config.dryRun ? "dry-run" : "delete",
      phase_b_history_enabled: Boolean(config.phaseB?.enabled),
      phase_b_history_run_id: phaseBHistorySummary?.run_id || null,
      window_start: overallWindow.window_start,
      window_end: overallWindow.window_end,
      ingestdb_retention_days: config.ingestDbRetentionDays,
      max_hours_per_run: config.maxHoursPerRun,
      batch_window_hours: DEFAULT_MAX_HOURS_PER_BATCH,
      batch_count: batches.length,
      batches_preview: sampleRows(batches),
    });

    const batchSummaries = [];
    for (const batch of batches) {
      const summary = await runNormalBatch(batch, {
        parent_run_id: parentRunId,
        batch_index: batch.batch_index,
        batch_count: batches.length,
        processed_connector_days: processedConnectorDays,
      });
      batchSummaries.push(summary);
      if (summary.status === "deferred_budget") break;
    }

    pruneWindowSummary = aggregateBatchSummary(
      config,
      overallWindow,
      batches,
      batchSummaries,
      parentRunId,
    );
    if (batchSummaries.some((row) => row.status === "deferred_budget")) {
      pruneWindowSummary.status = "deferred_budget";
      pruneWindowSummary.budget_deferred = workerBudget?.report().deferred;
    }
  }

  let lateArrivalSummary = {
    enabled: false,
    skipped: true,
    reason: "not_started",
  };
  try {
    lateArrivalSummary = pruneWindowSummary.status === "deferred_budget"
      || (workerBudget && !workerBudget.admit("late_arrival_open_progress", PROGRESS_OPEN_ALLOWANCE_MS))
      ? budgetDeferredSummary()
      : await runLateArrivalCleanupAdapter(config, overallWindow, { processed_connector_days: processedConnectorDays });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    lateArrivalSummary = {
      enabled: true,
      skipped: false,
      status: "failed",
      attention_required: true,
      error_count: 1,
      error: message,
    };
    logStructured("WARNING", "ingestdb_late_arrival_cleanup_failed", {
      error: message,
    });
  }

  const combinedSummary = {
    ...pruneWindowSummary,
    duplicate_connector_day_skipped_count:
      toSafeInt(pruneWindowSummary.duplicate_connector_day_skipped_count)
      + toSafeInt(lateArrivalSummary.duplicate_connector_day_skipped_count),
    duplicate_connector_day_skipped_preview: sampleRows([
      ...(Array.isArray(pruneWindowSummary.duplicate_connector_day_skipped_preview)
        ? pruneWindowSummary.duplicate_connector_day_skipped_preview
        : []),
      ...(Array.isArray(lateArrivalSummary.duplicate_connector_day_skipped_preview)
        ? lateArrivalSummary.duplicate_connector_day_skipped_preview
        : []),
    ]),
    ...aggregateAtomicDeletionSummaryForTest([
      pruneWindowSummary,
      lateArrivalSummary,
    ]),
    phase_b_history: phaseBHistorySummary,
    late_arrival: lateArrivalSummary,
    ...(workerBudget ? { deletion_attempted: workerBudget.report().deletion_attempted } : {}),
  };
  if (manifestDeferred || pruneWindowSummary.status === "deferred_budget" || lateArrivalSummary.status === "deferred_budget") {
    combinedSummary.status = "deferred_budget";
    combinedSummary.budget_deferred = workerBudget?.report().deferred
      ?? phaseBHistorySummary?.run_manifest;
    combinedSummary.normal_prune = {
      status: pruneWindowSummary.status ?? "completed",
      deletion_attempted: Boolean(pruneWindowSummary.deletion_attempted
        || pruneWindowSummary.connector_day_atomic_delete_committed_count
        || pruneWindowSummary.connector_day_atomic_delete_rolled_back_count),
    };
    const operationError = workerBudget?.failure();
    if (operationError || toSafeInt(pruneWindowSummary.delete_error_count) > 0) {
      const error = operationError ?? new Error("Prune Daily recorded source-deletion errors before budget deferral");
      combinedSummary.status = "failed";
      error.prune_summary = combinedSummary;
      throw error;
    }
  }
  if (Number(phaseBHistorySummary?.blocked_scope_count || 0) > 0) {
    combinedSummary.status = "partial_attention_required";
    combinedSummary.attention_required = true;
    combinedSummary.blocked_scope_count = phaseBHistorySummary.blocked_scope_count;
    combinedSummary.blocked_scopes_preview = phaseBHistorySummary.blocked_scopes_preview;
    combinedSummary.alert_condition_count = toSafeInt(combinedSummary.alert_condition_count)
      + phaseBHistorySummary.blocked_scope_count;
  }
  if (lateArrivalSummary.attention_required || lateArrivalSummary.error) {
    combinedSummary.status = "partial_attention_required";
    combinedSummary.attention_required = true;
    combinedSummary.alert_condition_count = toSafeInt(combinedSummary.alert_condition_count)
      + Math.max(1, toSafeInt(lateArrivalSummary.alert_condition_count));
  }
  if (batches.length > 1) {
    logStructured(
      "INFO",
      config.dryRun ? "ingestdb_prune_dry_run_batched_summary" : "ingestdb_prune_delete_batched_summary",
      combinedSummary,
    );
  }
  if (combinedSummary.attention_required) {
    logStructured("WARNING", "ingestdb_prune_partial_attention_required", {
      phase_b_history_run_id: phaseBHistorySummary.run_id || phaseBRunId,
      blocked_scope_count: combinedSummary.blocked_scope_count,
      blocked_scopes_preview: combinedSummary.blocked_scopes_preview,
      normal_deletion_attempted: Boolean(pruneWindowSummary.deletion_attempted),
      late_arrival_enabled: lateArrivalSummary.enabled === true,
    });
    const error = new Error(`Prune Daily partially completed: ${Number(combinedSummary.blocked_scope_count || 0)} historical connector/day scopes; late-arrival ${lateArrivalSummary.status || "complete"} requires attention`);
    error.code = "UK_AQ_PRUNE_PARTIAL_ATTENTION_REQUIRED";
    error.prune_summary = combinedSummary;
    throw error;
  }
  return combinedSummary;
}

export async function runPruneForTest(config, adapters = {}) {
  return runPrune(config, adapters);
}

export async function executePruneDaily(config, adapters = {}) {
  const withDailyTaskRunAdapter = adapters.withDailyTaskRun || withDailyTaskRun;
  return withDailyTaskRunAdapter(
    {
      task_key: "ops.prune_daily",
      source_repo: "uk-aq-ops",
      source_worker: "uk_aq_prune_daily",
      ...githubActionsTaskRunMetadata(),
      startSummary: {
        dry_run: config.dryRun,
        max_hours_per_run: config.maxHoursPerRun,
        ingestdb_retention_days: config.ingestDbRetentionDays,
        phase_b_enabled: Boolean(config.phaseB?.enabled),
      },
      buildFinishedSummary: compactPruneHealthSummary,
      buildFailedSummary: (error) => error?.prune_summary || {},
    },
    () => runPrune(config, adapters),
  );
}

export async function reportPruneDailyError(error, context = {}) {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack || null : null;
  const errorId = randomUUID();
  const createdAt = nowIso();
  const errorPayload = {
    id: errorId,
    created_at: createdAt,
    source: context.execution_mode === "github_actions"
      ? "github_actions_ingestdb_prune"
      : "cloud_run_ingestdb_prune",
    severity: "error",
    message,
    stack,
    context,
    ...(error?.prune_summary ? { summary: error.prune_summary } : {}),
  };

  const dropboxResult = await (async () => {
    try {
      return await uploadErrorPayloadToDropbox(errorPayload, createdAt, errorId);
    } catch (uploadError) {
      const uploadMessage = uploadError instanceof Error
        ? uploadError.message
        : String(uploadError);
      logStructured("ERROR", "ingestdb_prune_error_dropbox_upload_failed", {
        error_id: errorId,
        message: uploadMessage,
      });
      return { uploaded: false, reason: "upload_failed", upload_error: uploadMessage };
    }
  })();

  logStructured("ERROR", "ingestdb_prune_run_error", {
    error_id: errorId,
    message,
    request_method: context.request_method || "",
    request_path: context.request_path || "",
    dropbox_uploaded: Boolean(dropboxResult.uploaded),
    dropbox_path: dropboxResult.dropbox_path || null,
    dropbox_reason: dropboxResult.reason || null,
  });

  return {
    ...(error?.prune_summary ? { summary: error.prune_summary } : {}),
    error_id: errorId,
    dropbox_uploaded: Boolean(dropboxResult.uploaded),
    dropbox_path: dropboxResult.dropbox_path || null,
    dropbox_reason: dropboxResult.reason || null,
  };
}

const server = createServer(async (req, res) => {
  let requestPath = "/";
  let requestQuery = "";
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    requestPath = url.pathname;
    requestQuery = url.search || "";

    if (url.pathname === "/healthz") {
      jsonResponse(res, 200, { ok: true, now: nowIso() });
      return;
    }
    if (url.pathname !== "/run") {
      jsonResponse(res, 404, { error: "not_found" });
      return;
    }
    if (req.method !== "POST") {
      jsonResponse(res, 405, { error: "method_not_allowed", message: "Use POST /run" });
      return;
    }

    const upstreamAuth = validateUpstreamAuth(req);
    if (!upstreamAuth.ok) {
      jsonResponse(res, upstreamAuth.status, { error: upstreamAuth.error });
      return;
    }

    const config = buildRunConfig(url);
    const summary = await executePruneDaily(config);
    jsonResponse(res, 200, summary);
  } catch (error) {
    const errorReport = await reportPruneDailyError(error, {
      request_method: req.method || "",
      request_path: requestPath,
      request_query: requestQuery,
      host: req.headers.host || "",
      user_agent: req.headers["user-agent"] || "",
    });
    jsonResponse(res, 500, {
      error: "ingestdb_prune_run_error",
      message: "Internal error. See logs with error_id.",
      error_id: errorReport.error_id,
      dropbox_uploaded: errorReport.dropbox_uploaded,
      dropbox_path: errorReport.dropbox_path,
    });
  }
});

const port = parsePositiveInt(process.env.PORT, 8080, 1, 65535);
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  server.listen(port, () => {
    logStructured("INFO", "ingestdb_prune_service_started", {
      port,
      default_dry_run: DEFAULT_DRY_RUN,
      default_ingestdb_retention_days: DEFAULT_INGESTDB_RETENTION_DAYS,
      default_max_hours_per_run: DEFAULT_MAX_HOURS_PER_RUN,
    });
  });
}

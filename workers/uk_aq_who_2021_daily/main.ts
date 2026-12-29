import { resolveWho2021Prefix } from "../shared/uk_aq_who_2021_storage.mjs";
import {
  addDays,
  buildDayChunks,
  buildR2PublishPlan,
  buildRunConfig,
  buildSummaryRefreshPayload,
  DailyRefreshRpcRow,
  listDaysInclusive,
  mergeDailyRefreshRows,
  parsePollutantCodes,
  parsePositiveInt,
  parseRunMode,
  parseTriggerMode,
  PreparedUpsertRpcRow,
  resolveDatabaseSettings,
  shouldRunReadinessGate,
  stableJson,
  summarizeReadinessRows,
  SummaryRefreshRpcRow,
} from "./who_2021_daily_core.ts";
import {
  assertUpsertMatchesSent,
  assessIngestCoverage,
  buildIngestPreparedRows,
  checkIdentityAlignment,
  IdentityCheckFailedError,
  IdentityMismatch,
  IdentityMismatchError,
  INGEST_PUBLIC_SCHEMA,
  ingestBoundaryRows,
  IngestCoverageScope,
  ingestReadinessRows,
  IngestScope,
  IngestSourceDay,
  pruneEvidenceReasons,
  readIngestSourceDay,
} from "./ingest_source.ts";
import {
  rowsToWho2021ParquetBytes,
  translateWho2021ParquetBatch,
  Who2021ParquetBatch,
} from "./who_2021_parquet.ts";
import {
  putR2ObjectIfChanged,
  R2Config,
  R2ObjectResult,
  sha256Hex,
} from "./r2_objects.ts";
import {
  createR2ManifestCache,
  createR2ObjectReader,
  createR2ReadMetrics,
  isAbsentR2ObservationDayManifest,
  prepareWhoDailyRowsFromR2,
  probeValidatedObservationDayManifest,
  R2ObjectReader,
  R2ObservationReadError,
  R2ObservationRow,
  R2PreparedDay,
  R2ReadMetrics,
} from "./r2_observations.ts";
import {
  DEFAULT_REPORT_PATH,
  OperationalOutcome,
  writeBoundedReport,
} from "./report.ts";
import { SupabaseRpcClient } from "./supabase_rpc.ts";

type RuntimeSettings = {
  outputPrefix: string;
  ingestClient: SupabaseRpcClient;
  obsClient: SupabaseRpcClient;
  preparedUpsertRpc: string;
  summaryRefreshRpc: string;
  parquetRowsRpc: string;
  runLogRpc: string;
  r2: R2Config | null;
  reportPath: string;
  config: ReturnType<typeof buildRunConfig>;
};

type PublishSummary = {
  checked: string[];
  updated: string[];
  unchanged: string[];
  results: R2ObjectResult[];
  bytesUpdated: number;
};

function optionalEnv(name: string): string | null {
  const value = (Deno.env.get(name) || "").trim();
  return value || null;
}

function parseBoolean(
  raw: string | null | undefined,
  fallback: boolean,
): boolean {
  const value = String(raw || "").trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(value)) return true;
  if (["0", "false", "no", "n", "off"].includes(value)) return false;
  return fallback;
}

function parseRatio(
  raw: string | null | undefined,
  fallback: number,
): number {
  const value = Number(raw || "");
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function readSettings(now: Date): RuntimeSettings {
  // Both databases must be configured before any database or R2 work.
  const databases = resolveDatabaseSettings((name) => Deno.env.get(name));
  const runMode = parseRunMode(Deno.env.get("UK_AQ_WHO_2021_RUN_MODE"));
  const r2PublishEnabled = parseBoolean(
    Deno.env.get("UK_AQ_WHO_2021_R2_PUBLISH_ENABLED"),
    false,
  );
  const parquetR2WriteEnabled = parseBoolean(
    Deno.env.get("UK_AQ_WHO_2021_PARQUET_R2_WRITE_ENABLED"),
    false,
  );
  const config = buildRunConfig({
    runMode,
    triggerMode: parseTriggerMode(
      Deno.env.get("UK_AQ_WHO_2021_TRIGGER_MODE"),
    ),
    now,
    explicitStartDayUtc: optionalEnv("UK_AQ_WHO_2021_START_DAY_UTC"),
    explicitEndDayUtc: optionalEnv("UK_AQ_WHO_2021_END_DAY_UTC"),
    lookbackDays: parsePositiveInt(
      Deno.env.get("UK_AQ_WHO_2021_DAILY_LOOKBACK_DAYS"),
      2,
    ),
    maturityDelayHours: 0,
    connectorId: parsePositiveInt(
      Deno.env.get("UK_AQ_WHO_2021_CONNECTOR_ID"),
      1,
    ),
    sourceNetworkCode: optionalEnv("UK_AQ_WHO_2021_SOURCE_NETWORK_CODE") ||
      "gov_uk_aurn",
    pollutantCodes: parsePollutantCodes(
      Deno.env.get("UK_AQ_WHO_2021_POLLUTANT_CODES"),
    ),
    minValidHoursPerDay: parsePositiveInt(
      Deno.env.get("UK_AQ_WHO_2021_MIN_VALID_HOURS_PER_DAY"),
      18,
    ),
    minValidDays: parsePositiveInt(
      Deno.env.get("UK_AQ_WHO_2021_MIN_VALID_DAYS"),
      274,
    ),
    minFinalHourCoverageRatio: parseRatio(
      Deno.env.get("UK_AQ_WHO_2021_MIN_FINAL_HOUR_COVERAGE_RATIO"),
      0.9,
    ),
    readinessGateEnabled: parseBoolean(
      Deno.env.get("UK_AQ_WHO_2021_READINESS_GATE_ENABLED"),
      true,
    ),
    summaryRefreshEnabled: parseBoolean(
      Deno.env.get("UK_AQ_WHO_2021_SUMMARY_REFRESH_ENABLED"),
      runMode === "daily",
    ),
    r2PublishEnabled,
    parquetR2WriteEnabled,
    chunkDays: parsePositiveInt(
      Deno.env.get("UK_AQ_WHO_2021_CHUNK_DAYS"),
      31,
    ),
    backfillMaxDays: parsePositiveInt(
      Deno.env.get("UK_AQ_WHO_2021_R2_BACKFILL_MAX_DAYS"),
      31,
    ),
  });
  const endpoint = optionalEnv("R2_ENDPOINT") ||
    optionalEnv("CFLARE_R2_ENDPOINT");
  const bucket = optionalEnv("R2_BUCKET") || optionalEnv("CFLARE_R2_BUCKET");
  const accessKeyId = optionalEnv("R2_ACCESS_KEY_ID") ||
    optionalEnv("CFLARE_R2_ACCESS_KEY_ID");
  const secretAccessKey = optionalEnv("R2_SECRET_ACCESS_KEY") ||
    optionalEnv("CFLARE_R2_SECRET_ACCESS_KEY");
  let r2: R2Config | null = null;
  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    r2 = {
      endpoint,
      bucket,
      region: optionalEnv("R2_REGION") ||
        optionalEnv("CFLARE_R2_REGION") || "auto",
      accessKeyId,
      secretAccessKey,
    };
  } else if (
    runMode === "backfill" || r2PublishEnabled || parquetR2WriteEnabled
  ) {
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "R2 access is required but endpoint, bucket, access key, or secret key is missing",
      );
    }
  }
  const rpcRetries = parsePositiveInt(
    Deno.env.get("UK_AQ_WHO_2021_RPC_RETRIES"),
    3,
  );
  return {
    outputPrefix: resolveWho2021Prefix({ UK_AQ_WHO_2021_R2_PREFIX: Deno.env.get("UK_AQ_WHO_2021_R2_PREFIX") }),
    ingestClient: new SupabaseRpcClient(
      databases.ingest.url,
      databases.ingest.key,
      INGEST_PUBLIC_SCHEMA,
      rpcRetries,
    ),
    obsClient: new SupabaseRpcClient(
      databases.obs.url,
      databases.obs.key,
      optionalEnv("UK_AQ_PUBLIC_SCHEMA") || "uk_aq_public",
      rpcRetries,
    ),
    preparedUpsertRpc: optionalEnv("UK_AQ_WHO_2021_PREPARED_UPSERT_RPC") ||
      "uk_aq_rpc_who_2021_daily_status_upsert_prepared",
    summaryRefreshRpc: optionalEnv("UK_AQ_WHO_2021_SUMMARY_REFRESH_RPC") ||
      "uk_aq_rpc_who_2021_summary_refresh",
    parquetRowsRpc: "uk_aq_rpc_who_2021_r2_parquet_rows",
    runLogRpc: optionalEnv("UK_AQ_WHO_2021_RUN_LOG_RPC") ||
      "uk_aq_rpc_who_2021_processing_run_log",
    r2,
    reportPath: optionalEnv("UK_AQ_WHO_2021_REPORT_PATH") ||
      DEFAULT_REPORT_PATH,
    config,
  };
}

function parseRows<T>(data: unknown): T[] {
  return Array.isArray(data) ? data as T[] : [];
}

function errorRecord(error: unknown): Record<string, unknown> {
  return {
    message: (error instanceof Error ? error.message : String(error)).slice(
      0,
      1000,
    ),
    source_file: "workers/uk_aq_who_2021_daily/main.ts",
  };
}

function logicalRows(rows: unknown): unknown {
  if (Array.isArray(rows)) return rows.map(logicalRows);
  if (rows && typeof rows === "object") {
    const output: Record<string, unknown> = {};
    for (
      const [key, value] of Object.entries(rows as Record<string, unknown>)
    ) {
      if (key === "created_at" || key === "updated_at") continue;
      output[key] = logicalRows(value);
    }
    return output;
  }
  return rows;
}

function logicalSummary(summary: Record<string, unknown>): unknown {
  const copy = { ...summary };
  delete copy.generated_at_utc;
  return copy;
}

async function publishOutputs(args: {
  settings: RuntimeSettings;
  publicationDay: string;
  usableDailyPublicationDays: string[];
  summaryRefresh: SummaryRefreshRpcRow;
  homepageSummary: Record<string, unknown>;
}): Promise<PublishSummary> {
  const { settings } = args;
  if (!settings.r2) {
    return {
      checked: [],
      updated: [],
      unchanged: [],
      results: [],
      bytesUpdated: 0,
    };
  }
  const results: R2ObjectResult[] = [];

  if (settings.config.parquetR2WriteEnabled) {
    const response = await settings.obsClient.post<unknown>(
      settings.parquetRowsRpc,
      {
        p_as_of_day_utc: args.publicationDay,
        p_start_day_utc: settings.config.startDayUtc,
        p_end_day_utc: args.publicationDay,
        p_connector_id: settings.config.connectorId,
        p_source_network_code: settings.config.sourceNetworkCode,
        p_pollutant_codes: settings.config.pollutantCodes,
      },
    );
    if (response.error) {
      throw new Error(`parquet row RPC failed: ${response.error.message}`);
    }
    const usableDailyPublicationDays = new Set(
      args.usableDailyPublicationDays,
    );
    for (const sqlBatch of parseRows<Who2021ParquetBatch>(response.data)) {
      const batch = translateWho2021ParquetBatch(sqlBatch, settings.outputPrefix);
      if (batch.dataset === "daily_status") {
        const dayUtc = batch.object_key.match(
          /\/daily_status\/day_utc=(\d{4}-\d{2}-\d{2})\//,
        )?.[1];
        if (!dayUtc) {
          throw new Error(
            `daily parquet batch has an invalid object key: ${
              batch.object_key.slice(0, 300)
            }`,
          );
        }
        if (!usableDailyPublicationDays.has(dayUtc)) continue;
      }
      const bytes = rowsToWho2021ParquetBytes(batch, settings.outputPrefix);
      const logicalHash = await sha256Hex(stableJson({
        dataset: batch.dataset,
        object_key: batch.object_key,
        row_count: batch.row_count,
        rows: logicalRows(batch.rows_json),
      }));
      results.push(
        await putR2ObjectIfChanged({
          config: settings.r2,
          objectKey: batch.object_key,
          body: bytes,
          contentType: "application/vnd.apache.parquet",
          logicalHash,
        }),
      );
    }
  }

  if (settings.config.r2PublishEnabled) {
    const plan = buildR2PublishPlan({
      outputPrefix: settings.outputPrefix,
      asOfDayUtc: args.publicationDay,
      connectorId: settings.config.connectorId,
      pollutantCodes: settings.config.pollutantCodes,
      calendarYear: args.summaryRefresh.calendar_year,
    });
    const body = stableJson(args.homepageSummary);
    const logicalHash = await sha256Hex(
      stableJson(logicalSummary(args.homepageSummary)),
    );
    results.push(
      await putR2ObjectIfChanged({
        config: settings.r2,
        objectKey: plan.datedSummaryKey,
        body,
        contentType: "application/json; charset=utf-8",
        logicalHash,
      }),
    );
    results.push(
      await putR2ObjectIfChanged({
        config: settings.r2,
        objectKey: plan.latestSummaryKey,
        body,
        contentType: "application/json; charset=utf-8",
        logicalHash,
      }),
    );
  }

  return {
    checked: results.map((result) => result.key),
    updated: results.filter((result) => result.status === "updated")
      .map((result) => result.key),
    unchanged: results.filter((result) => result.status === "unchanged")
      .map((result) => result.key),
    results,
    bytesUpdated: results.filter((result) => result.status === "updated")
      .reduce((total, result) => total + result.bytes, 0),
  };
}

async function logProcessingRun(args: {
  settings: RuntimeSettings;
  runStatus: "ok" | "error" | "dry_run";
  latestCompleteDay: string;
  dailyRows: number;
  rollingRows: number;
  calendarRows: number;
  summary: Record<string, unknown>;
  error: Record<string, unknown> | null;
  startedAt: string;
  finishedAt: string;
}): Promise<string> {
  const { config } = args.settings;
  const response = await args.settings.obsClient.post<unknown>(
    args.settings.runLogRpc,
    {
      p_run_mode: config.runMode,
      p_trigger_mode: config.triggerMode,
      p_source_network_code: config.sourceNetworkCode,
      p_pollutant_codes: config.pollutantCodes,
      p_window_start_day_utc: config.startDayUtc,
      p_window_end_day_utc: config.endDayUtc,
      p_latest_complete_day_utc: args.latestCompleteDay,
      p_run_status: args.runStatus,
      p_daily_rows_upserted: args.dailyRows,
      p_rolling_rows_upserted: args.rollingRows,
      p_calendar_rows_upserted: args.calendarRows,
      p_summary_json: args.summary,
      p_error_json: args.error,
      p_started_at: args.startedAt,
      p_finished_at: args.finishedAt,
    },
  );
  if (response.error) {
    throw new Error(`processing run log RPC failed: ${response.error.message}`);
  }
  const first = parseRows<Record<string, unknown>>(response.data)[0];
  if (typeof first?.run_id !== "string" || !first.run_id) {
    throw new Error("processing run log RPC returned no run_id");
  }
  return first.run_id;
}

type ObservationSource = "ingestdb" | "r2_v2";
type DailySourceMode = ObservationSource | "unavailable";

type IdentityEvidence = {
  identity_check: "aligned" | "mismatch" | "not_checked";
  identity_mismatch: IdentityMismatch | null;
};

type IngestCoverageReport = {
  covered: boolean;
  reasons: string[];
  read_at_utc: string;
};

type DailySourceResult = {
  day_utc: string;
  source: DailySourceMode;
  boundary_source: ObservationSource | null;
  source_composition:
    | "full_ingestdb"
    | "full_r2"
    | "r2_with_ingestdb_boundary"
    | "unavailable";
  attempted_source: ObservationSource | null;
  attempted_boundary_source: ObservationSource | null;
  identity_check: IdentityEvidence["identity_check"];
  identity_mismatch: IdentityMismatch | null;
  ingest_coverage: IngestCoverageReport | null;
  calculation_status: "usable" | "unusable" | "failed";
  valid_timeseries_days: number;
  not_enough_data_timeseries_days: number;
  rows_upserted: number;
  prepared_daily_row_count: number;
  reasons: string[];
  error: string | null;
};

export function selectNewestUsablePublicationDay(
  results: Array<
    Pick<
      DailySourceResult,
      "day_utc" | "source" | "valid_timeseries_days"
    >
  >,
): string | null {
  return [...results]
    .filter((result) =>
      result.source !== "unavailable" &&
      Number(result.valid_timeseries_days) > 0
    )
    .sort((left, right) => right.day_utc.localeCompare(left.day_utc))[0]
    ?.day_utc || null;
}

type R2RunEvidence = {
  manifestKeys: Set<string>;
  manifestHashesValidated: number;
  parquetHashesValidated: number;
  objectCount: number;
  bytesRead: number;
  parquetRowCount: number;
  preparedDailyRowCount: number;
};

class R2PreparedRpcError extends Error {
  constructor(
    message: string,
    readonly prepared: R2PreparedDay,
    readonly mismatch: IdentityMismatch | null,
  ) {
    super(message);
    this.name = "R2PreparedRpcError";
  }
}

class IngestBackfillSourceError extends Error {
  constructor(
    message: string,
    readonly metrics: R2ReadMetrics,
    readonly reasons: string[],
  ) {
    super(message);
    this.name = "IngestBackfillSourceError";
  }
}

function emptyR2RunEvidence(): R2RunEvidence {
  return {
    manifestKeys: new Set(),
    manifestHashesValidated: 0,
    parquetHashesValidated: 0,
    objectCount: 0,
    bytesRead: 0,
    parquetRowCount: 0,
    preparedDailyRowCount: 0,
  };
}

function accumulateR2Evidence(
  evidence: R2RunEvidence,
  metrics: R2ReadMetrics,
  preparedRowCount: number,
): void {
  for (const key of metrics.manifestKeys) evidence.manifestKeys.add(key);
  evidence.manifestHashesValidated += metrics.manifestHashesValidated;
  evidence.parquetHashesValidated += metrics.parquetHashesValidated;
  evidence.objectCount += metrics.objectCount;
  evidence.bytesRead += metrics.bytesRead;
  evidence.parquetRowCount += metrics.parquetRowCount;
  evidence.preparedDailyRowCount += preparedRowCount;
}

function preparedRowAsDailyRefresh(
  row: PreparedUpsertRpcRow,
): DailyRefreshRpcRow {
  return {
    start_day_utc: row.day_utc,
    end_day_utc: row.day_utc,
    connector_id: row.connector_id,
    source_network_code: row.source_network_code,
    pollutant_codes: row.pollutant_codes,
    candidate_timeseries_count: Number(row.candidate_timeseries_count) || 0,
    candidate_timeseries_days: Number(row.candidate_timeseries_days) || 0,
    source_hour_rows: Number(row.source_hour_rows) || 0,
    valid_timeseries_days: Number(row.valid_timeseries_days) || 0,
    not_enough_data_timeseries_days:
      Number(row.not_enough_data_timeseries_days) || 0,
    rows_upserted: Number(row.rows_upserted) || 0,
    dry_run: Boolean(row.dry_run),
  };
}

function messageOf(error: unknown, limit = 300): string {
  return String(error instanceof Error ? error.message : error).slice(0, limit);
}

function ingestScope(
  config: RuntimeSettings["config"],
  dayUtc: string,
): IngestScope {
  return {
    dayUtc,
    connectorId: config.connectorId,
    sourceNetworkCode: config.sourceNetworkCode,
    pollutantCodes: config.pollutantCodes,
    minFinalHourCoverageRatio: config.minFinalHourCoverageRatio,
  };
}

function coverageReport(
  source: IngestSourceDay,
  scope: IngestCoverageScope,
): IngestCoverageReport {
  return {
    ...assessIngestCoverage(source, scope),
    read_at_utc: source.readAtUtc,
  };
}

async function checkDayIdentity(
  settings: RuntimeSettings,
  source: IngestSourceDay,
  warnings: string[],
): Promise<IdentityEvidence> {
  try {
    await checkIdentityAlignment({
      client: settings.obsClient,
      rpcName: settings.preparedUpsertRpc,
      source,
      minValidHoursPerDay: settings.config.minValidHoursPerDay,
    });
    return { identity_check: "aligned", identity_mismatch: null };
  } catch (error) {
    warnings.push(messageOf(error, 400));
    return error instanceof IdentityMismatchError
      ? { identity_check: "mismatch", identity_mismatch: error.mismatch }
      : { identity_check: "not_checked", identity_mismatch: null };
  }
}

// The mirror can change between the day's identity check and a write, so a
// failed write compares the sets again to keep a difference's own reason.
async function mismatchAfterFailedWrite(
  settings: RuntimeSettings,
  source: IngestSourceDay,
): Promise<IdentityMismatch | null> {
  // The caller reports the write error, so the recheck's warning is not kept.
  return (await checkDayIdentity(settings, source, [])).identity_mismatch;
}

// Informational only: a failed lookup never affects readiness or recalculation.
async function priorSuccessfulRun(
  settings: RuntimeSettings,
  dayUtc: string,
  warnings: string[],
): Promise<boolean | null> {
  const response = await settings.obsClient.selectRows<unknown>(
    "who_2021_processing_runs",
    {
      select: "run_id",
      latest_complete_day_utc: `eq.${dayUtc}`,
      source_network_code: `eq.${settings.config.sourceNetworkCode}`,
      run_status: "eq.ok",
      "summary_json->>phase_3_completed": "eq.true",
      limit: "1",
    },
    "uk_aq_ops",
  );
  if (response.error || !Array.isArray(response.data)) {
    warnings.push(
      `Earlier-run indication was unavailable for ${dayUtc}: ${
        (response.error?.message || "no row array").slice(0, 300)
      }`,
    );
    return null;
  }
  return response.data.length > 0;
}

function dailySourceRecord(args: {
  dayUtc: string;
  source: DailySourceMode;
  boundarySource?: ObservationSource;
  attemptedSource: ObservationSource | null;
  attemptedBoundarySource: ObservationSource | null;
  identity: IdentityEvidence;
  coverage: IngestCoverageReport | null;
  calculationStatus: DailySourceResult["calculation_status"];
  row?: DailyRefreshRpcRow;
  preparedRowCount?: number;
  reasons: string[];
  error?: string;
}): DailySourceResult {
  const boundarySource = args.source === "unavailable"
    ? null
    : args.boundarySource || args.source;
  return {
    day_utc: args.dayUtc,
    source: args.source,
    boundary_source: boundarySource,
    source_composition: args.source === "unavailable"
      ? "unavailable"
      : args.source === "ingestdb"
      ? "full_ingestdb"
      : boundarySource === "ingestdb"
      ? "r2_with_ingestdb_boundary"
      : "full_r2",
    attempted_source: args.attemptedSource,
    attempted_boundary_source: args.attemptedBoundarySource,
    identity_check: args.identity.identity_check,
    identity_mismatch: args.identity.identity_mismatch,
    ingest_coverage: args.coverage,
    calculation_status: args.calculationStatus,
    valid_timeseries_days: args.row?.valid_timeseries_days || 0,
    not_enough_data_timeseries_days:
      args.row?.not_enough_data_timeseries_days || 0,
    rows_upserted: args.row?.rows_upserted || 0,
    prepared_daily_row_count: args.preparedRowCount || 0,
    reasons: args.reasons,
    error: args.error || null,
  };
}

async function refreshR2Day(
  settings: RuntimeSettings,
  dayUtc: string,
  ingest: IngestSourceDay | null,
): Promise<{ prepared: R2PreparedDay; rpc: DailyRefreshRpcRow }> {
  if (!settings.r2) {
    throw new Error("R2 fallback is unavailable because R2 is not configured");
  }
  const prepared = await prepareWhoDailyRowsFromR2({
    readObject: createR2ObjectReader(settings.r2),
    dayUtc,
    connectorId: settings.config.connectorId,
    pollutantCodes: settings.config.pollutantCodes,
    minValidHoursPerDay: settings.config.minValidHoursPerDay,
  });
  return {
    prepared,
    rpc: await upsertPreparedDay(settings, dayUtc, prepared, ingest),
  };
}

async function callPreparedUpsert(
  settings: RuntimeSettings,
  dayUtc: string,
  preparedRows: R2PreparedDay["preparedRows"],
): Promise<PreparedUpsertRpcRow> {
  const response = await settings.obsClient.post<unknown>(
    settings.preparedUpsertRpc,
    {
      p_day_utc: dayUtc,
      p_connector_id: settings.config.connectorId,
      p_source_network_code: settings.config.sourceNetworkCode,
      p_pollutant_codes: settings.config.pollutantCodes,
      p_min_valid_hours_per_day: settings.config.minValidHoursPerDay,
      p_prepared_rows: preparedRows,
      p_dry_run: settings.config.dryRun,
    },
  );
  if (response.error) {
    throw new Error(`prepared upsert RPC failed: ${response.error.message}`);
  }
  const row = parseRows<PreparedUpsertRpcRow>(response.data)[0];
  if (!row) {
    throw new Error(`prepared upsert RPC returned no row for ${dayUtc}`);
  }
  return row;
}

async function upsertPreparedDay(
  settings: RuntimeSettings,
  dayUtc: string,
  prepared: R2PreparedDay,
  ingest: IngestSourceDay | null,
): Promise<DailyRefreshRpcRow> {
  try {
    return preparedRowAsDailyRefresh(
      await callPreparedUpsert(settings, dayUtc, prepared.preparedRows),
    );
  } catch (error) {
    throw new R2PreparedRpcError(
      error instanceof Error ? error.message : String(error),
      prepared,
      ingest ? await mismatchAfterFailedWrite(settings, ingest) : null,
    );
  }
}

async function upsertIngestDay(
  settings: RuntimeSettings,
  source: IngestSourceDay,
): Promise<DailyRefreshRpcRow> {
  const preparedRows = buildIngestPreparedRows(
    source,
    settings.config.minValidHoursPerDay,
  );
  let row: PreparedUpsertRpcRow;
  try {
    row = await callPreparedUpsert(settings, source.dayUtc, preparedRows);
  } catch (error) {
    const mismatch = await mismatchAfterFailedWrite(settings, source);
    if (mismatch) throw new IdentityMismatchError(source.dayUtc, mismatch);
    throw error;
  }
  if (!settings.config.dryRun) {
    assertUpsertMatchesSent(source, preparedRows, row);
  }
  return preparedRowAsDailyRefresh(row);
}

export async function runWho2021Daily(): Promise<void> {
  const startedAt = new Date().toISOString();
  const warnings: string[] = [];
  let settings: RuntimeSettings | null = null;
  let runId: string | null = null;
  let capturedError: unknown = null;
  const readinessByDay: Record<string, unknown> = {};
  const dailySources: DailySourceResult[] = [];
  const completedDays: string[] = [];
  const dailyRows: DailyRefreshRpcRow[] = [];
  const r2Evidence = emptyR2RunEvidence();
  let failedDay: string | null = null;
  let r2ValidationFailed = false;
  let publicationDay: string | null = null;
  let publicationDecisionReason: string | null = null;
  let latestCompleteDay: string | null = null;
  let correctionDay: string | null = null;
  let dailySummary = mergeDailyRefreshRows([]);
  let summaryRefresh: SummaryRefreshRpcRow | null = null;
  let summaryRefreshCompleted = false;
  let publishSummary: PublishSummary = {
    checked: [],
    updated: [],
    unchanged: [],
    results: [],
    bytesUpdated: 0,
  };
  let outcome: OperationalOutcome = "failed";

  try {
    settings = readSettings(new Date());
    const { config } = settings;
    latestCompleteDay = config.latestCompleteDayUtc;
    correctionDay = config.runMode === "daily"
      ? addDays(latestCompleteDay, -1)
      : config.startDayUtc;

    if (config.runMode === "backfill") {
      for (
        const dayUtc of listDaysInclusive(
          config.startDayUtc,
          config.endDayUtc,
        )
      ) {
        const metrics = createR2ReadMetrics();
        const manifestCache = createR2ManifestCache();
        let attemptedTargetSource: ObservationSource | null = null;
        let attemptedBoundarySource: ObservationSource | null = null;
        let identity: IdentityEvidence = {
          identity_check: "not_checked",
          identity_mismatch: null,
        };
        let coverage: IngestCoverageReport | null = null;
        try {
          if (!settings.r2) {
            throw new Error(
              "R2 source selection is unavailable because R2 is not configured",
            );
          }
          const readObject: R2ObjectReader = createR2ObjectReader(settings.r2);
          attemptedTargetSource = "r2_v2";
          let targetInR2 = false;
          let targetManifestAbsent = false;
          try {
            targetInR2 = await probeValidatedObservationDayManifest({
              readObject,
              dayUtc,
              connectorId: settings.config.connectorId,
              metrics,
              manifestCache,
            });
          } catch (error) {
            if (!isAbsentR2ObservationDayManifest(error, dayUtc)) {
              throw new R2ObservationReadError(
                `WHO target day manifest ${dayUtc} failed validation: ${
                  messageOf(error, 320)
                }`,
                {
                  ...metrics,
                  manifestKeys: [...new Set(metrics.manifestKeys)],
                },
              );
            }
            targetManifestAbsent = true;
          }

          const boundaryDayUtc = addDays(dayUtc, 1);
          let boundarySource: ObservationSource = "ingestdb";
          if (targetInR2) {
            boundarySource = "r2_v2";
            attemptedBoundarySource = boundarySource;
            try {
              const boundaryInR2 = await probeValidatedObservationDayManifest({
                readObject,
                dayUtc: boundaryDayUtc,
                connectorId: settings.config.connectorId,
                metrics,
                manifestCache,
              });
              if (!boundaryInR2) boundarySource = "ingestdb";
            } catch (error) {
              if (!isAbsentR2ObservationDayManifest(error, boundaryDayUtc)) {
                throw new R2ObservationReadError(
                  `WHO boundary day manifest ${boundaryDayUtc} failed validation: ${
                    messageOf(error, 320)
                  }`,
                  {
                    ...metrics,
                    manifestKeys: [...new Set(metrics.manifestKeys)],
                  },
                );
              }
              boundarySource = "ingestdb";
            }
          }

          // IngestDB is read on every day for the identity check. Its rows are
          // only used where R2 lacks part of the WHO window.
          const needsIngest = !targetInR2 || boundarySource === "ingestdb";
          if (!targetInR2) attemptedTargetSource = "ingestdb";
          if (needsIngest) attemptedBoundarySource = "ingestdb";
          let ingest: IngestSourceDay | null = null;
          let ingestError: unknown = null;
          try {
            ingest = await readIngestSourceDay(
              settings.ingestClient,
              ingestScope(config, dayUtc),
            );
          } catch (error) {
            ingestError = error;
          }
          if (ingest) {
            identity = await checkDayIdentity(settings, ingest, warnings);
          }

          let boundaryRows: R2ObservationRow[] | undefined;
          if (needsIngest) {
            const failureReason = targetInR2
              ? "ingestdb_boundary_failed"
              : "ingestdb_full_day_failed";
            const failurePrefix = `IngestDB ${
              targetInR2 ? "boundary" : "full-day"
            } source failed for ${dayUtc}`;
            if (!ingest) {
              throw new IngestBackfillSourceError(
                `${failurePrefix}: ${messageOf(ingestError, 320)}`,
                metrics,
                [failureReason],
              );
            }
            coverage = coverageReport(
              ingest,
              targetInR2 ? "boundary" : "full_day",
            );
            const blockers: string[] = [];
            if (identity.identity_check === "not_checked") {
              blockers.push("core_identity_check_failed");
            }
            if (!coverage.covered) blockers.push("ingestdb_coverage_unproven");
            // A mismatch alone leaves the run going; anything else stops it.
            const stopsRun = blockers.length > 0;
            if (identity.identity_check === "mismatch") {
              blockers.push("core_identity_mismatch");
            }
            if (stopsRun) {
              throw new IngestBackfillSourceError(
                `${failurePrefix}: ${
                  [...blockers, ...coverage.reasons].join(", ")
                }`,
                metrics,
                blockers,
              );
            }

            let ingestRow: DailyRefreshRpcRow | null = null;
            if (identity.identity_check === "aligned" && !targetInR2) {
              try {
                ingestRow = await upsertIngestDay(settings, ingest);
              } catch (error) {
                if (!(error instanceof IdentityMismatchError)) {
                  throw new IngestBackfillSourceError(
                    `${failurePrefix}: ${messageOf(error, 320)}`,
                    metrics,
                    [failureReason],
                  );
                }
                identity = {
                  identity_check: "mismatch",
                  identity_mismatch: error.mismatch,
                };
                warnings.push(error.message);
              }
            }
            if (identity.identity_check === "mismatch") {
              accumulateR2Evidence(r2Evidence, metrics, 0);
              dailySources.push(dailySourceRecord({
                dayUtc,
                source: "unavailable",
                attemptedSource: attemptedTargetSource,
                attemptedBoundarySource,
                identity,
                coverage,
                calculationStatus: "failed",
                reasons: ["core_identity_mismatch"],
                error: `core_identity_mismatch for ${dayUtc}`,
              }));
              continue;
            }
            if (ingestRow) {
              dailyRows.push(ingestRow);
              completedDays.push(dayUtc);
              dailySources.push(dailySourceRecord({
                dayUtc,
                source: "ingestdb",
                attemptedSource: attemptedTargetSource,
                attemptedBoundarySource,
                identity,
                coverage,
                calculationStatus: ingestRow.valid_timeseries_days > 0
                  ? "usable"
                  : "unusable",
                row: ingestRow,
                reasons: [
                  targetManifestAbsent
                    ? "r2_target_manifest_absent"
                    : "r2_target_connector_absent",
                  ingestRow.valid_timeseries_days > 0
                    ? "ingestdb_backfill_used"
                    : "ingestdb_backfill_zero_valid_days",
                ],
              }));
              continue;
            }
            boundaryRows = ingestBoundaryRows(ingest);
          } else if (!ingest) {
            warnings.push(
              `Core identity was not checked for ${dayUtc}: ${
                messageOf(ingestError)
              }`,
            );
          }

          const prepared = await prepareWhoDailyRowsFromR2({
            readObject,
            dayUtc,
            connectorId: settings.config.connectorId,
            pollutantCodes: settings.config.pollutantCodes,
            minValidHoursPerDay: settings.config.minValidHoursPerDay,
            boundaryRows,
            metrics,
            manifestCache,
          });
          const rpc = await upsertPreparedDay(
            settings,
            dayUtc,
            prepared,
            ingest,
          );
          dailyRows.push(rpc);
          accumulateR2Evidence(
            r2Evidence,
            prepared.metrics,
            prepared.preparedRows.length,
          );
          completedDays.push(dayUtc);
          dailySources.push(dailySourceRecord({
            dayUtc,
            source: "r2_v2",
            boundarySource,
            attemptedSource: attemptedTargetSource,
            attemptedBoundarySource,
            identity,
            coverage,
            calculationStatus: rpc.valid_timeseries_days > 0
              ? "usable"
              : "unusable",
            row: rpc,
            preparedRowCount: prepared.preparedRows.length,
            reasons: [
              "r2_target_used",
              boundarySource === "r2_v2"
                ? "r2_boundary_used"
                : "ingestdb_boundary_used",
              ...(identity.identity_check === "mismatch"
                ? ["core_identity_mismatch"]
                : []),
              ...(rpc.valid_timeseries_days > 0
                ? []
                : ["backfill_zero_valid_days"]),
            ],
          }));
        } catch (error) {
          failedDay = dayUtc;
          if (error instanceof R2PreparedRpcError) {
            accumulateR2Evidence(
              r2Evidence,
              error.prepared.metrics,
              error.prepared.preparedRows.length,
            );
            if (error.mismatch) {
              identity = {
                identity_check: "mismatch",
                identity_mismatch: error.mismatch,
              };
            }
          } else if (error instanceof R2ObservationReadError) {
            accumulateR2Evidence(r2Evidence, error.metrics, 0);
            r2ValidationFailed = true;
          } else if (error instanceof IngestBackfillSourceError) {
            accumulateR2Evidence(r2Evidence, error.metrics, 0);
          } else {
            r2ValidationFailed = true;
          }
          dailySources.push(dailySourceRecord({
            dayUtc,
            source: "unavailable",
            attemptedSource: attemptedTargetSource,
            attemptedBoundarySource,
            identity,
            coverage,
            calculationStatus: "failed",
            reasons: error instanceof IngestBackfillSourceError
              ? error.reasons
              : [
                "r2_backfill_failed",
                ...(identity.identity_check === "mismatch"
                  ? ["core_identity_mismatch"]
                  : []),
              ],
            error: messageOf(error, 500),
          }));
          throw error;
        }
      }
      publicationDay = selectNewestUsablePublicationDay(dailySources);
      if (!publicationDay) {
        publicationDecisionReason = "no_usable_backfill_publication_day";
        warnings.push(
          "Backfill completed without a usable publication day; publication-dependent summaries and R2 outputs were skipped.",
        );
      } else if (publicationDay !== config.endDayUtc) {
        publicationDecisionReason =
          "backfill_end_day_unusable_selected_newest_usable_day";
      }
    } else if (config.runMode === "daily") {
      for (
        const dayUtc of listDaysInclusive(
          config.startDayUtc,
          config.endDayUtc,
        )
      ) {
        const gateEnabled = shouldRunReadinessGate(config);
        const sourceReasons: string[] = [];
        let ingest: IngestSourceDay | null = null;
        let identity: IdentityEvidence = {
          identity_check: "not_checked",
          identity_mismatch: null,
        };
        let coverage: IngestCoverageReport | null = null;
        if (!gateEnabled) {
          readinessByDay[dayUtc] = {
            checked: false,
            ready: true,
            already_completed: false,
            as_of_day_utc: dayUtc,
            final_hour_observed_at: null,
            pollutant_rows: [],
          };
        }
        try {
          ingest = await readIngestSourceDay(
            settings.ingestClient,
            ingestScope(config, dayUtc),
          );
        } catch (error) {
          if (gateEnabled) {
            readinessByDay[dayUtc] = {
              checked: true,
              ready: false,
              error: errorRecord(error),
            };
          }
          sourceReasons.push(
            gateEnabled ? "ingestdb_readiness_failed" : "ingestdb_read_failed",
          );
          warnings.push(
            `IngestDB was unavailable for ${dayUtc}; exact-day R2 fallback was attempted: ${
              messageOf(error)
            }`,
          );
        }

        if (ingest) {
          identity = await checkDayIdentity(settings, ingest, warnings);
          coverage = coverageReport(ingest, "full_day");
          if (gateEnabled) {
            const alreadyCompleted = await priorSuccessfulRun(
              settings,
              dayUtc,
              warnings,
            );
            const dayReadiness = summarizeReadinessRows(
              ingestReadinessRows(ingest, alreadyCompleted),
              dayUtc,
              config.pollutantCodes,
            );
            readinessByDay[dayUtc] = dayReadiness;
            if (!dayReadiness.ready) sourceReasons.push("ingestdb_not_ready");
            if (dayReadiness.already_completed) {
              warnings.push(
                `A prior successful run covered ${dayUtc}; recalculation continued as required.`,
              );
            }
          }
          if (pruneEvidenceReasons(ingest, "full_day").length) {
            sourceReasons.push("ingestdb_prune_evidence");
          }
          if (identity.identity_check === "mismatch") {
            sourceReasons.push("core_identity_mismatch");
          } else if (identity.identity_check === "not_checked") {
            sourceReasons.push("core_identity_check_failed");
          }
          const usableRows = buildIngestPreparedRows(
            ingest,
            config.minValidHoursPerDay,
          ).filter((row) => row.daily_mean_ugm3 !== null);
          if (!usableRows.length) {
            sourceReasons.push("ingestdb_zero_valid_days");
          }
        }

        if (ingest && !sourceReasons.length) {
          try {
            const row = await upsertIngestDay(settings, ingest);
            dailyRows.push(row);
            completedDays.push(dayUtc);
            dailySources.push(dailySourceRecord({
              dayUtc,
              source: "ingestdb",
              attemptedSource: "ingestdb",
              attemptedBoundarySource: "ingestdb",
              identity,
              coverage,
              calculationStatus: "usable",
              row,
              reasons: ["ingestdb_used"],
            }));
            continue;
          } catch (error) {
            if (error instanceof IdentityMismatchError) {
              identity = {
                identity_check: "mismatch",
                identity_mismatch: error.mismatch,
              };
              sourceReasons.push("core_identity_mismatch");
            } else {
              sourceReasons.push("ingestdb_write_failed");
            }
            warnings.push(
              `IngestDB write failed for ${dayUtc}; exact-day R2 fallback was attempted: ${
                messageOf(error)
              }`,
            );
          }
        }

        try {
          const result = await refreshR2Day(settings, dayUtc, ingest);
          accumulateR2Evidence(
            r2Evidence,
            result.prepared.metrics,
            result.prepared.preparedRows.length,
          );
          const usable = result.rpc.valid_timeseries_days > 0;
          if (usable) {
            dailyRows.push(result.rpc);
            completedDays.push(dayUtc);
          }
          dailySources.push(dailySourceRecord({
            dayUtc,
            source: usable ? "r2_v2" : "unavailable",
            attemptedSource: "r2_v2",
            attemptedBoundarySource: "r2_v2",
            identity,
            coverage,
            calculationStatus: usable ? "usable" : "unusable",
            row: result.rpc,
            preparedRowCount: result.prepared.preparedRows.length,
            reasons: [
              ...sourceReasons,
              usable ? "r2_fallback_used" : "r2_fallback_zero_valid_days",
            ],
          }));
          if (!usable) {
            warnings.push(
              `R2 fallback returned zero valid timeseries days for ${dayUtc}; the calculated day is unusable and was not selected for publication.`,
            );
          }
        } catch (error) {
          if (error instanceof R2PreparedRpcError) {
            accumulateR2Evidence(
              r2Evidence,
              error.prepared.metrics,
              error.prepared.preparedRows.length,
            );
            if (error.mismatch && identity.identity_check !== "mismatch") {
              identity = {
                identity_check: "mismatch",
                identity_mismatch: error.mismatch,
              };
              sourceReasons.push("core_identity_mismatch");
            }
          } else if (error instanceof R2ObservationReadError) {
            accumulateR2Evidence(r2Evidence, error.metrics, 0);
            r2ValidationFailed = true;
          } else {
            r2ValidationFailed = true;
          }
          const message = messageOf(error, 500);
          dailySources.push(dailySourceRecord({
            dayUtc,
            source: "unavailable",
            attemptedSource: "r2_v2",
            attemptedBoundarySource: "r2_v2",
            identity,
            coverage,
            // IngestDB was otherwise usable and simply had no valid days.
            calculationStatus: sourceReasons.join() ===
                "ingestdb_zero_valid_days"
              ? "unusable"
              : "failed",
            reasons: [...sourceReasons, "r2_fallback_failed"],
            error: message,
          }));
          warnings.push(`No usable source for ${dayUtc}: ${message}`);
        }
      }
      publicationDay = selectNewestUsablePublicationDay(dailySources);
      if (!publicationDay) {
        publicationDecisionReason = "no_usable_daily_publication_day";
      }
    } else {
      for (
        const chunk of buildDayChunks(
          config.startDayUtc,
          config.endDayUtc,
          config.chunkDays,
        )
      ) {
        for (
          const dayUtc of listDaysInclusive(
            chunk.startDayUtc,
            chunk.endDayUtc,
          )
        ) {
          let identity: IdentityEvidence = {
            identity_check: "not_checked",
            identity_mismatch: null,
          };
          let coverage: IngestCoverageReport | null = null;
          try {
            const ingest = await readIngestSourceDay(
              settings.ingestClient,
              ingestScope(config, dayUtc),
            );
            identity = await checkDayIdentity(settings, ingest, warnings);
            coverage = coverageReport(ingest, "full_day");
            if (identity.identity_check === "not_checked") {
              throw new IdentityCheckFailedError(
                `Core identity check failed for ${dayUtc}`,
              );
            }
            const blockers = [
              ...(coverage.covered ? [] : ["ingestdb_coverage_unproven"]),
              ...(identity.identity_check === "mismatch"
                ? ["core_identity_mismatch"]
                : []),
            ];
            if (blockers.length) {
              dailySources.push(dailySourceRecord({
                dayUtc,
                source: "unavailable",
                attemptedSource: "ingestdb",
                attemptedBoundarySource: "ingestdb",
                identity,
                coverage,
                calculationStatus: "failed",
                reasons: blockers,
                error: `IngestDB day unavailable for ${dayUtc}: ${
                  [...blockers, ...coverage.reasons].join(", ")
                }`,
              }));
              continue;
            }
            const row = await upsertIngestDay(settings, ingest);
            dailyRows.push(row);
            dailySources.push(dailySourceRecord({
              dayUtc,
              source: "ingestdb",
              attemptedSource: "ingestdb",
              attemptedBoundarySource: "ingestdb",
              identity,
              coverage,
              calculationStatus: row.valid_timeseries_days > 0
                ? "usable"
                : "unusable",
              row,
              reasons: ["ingestdb_used"],
            }));
          } catch (error) {
            // A mismatch found at the upsert leaves the run going, as above.
            const mismatch = error instanceof IdentityMismatchError
              ? error.mismatch
              : null;
            if (mismatch) {
              identity = {
                identity_check: "mismatch",
                identity_mismatch: mismatch,
              };
              warnings.push(messageOf(error, 400));
            } else {
              failedDay = dayUtc;
            }
            dailySources.push(dailySourceRecord({
              dayUtc,
              source: "unavailable",
              attemptedSource: "ingestdb",
              attemptedBoundarySource: "ingestdb",
              identity,
              coverage,
              calculationStatus: "failed",
              reasons: [
                mismatch
                  ? "core_identity_mismatch"
                  : error instanceof IdentityCheckFailedError
                  ? "core_identity_check_failed"
                  : "ingestdb_full_day_failed",
              ],
              error: messageOf(error, 500),
            }));
            if (!mismatch) throw error;
          }
        }
      }
      publicationDay = config.endDayUtc;
    }
    dailySummary = mergeDailyRefreshRows(dailyRows);

    if (config.summaryRefreshEnabled && publicationDay) {
      const response = await settings.obsClient.post<unknown>(
        settings.summaryRefreshRpc,
        buildSummaryRefreshPayload(config, publicationDay),
      );
      if (response.error) {
        throw new Error(
          `summary refresh RPC failed: ${response.error.message}`,
        );
      }
      summaryRefresh = parseRows<SummaryRefreshRpcRow>(response.data)[0] ||
        null;
      if (!summaryRefresh) {
        throw new Error("summary refresh RPC returned no row");
      }
      summaryRefreshCompleted = true;
    }

    if (
      !config.dryRun &&
      publicationDay &&
      (config.r2PublishEnabled || config.parquetR2WriteEnabled)
    ) {
      const homepageSummary = summaryRefresh?.homepage_summary;
      if (!summaryRefresh || !homepageSummary) {
        throw new Error(
          "R2 publication requires summary refresh and homepage_summary",
        );
      }
      publishSummary = await publishOutputs({
        settings,
        publicationDay,
        usableDailyPublicationDays: dailySources
          .filter((result) =>
            result.source !== "unavailable" &&
            result.valid_timeseries_days > 0
          )
          .map((result) => result.day_utc),
        summaryRefresh,
        homepageSummary,
      });
    }

    if (
      (config.runMode === "daily" || config.runMode === "backfill") &&
      !publicationDay
    ) {
      outcome = "deferred";
    } else if (config.dryRun) {
      outcome = "unchanged";
    } else if (config.r2PublishEnabled || config.parquetR2WriteEnabled) {
      outcome = publishSummary.updated.length > 0 ? "updated" : "unchanged";
    } else {
      const changedRows = dailySummary.rows_upserted +
        (Number(summaryRefresh?.rolling_rows_upserted) || 0) +
        (Number(summaryRefresh?.calendar_rows_upserted) || 0);
      outcome = changedRows > 0 ? "updated" : "unchanged";
    }

    // The other work is finished first; any eligible-set difference then fails.
    const mismatchDays = dailySources
      .filter((result) => result.identity_check === "mismatch")
      .map((result) => result.day_utc);
    if (mismatchDays.length) {
      capturedError = new Error(
        `core_identity_mismatch: IngestDB and Obs AQI DB eligible timeseries differ for ${
          mismatchDays.join(", ")
        }`,
      );
      outcome = "failed";
    }
  } catch (error) {
    capturedError = error;
    outcome = "failed";
  }

  dailySummary = mergeDailyRefreshRows(dailyRows);
  const sourceMode = settings?.config.runMode === "backfill"
    ? "source_aware_backfill"
    : settings?.config.runMode === "dry_run"
    ? "ingestdb_only"
    : "source_priority";
  const finishedAt = new Date().toISOString();
  const rollingRows = Number(summaryRefresh?.rolling_rows_upserted) || 0;
  const calendarRows = Number(summaryRefresh?.calendar_rows_upserted) || 0;
  const processingSummary: Record<string, unknown> = {
    phase_3_completed: Boolean(summaryRefresh),
    operational_outcome: outcome,
    publication_as_of_day_utc: publicationDay,
    publication_decision_reason: publicationDecisionReason,
    publication_eligible_days: dailySources
      .filter((result) =>
        result.source !== "unavailable" &&
        result.valid_timeseries_days > 0
      )
      .map((result) => result.day_utc),
    correction_day_utc: correctionDay,
    readiness: readinessByDay,
    source_mode: sourceMode,
    daily_sources: dailySources,
    completed_days: completedDays,
    last_completed_day: completedDays.at(-1) || null,
    failed_day: failedDay,
    summary_refresh_requested: Boolean(
      settings?.config.summaryRefreshEnabled,
    ),
    summary_refresh_completed: summaryRefreshCompleted,
    r2_manifest_keys: [...r2Evidence.manifestKeys],
    r2_manifest_hashes_validated: r2Evidence.manifestHashesValidated,
    r2_parquet_hashes_validated: r2Evidence.parquetHashesValidated,
    r2_validation_result: r2ValidationFailed
      ? "failed"
      : r2Evidence.objectCount > 0
      ? "passed"
      : "not_run",
    r2_object_count: r2Evidence.objectCount,
    r2_bytes_read: r2Evidence.bytesRead,
    r2_parquet_row_count: r2Evidence.parquetRowCount,
    prepared_daily_row_count: r2Evidence.preparedDailyRowCount,
    r2_objects_checked: publishSummary.checked,
    r2_objects_updated: publishSummary.updated,
    r2_objects_unchanged: publishSummary.unchanged,
    r2_bytes_updated: publishSummary.bytesUpdated,
    homepage_summary: summaryRefresh?.homepage_summary || null,
  };

  if (settings) {
    try {
      runId = await logProcessingRun({
        settings,
        runStatus: capturedError
          ? "error"
          : settings.config.dryRun
          ? "dry_run"
          : "ok",
        latestCompleteDay: latestCompleteDay || settings.config.endDayUtc,
        dailyRows: dailySummary.rows_upserted,
        rollingRows,
        calendarRows,
        summary: processingSummary,
        error: capturedError ? errorRecord(capturedError) : null,
        startedAt,
        finishedAt,
      });
    } catch (logError) {
      if (!capturedError) {
        capturedError = logError;
      } else {
        warnings.push(
          `Processing-run logging also failed: ${
            errorRecord(logError).message
          }`,
        );
      }
      outcome = "failed";
    }
  }

  const reportPath = settings?.reportPath ||
    optionalEnv("UK_AQ_WHO_2021_REPORT_PATH") || DEFAULT_REPORT_PATH;
  const report = {
    workflow_run_id: optionalEnv("GITHUB_RUN_ID"),
    workflow_run_attempt: optionalEnv("GITHUB_RUN_ATTEMPT"),
    run_id: runId,
    run_mode: settings?.config.runMode ||
      optionalEnv("UK_AQ_WHO_2021_RUN_MODE") || "daily",
    trigger_mode: settings?.config.triggerMode ||
      optionalEnv("UK_AQ_WHO_2021_TRIGGER_MODE") || "manual",
    started_at: startedAt,
    finished_at: finishedAt,
    latest_complete_day_utc: latestCompleteDay,
    correction_day_utc: correctionDay,
    publication_as_of_day_utc: publicationDay,
    publication_decision_reason: publicationDecisionReason,
    publication_eligible_days: dailySources
      .filter((result) =>
        result.source !== "unavailable" &&
        result.valid_timeseries_days > 0
      )
      .map((result) => result.day_utc),
    requested_start_day_utc: settings?.config.startDayUtc || null,
    requested_end_day_utc: settings?.config.endDayUtc || null,
    completed_days: completedDays,
    last_completed_day: completedDays.at(-1) || null,
    failed_day: failedDay,
    source_mode: sourceMode,
    daily_sources: dailySources,
    readiness: readinessByDay,
    manifest_keys_used: [...r2Evidence.manifestKeys],
    manifest_hash_validation: {
      manifests_validated: r2Evidence.manifestHashesValidated,
      parquet_objects_validated: r2Evidence.parquetHashesValidated,
      result: r2ValidationFailed
        ? "failed"
        : r2Evidence.objectCount > 0
        ? "passed"
        : "not_run",
    },
    r2_object_count: r2Evidence.objectCount,
    r2_bytes_read: r2Evidence.bytesRead,
    parquet_row_count: r2Evidence.parquetRowCount,
    prepared_daily_row_count: r2Evidence.preparedDailyRowCount,
    summary_refresh_requested: Boolean(
      settings?.config.summaryRefreshEnabled,
    ),
    summary_refresh_completed: summaryRefreshCompleted,
    row_counts: {
      daily_rows_upserted: dailySummary.rows_upserted,
      rolling_rows_upserted: rollingRows,
      calendar_rows_upserted: calendarRows,
      valid_timeseries_days: dailySummary.valid_timeseries_days,
      not_enough_data_timeseries_days:
        dailySummary.not_enough_data_timeseries_days,
    },
    r2_objects_checked: publishSummary.checked,
    r2_objects_updated: publishSummary.updated,
    r2_objects_unchanged: publishSummary.unchanged,
    dropbox: {
      destination_path: null,
      upload_result: "pending",
    },
    warnings,
    operational_outcome: outcome,
    error: capturedError ? errorRecord(capturedError) : null,
  };
  try {
    await writeBoundedReport(reportPath, report);
  } catch (reportError) {
    if (!capturedError) capturedError = reportError;
    console.error(JSON.stringify({
      level: "error",
      event: "who_2021_report_write_failed",
      ...errorRecord(reportError),
    }));
  }
  console.log(JSON.stringify({
    ok: !capturedError,
    report_path: reportPath,
    ...report,
  }));
  if (capturedError) throw capturedError;
}

if (import.meta.main) {
  try {
    await runWho2021Daily();
  } catch (error) {
    console.error(JSON.stringify({
      level: "error",
      event: "who_2021_daily_run_failed",
      ...errorRecord(error),
    }));
    Deno.exit(1);
  }
}

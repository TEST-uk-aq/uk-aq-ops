// IngestDB recent observation source for WHO 2021: one bounded read per UTC day,
// its validation, coverage evidence and the Core identity check. Clients are
// passed in, so nothing here depends on the worker entry point or Parquet code.
import { addDays } from "./who_2021_daily_core.ts";
import type { ReadinessRpcRow } from "./who_2021_daily_core.ts";
import type { SupabaseRpcClient } from "./supabase_rpc.ts";

export const INGEST_PUBLIC_SCHEMA = "uk_aq_public";
export const INGEST_SOURCE_DAY_RPC = "uk_aq_rpc_who_2021_source_day_v1";

const CONTRACT = "who_2021_source_day";
const CONTRACT_VERSION = 1;
const MAX_TIMESERIES = 2_000;
const MAX_DAILY_MEAN = 1_000_000;
const HOUR_MS = 60 * 60 * 1000;
const FIRST_DELETE_STATES = ["consumed", "unproven", "ready", "none"];
// Coverage evidence needs ceil(half) of each pollutant's eligible timeseries.
const MIN_COVERAGE_SHARE = 0.5;

type RpcPoster = Pick<SupabaseRpcClient, "post">;
type JsonRecord = Record<string, unknown>;

export type IngestScope = {
  dayUtc: string;
  connectorId: number;
  sourceNetworkCode: string;
  pollutantCodes: string[];
  minFinalHourCoverageRatio: number;
};

export type IngestSeries = {
  timeseriesId: number;
  stationId: number;
  pollutantCode: string;
  validHourCount: number;
  dailyMeanUgm3: number | null;
};

export type IngestPollutantEvidence = {
  pollutantCode: string;
  eligibleTimeseriesCount: number;
  storedTimeseriesCount: number;
  recentEligibleTimeseriesCount: number;
  finalHourTimeseriesCount: number;
  finalHourCoverageRatio: number;
  finalHourObservedAt: string;
  pollutantReady: boolean;
};

export type IngestHourCoverage = {
  pollutantCode: string;
  hourEndingUtc: string;
  storedTimeseriesCount: number;
};

export type IngestBoundaryRow = {
  connectorId: number;
  stationId: number;
  timeseriesId: number;
  pollutantCode: string;
  observedAtUtc: string;
  value: number | null;
};

export type IngestPruneEvidence = {
  dayUtc: string;
  firstDeleteState: string;
  publishedRowCount: number | null;
  storedRowCount: number | null;
};

export type IngestSourceDay = {
  dayUtc: string;
  connectorId: number;
  sourceNetworkCode: string;
  pollutantCodes: string[];
  windowEndUtc: string;
  readAtUtc: string;
  series: IngestSeries[];
  pollutants: IngestPollutantEvidence[];
  hourCoverage: IngestHourCoverage[];
  boundaryRows: IngestBoundaryRow[];
  pruneEvidence: IngestPruneEvidence[];
};

export type IngestCoverageScope = "full_day" | "boundary";

export type IngestPreparedRow = {
  timeseries_id: number;
  valid_hour_count: number;
  daily_mean_ugm3: number | null;
};

export type IdentityMismatch = {
  pollutant_code: string;
  ingestdb_timeseries_count: number;
  obs_aqidb_timeseries_count: number;
};

export class IngestSourceReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngestSourceReadError";
  }
}

export class IdentityMismatchError extends Error {
  constructor(
    dayUtc: string,
    readonly mismatch: IdentityMismatch,
    readonly rowsUpserted = 0,
  ) {
    super(
      `core_identity_mismatch for ${dayUtc} ${mismatch.pollutant_code}: ` +
        `IngestDB has ${mismatch.ingestdb_timeseries_count} eligible timeseries, ` +
        `Obs AQI DB has ${mismatch.obs_aqidb_timeseries_count}`,
    );
    this.name = "IdentityMismatchError";
  }
}

export class IdentityCheckFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityCheckFailedError";
  }
}

export async function readIngestSourceDay(
  client: RpcPoster,
  scope: IngestScope,
): Promise<IngestSourceDay> {
  const response = await client.post<unknown>(INGEST_SOURCE_DAY_RPC, {
    p_day_utc: scope.dayUtc,
    p_connector_id: scope.connectorId,
    p_source_network_code: scope.sourceNetworkCode,
    p_pollutant_codes: scope.pollutantCodes,
    p_min_final_hour_coverage_ratio: scope.minFinalHourCoverageRatio,
  });
  if (response.error) {
    throw new IngestSourceReadError(
      `IngestDB source day RPC failed for ${scope.dayUtc}: ${response.error.message}`,
    );
  }
  return parseIngestSourceDay(response.data, scope);
}

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) {
    throw new IngestSourceReadError(
      `IngestDB source day response is invalid: ${reason}`,
    );
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function records(value: unknown, label: string): JsonRecord[] {
  check(
    Array.isArray(value) && value.every(isRecord),
    `${label} is not an object array`,
  );
  return value as JsonRecord[];
}

function isCount(
  value: unknown,
  max = Number.MAX_SAFE_INTEGER,
): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0 && value <= max;
}

function isPositiveId(value: unknown): value is number {
  return isCount(value) && value > 0;
}

function isInstant(value: unknown, expectedMs: number): boolean {
  return typeof value === "string" && Date.parse(value) === expectedMs;
}

export function parseIngestSourceDay(
  payload: unknown,
  scope: IngestScope,
): IngestSourceDay {
  check(isRecord(payload), "not an object");
  check(
    payload.contract === CONTRACT && payload.version === CONTRACT_VERSION,
    "unexpected contract or version",
  );
  check(payload.complete === true, "not marked complete");
  check(
    payload.day_utc === scope.dayUtc &&
      payload.connector_id === scope.connectorId &&
      payload.source_network_code === scope.sourceNetworkCode,
    "day, connector or network differs from the request",
  );
  const pollutantCodes = [...new Set(scope.pollutantCodes)].sort();
  check(
    Array.isArray(payload.pollutant_codes) &&
      JSON.stringify([...payload.pollutant_codes].sort()) ===
        JSON.stringify(pollutantCodes),
    "pollutant set differs from the request",
  );
  const startMs = Date.parse(`${scope.dayUtc}T00:00:00.000Z`);
  const endMs = startMs + 24 * HOUR_MS;
  const windowEndUtc = new Date(endMs).toISOString();
  check(
    isInstant(payload.window_start_exclusive_utc, startMs) &&
      isInstant(payload.window_end_inclusive_utc, endMs),
    "unexpected window",
  );
  const readAtUtc = payload.read_at_utc;
  check(
    typeof readAtUtc === "string" && Number.isFinite(Date.parse(readAtUtc)),
    "invalid read_at_utc",
  );

  const eligibleCount = payload.eligible_timeseries_count;
  check(
    isCount(eligibleCount, MAX_TIMESERIES),
    "invalid eligible_timeseries_count",
  );
  const seriesRows = records(payload.timeseries, "timeseries");
  check(seriesRows.length === eligibleCount, "timeseries list is incomplete");
  const seriesById = new Map<number, IngestSeries>();
  for (const row of seriesRows) {
    const {
      timeseries_id: timeseriesId,
      station_id: stationId,
      pollutant_code: pollutantCode,
      valid_hour_count: validHourCount,
      daily_mean_ugm3: dailyMean,
    } = row;
    check(
      isPositiveId(timeseriesId) && !seriesById.has(timeseriesId),
      "invalid or repeated timeseries_id",
    );
    check(
      isPositiveId(stationId) && typeof pollutantCode === "string" &&
        pollutantCodes.includes(pollutantCode),
      `invalid identity for timeseries_id ${timeseriesId}`,
    );
    check(
      isCount(validHourCount, 24) &&
        (validHourCount === 0
          ? dailyMean === null
          : typeof dailyMean === "number" && dailyMean >= 0 &&
            dailyMean <= MAX_DAILY_MEAN),
      `invalid daily input for timeseries_id ${timeseriesId}`,
    );
    seriesById.set(timeseriesId, {
      timeseriesId,
      stationId,
      pollutantCode,
      validHourCount,
      dailyMeanUgm3: dailyMean as number | null,
    });
  }
  const series = [...seriesById.values()];

  const pollutantRows = records(payload.pollutants, "pollutants");
  check(
    pollutantRows.length === pollutantCodes.length,
    "one pollutants row is required per configured pollutant",
  );
  const seenPollutants = new Set<string>();
  const pollutants = pollutantRows.map((row): IngestPollutantEvidence => {
    const pollutantCode = row.pollutant_code;
    check(
      typeof pollutantCode === "string" &&
        pollutantCodes.includes(pollutantCode) &&
        !seenPollutants.has(pollutantCode),
      "unexpected or repeated pollutants row",
    );
    seenPollutants.add(pollutantCode);
    const eligible = series.filter((item) =>
      item.pollutantCode === pollutantCode
    ).length;
    const stored = row.stored_timeseries_count;
    const recentEligible = row.recent_eligible_timeseries_count;
    const present = row.final_hour_timeseries_count;
    const ratio = row.final_hour_coverage_ratio;
    const ready = row.pollutant_ready;
    check(
      row.eligible_timeseries_count === eligible &&
        isCount(stored, eligible) && isCount(recentEligible, eligible) &&
        isCount(present, recentEligible),
      `inconsistent pollutant counts for ${pollutantCode}`,
    );
    check(
      typeof ratio === "number" && ratio >= 0 && ratio <= 1 &&
        isInstant(row.final_hour_observed_at, endMs) &&
        typeof ready === "boolean",
      `invalid readiness evidence for ${pollutantCode}`,
    );
    return {
      pollutantCode,
      eligibleTimeseriesCount: eligible,
      storedTimeseriesCount: stored,
      recentEligibleTimeseriesCount: recentEligible,
      finalHourTimeseriesCount: present,
      finalHourCoverageRatio: ratio,
      finalHourObservedAt: windowEndUtc,
      pollutantReady: ready,
    };
  });

  const hourRows = records(payload.hour_coverage, "hour_coverage");
  check(
    hourRows.length === pollutantCodes.length * 24,
    "hour_coverage is incomplete",
  );
  const seenHours = new Set<string>();
  const hourCoverage = hourRows.map((row): IngestHourCoverage => {
    const pollutant = pollutants.find((item) =>
      item.pollutantCode === row.pollutant_code
    );
    const hourMs = Date.parse(String(row.hour_ending_utc));
    check(
      pollutant && hourMs > startMs && hourMs <= endMs &&
        (hourMs - startMs) % HOUR_MS === 0,
      "unexpected hour_coverage row",
    );
    const key = `${pollutant.pollutantCode}|${hourMs}`;
    const stored = row.stored_timeseries_count;
    check(
      !seenHours.has(key) &&
        isCount(stored, pollutant.eligibleTimeseriesCount),
      "repeated or invalid hour_coverage row",
    );
    seenHours.add(key);
    return {
      pollutantCode: pollutant.pollutantCode,
      hourEndingUtc: new Date(hourMs).toISOString(),
      storedTimeseriesCount: stored,
    };
  });

  const rawBoundaryRows = records(payload.boundary_rows, "boundary_rows");
  check(
    rawBoundaryRows.length === payload.boundary_row_count,
    "boundary_rows is incomplete",
  );
  const seenBoundary = new Set<number>();
  const boundaryRows = rawBoundaryRows.map((row): IngestBoundaryRow => {
    const item = seriesById.get(row.timeseries_id as number);
    const value = row.value;
    check(
      item && !seenBoundary.has(item.timeseriesId) &&
        row.station_id === item.stationId &&
        row.pollutant_code === item.pollutantCode &&
        isInstant(row.observed_at, endMs) &&
        (value === null ||
          (typeof value === "number" && Number.isFinite(value))),
      "invalid or repeated boundary row",
    );
    seenBoundary.add(item.timeseriesId);
    return {
      connectorId: scope.connectorId,
      stationId: item.stationId,
      timeseriesId: item.timeseriesId,
      pollutantCode: item.pollutantCode,
      observedAtUtc: windowEndUtc,
      value: value as number | null,
    };
  });

  const pruneRows = records(payload.prune_evidence, "prune_evidence");
  const pruneDays = [scope.dayUtc, addDays(scope.dayUtc, 1)];
  check(pruneRows.length === pruneDays.length, "prune_evidence is incomplete");
  const pruneEvidence = pruneDays.map((dayUtc): IngestPruneEvidence => {
    const row = pruneRows.find((item) => item.day_utc === dayUtc);
    check(row, `prune_evidence is missing ${dayUtc}`);
    const state = row.first_delete_state;
    const published = row.published_row_count;
    const stored = row.stored_row_count;
    check(
      typeof state === "string" && FIRST_DELETE_STATES.includes(state) &&
        (published === null
          ? stored === null
          : isCount(published) && isCount(stored)),
      `invalid prune_evidence for ${dayUtc}`,
    );
    return {
      dayUtc,
      firstDeleteState: state,
      publishedRowCount: published as number | null,
      storedRowCount: stored as number | null,
    };
  });

  return {
    dayUtc: scope.dayUtc,
    connectorId: scope.connectorId,
    sourceNetworkCode: scope.sourceNetworkCode,
    pollutantCodes,
    windowEndUtc,
    readAtUtc,
    series,
    pollutants,
    hourCoverage,
    boundaryRows,
    pruneEvidence,
  };
}

// Evidence that Prune Daily has removed rows the WHO window needs.
export function pruneEvidenceReasons(
  source: IngestSourceDay,
  scope: IngestCoverageScope,
): string[] {
  const boundaryDayUtc = addDays(source.dayUtc, 1);
  return source.pruneEvidence
    .filter((item) => scope === "full_day" || item.dayUtc === boundaryDayUtc)
    .flatMap((item) => {
      const reasons: string[] = [];
      if (
        item.firstDeleteState === "consumed" ||
        item.firstDeleteState === "unproven"
      ) {
        reasons.push(`prune_${item.firstDeleteState}:${item.dayUtc}`);
      }
      if (
        item.publishedRowCount !== null &&
        item.storedRowCount !== null &&
        item.storedRowCount < item.publishedRowCount
      ) {
        reasons.push(`stored_rows_below_published:${item.dayUtc}`);
      }
      return reasons;
    });
}

export function assessIngestCoverage(
  source: IngestSourceDay,
  scope: IngestCoverageScope,
): { covered: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (Date.parse(source.windowEndUtc) > Date.parse(source.readAtUtc)) {
    reasons.push("window_not_complete");
  }
  reasons.push(...pruneEvidenceReasons(source, scope));
  for (const pollutant of source.pollutants) {
    const code = pollutant.pollutantCode;
    if (pollutant.eligibleTimeseriesCount === 0) {
      reasons.push(`no_eligible_timeseries:${code}`);
      continue;
    }
    const required = Math.ceil(
      pollutant.eligibleTimeseriesCount * MIN_COVERAGE_SHARE,
    );
    if (scope === "boundary") {
      const atBoundary = source.boundaryRows.filter((row) =>
        row.pollutantCode === code
      ).length;
      if (atBoundary < required) {
        reasons.push(`boundary_timeseries_below_half:${code}`);
      }
      continue;
    }
    const emptyHours = source.hourCoverage.filter((hour) =>
      hour.pollutantCode === code && hour.storedTimeseriesCount === 0
    ).length;
    if (emptyHours > 0) reasons.push(`hours_without_rows:${code}`);
    if (pollutant.storedTimeseriesCount < required) {
      reasons.push(`stored_timeseries_below_half:${code}`);
    }
  }
  return { covered: reasons.length === 0, reasons };
}

export function ingestReadinessRows(
  source: IngestSourceDay,
  alreadyCompleted: boolean | null,
): ReadinessRpcRow[] {
  const allReady = source.pollutants.every((item) => item.pollutantReady);
  return source.pollutants.map((item) => ({
    as_of_day_utc: source.dayUtc,
    connector_id: source.connectorId,
    source_network_code: source.sourceNetworkCode,
    pollutant_code: item.pollutantCode,
    // Readiness eligibility is the final six-hour window, not the whole day.
    eligible_timeseries_count: item.recentEligibleTimeseriesCount,
    final_hour_timeseries_count: item.finalHourTimeseriesCount,
    final_hour_coverage_ratio: item.finalHourCoverageRatio,
    final_hour_observed_at: item.finalHourObservedAt,
    pollutant_ready: item.pollutantReady,
    all_pollutants_ready: allReady,
    already_completed: alreadyCompleted,
  }));
}

export function buildIngestPreparedRows(
  source: IngestSourceDay,
  minValidHoursPerDay: number,
): IngestPreparedRow[] {
  return source.series.map((item) => ({
    timeseries_id: item.timeseriesId,
    valid_hour_count: item.validHourCount,
    daily_mean_ugm3: item.validHourCount >= minValidHoursPerDay
      ? item.dailyMeanUgm3
      : null,
  }));
}

export function ingestBoundaryRows(
  source: IngestSourceDay,
): IngestBoundaryRow[] {
  return source.boundaryRows.map((row) => ({ ...row }));
}

function responseCount(data: unknown, key: string): number | null {
  const row = Array.isArray(data) ? data[0] : null;
  if (!isRecord(row) || row[key] === null || row[key] === undefined) {
    return null;
  }
  const value = Number(row[key]);
  return isCount(value) ? value : null;
}

// Compares the IngestDB eligible set with the Obs AQI DB mirror using only
// dry-run calls to the prepared upsert, which reads Core and writes nothing.
export async function checkIdentityAlignment(args: {
  client: RpcPoster;
  rpcName: string;
  source: IngestSourceDay;
  minValidHoursPerDay: number;
}): Promise<void> {
  const { source } = args;
  for (const pollutantCode of source.pollutantCodes) {
    const ids = source.series
      .filter((item) => item.pollutantCode === pollutantCode)
      .map((item) => item.timeseriesId);
    const probe = (preparedRows: IngestPreparedRow[]) =>
      args.client.post<unknown>(args.rpcName, {
        p_day_utc: source.dayUtc,
        p_connector_id: source.connectorId,
        p_source_network_code: source.sourceNetworkCode,
        p_pollutant_codes: [pollutantCode],
        p_min_valid_hours_per_day: args.minValidHoursPerDay,
        p_prepared_rows: preparedRows,
        p_dry_run: true,
      });
    const failed = (detail: string) =>
      new IdentityCheckFailedError(
        `Core identity check failed for ${source.dayUtc} ${pollutantCode}: ${detail}`,
      );
    const mismatch = (obsCount: number) =>
      new IdentityMismatchError(source.dayUtc, {
        pollutant_code: pollutantCode,
        ingestdb_timeseries_count: ids.length,
        obs_aqidb_timeseries_count: obsCount,
      });

    // An empty payload proves access and arguments and returns the mirror count.
    const counted = await probe([]);
    if (counted.error) throw failed(counted.error.message);
    const obsCount = responseCount(counted.data, "candidate_timeseries_count");
    if (obsCount === null) throw failed("no candidate_timeseries_count");
    if (obsCount !== ids.length) throw mismatch(obsCount);
    if (!ids.length) continue;

    const matched = await probe(ids.map((timeseriesId) => ({
      timeseries_id: timeseriesId,
      valid_hour_count: 0,
      daily_mean_ugm3: null,
    })));
    if (matched.error) {
      // P0001 is now the upsert rejecting an ID that the mirror does not hold.
      if (matched.error.code === "P0001") throw mismatch(obsCount);
      throw failed(matched.error.message);
    }
    const candidates = responseCount(
      matched.data,
      "candidate_timeseries_count",
    );
    const prepared = responseCount(matched.data, "prepared_row_count");
    if (candidates === null || prepared === null) {
      throw failed("incomplete upsert response");
    }
    if (candidates !== ids.length || prepared !== ids.length) {
      throw mismatch(candidates);
    }
  }
}

// After a real write, the upsert's counts must still describe what was sent.
export function assertUpsertMatchesSent(
  source: IngestSourceDay,
  sent: IngestPreparedRow[],
  response: {
    candidate_timeseries_count: number;
    prepared_row_count: number;
    source_hour_rows: number;
    valid_timeseries_days: number;
    rows_upserted: number;
  },
): void {
  const sentHours = sent.reduce((sum, row) => sum + row.valid_hour_count, 0);
  const sentValid = sent.filter((row) => row.daily_mean_ugm3 !== null).length;
  if (
    Number(response.candidate_timeseries_count) !== sent.length ||
    Number(response.prepared_row_count) !== sent.length ||
    Number(response.source_hour_rows) !== sentHours ||
    Number(response.valid_timeseries_days) !== sentValid
  ) {
    throw new IdentityMismatchError(
      source.dayUtc,
      {
        pollutant_code: source.pollutantCodes.join(","),
        ingestdb_timeseries_count: sent.length,
        obs_aqidb_timeseries_count: Number(response.candidate_timeseries_count),
      },
      Number(response.rows_upserted) || 0,
    );
  }
}

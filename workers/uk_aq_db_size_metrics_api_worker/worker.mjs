import {
  hasRequiredR2Config,
  normalizePrefix,
  r2GetObject,
  r2ListAllCommonPrefixes,
  r2HeadObject,
} from "../shared/r2_sigv4.mjs";
import {
  assertNoDeprecatedR2HistoryVersionVars,
} from "../shared/uk_aq_r2_history_version.mjs";
import {
  getObservationHistoryGeneration,
} from "../shared/uk_aq_observation_history_generation.mjs";
import {
  buildR2HistoryIndexKey,
  buildR2HistoryV2AqilevelsHourlyDataTimeseriesLatestKey,
  buildR2HistoryV2ObservationsTimeseriesLatestKey,
  normalizeR2HistoryIndexDomain,
  readR2HistoryIndex,
  resolveR2HistoryIndexConfig,
} from "../shared/uk_aq_r2_history_index.mjs";

const DEFAULT_LOOKBACK_DAYS = 28;
const MAX_LOOKBACK_DAYS = 120;
const R2_HISTORY_DAYS_MAX_LOOKBACK_DAYS = 3660;
const R2_HISTORY_DAYS_DEFAULT_MAX_LOOKBACK_DAYS = 120;
const R2_HISTORY_COUNTS_DEFAULT_RANGE_DAYS = 31;
const R2_HISTORY_COUNTS_MAX_RANGE_DAYS = 3660;
const SUPPORTED_R2_HISTORY_COUNT_GRAINS = new Set(["day", "month"]);
const POSTGREST_PAGE_SIZE = 1000;
const POSTGREST_MAX_PAGES = 50;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(),
    },
  });
}

function parsePositiveInt(raw, fallback) {
  const value = Number(raw || "");
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.trunc(value);
}

function parseNonNegativeInt(raw, fallback) {
  const value = Number(raw || "");
  if (!Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.trunc(value);
}

function toIsoOrNull(value) {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return null;
  }
  return new Date(ms).toISOString();
}

function parseIsoDay(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return null;
  }
  const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(ms)) {
    return null;
  }
  return trimmed;
}

function addIsoDays(day, dayDelta) {
  const normalizedDay = parseIsoDay(day);
  if (!normalizedDay) {
    return null;
  }
  const ms = Date.parse(`${normalizedDay}T00:00:00.000Z`);
  if (Number.isNaN(ms)) {
    return null;
  }
  return new Date(ms + dayDelta * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function countInclusiveDays(fromDay, toDay) {
  const normalizedFrom = parseIsoDay(fromDay);
  const normalizedTo = parseIsoDay(toDay);
  if (!normalizedFrom || !normalizedTo || normalizedFrom > normalizedTo) {
    return 0;
  }
  const fromMs = Date.parse(`${normalizedFrom}T00:00:00.000Z`);
  const toMs = Date.parse(`${normalizedTo}T00:00:00.000Z`);
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs < fromMs) {
    return 0;
  }
  return Math.trunc((toMs - fromMs) / (24 * 60 * 60 * 1000)) + 1;
}

function normalizeBucketName(value) {
  const bucket = String(value || "").trim();
  if (!bucket) {
    return "";
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    return "";
  }
  return bucket;
}

function normalizeDbSizeRows(rows, expectedLabel) {
  const normalized = [];

  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      continue;
    }

    const rowLabel = String(row.database_label || "").trim().toLowerCase();
    const label = rowLabel || expectedLabel;
    if (label !== "ingestdb" && label !== "obs_aqidb") {
      continue;
    }
    if (expectedLabel && label !== expectedLabel) {
      continue;
    }

    const bucketHour = toIsoOrNull(row.bucket_hour);
    if (!bucketHour) {
      continue;
    }

    const rawSize = Number(row.size_bytes);
    if (!Number.isFinite(rawSize) || rawSize < 0) {
      continue;
    }

    normalized.push({
      bucket_hour: bucketHour,
      database_label: label,
      database_name: typeof row.database_name === "string" ? row.database_name : null,
      size_bytes: Math.trunc(rawSize),
      oldest_observed_at: toIsoOrNull(row.oldest_observed_at),
      recorded_at: toIsoOrNull(row.recorded_at),
    });
  }

  normalized.sort((a, b) => {
    const aMs = Date.parse(a.bucket_hour) || 0;
    const bMs = Date.parse(b.bucket_hour) || 0;
    if (aMs !== bMs) {
      return aMs - bMs;
    }
    return a.database_label.localeCompare(b.database_label);
  });

  return normalized;
}

function mergeAndSortRows(allRows) {
  const merged = allRows.flat();
  merged.sort((a, b) => {
    const aMs = Date.parse(a.bucket_hour) || 0;
    const bMs = Date.parse(b.bucket_hour) || 0;
    if (aMs !== bMs) {
      return aMs - bMs;
    }
    return a.database_label.localeCompare(b.database_label);
  });
  return merged;
}

function extractApiToken(request) {
  const auth = request.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const url = new URL(request.url);
  return (url.searchParams.get("token") || "").trim();
}

function isAuthorized(request, env) {
  const requiredToken = String(env.UK_AQ_DB_SIZE_API_TOKEN || "").trim();
  if (!requiredToken) {
    return true;
  }
  const provided = extractApiToken(request);
  return provided && provided === requiredToken;
}

function sourceConfigs(env) {
  const ingestUrl = String(env.SUPABASE_URL || "").trim();
  const ingestKey = String(env.SB_SECRET_KEY || "").trim();
  const obsAqiUrl = String(env.OBS_AQIDB_SUPABASE_URL || "").trim();
  const obsAqiKey = String(env.OBS_AQIDB_SECRET_KEY || "").trim();

  const configs = [];

  if (ingestUrl && ingestKey) {
    configs.push({ label: "ingestdb", baseUrl: ingestUrl.replace(/\/$/, ""), key: ingestKey });
  }
  if (obsAqiUrl && obsAqiKey) {
    configs.push({ label: "obs_aqidb", baseUrl: obsAqiUrl.replace(/\/$/, ""), key: obsAqiKey });
  }

  return configs;
}

function resolveR2Config(env, bucketName) {
  return {
    endpoint: String(env.CFLARE_R2_ENDPOINT || env.R2_ENDPOINT || "").trim(),
    bucket: String(bucketName || "").trim(),
    region: String(env.CFLARE_R2_REGION || env.R2_REGION || "auto").trim() || "auto",
    access_key_id: String(env.CFLARE_R2_ACCESS_KEY_ID || env.R2_ACCESS_KEY_ID || "").trim(),
    secret_access_key: String(env.CFLARE_R2_SECRET_ACCESS_KEY || env.R2_SECRET_ACCESS_KEY || "").trim(),
  };
}

function resolveR2HistoryBucket(env) {
  const config = resolveR2HistoryIndexConfig(env);
  const bucket = normalizeBucketName(config.r2.bucket || "");
  if (!bucket) {
    throw new Error("Missing bucket env CFLARE_R2_BUCKET/R2_BUCKET");
  }
  return bucket;
}

function sortedDayArray(daySet, maxLookbackDays) {
  const sorted = Array.from(daySet).sort((a, b) => a.localeCompare(b));
  if (maxLookbackDays <= 0 || sorted.length === 0) {
    return sorted;
  }
  const cutoff = new Date(Date.now() - maxLookbackDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return sorted.filter((day) => day >= cutoff);
}

function buildDayCutoff(maxLookbackDays) {
  if (!Number.isFinite(maxLookbackDays) || maxLookbackDays <= 0) {
    return null;
  }
  const now = new Date();
  const startOfTodayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return new Date(startOfTodayUtc - maxLookbackDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

export function compactHistoryIndexDomain(domainPayload) {
  const explicitDays = Array.isArray(domainPayload?.days) ? domainPayload.days : [];
  const summaryDays = Array.isArray(domainPayload?.day_summaries)
    ? domainPayload.day_summaries.map((entry) => parseIsoDay(entry?.day_utc)).filter(Boolean)
    : [];
  const days = Array.from(new Set([...explicitDays, ...summaryDays])).sort();
  return {
    days,
    day_summaries: Array.isArray(domainPayload?.day_summaries) ? domainPayload.day_summaries : [],
    min_day_utc: domainPayload?.min_day_utc || null,
    max_day_utc: domainPayload?.max_day_utc || null,
    day_count: Number(domainPayload?.day_count || 0) || 0,
    total_rows: Number(domainPayload?.total_rows || 0) || 0,
    generated_at: domainPayload?.generated_at || null,
  };
}

export function normalizeObservationHistoryV3MetricsDomain(domainPayload, maxLookbackDays = 0) {
  const days = domainPayload?.days;
  const rawSummaries = domainPayload?.day_summaries;
  if (domainPayload?.schema_version !== 3
      || !Array.isArray(days) || days.length === 0 || !Array.isArray(rawSummaries)
      || rawSummaries.length !== days.length) {
    throw new Error("V3 observations index has missing or mismatched day summaries");
  }
  for (let index = 0; index < days.length; index += 1) {
    const summary = rawSummaries[index];
    if (summary?.day_utc !== days[index] || !Array.isArray(summary.scoped_roots)
        || summary.scoped_roots.length === 0) {
      throw new Error(`V3 observations index has incomplete scoped roots for ${days[index]}`);
    }
    const scopes = new Set();
    let rowTotal = 0;
    for (const root of summary.scoped_roots) {
      const connectorId = root?.connector_id;
      const rowCount = root?.row_count;
      const pollutantCode = root?.pollutant_code;
      if (!Number.isSafeInteger(connectorId) || connectorId <= 0
          || !Number.isSafeInteger(rowCount) || rowCount <= 0
          || typeof pollutantCode !== "string" || !pollutantCode) {
        throw new Error(`V3 observations index has invalid scoped root for ${days[index]}`);
      }
      const scope = `${connectorId}:${pollutantCode}`;
      if (scopes.has(scope)) {
        throw new Error(`V3 observations index has duplicate scoped root for ${days[index]}`);
      }
      scopes.add(scope);
      rowTotal += rowCount;
    }
    if (!Number.isSafeInteger(summary.row_count) || summary.row_count !== rowTotal) {
      throw new Error(`V3 observations index row count mismatch for ${days[index]}`);
    }
  }
  const cutoff = buildDayCutoff(maxLookbackDays);
  const daySummaries = rawSummaries
    .filter((summary) => !cutoff || summary.day_utc >= cutoff)
    .map((summary) => {
        if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
          return summary;
        }
        const connectorRows = new Map();
        for (const root of Array.isArray(summary.scoped_roots) ? summary.scoped_roots : []) {
          const connectorId = parseNonNegativeInt(root?.connector_id, null);
          const rowCount = parseNonNegativeInt(root?.row_count, null);
          if (!connectorId || rowCount === null) {
            continue;
          }
          connectorRows.set(connectorId, (connectorRows.get(connectorId) || 0) + rowCount);
        }
        const connectors = Array.from(connectorRows.entries())
          .map(([connectorId, rowCount]) => ({
            connector_id: connectorId,
            row_count: rowCount,
          }))
          .sort((left, right) => left.connector_id - right.connector_id);
        const connectorRowTotal = connectors.reduce((sum, entry) => sum + entry.row_count, 0);
        return {
          ...summary,
          total_rows: parseNonNegativeInt(summary.row_count, connectorRowTotal),
          connectors,
        };
      });
  const summaryRowTotal = daySummaries.reduce(
    (sum, summary) => sum + (parseNonNegativeInt(summary?.total_rows, 0) || 0),
    0,
  );
  return {
    ...(domainPayload && typeof domainPayload === "object" && !Array.isArray(domainPayload)
      ? domainPayload
      : {}),
    total_rows: summaryRowTotal,
    days: daySummaries.map((summary) => summary.day_utc),
    min_day_utc: daySummaries[0]?.day_utc || null,
    max_day_utc: daySummaries[daySummaries.length - 1]?.day_utc || null,
    day_count: daySummaries.length,
    day_summaries: daySummaries,
  };
}

function firstDaySummaryFieldNames(domainPayload, fromDay, toDay) {
  const daySummaries = Array.isArray(domainPayload?.day_summaries)
    ? domainPayload.day_summaries
    : [];
  const first = daySummaries.find((entry) => {
    const dayUtc = parseIsoDay(entry?.day_utc);
    return dayUtc && dayUtc >= fromDay && dayUtc <= toDay;
  }) || daySummaries[0] || null;
  if (!first || typeof first !== "object" || Array.isArray(first)) {
    return [];
  }
  return Object.keys(first).sort((a, b) => a.localeCompare(b));
}

function connectorRowCountDiagnostics(domainPayload, fromDay, toDay) {
  const daySummaries = Array.isArray(domainPayload?.day_summaries)
    ? domainPayload.day_summaries
    : [];
  let daySummaryCount = 0;
  let connectorArrayDayCount = 0;
  let connectorRowCountDayCount = 0;
  let connectorRowCountEntryCount = 0;

  for (const summary of daySummaries) {
    const dayUtc = parseIsoDay(summary?.day_utc);
    if (!dayUtc || dayUtc < fromDay || dayUtc > toDay) {
      continue;
    }
    daySummaryCount += 1;
    if (Array.isArray(summary?.connectors)) {
      connectorArrayDayCount += 1;
      if (summary.connectors.some((entry) => parseNonNegativeInt(entry?.row_count, null) !== null)) {
        connectorRowCountDayCount += 1;
      }
      connectorRowCountEntryCount += summary.connectors.filter(
        (entry) =>
          parseNonNegativeInt(entry?.connector_id, null)
          && parseNonNegativeInt(entry?.row_count, null) !== null,
      ).length;
    }
  }

  return {
    day_summary_count_in_range: daySummaryCount,
    connector_array_day_count: connectorArrayDayCount,
    connector_row_count_day_count: connectorRowCountDayCount,
    connector_row_count_entry_count: connectorRowCountEntryCount,
    connector_row_counts_found: connectorRowCountEntryCount > 0,
    connector_row_count_fields_found: connectorRowCountDayCount > 0,
  };
}

function parseConnectorIds(rawValue) {
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    return [];
  }
  const values = new Set();
  for (const token of rawValue.split(",")) {
    const value = Number(token.trim());
    if (!Number.isFinite(value) || value <= 0) {
      continue;
    }
    values.add(Math.trunc(value));
  }
  return Array.from(values).sort((a, b) => a - b);
}

export function buildR2HistoryCountBuckets(fromDay, toDay, grain) {
  const normalizedFrom = parseIsoDay(fromDay);
  const normalizedTo = parseIsoDay(toDay);
  if (!normalizedFrom || !normalizedTo || normalizedFrom > normalizedTo) {
    throw new Error("Invalid from_day/to_day range");
  }
  if (!SUPPORTED_R2_HISTORY_COUNT_GRAINS.has(grain)) {
    throw new Error(`Unsupported R2 history count grain: ${String(grain || "")}`);
  }

  const orderedBucketKeys = [];
  const bucketMetaByKey = new Map();
  let cursorDay = normalizedFrom;
  while (cursorDay && cursorDay <= normalizedTo) {
    const bucketKey = grain === "month" ? cursorDay.slice(0, 7) : cursorDay;
    const current = bucketMetaByKey.get(bucketKey);
    if (current) {
      current.bucket_end_day_utc = cursorDay;
      current.calendar_day_count += 1;
    } else {
      orderedBucketKeys.push(bucketKey);
      bucketMetaByKey.set(bucketKey, {
        bucket_key: bucketKey,
        bucket_start_day_utc: cursorDay,
        bucket_end_day_utc: cursorDay,
        calendar_day_count: 1,
      });
    }
    cursorDay = addIsoDays(cursorDay, 1);
  }

  return {
    orderedBucketKeys,
    bucketMetaByKey,
  };
}

function cloneR2HistoryCountBucket(meta, includeAqilevels = true) {
  return {
    bucket_key: meta.bucket_key,
    bucket_start_day_utc: meta.bucket_start_day_utc,
    bucket_end_day_utc: meta.bucket_end_day_utc,
    calendar_day_count: meta.calendar_day_count,
    observations_rows: 0,
    observations_present_days: 0,
    observations_avg_rows_per_day: 0,
    ...(includeAqilevels ? {
      aqilevels_rows: 0,
      aqilevels_present_days: 0,
      aqilevels_avg_rows_per_day: 0,
    } : {}),
    total_rows: 0,
    total_avg_rows_per_day: 0,
  };
}

export function aggregateR2HistoryConnectorCounts({
  observationsDomain,
  aqilevelsDomain,
  fromDay,
  toDay,
  grain,
  connectorIds = [],
}) {
  const includeAqilevels = aqilevelsDomain != null;
  const normalizedFrom = parseIsoDay(fromDay);
  const normalizedTo = parseIsoDay(toDay);
  if (!normalizedFrom || !normalizedTo || normalizedFrom > normalizedTo) {
    throw new Error("Invalid from_day/to_day range");
  }

  const {
    orderedBucketKeys,
    bucketMetaByKey,
  } = buildR2HistoryCountBuckets(normalizedFrom, normalizedTo, grain);
  const connectorFilter = new Set(
    Array.isArray(connectorIds)
      ? connectorIds.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0)
      : [],
  );
  const connectorMap = new Map();

  const ensureConnectorEntry = (connectorId) => {
    const key = String(connectorId);
    let current = connectorMap.get(key);
    if (!current) {
      current = {
        connector_id: connectorId,
        bucket_count: orderedBucketKeys.length,
        observations_total_rows: 0,
        ...(includeAqilevels ? { aqilevels_total_rows: 0 } : {}),
        total_rows: 0,
        buckets_by_key: new Map(
          orderedBucketKeys.map((bucketKey) => [
            bucketKey,
            cloneR2HistoryCountBucket(bucketMetaByKey.get(bucketKey), includeAqilevels),
          ]),
        ),
      };
      connectorMap.set(key, current);
    }
    return current;
  };

  const applyDomain = (domainPayload, domainKey) => {
    const daySummaries = Array.isArray(domainPayload?.day_summaries)
      ? domainPayload.day_summaries
      : [];
    for (const summary of daySummaries) {
      const dayUtc = parseIsoDay(summary?.day_utc);
      if (!dayUtc || dayUtc < normalizedFrom || dayUtc > normalizedTo) {
        continue;
      }
      const bucketKey = grain === "month" ? dayUtc.slice(0, 7) : dayUtc;
      const connectors = Array.isArray(summary?.connectors) ? summary.connectors : [];
      for (const connector of connectors) {
        const connectorId = parseNonNegativeInt(connector?.connector_id, null);
        const rowCount = parseNonNegativeInt(connector?.row_count, null);
        if (!connectorId || rowCount === null) {
          continue;
        }
        if (connectorFilter.size > 0 && !connectorFilter.has(connectorId)) {
          continue;
        }
        const current = ensureConnectorEntry(connectorId);
        const bucket = current.buckets_by_key.get(bucketKey);
        if (!bucket) {
          continue;
        }
        if (domainKey === "observations") {
          bucket.observations_rows += rowCount;
          if (rowCount > 0) {
            bucket.observations_present_days += 1;
          }
          current.observations_total_rows += rowCount;
        } else {
          bucket.aqilevels_rows += rowCount;
          if (rowCount > 0) {
            bucket.aqilevels_present_days += 1;
          }
          current.aqilevels_total_rows += rowCount;
        }
      }
    }
  };

  applyDomain(observationsDomain, "observations");
  if (includeAqilevels) applyDomain(aqilevelsDomain, "aqilevels");

  for (const connectorId of connectorFilter) {
    ensureConnectorEntry(connectorId);
  }

  const connectors = Array.from(connectorMap.values())
    .sort((a, b) => a.connector_id - b.connector_id)
    .map((entry) => {
      const buckets = orderedBucketKeys.map((bucketKey) => {
        const bucket = entry.buckets_by_key.get(bucketKey) || cloneR2HistoryCountBucket(
          bucketMetaByKey.get(bucketKey), includeAqilevels,
        );
        bucket.observations_avg_rows_per_day = bucket.calendar_day_count > 0
          ? bucket.observations_rows / bucket.calendar_day_count
          : 0;
        if (includeAqilevels) {
          bucket.aqilevels_avg_rows_per_day = bucket.calendar_day_count > 0
            ? bucket.aqilevels_rows / bucket.calendar_day_count
            : 0;
        }
        bucket.total_rows = bucket.observations_rows + (includeAqilevels ? bucket.aqilevels_rows : 0);
        bucket.total_avg_rows_per_day = bucket.calendar_day_count > 0
          ? bucket.total_rows / bucket.calendar_day_count
          : 0;
        return bucket;
      });
      const totalRows = entry.observations_total_rows + (includeAqilevels ? entry.aqilevels_total_rows : 0);
      return {
        connector_id: entry.connector_id,
        bucket_count: orderedBucketKeys.length,
        observations_total_rows: entry.observations_total_rows,
        ...(includeAqilevels ? { aqilevels_total_rows: entry.aqilevels_total_rows } : {}),
        total_rows: totalRows,
        buckets,
      };
    });

  return {
    bucket_count: orderedBucketKeys.length,
    range_day_count: countInclusiveDays(normalizedFrom, normalizedTo),
    connector_count: connectors.length,
    connectors,
  };
}

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function listCommittedDaysForDomain({
  r2,
  domainPrefix,
  maxKeys,
  maxLookbackDays,
  strictManifests,
}) {
  const cutoffDay = buildDayCutoff(maxLookbackDays);
  const todayDay = new Date().toISOString().slice(0, 10);
  const discoveredDays = new Set();
  const dayPrefixes = await r2ListAllCommonPrefixes({
    r2,
    prefix: `${domainPrefix}/`,
    delimiter: "/",
    max_keys: maxKeys,
  });

  const dayPrefixPattern = new RegExp(
    `^${escapeRegex(domainPrefix)}/day_utc=(\\d{4}-\\d{2}-\\d{2})/$`,
  );

  for (const prefix of dayPrefixes) {
    const prefixMatch = String(prefix || "").match(dayPrefixPattern);
    if (!prefixMatch) {
      continue;
    }
    const day = parseIsoDay(prefixMatch[1]);
    if (!day) {
      continue;
    }
    if (day > todayDay) {
      continue;
    }
    if (cutoffDay && day < cutoffDay) {
      continue;
    }
    discoveredDays.add(day);
  }

  if (strictManifests) {
    const strictDays = sortedDayArray(discoveredDays, 0);
    const committedDays = [];
    for (const day of strictDays) {
      const manifestKey = `${domainPrefix}/day_utc=${day}/manifest.json`;
      const head = await r2HeadObject({ r2, key: manifestKey });
      if (head.exists) {
        committedDays.push(day);
      }
    }
    discoveredDays.clear();
    for (const day of committedDays) {
      discoveredDays.add(day);
    }
  }

  const days = sortedDayArray(discoveredDays, 0);
  const minDay = days.length ? days[0] : null;
  const maxDay = days.length ? days[days.length - 1] : null;
  return {
    days,
    min_day_utc: minDay,
    max_day_utc: maxDay,
    day_count: days.length,
  };
}

class HistoryReadVersionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function resolveR2HistoryReadVersion(env, url) {
  assertNoDeprecatedR2HistoryVersionVars(env, { context: "R2 DB size metrics history reads" });
  const activeVersion = parseR2HistoryMetricsVersion(env.UK_AQ_R2_HISTORY_VERSION, "UK_AQ_R2_HISTORY_VERSION");
  const requested = url.searchParams.getAll("read_version");
  if (requested.length > 1) {
    throw new HistoryReadVersionError(400, "invalid_read_version", "Specify read_version at most once.");
  }
  const raw = requested[0]?.trim() || "";
  if (raw) {
    let version;
    try {
      version = parseR2HistoryMetricsVersion(raw, "read_version");
    } catch {
      throw new HistoryReadVersionError(400, "invalid_read_version", "Expected read_version=v1, v2, or v3.");
    }
    if (activeVersion === "v3" && version !== activeVersion) {
      throw new HistoryReadVersionError(410, "history_generation_retired", `R2 history ${version} is not served while v3 is active.`);
    }
    return { version, label: `R2_${version}`, source: "query", warning: null, valid: true, raw };
  }
  return { version: activeVersion, label: `R2_${activeVersion}`, source: "env", warning: null, valid: true, raw: String(env.UK_AQ_R2_HISTORY_VERSION).trim() };
}

function parseR2HistoryMetricsVersion(raw, varName) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) {
    throw new Error(`Missing ${varName}; expected v1, v2, or v3`);
  }
  if (value !== "v1" && value !== "v2" && value !== "v3") {
    throw new Error(`Invalid ${varName}=${JSON.stringify(raw)}; expected v1, v2, or v3`);
  }
  return value;
}

function buildLegacyV2AqilevelsLayout(env) {
  const v2Generation = getObservationHistoryGeneration("v2");
  const indexPrefix = normalizePrefix(
    env.UK_AQ_R2_HISTORY_INDEX_V2_PREFIX || v2Generation.index_root_prefix,
  );
  return {
    version: "v2",
    label: "R2_v2",
    prefix: normalizePrefix(
      env.UK_AQ_R2_HISTORY_V2_AQILEVELS_HOURLY_DATA_PREFIX
        || "history/v2/aqilevels/hourly/data",
    ),
    indexPrefix,
    latestKey: buildR2HistoryV2AqilevelsHourlyDataTimeseriesLatestKey(indexPrefix),
    status: "retired_legacy_optional",
  };
}

export function resolveR2HistoryLayoutConfig(env, url) {
  const readVersion = resolveR2HistoryReadVersion(env, url);
  if (readVersion.version === "v3") {
    const generation = getObservationHistoryGeneration("v3");
    const observations = {
      version: generation.version,
      label: `R2_${generation.version}`,
      prefix: generation.observations_prefix,
      indexPrefix: generation.index_root_prefix,
      latestKey: generation.observations_timeseries_latest_key,
      payloadShape: "observation_history_v3_scoped_roots",
      status: "canonical",
    };
    return {
      readVersion,
      observations,
      observationsPrefix: observations.prefix,
      indexPrefix: observations.indexPrefix,
    };
  }
  if (readVersion.version === "v2") {
    const generation = getObservationHistoryGeneration("v2");
    const observationsPrefix = normalizePrefix(
      env.UK_AQ_R2_HISTORY_V2_OBSERVATIONS_PREFIX || generation.observations_prefix,
    );
    const indexPrefix = normalizePrefix(
      env.UK_AQ_R2_HISTORY_INDEX_V2_PREFIX || generation.index_root_prefix,
    );
    const observations = {
      version: "v2",
      label: "R2_v2",
      prefix: observationsPrefix,
      indexPrefix,
      latestKey: indexPrefix === generation.index_root_prefix
        ? generation.observations_timeseries_latest_key
        : buildR2HistoryV2ObservationsTimeseriesLatestKey(indexPrefix),
      payloadShape: "history_v2_connector_summaries",
      status: "canonical",
    };
    const aqilevels = buildLegacyV2AqilevelsLayout(env);
    return {
      readVersion,
      observations,
      aqilevels,
      observationsPrefix,
      aqilevelsPrefix: aqilevels.prefix,
      indexPrefix,
    };
  }
  const indexPrefix = resolveR2HistoryIndexConfig(env).index_prefix;
  const observationsPrefix = normalizePrefix(
    env.UK_AQ_R2_HISTORY_OBSERVATIONS_PREFIX || "history/v1/observations",
  );
  const aqilevelsPrefix = normalizePrefix(
    env.UK_AQ_R2_HISTORY_AQILEVELS_PREFIX || "history/v1/aqilevels/hourly",
  );
  const observations = {
    version: "v1",
    label: "R2_v1",
    prefix: observationsPrefix,
    indexPrefix,
    latestKey: buildR2HistoryIndexKey(indexPrefix, "observations"),
    payloadShape: "history_v1_connector_summaries",
    status: "legacy_manual",
  };
  const aqilevels = {
    version: "v1",
    label: "R2_v1",
    prefix: aqilevelsPrefix,
    indexPrefix,
    latestKey: buildR2HistoryIndexKey(indexPrefix, "aqilevels"),
    status: "legacy_manual",
  };
  return {
    readVersion,
    observations,
    aqilevels,
    observationsPrefix,
    aqilevelsPrefix,
    indexPrefix,
  };
}

export function buildR2HistoryReadIndexKey(layoutConfig, domain) {
  const normalizedDomain = String(domain || "").trim().toLowerCase();
  const domainLayout = layoutConfig?.[normalizedDomain];
  if (
    (normalizedDomain === "observations" || normalizedDomain === "aqilevels")
    && typeof domainLayout?.latestKey === "string"
    && domainLayout.latestKey
  ) {
    return domainLayout.latestKey;
  }
  throw new Error(`Invalid R2 history read version for index key: ${String(layoutConfig?.readVersion?.version || "")}`);
}

function normalizeR2HistoryMetricsIndex(layoutConfig, domain, payload, maxLookbackDays = 0) {
  if (domain === "observations" && layoutConfig?.observations?.version === "v3") {
    return normalizeObservationHistoryV3MetricsDomain(payload, maxLookbackDays);
  }
  return payload;
}

async function readSelectedObservationMetricsIndex({ r2, layoutConfig, maxLookbackDays, todayDay }) {
  const indexKey = buildR2HistoryReadIndexKey(layoutConfig, "observations");
  if (layoutConfig.readVersion.version !== "v3") {
    return readR2HistoryIndex({ r2, indexKey, domain: "observations", maxLookbackDays, todayDay });
  }
  const object = await r2GetObject({ r2, key: indexKey });
  let payload;
  try {
    payload = JSON.parse(object.body.toString("utf8"));
  } catch (_error) {
    throw new Error(`V3 observations index ${indexKey} returned invalid JSON`);
  }
  if (payload?.schema_version !== 3 || payload?.domain !== "observations"
      || payload?.index_generation !== "v3" || payload?.history_version !== "v2"
      || !["observation_timeseries_latest_global", "observation_history_index_v3_latest_global"].includes(payload?.kind)) {
    throw new Error(`V3 observations index ${indexKey} has invalid generation or kind`);
  }
  if (!Array.isArray(payload.days) || !Array.isArray(payload.day_summaries)
      || payload.days.length === 0 || payload.day_count !== payload.days.length
      || payload.day_summaries.length !== payload.days.length
      || payload.min_day_utc !== payload.days[0]
      || payload.max_day_utc !== payload.days[payload.days.length - 1]
      || payload.day_summaries.some((summary, index) => summary?.day_utc !== payload.days[index])
      || payload.total_rows !== payload.day_summaries.reduce(
        (sum, summary) => sum + (Number.isSafeInteger(summary?.row_count) ? summary.row_count : 0), 0,
      )) {
    throw new Error(`V3 observations index ${indexKey} has mismatched day coverage`);
  }
  return normalizeR2HistoryIndexDomain(payload, {
    expectedDomain: "observations", maxLookbackDays: 0, todayDay,
  });
}

async function fetchR2HistoryDays(env, url) {
  const layoutConfig = resolveR2HistoryLayoutConfig(env, url);
  const maxKeys = Math.max(
    100,
    Math.min(1000, parsePositiveInt(url.searchParams.get("max_keys"), 1000)),
  );
  const maxLookbackDays = Math.max(
    0,
    Math.min(
      R2_HISTORY_DAYS_MAX_LOOKBACK_DAYS,
      parseNonNegativeInt(
        url.searchParams.get("max_days"),
        R2_HISTORY_DAYS_DEFAULT_MAX_LOOKBACK_DAYS,
      ),
    ),
  );
  const strictManifests = String(url.searchParams.get("strict_manifests") || "").trim().toLowerCase() === "true";

  const bucket = resolveR2HistoryBucket(env);
  const r2 = resolveR2Config(env, bucket);
  if (!hasRequiredR2Config(r2)) {
    throw new Error("Missing R2 config for history days API (endpoint/bucket/region/access credentials)");
  }

  const observationOnly = layoutConfig.readVersion.version === "v3";
  const observationsPrefix = layoutConfig.observationsPrefix;
  const aqilevelsPrefix = layoutConfig.aqilevelsPrefix;
  const indexPrefix = layoutConfig.indexPrefix;
  const indexKeys = {
    observations: buildR2HistoryReadIndexKey(layoutConfig, "observations"),
    ...(observationOnly ? {} : { aqilevels: buildR2HistoryReadIndexKey(layoutConfig, "aqilevels") }),
  };
  const todayDay = new Date().toISOString().slice(0, 10);
  const domainSources = {};
  const warnings = [];
  let observations;
  let aqilevels;

  try {
    observations = compactHistoryIndexDomain(normalizeR2HistoryMetricsIndex(
      layoutConfig,
      "observations",
      await readSelectedObservationMetricsIndex({ r2, layoutConfig, maxLookbackDays, todayDay }),
      maxLookbackDays,
    ));
    domainSources.observations = "cloudflare_r2_history_index";
  } catch (error) {
    if (observationOnly) throw error;
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`observations index unavailable for ${layoutConfig.observations.label}: attempted ${indexKeys.observations}; ${message}; scanning ${observationsPrefix} only (no cross-generation fallback).`);
    observations = await listCommittedDaysForDomain({
      r2,
      domainPrefix: observationsPrefix,
      maxKeys,
      maxLookbackDays,
      strictManifests,
    });
    domainSources.observations = "cloudflare_r2_manifest_scan";
  }

  if (!observationOnly) {
    try {
      aqilevels = compactHistoryIndexDomain(normalizeR2HistoryMetricsIndex(
        layoutConfig,
        "aqilevels",
        await readR2HistoryIndex({
          r2,
          indexKey: indexKeys.aqilevels,
          domain: "aqilevels",
          maxLookbackDays,
          todayDay,
        }),
      ));
      domainSources.aqilevels = "cloudflare_r2_history_index";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`aqilevels index unavailable for ${layoutConfig.aqilevels.label}: attempted ${indexKeys.aqilevels}; ${message}; scanning ${aqilevelsPrefix} only (no cross-generation fallback).`);
      aqilevels = await listCommittedDaysForDomain({
        r2,
        domainPrefix: aqilevelsPrefix,
        maxKeys,
        maxLookbackDays,
        strictManifests,
      });
      domainSources.aqilevels = "cloudflare_r2_manifest_scan";
    }
  }

  const source = observationOnly ? domainSources.observations : domainSources.observations === domainSources.aqilevels
    ? domainSources.observations
    : "mixed";

  return {
    bucket,
    max_keys: maxKeys,
    max_days: maxLookbackDays,
    prefixes: {
      observations: observationsPrefix,
      ...(observationOnly ? {} : { aqilevels: aqilevelsPrefix }),
    },
    domains: {
      observations,
      ...(observationOnly ? {} : { aqilevels }),
    },
    source,
    sources: domainSources,
    read_version: layoutConfig.readVersion.version,
    read_version_label: layoutConfig.readVersion.label,
    read_version_source: layoutConfig.readVersion.source,
    read_version_warning: layoutConfig.readVersion.warning,
    index_prefix: indexPrefix,
    domain_versions: {
      observations: layoutConfig.observations.version,
      ...(observationOnly ? {} : { aqilevels: layoutConfig.aqilevels.version }),
    },
    domain_version_labels: {
      observations: layoutConfig.observations.label,
      ...(observationOnly ? {} : { aqilevels: layoutConfig.aqilevels.label }),
    },
    domain_status: {
      observations: layoutConfig.observations.status,
      ...(observationOnly ? {} : { aqilevels: layoutConfig.aqilevels.status }),
    },
    index_prefixes: {
      observations: layoutConfig.observations.indexPrefix,
      ...(observationOnly ? {} : { aqilevels: layoutConfig.aqilevels.indexPrefix }),
    },
    index_keys: indexKeys,
    warnings,
    strict_manifests: strictManifests,
  };
}

async function fetchR2HistoryCounts(env, url) {
  const layoutConfig = resolveR2HistoryLayoutConfig(env, url);
  const grainRaw = String(url.searchParams.get("grain") || "day").trim().toLowerCase();
  const grain = SUPPORTED_R2_HISTORY_COUNT_GRAINS.has(grainRaw) ? grainRaw : "day";
  const todayDay = new Date().toISOString().slice(0, 10);
  const defaultToDay = todayDay;
  const requestedToDay = parseIsoDay(url.searchParams.get("to_day"));
  const requestedFromDay = parseIsoDay(url.searchParams.get("from_day"));
  const toDay = requestedToDay || defaultToDay;
  const defaultFromDay = addIsoDays(toDay, -1 * (R2_HISTORY_COUNTS_DEFAULT_RANGE_DAYS - 1));
  const fromDay = requestedFromDay || defaultFromDay;
  if (!fromDay || !toDay || fromDay > toDay) {
    throw new Error("Invalid from_day/to_day for R2 history counts");
  }

  const rangeDayCount = countInclusiveDays(fromDay, toDay);
  if (rangeDayCount <= 0 || rangeDayCount > R2_HISTORY_COUNTS_MAX_RANGE_DAYS) {
    throw new Error(
      `R2 history counts range must be between 1 and ${R2_HISTORY_COUNTS_MAX_RANGE_DAYS} days`,
    );
  }

  const connectorIds = parseConnectorIds(url.searchParams.get("connector_ids") || "");
  const bucket = resolveR2HistoryBucket(env);
  const r2 = resolveR2Config(env, bucket);
  if (!hasRequiredR2Config(r2)) {
    throw new Error("Missing R2 config for history counts API (endpoint/bucket/region/access credentials)");
  }

  const observationOnly = layoutConfig.readVersion.version === "v3";
  const indexPrefix = layoutConfig.indexPrefix;
  const indexKeys = {
    observations: buildR2HistoryReadIndexKey(layoutConfig, "observations"),
    ...(observationOnly ? {} : { aqilevels: buildR2HistoryReadIndexKey(layoutConfig, "aqilevels") }),
  };
  const warnings = [];
  let observations = compactHistoryIndexDomain(null);
  let aqilevels = observationOnly ? null : compactHistoryIndexDomain(null);
  let indexError = null;
  try {
    observations = compactHistoryIndexDomain(normalizeR2HistoryMetricsIndex(
      layoutConfig,
      "observations",
      await readSelectedObservationMetricsIndex({ r2, layoutConfig, maxLookbackDays: 0, todayDay }),
    ));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    indexError = indexError || message;
    warnings.push(`observations index unavailable for ${layoutConfig.observations.label}: ${message}`);
  }
  if (!observationOnly) {
    try {
      aqilevels = compactHistoryIndexDomain(normalizeR2HistoryMetricsIndex(
        layoutConfig,
        "aqilevels",
        await readR2HistoryIndex({
          r2,
          indexKey: indexKeys.aqilevels,
          domain: "aqilevels",
          maxLookbackDays: 0,
          todayDay,
        }),
      ));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      indexError = indexError || message;
      warnings.push(`aqilevels index unavailable for ${layoutConfig.aqilevels.label}: ${message}`);
    }
  }

  const observationsDiagnostics = {
    first_day_summary_fields: firstDaySummaryFieldNames(observations, fromDay, toDay),
    ...connectorRowCountDiagnostics(observations, fromDay, toDay),
  };
  const aqilevelsDiagnostics = observationOnly ? null : {
    first_day_summary_fields: firstDaySummaryFieldNames(aqilevels, fromDay, toDay),
    ...connectorRowCountDiagnostics(aqilevels, fromDay, toDay),
  };

  if (layoutConfig.observations.payloadShape === "history_v2_connector_summaries") {
    if (
      observationsDiagnostics.day_summary_count_in_range > 0
      && observationsDiagnostics.connector_array_day_count === 0
    ) {
      warnings.push(
        `observations ${layoutConfig.readVersion.label} latest index ${indexKeys.observations} does not include day_summaries[].connectors row-count summaries; rebuild the v2 latest index before using connector row-count charts.`,
      );
    }
  }
  if (
    !observationOnly && layoutConfig.aqilevels.version === "v2"
    && aqilevelsDiagnostics.day_summary_count_in_range > 0
    && aqilevelsDiagnostics.connector_array_day_count === 0
  ) {
    warnings.push(
      `aqilevels ${layoutConfig.aqilevels.label} latest index ${indexKeys.aqilevels} does not include day_summaries[].connectors row-count summaries; rebuild the v2 latest index before using connector row-count charts.`,
    );
  }

  const aggregated = aggregateR2HistoryConnectorCounts({
    observationsDomain: observations,
    aqilevelsDomain: aqilevels,
    fromDay,
    toDay,
    grain,
    connectorIds,
  });

  return {
    bucket,
    from_day_utc: fromDay,
    to_day_utc: toDay,
    grain,
    connector_ids_requested: connectorIds,
    source: indexError ? "cloudflare_r2_history_index_unavailable" : "cloudflare_r2_history_index",
    error: indexError,
    warnings,
    ...(observationOnly ? {
      connector_evidence_complete: !indexError && connectorIds.length === 0,
    } : {}),
    read_version: layoutConfig.readVersion.version,
    read_version_label: layoutConfig.readVersion.label,
    read_version_source: layoutConfig.readVersion.source,
    read_version_warning: layoutConfig.readVersion.warning,
    index_prefix: indexPrefix,
    domain_versions: {
      observations: layoutConfig.observations.version,
      ...(observationOnly ? {} : { aqilevels: layoutConfig.aqilevels.version }),
    },
    domain_version_labels: {
      observations: layoutConfig.observations.label,
      ...(observationOnly ? {} : { aqilevels: layoutConfig.aqilevels.label }),
    },
    domain_status: {
      observations: layoutConfig.observations.status,
      ...(observationOnly ? {} : { aqilevels: layoutConfig.aqilevels.status }),
    },
    index_prefixes: {
      observations: layoutConfig.observations.indexPrefix,
      ...(observationOnly ? {} : { aqilevels: layoutConfig.aqilevels.indexPrefix }),
    },
    index_keys: indexKeys,
    domains: {
      observations: {
        generated_at: observations.generated_at,
        min_day_utc: observations.min_day_utc,
        max_day_utc: observations.max_day_utc,
        day_count: observations.day_count,
        total_rows: observations.total_rows,
        ...observationsDiagnostics,
      },
      ...(observationOnly ? {} : { aqilevels: {
        generated_at: aqilevels.generated_at,
        min_day_utc: aqilevels.min_day_utc,
        max_day_utc: aqilevels.max_day_utc,
        day_count: aqilevels.day_count,
        total_rows: aqilevels.total_rows,
        ...aqilevelsDiagnostics,
      } }),
    },
    ...aggregated,
  };
}

async function fetchDbSizeRowsForSource(env, source, lookbackDays) {
  const publicSchema = String(env.UK_AQ_PUBLIC_SCHEMA || "uk_aq_public").trim() || "uk_aq_public";
  const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
  const payload = await fetchPostgrestRows({
    baseUrl: source.baseUrl,
    key: source.key,
    publicSchema,
    viewName: "uk_aq_db_size_metrics_hourly",
    select: "bucket_hour,database_label,database_name,size_bytes,oldest_observed_at,recorded_at",
    since,
  });
  return normalizeDbSizeRows(payload, source.label);
}

function normalizeSchemaSizeRows(rows) {
  const normalized = [];

  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      continue;
    }

    const label = String(row.database_label || "").trim().toLowerCase();
    const schemaName = String(row.schema_name || "").trim().toLowerCase();
    if (label !== "obs_aqidb") {
      continue;
    }
    if (!["uk_aq_ops", "uk_aq_core", "uk_aq_raw", "uk_aq_observs", "uk_aq_aqilevels", "public", "other_system"].includes(schemaName)) {
      continue;
    }

    const bucketHour = toIsoOrNull(row.bucket_hour);
    if (!bucketHour) {
      continue;
    }

    const rawSize = Number(row.size_bytes);
    if (!Number.isFinite(rawSize) || rawSize < 0) {
      continue;
    }

    normalized.push({
      bucket_hour: bucketHour,
      database_label: label,
      schema_name: schemaName,
      size_bytes: Math.trunc(rawSize),
      oldest_observed_at: toIsoOrNull(row.oldest_observed_at),
      recorded_at: toIsoOrNull(row.recorded_at),
    });
  }

  normalized.sort((a, b) => {
    const aMs = Date.parse(a.bucket_hour) || 0;
    const bMs = Date.parse(b.bucket_hour) || 0;
    if (aMs !== bMs) {
      return aMs - bMs;
    }
    return a.schema_name.localeCompare(b.schema_name);
  });

  return normalized;
}

function normalizeR2DomainSizeRows(rows) {
  const normalized = [];

  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      continue;
    }

    const domainName = String(row.domain_name || "").trim().toLowerCase();
    if (domainName !== "observations" && domainName !== "aqilevels") {
      continue;
    }

    const bucketHour = toIsoOrNull(row.bucket_hour);
    if (!bucketHour) {
      continue;
    }

    const rawSize = Number(row.size_bytes);
    if (!Number.isFinite(rawSize) || rawSize < 0) {
      continue;
    }

    normalized.push({
      bucket_hour: bucketHour,
      domain_name: domainName,
      size_bytes: Math.trunc(rawSize),
      recorded_at: toIsoOrNull(row.recorded_at),
    });
  }

  normalized.sort((a, b) => {
    const aMs = Date.parse(a.bucket_hour) || 0;
    const bMs = Date.parse(b.bucket_hour) || 0;
    if (aMs !== bMs) {
      return aMs - bMs;
    }
    return a.domain_name.localeCompare(b.domain_name);
  });

  return normalized;
}

async function fetchMetricViewRowsFromSource({
  env,
  lookbackDays,
  sourceLabel,
  sourceUrl,
  sourceKey,
  viewName,
  select,
  normalizeFn,
}) {
  const publicSchema = String(env.UK_AQ_PUBLIC_SCHEMA || "uk_aq_public").trim() || "uk_aq_public";

  if (!sourceUrl || !sourceKey) {
    return { rows: [], warning: `${sourceLabel}: missing source URL or source key` };
  }

  const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
  try {
    const payload = await fetchPostgrestRows({
      baseUrl: sourceUrl,
      key: sourceKey,
      publicSchema,
      viewName,
      select,
      since,
    });
    return { rows: normalizeFn(payload), warning: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { rows: [], warning: `${sourceLabel}/${viewName}: ${message}` };
  }
}

async function fetchPostgrestRows({
  baseUrl,
  key,
  publicSchema,
  viewName,
  select,
  since,
}) {
  const normalizedBaseUrl = String(baseUrl || "").replace(/\/$/, "");
  const allRows = [];
  let offset = 0;

  for (let page = 0; page < POSTGREST_MAX_PAGES; page += 1) {
    const query = new URLSearchParams({
      select,
      bucket_hour: `gte.${since}`,
      order: "bucket_hour.asc",
      limit: String(POSTGREST_PAGE_SIZE),
      offset: String(offset),
    });
    const response = await fetch(`${normalizedBaseUrl}/rest/v1/${viewName}?${query.toString()}`, {
      method: "GET",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        "Accept-Profile": publicSchema,
        "x-ukaq-egress-caller": "uk_aq_db_size_metrics_api_worker",
      },
    });

    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch (_error) {
      payload = null;
    }

    if (!response.ok) {
      const message =
        (payload &&
          typeof payload === "object" &&
          !Array.isArray(payload) &&
          (payload.message || payload.error_description || payload.error)) ||
        (typeof text === "string" ? text.slice(0, 400) : "") ||
        `HTTP ${response.status}`;
      throw new Error(`Supabase ${viewName} fetch failed (${response.status}): ${String(message)}`);
    }

    if (!Array.isArray(payload)) {
      throw new Error(`Supabase ${viewName} fetch returned non-array payload`);
    }

    allRows.push(...payload);
    if (payload.length < POSTGREST_PAGE_SIZE) {
      return allRows;
    }
    offset += POSTGREST_PAGE_SIZE;
  }

  throw new Error(
    `Supabase ${viewName} fetch exceeded pagination safety cap (${POSTGREST_PAGE_SIZE * POSTGREST_MAX_PAGES} rows)`,
  );
}

async function fetchSchemaSizeRows(env, lookbackDays) {
  const obsAqiUrl = String(env.OBS_AQIDB_SUPABASE_URL || "").trim();
  const obsAqiKey = String(env.OBS_AQIDB_SECRET_KEY || "").trim();
  if (!obsAqiUrl || !obsAqiKey) {
    return { rows: [], warning: "obs_aqidb: missing OBS_AQIDB_SUPABASE_URL or OBS_AQIDB_SECRET_KEY" };
  }
  return fetchMetricViewRowsFromSource({
    env,
    lookbackDays,
    sourceLabel: "obs_aqidb",
    sourceUrl: obsAqiUrl,
    sourceKey: obsAqiKey,
    viewName: "uk_aq_schema_size_metrics_hourly",
    select: "bucket_hour,database_label,schema_name,size_bytes,oldest_observed_at,recorded_at",
    normalizeFn: normalizeSchemaSizeRows,
  });
}

async function fetchR2DomainSizeRows(env, lookbackDays) {
  const ingestUrl = String(env.SUPABASE_URL || "").trim();
  const ingestKey = String(env.SB_SECRET_KEY || "").trim();
  if (!ingestUrl || !ingestKey) {
    return { rows: [], warning: "ingestdb: missing SUPABASE_URL or SB_SECRET_KEY" };
  }
  return fetchMetricViewRowsFromSource({
    env,
    lookbackDays,
    sourceLabel: "ingestdb",
    sourceUrl: ingestUrl,
    sourceKey: ingestKey,
    viewName: "uk_aq_r2_domain_size_metrics_hourly",
    select: "bucket_hour,domain_name,size_bytes,recorded_at",
    normalizeFn: normalizeR2DomainSizeRows,
  });
}

function latestOldestByLabel(rows) {
  const out = {
    ingestdb: null,
    obs_aqidb: null,
  };
  for (const row of rows) {
    const label = row.database_label;
    if (!(label in out)) {
      continue;
    }
    out[label] = row.oldest_observed_at || null;
  }
  return out;
}

async function fetchAllDbSizeRows(env, lookbackDays) {
  const sources = sourceConfigs(env);
  if (sources.length === 0) {
    throw new Error("No DB source credentials configured (SUPABASE/OBS_AQIDB)");
  }

  const rowsBySource = [];
  const sourceErrors = [];

  for (const source of sources) {
    try {
      const rows = await fetchDbSizeRowsForSource(env, source, lookbackDays);
      rowsBySource.push(rows);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sourceErrors.push(`${source.label}: ${message}`);
    }
  }

  const merged = mergeAndSortRows(rowsBySource);
  if (merged.length === 0 && sourceErrors.length > 0) {
    throw new Error(sourceErrors.join("; "));
  }

  return {
    rows: merged,
    warning: sourceErrors.length > 0 ? sourceErrors.join("; ") : null,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const dbSizePaths = new Set(["/", "/db-size-metrics", "/v1/db-size-metrics"]);
    const r2HistoryDaysPaths = new Set(["/r2-history-days", "/v1/r2-history-days"]);
    const r2HistoryCountsPaths = new Set(["/r2-history-counts", "/v1/r2-history-counts"]);
    const isDbSizePath = dbSizePaths.has(url.pathname);
    const isR2HistoryDaysPath = r2HistoryDaysPaths.has(url.pathname);
    const isR2HistoryCountsPath = r2HistoryCountsPaths.has(url.pathname);

    if (!isDbSizePath && !isR2HistoryDaysPath && !isR2HistoryCountsPath) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    if (!isAuthorized(request, env)) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    if (isR2HistoryDaysPath) {
      try {
        const result = await fetchR2HistoryDays(env, url);
        return jsonResponse({
          generated_at: new Date().toISOString(),
          ...result,
        });
      } catch (error) {
        if (error instanceof HistoryReadVersionError) {
          return jsonResponse({ error: error.code, message: error.message }, error.status);
        }
        const message = error instanceof Error ? error.message : String(error);
        return jsonResponse(
          {
            generated_at: new Date().toISOString(),
            bucket: null,
            max_keys: null,
            max_days: null,
            prefixes: {
              observations: null,
              aqilevels: null,
            },
            domains: {
              observations: {
                days: [],
                min_day_utc: null,
                max_day_utc: null,
                day_count: 0,
              },
              aqilevels: {
                days: [],
                min_day_utc: null,
                max_day_utc: null,
                day_count: 0,
              },
            },
            source: "cloudflare_r2_manifest_scan",
            error: message,
          },
          500,
        );
      }
    }

    if (isR2HistoryCountsPath) {
      try {
        const result = await fetchR2HistoryCounts(env, url);
        return jsonResponse({
          generated_at: new Date().toISOString(),
          ...result,
        });
      } catch (error) {
        if (error instanceof HistoryReadVersionError) {
          return jsonResponse({ error: error.code, message: error.message }, error.status);
        }
        const message = error instanceof Error ? error.message : String(error);
        return jsonResponse(
          {
            generated_at: new Date().toISOString(),
            bucket: null,
            from_day_utc: null,
            to_day_utc: null,
            grain: null,
            connector_ids_requested: [],
            bucket_count: 0,
            range_day_count: 0,
            connectors: [],
            source: "cloudflare_r2_history_index",
            error: message,
          },
          500,
        );
      }
    }

    const requestedLookback = parsePositiveInt(url.searchParams.get("lookback_days"), DEFAULT_LOOKBACK_DAYS);
    const lookbackDays = Math.max(1, Math.min(MAX_LOOKBACK_DAYS, requestedLookback));

    try {
      const result = await fetchAllDbSizeRows(env, lookbackDays);
      const schemaResult = await fetchSchemaSizeRows(env, lookbackDays);
      const r2DomainResult = await fetchR2DomainSizeRows(env, lookbackDays);
      return jsonResponse({
        generated_at: new Date().toISOString(),
        lookback_days: lookbackDays,
        db_size_metrics: result.rows,
        schema_size_metrics: schemaResult.rows,
        r2_domain_size_metrics: r2DomainResult.rows,
        oldest_by_label: latestOldestByLabel(result.rows),
        db_size_metrics_error: result.warning,
        schema_size_metrics_error: schemaResult.warning,
        r2_domain_size_metrics_error: r2DomainResult.warning,
        source: "multidb_uk_aq_public.uk_aq_db_size_metrics_hourly",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return jsonResponse(
        {
          generated_at: new Date().toISOString(),
          lookback_days: lookbackDays,
          db_size_metrics: [],
          schema_size_metrics: [],
          r2_domain_size_metrics: [],
          oldest_by_label: {
            ingestdb: null,
            obs_aqidb: null,
          },
          db_size_metrics_error: message,
          schema_size_metrics_error: null,
          r2_domain_size_metrics_error: null,
        },
        500,
      );
    }
  },
};

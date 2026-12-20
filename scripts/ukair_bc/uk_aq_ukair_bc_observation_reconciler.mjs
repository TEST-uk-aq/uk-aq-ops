#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "pg";

import {
  UKAIR_BC_HISTORY_START_DAY,
  UKAIR_BC_PROPERTIES,
  normalizeSiteRef,
  normalizeUkaRef,
  requiredBlackCarbonAnnualSourceYears,
  routeBlackCarbonSelectedScopes,
  sha256Hex,
} from "./uk_air_black_carbon_source.mjs";
import { buildUkAirBlackCarbonAtomUrl } from "./uk_air_black_carbon_atom.mjs";
import { buildUkAirBlackCarbonAnnualUrl } from "./uk_air_black_carbon_csv.mjs";
import { acquireBlackCarbonSource } from "./uk_air_black_carbon_atom_acquisition.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RECONCILER_PATH = fileURLToPath(import.meta.url);
const REPOSITORY_ROOT = path.resolve(SCRIPT_DIR, "../..");
const LOCK_COORDINATOR_PATH = path.join(
  REPOSITORY_ROOT,
  "scripts/operations/uk_aq_with_observations_global_operation_lock.mjs",
);
const LOCKED_RECONCILER_PATH = path.join(
  SCRIPT_DIR,
  "uk_aq_ukair_bc_observation_reconciler_locked.mjs",
);
const LOCK_OWNER = "ukair_bc_observation_reconciler";
const REPORT_SCOPE_SAMPLE_LIMIT = 200;
const MAX_DOWNLOAD_CONCURRENCY = 3;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_DOWNLOAD_RETRIES = 3;
const DEFAULT_DAILY_HORIZON_DAYS = 14;
export const UKAIR_BC_CSV_CUTOVER_DAY = "2026-12-12";
const ALL_UTC_HOURS = Object.freeze(Array.from({ length: 24 }, (_, hour) => hour));

function usage() {
  return [
    "Usage:",
    "  node scripts/ukair_bc/uk_aq_ukair_bc_observation_reconciler.mjs --mode <selected|range|year|backfill|daily> [options]",
    "",
    "Selection:",
    "  --from <YYYY-MM-DD>        Required for selected/range mode",
    "  --to <YYYY-MM-DD>          Required for selected/range; optional backfill/daily end",
    "  --year <YYYY>              Required for year mode",
    "  --horizon-days <n>         Daily correction horizon (default: 14; clipped at 2026-12-12)",
    "  --source <csv|xml>         Explicit source required for ranges before 2026-12-12; CSV only from cutover",
    "                             Split ranges crossing 2026-12-12 into separate selections",
    "  --station <UKAxxxxx,...>   Repeatable/comma-separated station narrowing",
    "  --property <bc|uv370,...>  Repeatable/comma-separated; default both",
    "",
    "Execution:",
    "  --dry-run                  Acquire, pin, parse and report without R2 access (default)",
    "  --apply                    Enter the shared global lock and reconcile canonical R2",
    "  --environment <TEST|LIVE>  Required target identity; must match UK_AQ_ENV_NAME",
    "  --run-id <id>              Optional stable run identity",
    "  --evidence-root <path>     Parent directory for run evidence (default: tmp/...)",
    "  --download-concurrency <n> Concurrent annual source requests (default and maximum: 3)",
    "  --download-timeout-ms <n>  Per-attempt timeout (default: 60000)",
    "  --download-retries <n>     Total attempts for retryable failures (default: 3)",
    "  -h, --help                 Show this help",
  ].join("\n");
}

function requireValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePositiveInteger(raw, flag, { min = 1, max = 100_000 } = {}) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${flag} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function normalizeDay(raw, flag) {
  const value = String(raw || "").trim();
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${flag} must be a valid YYYY-MM-DD UTC day`);
  }
  return value;
}

function addCsvValues(target, raw) {
  for (const value of String(raw || "").split(",")) {
    const normalized = value.trim();
    if (normalized) target.push(normalized);
  }
}

function yesterdayUtc(now = new Date()) {
  return new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() - 1,
  )).toISOString().slice(0, 10);
}

function shiftDay(dayUtc, offsetDays) {
  return new Date(Date.parse(`${dayUtc}T00:00:00.000Z`) + offsetDays * 86_400_000)
    .toISOString().slice(0, 10);
}

export function parseReconcilerArgs(argv, { now = new Date() } = {}) {
  const args = {
    mode: "",
    sourceFormat: "",
    currentYear: now.getUTCFullYear(),
    fromDay: "",
    toDay: "",
    year: null,
    horizonDays: DEFAULT_DAILY_HORIZON_DAYS,
    stationRefs: [],
    properties: [],
    apply: false,
    sawDryRun: false,
    environment: "",
    runId: "",
    evidenceRoot: path.join(REPOSITORY_ROOT, "tmp/ukair_bc_observation_reconciler"),
    downloadConcurrency: MAX_DOWNLOAD_CONCURRENCY,
    downloadTimeoutMs: DEFAULT_DOWNLOAD_TIMEOUT_MS,
    downloadRetries: DEFAULT_DOWNLOAD_RETRIES,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") return Object.freeze({ help: true });
    if (flag === "--mode") args.mode = requireValue(argv, index++, flag).toLowerCase();
    else if (flag === "--source") {
      if (args.sourceFormat) throw new Error("--source may be supplied only once");
      args.sourceFormat = requireValue(argv, index++, flag).toLowerCase();
      if (!["csv", "xml"].includes(args.sourceFormat)) throw new Error("--source must be csv or xml");
    }
    else if (flag === "--from") args.fromDay = normalizeDay(requireValue(argv, index++, flag), flag);
    else if (flag === "--to") args.toDay = normalizeDay(requireValue(argv, index++, flag), flag);
    else if (flag === "--year") {
      args.year = parsePositiveInteger(requireValue(argv, index++, flag), flag, { min: 2020, max: 9999 });
    } else if (flag === "--horizon-days") {
      args.horizonDays = parsePositiveInteger(requireValue(argv, index++, flag), flag, { min: 1, max: 3660 });
    } else if (flag === "--station") addCsvValues(args.stationRefs, requireValue(argv, index++, flag));
    else if (flag === "--property") addCsvValues(args.properties, requireValue(argv, index++, flag));
    else if (flag === "--apply") args.apply = true;
    else if (flag === "--dry-run") args.sawDryRun = true;
    else if (flag === "--environment") {
      if (args.environment) throw new Error("--environment may be supplied only once");
      args.environment = requireValue(argv, index++, flag).trim().toUpperCase();
    }
    else if (flag === "--run-id") args.runId = requireValue(argv, index++, flag);
    else if (flag === "--evidence-root") args.evidenceRoot = path.resolve(requireValue(argv, index++, flag));
    else if (flag === "--download-concurrency") {
      args.downloadConcurrency = parsePositiveInteger(requireValue(argv, index++, flag), flag, { min: 1, max: MAX_DOWNLOAD_CONCURRENCY });
    } else if (flag === "--download-timeout-ms") {
      args.downloadTimeoutMs = parsePositiveInteger(requireValue(argv, index++, flag), flag, { min: 1_000, max: 600_000 });
    } else if (flag === "--download-retries") {
      args.downloadRetries = parsePositiveInteger(requireValue(argv, index++, flag), flag, { min: 1, max: 10 });
    } else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!args.mode || !["selected", "range", "year", "backfill", "daily"].includes(args.mode)) {
    throw new Error("--mode must be selected, range, year, backfill or daily");
  }
  if (!["TEST", "LIVE"].includes(args.environment)) {
    throw new Error("--environment must explicitly be TEST or LIVE");
  }
  if (args.apply && args.sawDryRun) throw new Error("Use either --apply or --dry-run, not both");
  args.stationRefs = [...new Set(args.stationRefs.map((value) => normalizeUkaRef(value)))].sort();
  args.properties = args.properties.length
    ? [...new Set(args.properties.map((value) => {
        const property = value.trim().toLowerCase();
        if (!UKAIR_BC_PROPERTIES.includes(property)) {
          throw new Error("--property must be bc or uv370");
        }
        return property;
      }))].sort()
    : [...UKAIR_BC_PROPERTIES];
  const defaultEnd = yesterdayUtc(now);
  if (args.mode === "selected" || args.mode === "range") {
    if (!args.fromDay || !args.toDay) throw new Error(`${args.mode} mode requires --from and --to`);
    if (args.mode === "selected" && !args.stationRefs.length) {
      throw new Error("selected mode requires at least one --station");
    }
  } else if (args.mode === "year") {
    if (!args.year) throw new Error("year mode requires --year");
    const currentYear = now.getUTCFullYear();
    if (args.year > currentYear) throw new Error("year mode cannot select a future year");
    args.fromDay = `${args.year}-01-01`;
    args.toDay = args.year === currentYear ? defaultEnd : `${args.year}-12-31`;
  } else if (args.mode === "backfill") {
    if (args.fromDay || args.year) throw new Error("backfill mode always begins at 2020-01-01");
    args.fromDay = UKAIR_BC_HISTORY_START_DAY;
    args.toDay ||= defaultEnd;
  } else if (args.mode === "daily") {
    if (args.fromDay || args.year) throw new Error("daily mode derives --from from --horizon-days");
    args.toDay ||= defaultEnd;
    if (args.sourceFormat && args.sourceFormat !== "csv") throw new Error("Daily mode requires CSV");
    if (args.toDay < UKAIR_BC_CSV_CUTOVER_DAY || args.toDay > defaultEnd) {
      throw new Error("Daily mode requires a completed UTC day on or after 2026-12-12");
    }
    args.fromDay = shiftDay(args.toDay, -(args.horizonDays - 1));
    if (args.fromDay < UKAIR_BC_CSV_CUTOVER_DAY) args.fromDay = UKAIR_BC_CSV_CUTOVER_DAY;
  }
  if (args.fromDay < UKAIR_BC_HISTORY_START_DAY) {
    throw new Error(`Canonical Black Carbon history cannot begin before ${UKAIR_BC_HISTORY_START_DAY}`);
  }
  if (args.toDay < args.fromDay) throw new Error("--to must not be earlier than --from");
  if (args.toDay > new Date(now).toISOString().slice(0, 10)) {
    throw new Error("Selected date range cannot extend into the future");
  }
  if (args.fromDay < UKAIR_BC_CSV_CUTOVER_DAY) {
    if (args.toDay >= UKAIR_BC_CSV_CUTOVER_DAY) {
      throw new Error("Range crosses 2026-12-12 UTC: split into a range ending 2026-12-11 with explicit --source csv or xml, and a CSV range starting 2026-12-12");
    }
    if (!args.sourceFormat) throw new Error("Pre-cutover reconciliation requires explicit --source csv or xml");
  } else {
    if (args.sourceFormat === "xml") throw new Error("From 2026-12-12 UTC only CSV is authoritative");
    args.sourceFormat = "csv";
  }
  args.runId ||= `ukair-bc-${new Date(now).toISOString().replace(/[-:.TZ]/g, "")}-${randomUUID()}`;
  if (!/^[A-Za-z0-9._:-]{8,200}$/.test(args.runId)) {
    throw new Error("--run-id contains unsupported characters or is too short/long");
  }
  return Object.freeze({ ...args, help: false, apply: args.apply === true });
}

export function daysInclusive(fromDay, toDay) {
  const days = [];
  const end = Date.parse(`${toDay}T00:00:00.000Z`);
  for (
    let current = Date.parse(`${fromDay}T00:00:00.000Z`);
    current <= end;
    current += 86_400_000
  ) {
    days.push(new Date(current).toISOString().slice(0, 10));
  }
  return days;
}

export function buildBackfillYearRanges(toDay) {
  const normalizedToDay = normalizeDay(toDay, "--to");
  if (normalizedToDay < UKAIR_BC_HISTORY_START_DAY) {
    throw new Error(`Backfill cannot end before ${UKAIR_BC_HISTORY_START_DAY}`);
  }
  const ranges = [];
  const firstYear = Number(UKAIR_BC_HISTORY_START_DAY.slice(0, 4));
  const finalYear = Number(normalizedToDay.slice(0, 4));
  for (let year = firstYear; year <= finalYear; year += 1) {
    ranges.push(Object.freeze({
      year,
      from_day: year === firstYear ? UKAIR_BC_HISTORY_START_DAY : `${year}-01-01`,
      to_day: year === finalYear ? normalizedToDay : `${year}-12-31`,
    }));
  }
  return Object.freeze(ranges);
}

function requiredDatabaseUrl(env) {
  const value = String(env.SUPABASE_DB_URL || "").trim();
  if (!value) throw new Error("SUPABASE_DB_URL is required");
  if (env.UK_AQ_INGEST_DATABASE_URL && String(env.UK_AQ_INGEST_DATABASE_URL).trim() !== value) {
    throw new Error("Conflicting ingest database URLs");
  }
  if (env.DATABASE_URL && String(env.DATABASE_URL).trim() !== value) {
    throw new Error("Conflicting database URLs");
  }
  const supabaseUrl = new URL(String(env.SUPABASE_URL || "").trim());
  const projectRef = /^([a-z0-9]+)\.supabase\.co$/.exec(supabaseUrl.hostname)?.[1];
  const database = new URL(value);
  if (!projectRef || supabaseUrl.protocol !== "https:" ||
      !["postgres:", "postgresql:"].includes(database.protocol) ||
      !(database.username === `postgres.${projectRef}` ||
        database.hostname === `db.${projectRef}.supabase.co`)) {
    throw new Error("SUPABASE_DB_URL does not match the configured SUPABASE_URL project");
  }
  return value;
}

function parseRawPayload(value) {
  if (!value) return {};
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("ukair_bc_station_refs.raw_payload is not valid JSON");
  }
}

export async function resolveBlackCarbonMetadata(client, { stationRefs, properties }) {
  const connectorResult = await client.query(
    `select id::integer as id, connector_code from uk_aq_core.connectors where connector_code = $1`,
    ["ukair_bc"],
  );
  if (connectorResult.rows.length !== 1) {
    throw new Error(`Expected exactly one ukair_bc connector, found ${connectorResult.rows.length}`);
  }
  const connectorId = Number(connectorResult.rows[0].id);
  const stationResult = await client.query(
    `
select
  s.id::bigint::text as station_id,
  upper(btrim(s.station_ref)) as uk_air_ref,
  s.service_ref,
  nullif(upper(btrim(b.uk_air_ref)), '') as bridge_uk_air_ref,
  nullif(upper(btrim(b.site_ref)), '') as site_ref,
  b.source_snapshot_at,
  b.raw_payload
from uk_aq_core.stations s
left join uk_aq_raw.ukair_bc_station_refs b on b.station_id = s.id
where s.connector_id = $1::integer
  and s.service_ref = 'ukair_bc'
order by upper(btrim(s.station_ref)), s.id
`,
    [connectorId],
  );
  const stationByRef = new Map();
  for (const row of stationResult.rows) {
    const ukAirRef = normalizeUkaRef(row.uk_air_ref, "canonical station_ref");
    if (stationByRef.has(ukAirRef)) throw new Error(`Duplicate canonical station ${ukAirRef}`);
    if ((row.bridge_uk_air_ref || row.site_ref) && row.bridge_uk_air_ref !== ukAirRef) {
      throw new Error(`Routing bridge contradicts canonical station ${ukAirRef}`);
    }
    const stationId = Number(row.station_id);
    if (!Number.isSafeInteger(stationId) || stationId <= 0) {
      throw new Error(`Canonical station ID is invalid for ${ukAirRef}`);
    }
    stationByRef.set(ukAirRef, {
      station_id: stationId,
      uk_air_ref: ukAirRef,
      site_ref: row.site_ref || null,
      source_snapshot_at: row.source_snapshot_at,
      raw_payload: parseRawPayload(row.raw_payload),
      timeseries: new Map(),
    });
  }
  const timeseriesResult = await client.query(
    `
select
  t.id::integer as timeseries_id,
  t.station_id::bigint::text as station_id,
  t.connector_id::integer as connector_id,
  t.service_ref,
  t.timeseries_ref,
  t.uom,
  lower(btrim(op.code)) as pollutant_code
from uk_aq_core.timeseries t
join uk_aq_core.phenomena p on p.id = t.phenomenon_id
join uk_aq_core.observed_properties op on op.id = p.observed_property_id
where t.connector_id = $1::integer
  and t.service_ref = 'ukair_bc'
  and lower(btrim(op.code)) = any($2::text[])
order by t.station_id, lower(btrim(op.code)), t.id
`,
    [connectorId, properties],
  );
  const stationById = new Map([...stationByRef.values()].map((station) => [station.station_id, station]));
  for (const row of timeseriesResult.rows) {
    const station = stationById.get(Number(row.station_id));
    if (!station) throw new Error(`Black Carbon timeseries has unknown station_id=${row.station_id}`);
    const property = String(row.pollutant_code || "").trim().toLowerCase();
    if (!properties.includes(property)) continue;
    if (station.timeseries.has(property)) {
      throw new Error(`Ambiguous ${property} timeseries mapping for ${station.uk_air_ref}`);
    }
    const expectedRef = `${station.uk_air_ref}:${property}`;
    const timeseriesId = Number(row.timeseries_id);
    if (
      row.connector_id !== connectorId || row.service_ref !== "ukair_bc" ||
      row.timeseries_ref !== expectedRef || String(row.uom || "").trim() !== "ug/m3" ||
      !Number.isSafeInteger(timeseriesId) || timeseriesId <= 0
    ) {
      throw new Error(`Contradictory canonical timeseries mapping for ${expectedRef}`);
    }
    station.timeseries.set(property, {
      timeseries_id: timeseriesId,
      timeseries_ref: expectedRef,
      pollutant_code: property,
    });
  }
  const requestedRefs = stationRefs.length ? stationRefs : [...stationByRef.values()]
    .filter((station) => station.timeseries.size > 0)
    .map((station) => station.uk_air_ref);
  const missingRequested = requestedRefs.filter((ref) => !stationByRef.has(ref));
  if (missingRequested.length) {
    throw new Error(`Selected canonical stations are missing: ${missingRequested.join(",")}`);
  }
  const selectedStations = requestedRefs.map((ref) => stationByRef.get(ref));
  if (!selectedStations.length) throw new Error("No canonical ukair_bc stations were resolved");
  return Object.freeze({
    connector_id: connectorId,
    selected_stations: Object.freeze(selectedStations),
    all_station_count: stationByRef.size,
    acquisition_ineligible_stations: Object.freeze(
      [...stationByRef.values()]
        .filter((station) => !station.site_ref)
        .map((station) => station.uk_air_ref)
        .sort(),
    ),
  });
}

function sourceIdentity(ukAirRef, year, property) {
  return property ? `${ukAirRef}\u0000${property}\u0000${year}` : `${ukAirRef}\u0000${year}`;
}

function supportingFilesFor(station, property) {
  const values = station.raw_payload?.supporting_files?.[property];
  if (!Array.isArray(values)) return null;
  return new Set(values.map((value) => path.basename(String(value || "")).toUpperCase()));
}

export function planAnnualSourceRequests({
  metadata, properties, requiredYears, fromDay, toDay,
  sourceFormat = "csv", currentYear = new Date().getUTCFullYear(),
}) {
  if (!["csv", "xml"].includes(sourceFormat)) throw new Error("Unsupported Black Carbon source format");
  const requests = [];
  const metadataBlockers = [];
  const siteRefs = new Set();
  const euSiteIds = new Set();
  const csv = sourceFormat === "csv";
  for (const station of metadata.selected_stations) {
    const sourceProperties = properties.filter((property) => station.timeseries.has(property));
    const rawSupportedProperties = station.raw_payload?.supported_properties;
    if (csv && Array.isArray(rawSupportedProperties)) {
      const supportedProperties = rawSupportedProperties.map((value) => String(value).toLowerCase());
      for (const property of properties) {
        if (!station.timeseries.has(property) && supportedProperties.includes(property)) {
          metadataBlockers.push({ uk_air_ref: station.uk_air_ref, source_property: property,
            reason: "source-supported property has no canonical timeseries mapping" });
        }
      }
    }
    if (!sourceProperties.length) continue;
    const catalogueRow = station.raw_payload?.catalogue_row;
    const euSiteId = String(catalogueRow?.["EU Site ID"] || "").trim().toUpperCase();
    const catalogueUka = String(catalogueRow?.["UK-AIR ID"] || "").trim().toUpperCase();
    const contradictoryUka = catalogueUka && catalogueUka !== station.uk_air_ref;
    const unresolvedXmlIdentity = !csv && (!/^[A-Z]{2}[A-Z0-9]{3,20}$/.test(euSiteId) || !catalogueUka);
    if (!station.site_ref || contradictoryUka || unresolvedXmlIdentity) {
      for (const property of sourceProperties) {
        metadataBlockers.push({ uk_air_ref: station.uk_air_ref, source_property: property,
          reason: "authoritative UK-AIR site_ref or catalogue station identity is unresolved or contradictory" });
      }
      continue;
    }
    const siteRef = normalizeSiteRef(station.site_ref);
    if (siteRefs.has(siteRef) || (!csv && euSiteIds.has(euSiteId))) {
      throw new Error(`Ambiguous station routing for ${station.uk_air_ref}/${siteRef}`);
    }
    siteRefs.add(siteRef);
    euSiteIds.add(euSiteId);
    for (const sourceYear of requiredYears) {
      const common = {
        source_format: sourceFormat, uk_air_ref: station.uk_air_ref, site_ref: siteRef,
        source_year: sourceYear, station_id: station.station_id, from_day: fromDay, to_day: toDay,
      };
      if (!csv) {
        requests.push({ ...common, identity: sourceIdentity(station.uk_air_ref, sourceYear),
          source_url: buildUkAirBlackCarbonAtomUrl({ siteRef, sourceYear }),
          eu_site_id: euSiteId, source_properties: sourceProperties });
        continue;
      }
      for (const property of sourceProperties) {
        const sourceUrl = buildUkAirBlackCarbonAnnualUrl({ siteRef, sourceProperty: property, sourceYear });
        const supportingFiles = supportingFilesFor(station, property);
        const filename = path.basename(new URL(sourceUrl).pathname).toUpperCase();
        const expectedFile = supportingFiles?.has(filename) ?? null;
        // An omitted listing is not proof of absence. An explicit pre-cutover
        // historical selection can use a corroborating HTTP 404/410 only when
        // the bridge contains a valid property listing recorded after that year.
        const filenamePrefix = filename.slice(0, -8);
        const hasHistoricalListing = Boolean(
          catalogueUka === station.uk_air_ref && supportingFiles?.size > 0 && [...supportingFiles].every((file) =>
            file.startsWith(filenamePrefix) && /^\d{4}\.CSV$/.test(file.slice(filenamePrefix.length))) &&
          Date.parse(station.source_snapshot_at) >= Date.UTC(sourceYear + 1, 0, 1),
        );
        requests.push({ ...common, identity: sourceIdentity(station.uk_air_ref, sourceYear, property),
          source_url: sourceUrl, source_property: property, source_properties: [property],
          expected_file: expectedFile,
          historical_absence_eligible: Boolean(toDay && toDay < UKAIR_BC_CSV_CUTOVER_DAY &&
            sourceYear < currentYear && expectedFile === false && hasHistoricalListing),
        });
      }
    }
  }
  return { requests, metadataBlockers, sourceFormat };
}

async function mapLimit(values, limit, mapper) {
  const results = new Array(values.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < values.length) {
      const index = cursor++;
      results[index] = await mapper(values[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return results;
}

export function classifySourceAcquisitionFailure(request, httpStatus, currentYear) {
  if (request.source_format !== "csv" || request.expected_file === true || ![404, 410].includes(httpStatus)) {
    return "failed";
  }
  if (request.from_day >= UKAIR_BC_CSV_CUTOVER_DAY) return "temporary_absence";
  if (request.to_day < UKAIR_BC_CSV_CUTOVER_DAY && request.expected_file === false &&
      request.historical_absence_eligible === true) {
    return "expected_absence";
  }
  return request.source_year === currentYear ? "temporary_absence" : "failed";
}

async function acquireAndParseSources({ requests, args, runDir }) {
  const cacheDirectory = args.sourceFormat === "csv" ? "tmp/ukair_bc_csv_source_cache" : "tmp/ukair_bc_atom_source_cache";
  const cacheRoot = path.join(REPOSITORY_ROOT, cacheDirectory, args.environment);
  return await mapLimit(requests, args.downloadConcurrency, async (request) => {
    try {
      return await acquireBlackCarbonSource(request, { args, runDir, cacheRoot });
    } catch (error) {
      const status = classifySourceAcquisitionFailure(request, error.httpStatus, args.currentYear);
      return {
        ...request,
        status,
        ...(status === "expected_absence" ? {
          authority: "historical supporting-file catalogue and corroborating official HTTP absence",
        } : {}),
        http_status: error.httpStatus ?? null,
        transferred_byte_size: error.transferBytes || 0,
        attempt_count: error.attemptCount || null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

function summarizeSourceEvidence({ parsed, ...entry }) {
  return {
    ...entry,
    ...(entry.source_format === "csv" ? {
      source_supplied_date: parsed?.get(entry.source_property)?.source_supplied_date ?? null,
    } : {}),
    series: entry.source_properties.map((property) => {
      const series = parsed?.get(property);
      if (!series) return { source_property: property, present: parsed ? false : null };
      const { days, ...evidence } = series;
      if (entry.source_format === "csv") {
        const requestedDates = daysInclusive(shiftDay(entry.from_day, -1), entry.to_day)
          .filter((day) => Number(day.slice(0, 4)) === entry.source_year);
        const representedDates = new Set(evidence.source_date_days);
        evidence.missing_selected_source_dates = requestedDates.filter((day) => !representedDates.has(day));
        const lastDate = requestedDates.at(-1);
        evidence.source_date_lag_days = lastDate && evidence.last_source_date
          ? Math.max(0, (Date.parse(lastDate) - Date.parse(evidence.last_source_date)) / 86_400_000) : null;
      }
      return { ...evidence, present: true };
    }),
  };
}

export function buildDesiredScopes({
  days,
  properties,
  metadata,
  requiredYearsByDay,
  acquisitionPlan,
  acquiredSources,
}) {
  const csv = acquisitionPlan.sourceFormat === "csv";
  const acquiredByIdentity = new Map(acquiredSources.map((entry) => [entry.identity, entry]));
  const blockerByStationProperty = new Map(acquisitionPlan.metadataBlockers.map((blocker) => [
    `${blocker.uk_air_ref}\u0000${blocker.source_property}`,
    blocker.reason,
  ]));
  const scopes = [];
  let invalidSelectedHourCount = 0;
  for (const dayUtc of days) {
    for (const property of properties) {
      const rows = [];
      const blockers = [];
      const selectedTimeseriesAuthority = [];
      const temporarySourceGaps = [];
      if (!metadata.selected_stations.some((station) => station.timeseries.has(property))) {
        blockers.push(`no selected station has a canonical ${property} timeseries mapping`);
      }
      for (const station of metadata.selected_stations) {
        const mapping = station.timeseries.get(property);
        const metadataBlocker = blockerByStationProperty.get(`${station.uk_air_ref}\u0000${property}`);
        if (metadataBlocker) {
          blockers.push(`${station.uk_air_ref}: ${metadataBlocker}`);
          continue;
        }
        if (!mapping) continue;
        const intervals = new Map();
        let sourceFailed = false;
        let selectedDateRepresented = !csv;
        const previousDay = shiftDay(dayUtc, -1);
        const dayYear = Number(dayUtc.slice(0, 4));
        const previousYear = Number(previousDay.slice(0, 4));
        for (const sourceYear of requiredYearsByDay.get(dayUtc)) {
          const source = acquiredByIdentity.get(sourceIdentity(station.uk_air_ref, sourceYear, csv ? property : undefined));
          if (csv && source?.status === "expected_absence") {
            // Conclusive file absence is restricted to explicit pre-cutover scopes.
            if (dayUtc >= UKAIR_BC_CSV_CUTOVER_DAY || source.historical_absence_eligible !== true ||
                source.expected_file !== false || ![404, 410].includes(source.http_status)) {
              blockers.push(`${station.uk_air_ref}/${property}/${sourceYear}: historical absence lacks authority for ${dayUtc}`);
              sourceFailed = true;
              continue;
            }
            if (sourceYear === dayYear) {
              selectedDateRepresented = true;
              for (const hour of ALL_UTC_HOURS.slice(1)) intervals.set(hour, null);
            }
            if (sourceYear === previousYear) intervals.set(0, null);
            continue;
          }
          if (csv && source?.status === "temporary_absence") continue;
          if (source?.parse_status !== "parsed") {
            blockers.push(
              `${station.uk_air_ref}/${property}/${sourceYear}: ${source?.parse_error || source?.error || "source unavailable"}`,
            );
            sourceFailed = true;
            continue;
          }
          const series = source.parsed.get(property);
          if (csv && !series) {
            blockers.push(`${station.uk_air_ref}/${property}/${sourceYear}: pinned CSV series missing`);
            sourceFailed = true;
            continue;
          }
          if (csv && sourceYear === dayYear) {
            selectedDateRepresented = series?.source_date_days.includes(dayUtc) === true;
          }
          const seriesDay = series?.days.get(dayUtc);
          for (const [hour, row] of seriesDay || []) {
            if (intervals.has(hour)) {
              const previous = intervals.get(hour);
              if (previous?.value !== row?.value ||
                  previous?.verification_status !== row?.verification_status) {
                blockers.push(`${station.uk_air_ref}/${property}: conflicting canonical hour ${hour}`);
                sourceFailed = true;
              }
              continue;
            }
            intervals.set(hour, row);
          }
        }
        if (sourceFailed) continue;
        // D must be represented before the preceding D-1 24:00 cell may have authority.
        if (!selectedDateRepresented) intervals.clear();

        const uncoveredHours = ALL_UTC_HOURS.filter((hour) => !intervals.has(hour));
        if (uncoveredHours.length) {
          temporarySourceGaps.push({
            station: station.uk_air_ref,
            timeseries_id: mapping.timeseries_id,
            property,
            canonical_day_utc: dayUtc,
            uncovered_hours_utc: uncoveredHours,
            reason: csv
              ? (selectedDateRepresented ? "csv_previous_source_date_not_represented" : "csv_source_date_or_file_not_represented")
              : "atom_intervals_not_represented",
          });
        }
        if (!intervals.size) continue;
        selectedTimeseriesAuthority.push({
          timeseries_id: mapping.timeseries_id,
          authoritative_hours_utc: [...intervals.keys()],
        });
        for (const row of intervals.values()) {
          if (row === null) {
            invalidSelectedHourCount++;
            continue;
          }
          rows.push({
            connector_id: metadata.connector_id,
            station_id: station.station_id,
            timeseries_id: mapping.timeseries_id,
            pollutant_code: property,
            ...row,
          });
        }
      }
      rows.sort((left, right) =>
        left.observed_at_utc.localeCompare(right.observed_at_utc) ||
        left.timeseries_id - right.timeseries_id
      );
      scopes.push({
        day_utc: dayUtc,
        connector_id: metadata.connector_id,
        pollutant_code: property,
        rows,
        selected_timeseries_authority: selectedTimeseriesAuthority,
        temporary_source_gaps: temporarySourceGaps,
        conclusive: blockers.length === 0,
        blocked_reason: blockers.length ? blockers.join("; ") : null,
      });
    }
  }
  return { ...routeBlackCarbonSelectedScopes(scopes), invalidSelectedHourCount };
}

function resolveGitSha(env) {
  const fromEnvironment = String(env.GITHUB_SHA || "").trim().toLowerCase();
  if (/^[0-9a-f]{40}$/.test(fromEnvironment)) return fromEnvironment;
  const value = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPOSITORY_ROOT,
    encoding: "utf8",
  }).trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(value)) throw new Error("Unable to resolve full writer Git SHA");
  return value;
}

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function reportSourceTotals(evidence) {
  const parsed = evidence.flatMap((entry) => entry.series).filter((series) => series.present);
  const firstValues = parsed.map((entry) => entry.first_observed_at_utc).filter(Boolean).sort();
  const lastValues = parsed.map((entry) => entry.last_observed_at_utc).filter(Boolean).sort();
  const sum = (field) => parsed.reduce((total, entry) => total + Number(entry[field] || 0), 0);
  return {
    source_rows_parsed: sum("source_rows"),
    valid_observation_count: sum("valid_observation_count"),
    invalid_source_hour_count: sum("invalid_hour_count"),
    blank_source_cell_count: sum("missing_cell_count"),
    missing_selected_source_date_count: parsed.reduce((count, entry) => count + (entry.missing_selected_source_dates?.length || 0), 0),
    source_temporary_absence_count: evidence.filter((entry) => entry.status === "temporary_absence").length,
    source_expected_historical_absence_count: evidence.filter((entry) => entry.status === "expected_absence").length,
    source_acquisition_failure_count: evidence.filter((entry) => entry.status === "failed").length,
    source_parsing_failure_count: evidence.filter((entry) => entry.parse_status === "failed").length,
    missing_source_series_count: evidence.flatMap((entry) => entry.series)
      .filter((series) => series.present === false).length,
    source_http_304_count: evidence.filter((entry) => entry.conditional_not_modified).length,
    source_cache_reuse_count: evidence.filter((entry) => entry.reused_pinned_bytes).length,
    source_cache_reused_byte_size: evidence.filter((entry) => entry.reused_pinned_bytes)
      .reduce((total, entry) => total + (entry.downloaded_byte_size || 0), 0),
    source_transferred_byte_size: evidence.reduce((total, entry) => total + (entry.transferred_byte_size || 0), 0),
    source_decoded_byte_size: evidence.reduce((total, entry) => total + (entry.downloaded_byte_size || 0), 0),
    provisional_count: sum("provisional_count"),
    ratified_count: sum("ratified_count"),
    zero_count: sum("zero_count"),
    first_observed_at_utc: firstValues[0] || null,
    last_observed_at_utc: lastValues.at(-1) || null,
  };
}

function spawnCommand(command, commandArgs, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, options);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) reject(new Error(`Locked reconciliation terminated by ${signal}`));
      else resolve(Number(code || 0));
    });
  });
}

function backfillChildArgv(args, range, yearsRoot) {
  const childArgv = [
    "--mode", "range",
    "--source", args.sourceFormat,
    "--from", range.from_day,
    "--to", range.to_day,
    "--environment", args.environment,
    "--run-id", `year-${range.year}`,
    "--evidence-root", yearsRoot,
    "--download-concurrency", String(args.downloadConcurrency),
    "--download-timeout-ms", String(args.downloadTimeoutMs),
    "--download-retries", String(args.downloadRetries),
    "--property", args.properties.join(","),
  ];
  if (args.stationRefs.length) childArgv.push("--station", args.stationRefs.join(","));
  childArgv.push(args.apply ? "--apply" : "--dry-run");
  return childArgv;
}

async function runBackfillYearProcess({ childArgv, env, reportPath }) {
  const code = await spawnCommand(process.execPath, [RECONCILER_PATH, ...childArgv], {
    cwd: REPOSITORY_ROOT,
    env,
    stdio: "inherit",
  });
  let report = null;
  let report_read_error = null;
  try {
    report = JSON.parse(await fs.readFile(reportPath, "utf8"));
  } catch (error) {
    report_read_error = error instanceof Error ? error.message : String(error);
  }
  return Object.freeze({ code, report, report_read_error });
}

function finiteReportCount(report, field) {
  const value = Number(report?.[field]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function summarizeBackfillYearResult({ range, status, reportPath, childReport, error }) {
  return {
    year: range.year,
    from_day: range.from_day,
    to_day: range.to_day,
    status,
    ok: status === "completed",
    report_path: childReport?.report_path || reportPath,
    source_files_successfully_pinned: finiteReportCount(
      childReport,
      "source_files_successfully_pinned",
    ),
    failed_blocked_scope_count: finiteReportCount(childReport, "failed_blocked_scope_count"),
    temporary_source_gap_count: finiteReportCount(childReport, "temporary_source_gap_count"),
    skipped_uncovered_scope_count: finiteReportCount(
      childReport,
      "skipped_uncovered_scope_count",
    ),
    non_empty_replacement_scope_count: finiteReportCount(
      childReport,
      "non_empty_replacement_scope_count",
    ),
    explicit_removal_scope_count: finiteReportCount(
      childReport,
      "explicit_removal_scope_count",
    ),
    unchanged_no_op_scope_count: finiteReportCount(childReport, "unchanged_no_op_scope_count"),
    r2_changed_scope_count: finiteReportCount(childReport, "r2_changed_scope_count"),
    child_final_status: childReport?.final_status || null,
    error: error || null,
  };
}

export async function runBackfillReconciliation({
  args,
  env,
  now,
  runYear = runBackfillYearProcess,
  clock = () => new Date(),
}) {
  const ranges = buildBackfillYearRanges(args.toDay);
  const runDir = path.join(args.evidenceRoot, args.runId);
  const yearsRoot = path.join(runDir, "years");
  const reportPath = path.join(runDir, "report.json");
  await fs.mkdir(args.evidenceRoot, { recursive: true });
  try {
    await fs.mkdir(runDir);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(`Run evidence directory already exists and will not be overwritten: ${runDir}`);
    }
    throw error;
  }
  await fs.mkdir(yearsRoot);

  const yearsSelected = ranges.map((range) => range.year);
  const report = {
    schema_version: 1,
    kind: "uk_aq_ukair_bc_observation_backfill_report",
    environment: args.environment,
    mode: "backfill",
    source_format: args.sourceFormat,
    execution: args.apply ? "apply" : "dry_run",
    run_id: args.runId,
    selected_properties: args.properties,
    selected_stations: args.stationRefs,
    selected_utc_date_range: { from: UKAIR_BC_HISTORY_START_DAY, to: args.toDay },
    years_selected: yearsSelected,
    years_attempted: [],
    years_completed: [],
    years_failed: [],
    years_not_attempted: [...yearsSelected],
    current_or_failed_year: null,
    per_year_results: ranges.map((range) => summarizeBackfillYearResult({
      range,
      status: "not_attempted",
      reportPath: path.join(yearsRoot, `year-${range.year}`, "report.json"),
      childReport: null,
      error: null,
    })),
    final_status: "running",
    ok: false,
    started_at_utc: new Date(now).toISOString(),
    completed_at_utc: null,
    report_path: reportPath,
  };
  await writeJson(reportPath, report);

  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index];
    const childReportPath = path.join(yearsRoot, `year-${range.year}`, "report.json");
    const childArgv = backfillChildArgv(args, range, yearsRoot);
    report.years_attempted.push(range.year);
    report.years_not_attempted = yearsSelected.filter(
      (year) => !report.years_attempted.includes(year),
    );
    report.current_or_failed_year = range.year;
    report.per_year_results[index] = summarizeBackfillYearResult({
      range,
      status: "running",
      reportPath: childReportPath,
      childReport: null,
      error: null,
    });
    await writeJson(reportPath, report);

    let outcome;
    let childError = null;
    try {
      outcome = await runYear({
        year: range.year,
        range,
        childArgv,
        env,
        reportPath: childReportPath,
      });
    } catch (error) {
      childError = error instanceof Error ? error.message : String(error);
      outcome = { code: null, report: null, report_read_error: null };
    }
    const childReport = outcome?.report || null;
    const completed = outcome?.code === 0 && childReport?.ok === true &&
      childReport?.environment === args.environment;
    if (completed) {
      if (!report.selected_stations.length && Array.isArray(childReport.selected_stations)) {
        report.selected_stations = [...childReport.selected_stations];
      }
      report.years_completed.push(range.year);
      report.per_year_results[index] = summarizeBackfillYearResult({
        range,
        status: "completed",
        reportPath: childReportPath,
        childReport,
        error: null,
      });
      await writeJson(reportPath, report);
      continue;
    }

    const error = childError || outcome?.report_read_error ||
      (childReport && childReport.environment !== args.environment
        ? "yearly report environment differs from parent selection" : null) ||
      `yearly reconciliation exited with code ${String(outcome?.code)}`;
    report.years_failed.push(range.year);
    report.per_year_results[index] = summarizeBackfillYearResult({
      range,
      status: "failed",
      reportPath: childReportPath,
      childReport,
      error,
    });
    report.final_status = "failed_year_reconciliation";
    break;
  }

  report.years_not_attempted = yearsSelected.filter(
    (year) => !report.years_attempted.includes(year),
  );
  report.completed_at_utc = new Date(clock()).toISOString();
  if (!report.years_failed.length && report.years_completed.length === yearsSelected.length) {
    report.current_or_failed_year = null;
    report.final_status = "completed";
    report.ok = true;
  }
  await writeJson(reportPath, report);
  return Object.freeze({ help: false, report });
}

export async function runLockedReconciliation({
  planPath,
  planSha256,
  runId,
  env,
  spawnImpl = spawnCommand,
}) {
  return await spawnImpl(process.execPath, [
    LOCK_COORDINATOR_PATH,
    "--owner",
    LOCK_OWNER,
    "--run-id",
    runId,
    "--",
    process.execPath,
    LOCKED_RECONCILER_PATH,
    "--plan",
    planPath,
    "--expected-plan-sha256",
    planSha256,
  ], {
    cwd: REPOSITORY_ROOT,
    env,
    stdio: "inherit",
  });
}

async function withMetadataClient(databaseUrl, callback) {
  const client = new Client({
    connectionString: databaseUrl,
    application_name: "uk-aq-ukair-bc-source-planner",
    statement_timeout: 60_000,
    query_timeout: 60_000,
    connectionTimeoutMillis: 15_000,
  });
  await client.connect();
  try {
    return await callback(client);
  } finally {
    await client.end();
  }
}

export async function runBlackCarbonObservationReconciler({
  argv = process.argv.slice(2),
  env = process.env,
  now = new Date(),
  runBackfillYear,
  clock,
} = {}) {
  const args = parseReconcilerArgs(argv, { now });
  if (args.help) return Object.freeze({ help: true, text: usage() });
  const configuredEnvironment = String(env.UK_AQ_ENV_NAME || "")
    .trim().toUpperCase();
  if (configuredEnvironment !== args.environment) {
    throw new Error("UK_AQ_ENV_NAME must match explicit --environment");
  }
  requiredDatabaseUrl(env);
  if (args.mode === "backfill") {
    return await runBackfillReconciliation({
      args,
      env,
      now,
      ...(runBackfillYear ? { runYear: runBackfillYear } : {}),
      ...(clock ? { clock } : {}),
    });
  }
  const days = daysInclusive(args.fromDay, args.toDay);
  const requiredYears = requiredBlackCarbonAnnualSourceYears(days);
  const requiredYearsByDay = new Map(days.map((day) => [
    day,
    requiredBlackCarbonAnnualSourceYears([day]).years,
  ]));
  const runDir = path.join(args.evidenceRoot, args.runId);
  const reportPath = path.join(runDir, "report.json");
  const planPath = path.join(runDir, "protected_plan.json");
  await fs.mkdir(args.evidenceRoot, { recursive: true });
  try {
    await fs.mkdir(runDir);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(`Run evidence directory already exists and will not be overwritten: ${runDir}`);
    }
    throw error;
  }
  const metadata = await withMetadataClient(
    requiredDatabaseUrl(env),
    async (client) => await resolveBlackCarbonMetadata(client, args),
  );
  const acquisitionPlan = planAnnualSourceRequests({
    metadata,
    properties: args.properties,
    requiredYears: requiredYears.years,
    fromDay: args.fromDay,
    toDay: args.toDay,
    sourceFormat: args.sourceFormat,
    currentYear: args.currentYear,
  });
  const acquiredSources = await acquireAndParseSources({
    requests: acquisitionPlan.requests,
    args,
    runDir,
  });
  const routed = buildDesiredScopes({
    days,
    properties: args.properties,
    metadata,
    requiredYearsByDay,
    acquisitionPlan,
    acquiredSources,
  });
  const allSourceEvidence = acquiredSources.map(summarizeSourceEvidence);
  const sourceEvidence = allSourceEvidence.filter((entry) => entry.parse_status === "parsed");
  const sourceTotals = reportSourceTotals(allSourceEvidence);
  const failures = [
    ...acquiredSources.filter((entry) => entry.status === "failed").map((entry) => ({
      stage: "source_acquisition",
      source_url: entry.source_url,
      error: entry.error,
    })),
    ...acquiredSources.filter((entry) => entry.parse_status === "failed").map((entry) => ({
      stage: "source_parsing",
      source_url: entry.source_url,
      error: entry.parse_error,
    })),
  ];
  const latestDayGaps = routed.temporarySourceGaps.filter((gap) => gap.canonical_day_utc === args.toDay);
  const latestSourceLagSeries = sourceEvidence
    .filter((entry) => entry.source_year === Number(args.toDay.slice(0, 4)))
    .flatMap((entry) => entry.series.filter((series) => series.present &&
      (!series.last_observed_at_utc || series.last_observed_at_utc.slice(0, 10) < args.toDay)));
  const coverageStatus = routed.blockedScopes.length ? "blocked" :
    latestDayGaps.length || latestSourceLagSeries.length ? "stale" :
      routed.temporarySourceGaps.length ? "incomplete" : "covered";
  const targetWriterGitSha = resolveGitSha(env);
  const report = {
    schema_version: 1,
    kind: "uk_aq_ukair_bc_observation_reconciliation_report",
    environment: args.environment,
    mode: args.mode,
    source_format: args.sourceFormat,
    execution: args.apply ? "apply" : "dry_run",
    run_id: args.runId,
    started_at_utc: new Date(now).toISOString(),
    selected_stations: metadata.selected_stations.map((station) => station.uk_air_ref),
    selected_properties: args.properties,
    selected_utc_date_range: { from: args.fromDay, to: args.toDay },
    selected_day_count: days.length,
    required_annual_source_years: requiredYears,
    connector_code: "ukair_bc",
    resolved_connector_id: metadata.connector_id,
    canonical_station_count: metadata.all_station_count,
    acquisition_ineligible_stations: metadata.acquisition_ineligible_stations,
    source_files_requested: acquisitionPlan.requests.length,
    source_files_successfully_pinned: sourceEvidence.length,
    source_files_unavailable_or_failed: acquiredSources.length - sourceEvidence.length,
    source_coverage_status: coverageStatus,
    latest_day_uncovered_series_count: latestDayGaps.length,
    latest_day_lagging_series_count: latestSourceLagSeries.length,
    source_evidence: allSourceEvidence,
    ...sourceTotals,
    desired_scope_count: days.length * args.properties.length,
    desired_observation_count: routed.partitions.reduce(
      (sum, partition) => sum + partition.rows.length,
      0,
    ),
    source_selected_non_empty_scope_count: routed.partitions.length,
    source_selected_empty_scope_count: routed.removedScopes.length,
    invalid_selected_hour_count: routed.invalidSelectedHourCount,
    uncovered_selected_hour_count: routed.temporarySourceGaps.reduce(
      (total, gap) => total + gap.uncovered_hours_utc.length,
      0,
    ),
    temporary_source_gap_count: routed.temporarySourceGaps.length,
    temporary_source_gap_samples:
      routed.temporarySourceGaps.slice(0, REPORT_SCOPE_SAMPLE_LIMIT),
    skipped_uncovered_scope_count: routed.skippedUncoveredScopes.length,
    skipped_uncovered_scope_samples:
      routed.skippedUncoveredScopes.slice(0, REPORT_SCOPE_SAMPLE_LIMIT),
    non_empty_replacement_scope_count: routed.partitions.length,
    explicit_removal_scope_count: routed.removedScopes.length,
    unchanged_no_op_scope_count: 0,
    failed_blocked_scope_count: routed.blockedScopes.length,
    blocked_scope_samples: routed.blockedScopes.slice(0, REPORT_SCOPE_SAMPLE_LIMIT),
    r2_changed_scope_count: 0,
    failures,
    final_status: args.apply ? "ready_for_protected_r2_phase" :
      (routed.blockedScopes.length
        ? "dry_run_completed_with_blocked_scopes"
        : routed.skippedUncoveredScopes.length
          ? "dry_run_completed_with_skipped_uncovered_scopes"
          : "dry_run_completed"),
    ok: !args.apply && routed.blockedScopes.length === 0,
    report_path: reportPath,
  };
  const plan = {
    schema_version: 1,
    kind: "uk_aq_ukair_bc_observation_reconciliation_plan",
    environment: args.environment,
    run_id: args.runId,
    target_writer_git_sha: targetWriterGitSha,
    selected: {
      mode: args.mode,
      source_format: args.sourceFormat,
      station_refs: report.selected_stations,
      properties: args.properties,
      from_day: args.fromDay,
      to_day: args.toDay,
    },
    source_evidence: sourceEvidence,
    partitions: routed.partitions,
    removed_scopes: routed.removedScopes,
    blocked_scope_count: routed.blockedScopes.length,
    blocked_scopes: routed.blockedScopes.slice(0, REPORT_SCOPE_SAMPLE_LIMIT),
    skipped_uncovered_scope_count: routed.skippedUncoveredScopes.length,
    skipped_uncovered_scopes:
      routed.skippedUncoveredScopes.slice(0, REPORT_SCOPE_SAMPLE_LIMIT),
    failures,
    report_path: reportPath,
  };
  await writeJson(reportPath, report);
  await writeJson(path.join(runDir, "source_evidence.json"), allSourceEvidence);
  await writeJson(planPath, plan);
  const planBytes = await fs.readFile(planPath);
  const planSha256 = sha256Hex(planBytes);
  report.protected_plan_sha256 = planSha256;
  await writeJson(reportPath, report);

  if (!args.apply) return Object.freeze({ help: false, report });
  if (!routed.partitions.length && !routed.removedScopes.length) {
    if (routed.blockedScopes.length === 0 && routed.skippedUncoveredScopes.length > 0) {
      report.ok = true;
      report.final_status = "completed_no_op_skipped_uncovered_scopes";
      report.completed_at_utc = new Date().toISOString();
      report.writer = {
        invoked: false,
        status: "no_authoritative_scopes",
        submitted_replacement_scope_count: 0,
        submitted_removal_scope_count: 0,
      };
    } else {
      report.ok = false;
      report.final_status = "failed_no_conclusive_scope";
    }
    await writeJson(reportPath, report);
    return Object.freeze({ help: false, report });
  }
  const code = await runLockedReconciliation({
    planPath,
    planSha256,
    runId: args.runId,
    env,
  });
  const finalReport = JSON.parse(await fs.readFile(reportPath, "utf8"));
  if (code !== 0) {
    finalReport.ok = false;
    finalReport.final_status = "failed_global_lock_or_protected_r2_phase";
    finalReport.failures = [
      ...(Array.isArray(finalReport.failures) ? finalReport.failures : []),
      {
        stage: "global_lock_or_protected_r2_phase",
        error: `protected coordinator exited with code ${code}`,
      },
    ];
    await writeJson(reportPath, finalReport);
  }
  return Object.freeze({ help: false, report: finalReport });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const result = await runBlackCarbonObservationReconciler();
    if (result.help) process.stdout.write(`${result.text}\n`);
    else {
      process.stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
      if (result.report.ok !== true) process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`${JSON.stringify({
      schema_version: 1,
      kind: "uk_aq_ukair_bc_observation_reconciliation_error",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })}\n`);
    process.exitCode = 1;
  }
}

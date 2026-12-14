import { createStationHistoryV3ReadBudget, readR2Observations } from "../../../uk_aq_station_history/src/r2_observations.mjs";
import { buildJsonResponse, errorEnvelope } from "./http";
import type { WorkerEnv } from "./upstream";
import { recordDashboardSupabaseResponse } from "./service_egress_metrics";
import { assertHistoryPayload, historyResolution, resolveHistoryEnvironment } from "./history_generation";

type JsonObject = Record<string, unknown>;
export type SnapshotV2InputRow = { observed_at?: string; timestamp_hour_utc?: string; period_start_utc?: string; source?: unknown; source_coverage?: unknown; timeseries_id?: number; value?: unknown; hourly_mean_ugm3?: unknown; rolling24h_mean_ugm3?: unknown; hourly_sample_count?: unknown; daqi_index_level?: unknown; eaqi_index_level?: unknown };

const POLLUTANTS = new Set(["pm25", "pm10", "no2"]);
const RANGES: Record<string, number> = { "24h": 24, "7d": 24 * 7, "31d": 24 * 31, "90d": 24 * 90 };
const V3_OBSERVATION_MAX_HOURS = 7 * 24;
const DAQI_COLOURS: Record<number, string> = { 1: "#9CFF9C", 2: "#31FF00", 3: "#31CF00", 4: "#FFFF00", 5: "#FFCF00", 6: "#FF9A00", 7: "#FF6464", 8: "#FF0000", 9: "#990000", 10: "#CE30FF" };
const EAQI_COLOURS: Record<number, string> = { 1: "#50F0E6", 2: "#50CCAA", 3: "#F0E641", 4: "#FF5050", 5: "#960032", 6: "#7D2181" };

function restBase(env: WorkerEnv, obs = false): string {
  const raw = String((obs ? env.OBS_AQIDB_SUPABASE_URL : env.SUPABASE_URL) || "").trim().replace(/\/+$/, "");
  if (!raw) throw new Error(`${obs ? "OBS_AQIDB_SUPABASE_URL" : "SUPABASE_URL"} is required`);
  return `${raw}/rest/v1`;
}
function serviceKey(env: WorkerEnv, obs = false): string {
  const key = String((obs ? env.OBS_AQIDB_SECRET_KEY : env.SB_SECRET_KEY) || "").trim();
  if (!key) throw new Error(`${obs ? "OBS_AQIDB_SECRET_KEY" : "SB_SECRET_KEY"} is required`);
  return key;
}
function headers(key: string, schema: string): Headers {
  const h = new Headers(); h.set("apikey", key); h.set("Authorization", `Bearer ${key}`); h.set("Accept-Profile", schema); return h;
}
function url(base: string, path: string, params: Record<string, string>): string { const u = new URL(path, `${base}/`); for (const [k,v] of Object.entries(params)) u.searchParams.set(k,v); return u.toString(); }
async function rows(env: WorkerEnv, base: string, table: string, h: Headers, params: Record<string,string>): Promise<JsonObject[]> { const target = url(base, table, params); const startedAt = Date.now(); const r = await fetch(target, { headers: h }); const t = await r.text(); recordDashboardSupabaseResponse(env, target, r, t, Date.now() - startedAt); if (!r.ok) throw new Error(`${table} (${r.status}): ${t}`); const j = t ? JSON.parse(t) : []; return Array.isArray(j) ? j.filter((x): x is JsonObject => x && typeof x === "object" && !Array.isArray(x)) : []; }
async function apiRows(apiUrl: string, token: string, params: Record<string,string>, candidates: string[], expectedReadVersion: "v2" | "v3", resolvedEnv?: WorkerEnv): Promise<JsonObject[]> {
  if (!apiUrl) return [];
  const u = new URL(apiUrl);
  for (const [k,v] of Object.entries(params)) u.searchParams.set(k,v);
  const h = new Headers(); if (token) h.set("x-uk-aq-upstream-auth", token);
  const r = await fetch(u.toString(), { headers: h }); const t = await r.text(); if (!r.ok) throw new Error(`${apiUrl} (${r.status}): ${t}`);
  const j = t ? JSON.parse(t) : [];
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("History API returned an invalid payload");
  if (resolvedEnv) assertHistoryPayload(j as JsonObject, resolvedEnv);
  else if (j.read_version !== expectedReadVersion || j.error || j.ok === false) throw new Error("Legacy history payload does not match requested generation or reports failure");
  for (const key of candidates) { const value = j && typeof j === "object" && !Array.isArray(j) ? (j as JsonObject)[key] : null; if (Array.isArray(value)) return value.filter((x): x is JsonObject => x && typeof x === "object" && !Array.isArray(x)); }
  return Array.isArray(j) ? j.filter((x): x is JsonObject => x && typeof x === "object" && !Array.isArray(x)) : [];
}
function n(v: unknown): number | null { if (v === null || v === undefined || v === "") return null; const x = Number(v); return Number.isFinite(x) ? x : null; }
function levelColour(level: unknown, map: Record<number,string>): string | null { const x = n(level); return x === null ? null : map[Math.trunc(x)] || null; }
function isoExact(v: unknown): string | null { const d = new Date(String(v || "")); if (Number.isNaN(d.getTime())) return null; return d.toISOString(); }
function isoHour(v: unknown): string | null { const d = new Date(String(v || "")); if (Number.isNaN(d.getTime())) return null; d.setUTCMinutes(0,0,0); return d.toISOString(); }
function observedPropertyCode(row: JsonObject): string {
  const property = row.observed_properties;
  if (!property || typeof property !== "object" || Array.isArray(property)) return "";
  return String((property as JsonObject).code || "").trim().toLowerCase();
}

async function calculatedAqiHead(
  service: NonNullable<WorkerEnv["STATION_HISTORY"]>,
  selection: { timeseriesId: number; stationId: number; connectorId: number | null; pollutant: string; start: string; end: string },
) {
  const query = new URLSearchParams({
    timeseries_id: String(selection.timeseriesId),
    pollutant: selection.pollutant,
    start_utc: selection.start,
    end_utc: selection.end,
    format: "objects",
    include_observations: "false",
    include_aqi: "true",
  });
  if (selection.connectorId !== null) query.set("connector_id", String(selection.connectorId));

  const response = await service.fetch(new Request(`https://station-history/v1/station-series?${query}`));
  if (!response.ok) throw new Error("Calculated station history request failed");
  const { aqi } = await response.json() as {
    aqi?: { calculation_source?: string; response_contract?: string; rows?: JsonObject[];
      response_complete?: boolean; output_start_utc?: string; next_older_aqi_chunk_end_utc?: string | null };
  };
  if (aqi?.calculation_source !== "calculated_from_observations" ||
      aqi.response_contract !== "aqi_hour_interval_v2" || !Array.isArray(aqi.rows)) {
    throw new Error("Calculated station history AQI contract unavailable");
  }

  // Station history can cross a continuity boundary. A snapshot compares one physical series.
  const startMs = Date.parse(selection.start);
  const endMs = Date.parse(selection.end);
  const selectedRows = aqi.rows.filter((row) => {
    const hour = Date.parse(String(row?.timestamp_hour_utc ?? ""));
    return row?.source === "calculated_from_observations"
      && n(row.timeseries_id) === selection.timeseriesId && n(row.station_id) === selection.stationId
      && n(row.connector_id) === selection.connectorId && row.pollutant_code === selection.pollutant
      && hour > startMs && hour <= endMs
      && [row.hourly_mean_ugm3, row.rolling24h_mean_ugm3, row.daqi_index_level, row.eaqi_index_level]
        .some((value) => n(value) !== null);
  });
  const complete = aqi.response_complete === true && selectedRows.length > 0
    && selectedRows.length === aqi.rows.length && !aqi.next_older_aqi_chunk_end_utc
    && Date.parse(aqi.output_start_utc ?? "") <= startMs;

  return { rows: selectedRows, complete, start: aqi.output_start_utc ?? null };
}

export function mergeStationSnapshotV2Rows(input: { ingestObservs?: SnapshotV2InputRow[]; obsAqidbObservs?: SnapshotV2InputRow[]; r2Observs?: SnapshotV2InputRow[]; ingestAqi?: SnapshotV2InputRow[]; r2Aqi?: SnapshotV2InputRow[] }) {
  const byAt = new Map<string, JsonObject>();
  const ensure = (at: string, bucket?: string | null) => { if (!byAt.has(at)) byAt.set(at, { hour_bucket: bucket || isoHour(at), observed_at: at, ingestdb_observs_value: null, obsaqidb_observs_value: null, r2_observs_value: null, aqi_source: "", hourly_mean_ugm3: null, rolling24h_mean_ugm3: null, hourly_sample_count: null, daqi_index_level: null, daqi_colour: null, eaqi_index_level: null, eaqi_colour: null, has_ingestdb_observs_row: false, has_obsaqidb_observs_row: false, has_r2_observs_row: false, has_aqi_row: false }); return byAt.get(at)!; };
  for (const row of input.ingestObservs || []) { const at = isoExact(row.observed_at); if (at) { const out = ensure(at, isoHour(at)); out.ingestdb_observs_value = n(row.value); out.has_ingestdb_observs_row = true; } }
  for (const row of input.obsAqidbObservs || []) { const at = isoExact(row.observed_at); if (at) { const out = ensure(at, isoHour(at)); out.obsaqidb_observs_value = n(row.value); out.has_obsaqidb_observs_row = true; } }
  for (const row of input.r2Observs || []) { const at = isoExact(row.observed_at); if (at) { const out = ensure(at, isoHour(at)); out.r2_observs_value = n(row.value); out.has_r2_observs_row = true; } }
  const ingestAqi = new Map<string, SnapshotV2InputRow>(); const apiAqi = new Map<string, { row: SnapshotV2InputRow; label: string; isR2: boolean }>();
  const classifyAqi = (row: SnapshotV2InputRow): { label: string; isR2: boolean } => { const source = String(row.source || "").trim().toLowerCase().replace(/_/g, " "); const coverage = String(row.source_coverage || "").trim().toLowerCase().replace(/_/g, " "); if (source === "r2") return { label: "R2 History", isR2: true }; if (source === "calculated from observations") return { label: "Calculated from observations", isR2: false }; if (["obs aqidb", "obsaqidb", "obs aqi db"].includes(source)) return { label: coverage === "retention" ? "ObsAQIDB retention" : "ObsAQIDB", isR2: false }; if (coverage === "retention") return { label: "ObsAQIDB retention", isR2: false }; return { label: "AQI history API", isR2: false }; };
  for (const row of input.ingestAqi || []) { const at = isoHour(row.observed_at || row.timestamp_hour_utc || row.period_start_utc); if (at) ingestAqi.set(at, row); }
  for (const row of input.r2Aqi || []) { const at = isoHour(row.observed_at || row.timestamp_hour_utc || row.period_start_utc); if (at) { const c = classifyAqi(row); const existing = apiAqi.get(at); if (!existing || (!existing.isR2 && c.isR2)) apiAqi.set(at, { row, label: c.label, isR2: c.isR2 }); } }
  let overlap_detected = false;
  const attachAqi = (out: JsonObject, src: SnapshotV2InputRow, source: string) => { out.has_aqi_row = true; out.aqi_source = source; out.hourly_mean_ugm3 = n(src.hourly_mean_ugm3); out.rolling24h_mean_ugm3 = n(src.rolling24h_mean_ugm3); out.hourly_sample_count = n(src.hourly_sample_count); out.daqi_index_level = n(src.daqi_index_level); out.eaqi_index_level = n(src.eaqi_index_level); out.daqi_colour = levelColour(src.daqi_index_level, DAQI_COLOURS); out.eaqi_colour = levelColour(src.eaqi_index_level, EAQI_COLOURS); };
  const observationBuckets = new Set(Array.from(byAt.values()).map((row) => String(row.hour_bucket || "")));
  for (const bucket of new Set([...ingestAqi.keys(), ...apiAqi.keys()])) {
    if (!observationBuckets.has(bucket)) ensure(bucket, bucket);
  }
  for (const [at, out] of byAt) {
    const bucket = String(out.hour_bucket || at);
    const api = apiAqi.get(bucket);
    const local = ingestAqi.get(bucket);
    if (api?.isR2 && local && observationBuckets.has(bucket)) overlap_detected = true;
    if (api) {
      attachAqi(out, api.row, api.label);
      if (api.row.source === "calculated_from_observations" && local) out.obsaqidb_aqi = local;
    } else if (local) {
      attachAqi(out, local, "ObsAQIDB");
    }
  }
  const rows = Array.from(byAt.values()).sort((a,b) => String(b.observed_at).localeCompare(String(a.observed_at)));
  return { overlap_detected, debug_counts: { aqi_rows_labelled_r2_history_count: rows.filter((r) => r.aqi_source === "R2 History").length, aqi_rows_after_r2_coverage_labelled_r2_count: 0 }, rows };
}

export async function handleStationSnapshotV2Search(env: WorkerEnv, search: URLSearchParams): Promise<Response> {
  const q = String(search.get("q") || "").trim(); if (q.length < 2) return buildJsonResponse({ results: [] }, 200, "no-store");
  const base = restBase(env); const key = serviceKey(env); const h = headers(key, String(env.UK_AQ_CORE_SCHEMA || "uk_aq_core"));
  const safe = q.replace(/[,*()]/g, " ").trim();
  const result = await rows(env, base, "stations", h, { select: "id,station_ref,label,name,connector_id,connectors(id,label,name)", or: `(label.ilike.*${safe}*,name.ilike.*${safe}*,station_ref.ilike.*${safe}*,id.eq.${/^\d+$/.test(safe) ? safe : -1})`, order: "label.asc", limit: "20" });
  return buildJsonResponse({ results: result.map((r) => { const c = (r.connectors && typeof r.connectors === "object" && !Array.isArray(r.connectors)) ? r.connectors as JsonObject : {}; const connectorId = n(r.connector_id ?? c.id); return { station_id: n(r.id), station_ref: r.station_ref ?? "", station_name: r.label || r.name || `station ${r.id}`, connector_id: connectorId, connector_label: connectorId === 1 ? "GOV.UK AURN" : String(c.label || c.name || r.connector_id || "") }; }) }, 200, "no-store");
}

export async function handleStationSnapshotV2Rows(env: WorkerEnv, search: URLSearchParams): Promise<Response> {
  const stationId = Math.trunc(Number(search.get("station_id"))); const pollutant = String(search.get("pollutant") || "pm25"); const range = String(search.get("range") || "24h"); const requestedTs = Number(search.get("timeseries_id") || "");
  if (!Number.isFinite(stationId) || stationId < 1) return errorEnvelope("BAD_REQUEST", "station_id is required", 400); if (!POLLUTANTS.has(pollutant) || !RANGES[range]) return errorEnvelope("BAD_REQUEST", "Invalid pollutant or range", 400);
  const nowMs = Date.now(); const start = new Date(nowMs - RANGES[range] * 3600_000).toISOString(); const end = new Date(nowMs).toISOString(); const base = restBase(env); const key = serviceKey(env); const h = headers(key, String(env.UK_AQ_CORE_SCHEMA || "uk_aq_core"));
  const ts = await rows(env, base, "timeseries", h, { select: "id,connector_id,station_id,label,uom,observed_property_id,observed_properties(code)", station_id: `eq.${stationId}`, order: "id.asc", limit: "100" });
  const matching = ts.filter((r) => observedPropertyCode(r) === pollutant);
  const selected = Number.isFinite(requestedTs) && matching.some(r => n(r.id) === requestedTs) ? requestedTs : (matching.length === 1 ? n(matching[0].id) : n(matching[0]?.id));
  if (!selected) return buildJsonResponse({ station_id: stationId, pollutant, range, timeseries: [], selected_timeseries_id: null, overlap_detected: false, rows: [] }, 200, "no-store");
  const ingestObservs = await rows(env, base, "observations", h, { select: "timeseries_id,observed_at,value", timeseries_id: `eq.${selected}`, observed_at: `gte.${start}`, order: "observed_at.desc", limit: "3000" });
  let obsAqidbObservs: JsonObject[] = [];
  let ingestAqi: JsonObject[] = [];
  let obsAqidbAqiAvailable = false;
  let r2Observs: JsonObject[] = [];
  let legacyAqi: JsonObject[] = [];
  let calculatedAqi: JsonObject[] = [];
  let calculatedAqiStatus: "unavailable" | "partial" | "complete" = "unavailable";
  let calculatedAqiStart: string | null = null;
  const connectorId = n(matching.find(r => n(r.id) === selected)?.connector_id);
  const r2BaseParams = { timeseries_id: String(selected), connector_id: connectorId === null ? "" : String(connectorId), pollutant, since: start, since_utc: start, from_utc: start, start_utc: start, to_utc: end, end_utc: end, debug: "1" };
  let r2ObservationParams: Record<string, string> | null = null;
  let r2ObservationStatus: "unavailable" | "partial" | "complete" = "unavailable";
  let resolvedEnv: WorkerEnv | undefined;
  try {
    resolvedEnv = await resolveHistoryEnvironment(env);
  } catch {
    // IngestDB and ObsAQIDB diagnostics remain available if authority is unavailable.
  }

  const readVersion = resolvedEnv && historyResolution(resolvedEnv).version;
  let legacyAqiParams: Record<string, string> | null = null;
  if (readVersion === "v2") {
    legacyAqiParams = { ...r2BaseParams, read_version: readVersion, format: "objects" };
    try {
      const legacyRows = await apiRows(String(env.UK_AQ_AQI_HISTORY_R2_API_URL || "").trim(),
        String(env.UK_AQ_AQI_HISTORY_R2_API_TOKEN || "").trim(), legacyAqiParams, ["rows", "data", "points"], readVersion);
      legacyAqi = legacyRows.map(row => ({
        ...row,
        observed_at: row.observed_at || row.timestamp_hour_utc || row.period_start_utc,
        hourly_mean_ugm3: row.hourly_mean_ugm3 ?? row.eaqi_input_value_ugm3 ?? row.daqi_input_value_ugm3,
        rolling24h_mean_ugm3: row.rolling24h_mean_ugm3 ?? row.daqi_input_value_ugm3,
        hourly_sample_count: row.hourly_sample_count ?? row.source_observation_count,
      }));
    } catch {
      // The legacy diagnostic is optional for v2.
    }
  } else if (readVersion === "v3" && env.STATION_HISTORY) {
    try {
      const head = await calculatedAqiHead(env.STATION_HISTORY, { timeseriesId: selected, stationId, connectorId, pollutant, start, end });
      calculatedAqi = head.rows;
      calculatedAqiStart = head.start;
      calculatedAqiStatus = head.complete ? "complete" : head.rows.length ? "partial" : "unavailable";
    } catch {
      // An unavailable calculated head never triggers a legacy request.
    }
  }

  if (readVersion === "v3" && connectorId !== null) {
    const startMs = Math.max(Date.parse(start), nowMs - V3_OBSERVATION_MAX_HOURS * 3600_000);
    r2ObservationParams = {
      timeseries_id: String(selected), connector_id: String(connectorId), pollutant,
      start_utc: new Date(startMs).toISOString(), end_utc: end, read_version: readVersion,
    };
    try {
      const history = await readR2Observations({
        env: {
          UK_AQ_R2_HISTORY_VERSION: readVersion,
          UK_AQ_OBSERVS_HISTORY_R2_API_URL: env.UK_AQ_OBSERVS_HISTORY_R2_API_URL,
          UK_AQ_EDGE_UPSTREAM_SECRET: env.UK_AQ_OBSERVS_HISTORY_R2_API_TOKEN,
        },
        identity: { timeseriesId: selected, connectorId, stationId, pollutant },
        startMs, endMs: nowMs,
        readBudget: createStationHistoryV3ReadBudget({ rowLimit: 3000 }),
      });
      r2Observs = history.rows;
      r2ObservationStatus = history.response_complete && startMs === Date.parse(start) ? "complete" : "partial";
    } catch {
      // The R2 comparison is independent of the AQI and database reads.
    }
  } else if (readVersion === "v2") {
    r2ObservationParams = { ...r2BaseParams, read_version: readVersion };
    try {
      r2Observs = await apiRows(String(env.UK_AQ_OBSERVS_HISTORY_R2_API_URL || "").trim(),
        String(env.UK_AQ_OBSERVS_HISTORY_R2_API_TOKEN || "").trim(), r2ObservationParams,
        ["rows", "observations"], readVersion, resolvedEnv);
    } catch {
      // The AQI read remains independent of the observation comparison.
    }
  }
  try {
    const ob = restBase(env, true);
    const oh = headers(serviceKey(env, true), String(env.UK_AQ_PUBLIC_SCHEMA || "uk_aq_public"));
    obsAqidbObservs = await rows(env, ob, "observations", oh, {
      select: "timeseries_id,observed_at,value",
      timeseries_id: `eq.${selected}`, observed_at: `gte.${start}`, order: "observed_at.desc", limit: "3000",
    });
  } catch {
    // Preserve the other observation and AQI sources.
  }
  try {
    const ob = restBase(env, true);
    const oh = headers(serviceKey(env, true), String(env.UK_AQ_PUBLIC_SCHEMA || "uk_aq_public"));
    ingestAqi = await rows(env, ob, "uk_aq_timeseries_aqi_hourly", oh, {
      select: "timeseries_id,timestamp_hour_utc,hourly_mean_ugm3,rolling24h_mean_ugm3,hourly_sample_count,daqi_index_level,eaqi_index_level",
      timeseries_id: `eq.${selected}`, timestamp_hour_utc: `gte.${start}`, order: "timestamp_hour_utc.desc", limit: "3000",
    });
    obsAqidbAqiAvailable = true;
  } catch {
    // Missing diagnostics are reported independently of calculated coverage.
  }
  const aqiHistoryRows = readVersion === "v2" ? legacyAqi : calculatedAqi;
  const merged = mergeStationSnapshotV2Rows({
    ingestObservs: ingestObservs as SnapshotV2InputRow[],
    obsAqidbObservs: obsAqidbObservs as SnapshotV2InputRow[],
    r2Observs: r2Observs as SnapshotV2InputRow[],
    ingestAqi: ingestAqi as SnapshotV2InputRow[],
    r2Aqi: aqiHistoryRows as SnapshotV2InputRow[],
  });
  const { debug_counts: mergedDebugCounts, ...mergedBody } = merged;
  const aqiWarning = readVersion === "v3" && calculatedAqiStatus !== "complete"
    ? calculatedAqiStatus === "partial"
      ? "Calculated AQI covers only part of this request. ObsAQIDB rows are shown where available."
      : "Calculated AQI is unavailable for this request. ObsAQIDB rows are shown where available."
    : readVersion ? null : "History generation could not be resolved. IngestDB and ObsAQIDB diagnostics are shown where available.";
  const observationWarning = readVersion === "v3" && r2ObservationStatus !== "complete"
    ? r2ObservationStatus === "partial"
      ? "R2 observations cover only part of this request."
      : "The R2 observation comparison is unavailable for this request."
    : null;
  const warning = [aqiWarning, observationWarning].filter(Boolean).join(" ");
  return buildJsonResponse({
    station_id: stationId,
    pollutant,
    range,
    timeseries: matching.map(r => ({ timeseries_id: n(r.id), connector_id: n(r.connector_id), station_id: n(r.station_id), label: r.label || "", uom: r.uom || "" })),
    selected_timeseries_id: selected,
    ...(warning ? { warning } : {}),
    debug: {
      selected_connector_id: connectorId,
      read_version: readVersion ?? null,
      r2_lookup_key_or_filter: r2ObservationParams,
      r2_row_count: readVersion === "v3" && r2ObservationStatus === "unavailable" ? null : r2Observs.length,
      obsaqidb_aqi_row_count: obsAqidbAqiAvailable || readVersion === "v2" ? ingestAqi.length : null,
      aqi_row_count: obsAqidbAqiAvailable || aqiHistoryRows.length || readVersion === "v2"
        ? aqiHistoryRows.length + ingestAqi.length : null,
      aqi_overlap_detected: merged.overlap_detected,
      ...(readVersion === "v3" ? {
        r2_observations_status: r2ObservationStatus,
        calculated_aqi_status: calculatedAqiStatus,
        calculated_aqi_output_start_utc: calculatedAqiStart,
        calculated_aqi_row_count: calculatedAqiStatus === "unavailable" ? null : calculatedAqi.length,
      } : {}),
      ...(readVersion === "v2" ? {
        r2_aqi_lookup_key_or_filter: legacyAqiParams,
        r2_aqi_row_count: legacyAqi.length,
        aqi_history_api_row_count: legacyAqi.length,
        aqi_history_api_source_counts: Object.fromEntries(legacyAqi.reduce((m, r) => m.set(String(r.source || "missing"), (m.get(String(r.source || "missing")) || 0) + 1), new Map<string, number>())),
        aqi_history_api_source_coverage_counts: Object.fromEntries(legacyAqi.reduce((m, r) => m.set(String(r.source_coverage || "missing"), (m.get(String(r.source_coverage || "missing")) || 0) + 1), new Map<string, number>())),
        direct_r2_aqi_row_count: legacyAqi.filter(r => String(r.source || "").toLowerCase() === "r2").length,
        obsaqidb_retention_aqi_row_count: legacyAqi.filter(r => String(r.source_coverage || "").toLowerCase() === "retention").length,
        ...mergedDebugCounts,
      } : {}),
    },
    ...mergedBody,
  }, 200, "no-store");
}

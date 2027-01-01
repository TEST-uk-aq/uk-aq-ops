// Platform-neutral functions ported from uk_aq_latest_snapshot_cloud_run/run_job.ts
// at TEST Ops c1d369d2. Keep these in sync until the active builder can share them.
import {
  evaluateLatestCurrentValue,
  normalizeLatestMatrixPollutant,
} from "../uk_aq_latest_snapshot_cloud_run/latest_value_policy.mjs";
import {
  coversMoreThanOneHour,
  storedObservedInterval,
} from "../uk_aq_latest_snapshot_cloud_run/latest_averaging_policy.mjs";

type LatestItem = {
  id: number | null;
  last_value: number | null;
  last_value_at: string | null;
  connector_id: number;
  connector_code: string | null;
  connector_label: string | null;
  station_id: number | null;
  station_label: string | null;
  display_name: string | null;
  pcon_code: string | null;
  la_code: string | null;
  network_id?: number | null;
  network_code?: string | null;
  network_label?: string | null;
  match_id: number | null;
  uk_air_ref: string | null;
  canonical_station_label: string | null;
  site_networks: SiteNetwork[];
  phenomenon_label: string | null;
  pollutant_label: string | null;
  observed_property_code: string | null;
  uom_display: string | null;
};

type ObservationMessageRow = {
  connector_id: number;
  timeseries_id: number;
  observed_at: string;
  value: number | null;
  value_float8_hex: string | null;
  status: string | null;
};

type EligibleObservationMessageRow = ObservationMessageRow & {
  value: number;
};

type LatestStateEntry = {
  connector_id: number;
  timeseries_id: number;
  observed_at: string;
  value: number | null;
  value_float8_hex: string | null;
  status: string | null;
  ingested_at: string | null;
};

type StatePolicySummary = {
  eligible_rows: number;
  skipped_invalid_current_value: number;
  skipped_unsupported_pollutant: number;
  skipped_metadata_unresolved: number;
};

type CoreSnapshotManifest = {
  day_utc: string | null;
  tables: Array<{ table: string; key: string }>;
};

type MetadataConnector = {
  id: number;
  connector_code: string | null;
  label: string | null;
  display_name: string | null;
  station_display_name_template: string | null;
};

type MetadataStation = {
  id: number;
  connector_id: number | null;
  network_id: number | null;
  match_id: number | null;
  station_ref: string | null;
  label: string | null;
  station_name: string | null;
  pcon_code: string | null;
  la_code: string | null;
  removed_at: string | null;
};

type MetadataStationMatch = {
  id: number;
  uk_air_ref: string | null;
  match_name: string | null;
};

type SiteNetwork = {
  network_id: number;
  network_code: string;
  network_label: string;
};

type MetadataNetwork = {
  id: number;
  network_code: string | null;
  display_name: string | null;
  network_type: string | null;
  public_display_enabled: boolean;
};

type MetadataTimeseries = {
  id: number;
  connector_id: number | null;
  station_id: number | null;
  phenomenon_id: number | null;
  label: string | null;
  uom: string | null;
  observed_interval?: string;
};

type MetadataPhenomenon = {
  id: number;
  observed_property_id: number | null;
  label: string | null;
  notation: string | null;
  pollutant_label: string | null;
  source_label: string | null;
};

type MetadataObservedProperty = {
  id: number;
  code: string | null;
  display_name: string | null;
};

type CoreMetadataCacheFile = {
  source_core_prefix?: string;
  schema_version: 3;
  generated_at: string;
  source_day_utc: string | null;
  connectors: MetadataConnector[];
  stations: MetadataStation[];
  station_matches: MetadataStationMatch[];
  networks: MetadataNetwork[];
  timeseries: MetadataTimeseries[];
  phenomena: MetadataPhenomenon[];
  observed_properties: MetadataObservedProperty[];
};

type MetadataIndex = {
  source_day_utc: string | null;
  connectorsById: Map<number, MetadataConnector>;
  stationsById: Map<number, MetadataStation>;
  stationMatchesById: Map<number, MetadataStationMatch>;
  siteNetworksByMatchId: Map<number, SiteNetwork[]>;
  networksById: Map<number, MetadataNetwork>;
  timeseriesById: Map<number, MetadataTimeseries>;
  phenomenaById: Map<number, MetadataPhenomenon>;
  observedPropertyById: Map<number, MetadataObservedProperty>;
};

type SnapshotSourceRow = {
  pollutant: string;
  item: LatestItem;
};

function normalizeText(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeTimestamp(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function normalizeNonEmptyText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function normalizeMatrixPollutant(value: string | null): string | null {
  return normalizeLatestMatrixPollutant(value);
}

function normalizePollutant(value: string | null): string | null {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  const compact = normalized.toLowerCase().replace(/[\s_]/g, "");
  if (compact === "pm25" || compact === "pm2.5") return "pm2.5";
  if (compact === "pm10") return "pm10";
  if (compact === "no2") return "no2";
  return normalized.toLowerCase();
}

function looksLikeUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

function looksLikePollutantUri(value: string): boolean {
  return /dd\.eionet\.europa\.eu\/vocabulary\/aq\/pollutant\//i.test(value);
}

function deriveStationLabel(label: string | null): string | null {
  if (!label) return null;
  const separator = label.includes(" - ") ? " - " : "-";
  const parts = label.split(separator).map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return label;
  if (parts.length > 1 && (looksLikePollutantUri(parts[0]) || looksLikeUrl(parts[0]))) {
    return parts[parts.length - 1];
  }
  if (parts.length === 1 && looksLikeUrl(parts[0])) return null;
  return parts[0];
}

function resolveStationLabel(
  stationLabel: string | null | undefined,
  stationRef: string | null | undefined,
  seriesLabel: string | null,
): string | null {
  const normalizedStationLabel = normalizeNonEmptyText(stationLabel);
  if (normalizedStationLabel) return normalizedStationLabel;
  const derived = normalizeNonEmptyText(deriveStationLabel(seriesLabel));
  if (derived) return derived;
  return normalizeNonEmptyText(stationRef);
}

function resolvePhenomenonLabel(
  observedPropertyDisplayName: string | null | undefined,
  pollutantLabel: string | null | undefined,
  label: string | null | undefined,
  notation: string | null | undefined,
  sourceLabel: string | null | undefined,
): string | null {
  if (observedPropertyDisplayName) return observedPropertyDisplayName;
  if (notation) return notation;
  if (pollutantLabel) return pollutantLabel;
  if (label) return label;
  if (sourceLabel) return sourceLabel.split(/[:/]/).filter(Boolean).pop() ?? null;
  return null;
}

function isTemplateBoundaryChar(char: string): boolean {
  return /\s|[-,:;|/]/.test(char);
}

function trimBoundaryDelimiters(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isTemplateBoundaryChar(value[start])) start += 1;
  while (end > start && isTemplateBoundaryChar(value[end - 1])) end -= 1;
  return value.slice(start, end);
}

function renderDisplayTemplate(template: string, tokens: Record<string, string>): string | null {
  const normalizedStationName = normalizeNonEmptyText(tokens.station_name ?? null);
  const normalizedStationRef = normalizeNonEmptyText(tokens.station_ref ?? null);
  const hasStationNameToken = /\{station_name\}/i.test(template);
  const hasStationRefToken = /\{station_ref\}/i.test(template);
  const safeTokens = { ...tokens };
  if (
    hasStationNameToken &&
    hasStationRefToken &&
    normalizedStationName &&
    normalizedStationRef &&
    normalizedStationName.toLowerCase().includes(normalizedStationRef.toLowerCase())
  ) {
    safeTokens.station_ref = "";
  }
  const rendered = template.replace(/\{(station_name|station_label|station_ref)\}/g, (_, key) => {
    return safeTokens[key] ?? "";
  });
  const cleaned = rendered
    .replace(/\(\s*\)/g, "")
    .replace(/\[\s*\]/g, "")
    .replace(/\s+-\s+/g, " - ")
    .replace(/\s+/g, " ");
  const trimmed = trimBoundaryDelimiters(cleaned).trim();
  return trimmed ? trimmed : null;
}

function formatFallbackDisplayName(
  stationName: string | null | undefined,
  stationLabel: string | null | undefined,
  stationRef: string | null,
  stationId: string | number | null | undefined,
): string | null {
  const normalizedName = normalizeNonEmptyText(stationName);
  const normalizedLabel = normalizeNonEmptyText(stationLabel);
  const normalizedRef = normalizeNonEmptyText(stationRef);
  const normalizedId = normalizeNonEmptyText(stationId !== null && stationId !== undefined ? String(stationId) : null);
  const base = normalizedName ?? normalizedLabel ?? null;
  if (!base) {
    if (normalizedRef) return normalizedRef;
    return normalizedId ? `Station ${normalizedId}` : null;
  }
  if (!normalizedName) return base;
  const normalizedBase = base.toLowerCase();
  if (normalizedRef && normalizedBase.includes(normalizedRef.toLowerCase())) return base;
  return normalizedRef ? `${base} - ${normalizedRef}` : base;
}

function formatDisplayName(
  template: string | null | undefined,
  stationName: string | null | undefined,
  stationLabel: string | null | undefined,
  stationRef: string | number | null,
  stationId: string | number | null | undefined,
): string | null {
  const refText = normalizeNonEmptyText(stationRef !== null && stationRef !== undefined ? String(stationRef) : null);
  const fallback = formatFallbackDisplayName(stationName, stationLabel, refText, stationId);
  const effectiveTemplate = template?.trim();
  if (!effectiveTemplate) return fallback;
  const rendered = renderDisplayTemplate(effectiveTemplate, {
    station_name: stationName ?? "",
    station_label: stationLabel ?? "",
    station_ref: refText ?? "",
  });
  if (rendered) return rendered;
  return fallback;
}

function formatUnit(unit: string | null): string | null {
  if (!unit) return null;
  const trimmed = unit.trim();
  if (!trimmed) return null;
  const normalized = trimmed.toLowerCase().replace(/µ/g, "u");
  if (normalized.includes("ug") && /m\s*[-^]?\s*3/.test(normalized)) return "µg/m³";
  return trimmed;
}

function matrixId(networkGroup: string, pollutant: string, windowLabel: string): string {
  return `network_group=${networkGroup}|pollutant=${pollutant}|window=${windowLabel}`;
}

function toStableJson(value: unknown): string {
  return JSON.stringify(stableSort(value));
}

function stableSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableSort(item));
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj).sort((a, b) => a.localeCompare(b));
    const output: Record<string, unknown> = {};
    for (const key of sortedKeys) output[key] = stableSort(obj[key]);
    return output;
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseNdjsonRows(text: string, maxRows: number): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const trimmed = text.slice(start, end).trim();
    start = end + 1;
    if (!trimmed) continue;
    let row: unknown;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (row && typeof row === "object" && !Array.isArray(row)) {
      if (rows.length === maxRows) throw new RangeError("Core table row budget exceeded");
      rows.push(row as Record<string, unknown>);
    }
  }
  return rows;
}

function parseCoreManifest(text: string): CoreSnapshotManifest {
  const parsed = JSON.parse(text);
  const root = asRecord(parsed) || {};
  const tablesRaw = Array.isArray(root.tables) ? root.tables : [];
  const tables: Array<{ table: string; key: string }> = [];
  for (const item of tablesRaw) {
    const record = asRecord(item);
    if (!record) continue;
    const table = String(record.table || "").trim();
    const key = String(record.key || "").trim();
    if (!table || !key) continue;
    tables.push({ table, key });
  }
  return {
    day_utc: normalizeDay(root.day_utc),
    tables,
  };
}

function normalizeDay(value: unknown): string | null {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  return text;
}

function shiftIsoDay(isoDay: string, dayOffset: number): string {
  const base = new Date(`${isoDay}T00:00:00.000Z`);
  if (Number.isNaN(base.getTime())) return isoDay;
  base.setUTCDate(base.getUTCDate() + dayOffset);
  return base.toISOString().slice(0, 10);
}

function tableKeyFromManifest(manifest: CoreSnapshotManifest, tableName: string): string | null {
  const needle = tableName.trim().toLowerCase();
  for (const entry of manifest.tables) {
    if (entry.table.trim().toLowerCase() === needle) return entry.key;
  }
  return null;
}

function buildMetadataIndex(cache: CoreMetadataCacheFile): MetadataIndex {
  const connectorsById = new Map<number, MetadataConnector>();
  const stationsById = new Map<number, MetadataStation>();
  const stationMatchesById = new Map<number, MetadataStationMatch>();
  const networksById = new Map<number, MetadataNetwork>();
  const timeseriesById = new Map<number, MetadataTimeseries>();
  const phenomenaById = new Map<number, MetadataPhenomenon>();
  const observedPropertyById = new Map<number, MetadataObservedProperty>();

  for (const row of cache.connectors) connectorsById.set(row.id, row);
  for (const row of cache.stations) stationsById.set(row.id, row);
  for (const row of cache.station_matches) stationMatchesById.set(row.id, row);
  for (const row of cache.networks || []) networksById.set(row.id, row);
  for (const row of cache.timeseries) timeseriesById.set(row.id, row);
  for (const row of cache.phenomena) phenomenaById.set(row.id, row);
  for (const row of cache.observed_properties) observedPropertyById.set(row.id, row);

  const siteNetworkMaps = new Map<number, Map<number, SiteNetwork>>();
  for (const station of cache.stations) {
    if (station.removed_at || !station.match_id || !station.network_id) continue;
    const network = networksById.get(station.network_id);
    if (!network?.public_display_enabled || !network.network_code || !network.display_name) continue;
    const byNetworkId = siteNetworkMaps.get(station.match_id) || new Map<number, SiteNetwork>();
    byNetworkId.set(network.id, {
      network_id: network.id,
      network_code: network.network_code,
      network_label: network.display_name,
    });
    siteNetworkMaps.set(station.match_id, byNetworkId);
  }
  const siteNetworksByMatchId = new Map<number, SiteNetwork[]>();
  for (const [matchId, byNetworkId] of siteNetworkMaps) {
    siteNetworksByMatchId.set(
      matchId,
      [...byNetworkId.values()].sort((a, b) => a.network_id - b.network_id),
    );
  }


  return {
    source_day_utc: cache.source_day_utc,
    connectorsById,
    stationsById,
    stationMatchesById,
    siteNetworksByMatchId,
    networksById,
    timeseriesById,
    phenomenaById,
    observedPropertyById,
  };
}

function normalizeCoreMetadataCacheFile(value: unknown): CoreMetadataCacheFile | null {
  if (!value || typeof value !== "object") return null;
  const cache = value as Record<string, unknown>;
  if (!(cache.schema_version === 3 &&
    typeof cache.generated_at === "string" &&
    (cache.source_day_utc === null || typeof cache.source_day_utc === "string") &&
    Array.isArray(cache.connectors) &&
    Array.isArray(cache.stations) &&
    (cache.station_matches === undefined || Array.isArray(cache.station_matches)) &&
    Array.isArray(cache.networks) &&
    Array.isArray(cache.timeseries) &&
    Array.isArray(cache.phenomena) &&
    Array.isArray(cache.observed_properties))) return null;
  return {
    ...(cache as unknown as CoreMetadataCacheFile),
    station_matches: Array.isArray(cache.station_matches)
      ? cache.station_matches as MetadataStationMatch[]
      : [],
  };
}

function coreMetadataTableKeys(manifest: CoreSnapshotManifest): Map<string, string> {
  const keys = new Map<string, string>();
  const requiredTables = [
    "connectors",
    "networks",
    "stations",
    "timeseries",
    "phenomena",
    "observed_properties",
  ];
  for (const tableName of requiredTables) {
    const key = tableKeyFromManifest(manifest, tableName);
    if (!key) throw new Error(`Core snapshot manifest missing table ${tableName}`);
    keys.set(tableName, key);
  }
  const stationMatchesKey = tableKeyFromManifest(manifest, "station_matches");
  if (stationMatchesKey) keys.set("station_matches", stationMatchesKey);
  return keys;
}

function mapConnectorRows(rows: Array<Record<string, unknown>>): MetadataConnector[] {
  const output: MetadataConnector[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    output.push({
      id: Math.trunc(id),
      connector_code: normalizeNonEmptyText(String(row.connector_code ?? "")),
      label: normalizeNonEmptyText(String(row.label ?? "")),
      display_name: normalizeNonEmptyText(String(row.display_name ?? "")),
      station_display_name_template: normalizeNonEmptyText(String(row.station_display_name_template ?? "")),
    });
  }
  return output;
}

function mapStationRows(rows: Array<Record<string, unknown>>): MetadataStation[] {
  const output: MetadataStation[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const connectorId = Number(row.connector_id);
    output.push({
      id: Math.trunc(id),
      connector_id: Number.isInteger(connectorId) && connectorId > 0 ? Math.trunc(connectorId) : null,
      network_id: (() => {
        const networkId = Number(row.network_id);
        return Number.isInteger(networkId) && networkId > 0 ? Math.trunc(networkId) : null;
      })(),
      match_id: (() => {
        const matchId = Number(row.match_id);
        return Number.isInteger(matchId) && matchId > 0 ? Math.trunc(matchId) : null;
      })(),
      station_ref: normalizeNonEmptyText(String(row.station_ref ?? "")),
      label: normalizeNonEmptyText(String(row.label ?? "")),
      station_name: normalizeNonEmptyText(String(row.station_name ?? "")),
      pcon_code: normalizeNonEmptyText(String(row.pcon_code ?? "")),
      la_code: normalizeNonEmptyText(String(row.la_code ?? "")),
      removed_at: normalizeTimestamp(row.removed_at),
    });
  }
  return output;
}

function mapStationMatchRows(rows: Array<Record<string, unknown>>): MetadataStationMatch[] {
  const output: MetadataStationMatch[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    output.push({
      id: Math.trunc(id),
      uk_air_ref: normalizeNonEmptyText(String(row.uk_air_ref ?? "")),
      match_name: normalizeNonEmptyText(String(row.match_name ?? "")),
    });
  }
  return output;
}

function mapNetworkRows(rows: Array<Record<string, unknown>>): MetadataNetwork[] {
  const output: MetadataNetwork[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    output.push({
      id: Math.trunc(id),
      network_code: normalizeNonEmptyText(String(row.network_code ?? row.code ?? "")),
      display_name: normalizeNonEmptyText(String(row.display_name ?? row.label ?? "")),
      network_type: normalizeNonEmptyText(String(row.network_type ?? "")),
      public_display_enabled: Boolean(row.public_display_enabled),
    });
  }
  return output;
}

function mapTimeseriesRows(rows: Array<Record<string, unknown>>): MetadataTimeseries[] {
  const output: MetadataTimeseries[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const connectorId = Number(row.connector_id);
    const stationId = Number(row.station_id);
    const phenomenonId = Number(row.phenomenon_id);
    output.push({
      id: Math.trunc(id),
      connector_id: Number.isInteger(connectorId) && connectorId > 0 ? Math.trunc(connectorId) : null,
      station_id: Number.isInteger(stationId) && stationId > 0 ? Math.trunc(stationId) : null,
      phenomenon_id: Number.isInteger(phenomenonId) && phenomenonId > 0 ? Math.trunc(phenomenonId) : null,
      label: normalizeNonEmptyText(String(row.label ?? "")),
      uom: normalizeNonEmptyText(String(row.uom ?? "")),
      observed_interval: storedObservedInterval(row.metadata),
    });
  }
  return output;
}

function mapPhenomenonRows(rows: Array<Record<string, unknown>>): MetadataPhenomenon[] {
  const output: MetadataPhenomenon[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    const observedPropertyId = Number(row.observed_property_id);
    output.push({
      id: Math.trunc(id),
      observed_property_id: Number.isInteger(observedPropertyId) && observedPropertyId > 0
        ? Math.trunc(observedPropertyId)
        : null,
      label: normalizeNonEmptyText(String(row.label ?? "")),
      notation: normalizeNonEmptyText(String(row.notation ?? "")),
      pollutant_label: normalizeNonEmptyText(String(row.pollutant_label ?? "")),
      source_label: normalizeNonEmptyText(String(row.source_label ?? row.eionet_uri ?? "")),
    });
  }
  return output;
}

function mapObservedPropertyRows(rows: Array<Record<string, unknown>>): MetadataObservedProperty[] {
  const output: MetadataObservedProperty[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || id <= 0) continue;
    output.push({
      id: Math.trunc(id),
      code: normalizeNonEmptyText(String(row.code ?? "")),
      display_name: normalizeNonEmptyText(String(row.display_name ?? "")),
    });
  }
  return output;
}

function resolveEligibleStateRows(
  rows: ObservationMessageRow[],
  metadata: MetadataIndex,
): { rows: EligibleObservationMessageRow[]; summary: StatePolicySummary } {
  const eligibleRows: EligibleObservationMessageRow[] = [];
  const summary: StatePolicySummary = {
    eligible_rows: 0,
    skipped_invalid_current_value: 0,
    skipped_unsupported_pollutant: 0,
    skipped_metadata_unresolved: 0,
  };

  for (const row of rows) {
    const series = metadata.timeseriesById.get(row.timeseries_id);
    if (!series) {
      summary.skipped_metadata_unresolved += 1;
      continue;
    }
    const phenomenon = series.phenomenon_id ? metadata.phenomenaById.get(series.phenomenon_id) || null : null;
    const observedProperty = phenomenon?.observed_property_id
      ? metadata.observedPropertyById.get(phenomenon.observed_property_id) || null
      : null;
    const pollutantNormalized = normalizePollutant(
      observedProperty?.code ??
        phenomenon?.notation ??
        phenomenon?.pollutant_label ??
        phenomenon?.label ??
        null,
    );
    const decision = evaluateLatestCurrentValue({
      matrixPollutant: normalizeMatrixPollutant(pollutantNormalized),
      value: row.value,
    });
    if (!decision.eligible) {
      if (decision.reason === "unsupported_pollutant") {
        summary.skipped_unsupported_pollutant += 1;
      } else {
        summary.skipped_invalid_current_value += 1;
      }
      continue;
    }
    if (typeof row.value !== "number") {
      summary.skipped_invalid_current_value += 1;
      continue;
    }

    eligibleRows.push({ ...row, value: row.value });
    summary.eligible_rows += 1;
  }

  return { rows: eligibleRows, summary };
}

function deriveNextCursor(rows: LatestItem[]): { since: string | null; sinceId: number | null } {
  let bestSince: string | null = null;
  let bestId: number | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const since = normalizeTimestamp(row.last_value_at);
    if (!since) continue;
    const rowMs = Date.parse(since);
    const rowId = Number.isInteger(row.id) && (row.id as number) >= 0 ? (row.id as number) : 0;
    if (rowMs > bestMs) {
      bestMs = rowMs;
      bestSince = since;
      bestId = rowId;
      continue;
    }
    if (rowMs === bestMs) {
      const currentId = bestId ?? 0;
      if (rowId > currentId) bestId = rowId;
    }
  }
  return { since: bestSince, sinceId: bestSince ? (bestId ?? 0) : null };
}

function minMaxObservedAt(rows: LatestItem[]): { min: string | null; max: string | null } {
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  let min: string | null = null;
  let max: string | null = null;
  for (const row of rows) {
    const value = normalizeTimestamp(row.last_value_at);
    if (!value) continue;
    const ms = Date.parse(value);
    if (ms < minMs) {
      minMs = ms;
      min = value;
    }
    if (ms > maxMs) {
      maxMs = ms;
      max = value;
    }
  }
  return { min, max };
}

function buildSourceRows(
  stateMap: Map<string, LatestStateEntry>,
  metadata: MetadataIndex,
): { rows: SnapshotSourceRow[]; missingMetadata: number } {
  const rows: SnapshotSourceRow[] = [];
  let missingMetadata = 0;

  for (const state of stateMap.values()) {
    const series = metadata.timeseriesById.get(state.timeseries_id);
    if (!series) {
      missingMetadata += 1;
      continue;
    }
    if (coversMoreThanOneHour(series.observed_interval)) continue;
    const station = series.station_id ? metadata.stationsById.get(series.station_id) || null : null;
    const connectorId = series.connector_id || state.connector_id;
    const connector = connectorId ? metadata.connectorsById.get(connectorId) || null : null;
    const phenomenon = series.phenomenon_id ? metadata.phenomenaById.get(series.phenomenon_id) || null : null;
    const observedProperty = phenomenon?.observed_property_id
      ? metadata.observedPropertyById.get(phenomenon.observed_property_id) || null
      : null;

    const pollutantNormalized = normalizePollutant(
      observedProperty?.code ??
        phenomenon?.notation ??
        phenomenon?.pollutant_label ??
        phenomenon?.label ??
        null,
    );
    const matrixPollutant = normalizeMatrixPollutant(pollutantNormalized);
    if (!matrixPollutant) continue;

    if (!evaluateLatestCurrentValue({ matrixPollutant, value: state.value }).eligible) continue;
    if (!(station?.pcon_code || station?.la_code)) continue;

    const network = station?.network_id ? metadata.networksById.get(station.network_id) || null : null;
    if (!network?.network_code || !network.display_name) {
      missingMetadata += 1;
      continue;
    }
    if (!network.public_display_enabled) continue;

    const stationLabel = resolveStationLabel(station?.label, station?.station_ref, series.label ?? null);
    const stationNetworkFields = {
      network_id: network.id,
      network_code: network.network_code,
      network_label: network.display_name,
    };
    const stationMatch = station?.match_id
      ? metadata.stationMatchesById.get(station.match_id) || null
      : null;
    const canonicalSiteFields = stationMatch
      ? {
        match_id: stationMatch.id,
        uk_air_ref: stationMatch.uk_air_ref,
        canonical_station_label: stationMatch.match_name,
        site_networks: (metadata.siteNetworksByMatchId.get(stationMatch.id) || [])
          .map((entry) => ({ ...entry })),
      }
      : {
        match_id: null,
        uk_air_ref: null,
        canonical_station_label: null,
        site_networks: [{ ...stationNetworkFields }],
      };

    const phenomenonLabel = resolvePhenomenonLabel(
      observedProperty?.display_name,
      phenomenon?.pollutant_label,
      phenomenon?.label,
      phenomenon?.notation,
      phenomenon?.source_label,
    );

    const item: LatestItem = {
      id: series.id,
      last_value: state.value,
      last_value_at: state.observed_at,
      connector_id: state.connector_id,
      connector_code: connector?.connector_code || null,
      connector_label: connector?.display_name || connector?.label || null,
      station_id: station?.id ?? null,
      station_label: stationLabel,
      display_name: formatDisplayName(
        connector?.station_display_name_template,
        station?.station_name,
        stationLabel,
        station?.station_ref || null,
        station?.id ?? null,
      ),
      pcon_code: station?.pcon_code ?? null,
      la_code: station?.la_code ?? null,
      ...stationNetworkFields,
      ...canonicalSiteFields,
      phenomenon_label: phenomenonLabel,
      pollutant_label: phenomenonLabel,
      observed_property_code: pollutantNormalized,
      uom_display: formatUnit(series.uom),
    };

    rows.push({
      pollutant: matrixPollutant,
      item,
    });
  }

  return { rows, missingMetadata };
}

function sortSnapshotRows(rows: LatestItem[]): LatestItem[] {
  return rows.sort((a, b) => {
    const aPollutant = a.phenomenon_label ?? a.pollutant_label ?? "";
    const bPollutant = b.phenomenon_label ?? b.pollutant_label ?? "";
    const pollutantCompare = aPollutant.localeCompare(bPollutant);
    if (pollutantCompare !== 0) return pollutantCompare;
    const aStation = a.station_label ?? "";
    const bStation = b.station_label ?? "";
    return aStation.localeCompare(bStation);
  });
}


export {
  asRecord,
  buildMetadataIndex,
  buildSourceRows,
  coreMetadataTableKeys,
  deriveNextCursor,
  mapConnectorRows,
  mapNetworkRows,
  mapObservedPropertyRows,
  mapPhenomenonRows,
  mapStationMatchRows,
  mapStationRows,
  mapTimeseriesRows,
  matrixId,
  minMaxObservedAt,
  normalizeCoreMetadataCacheFile,
  normalizeTimestamp,
  parseCoreManifest,
  parseNdjsonRows,
  resolveEligibleStateRows,
  shiftIsoDay,
  sortSnapshotRows,
  toStableJson,
};

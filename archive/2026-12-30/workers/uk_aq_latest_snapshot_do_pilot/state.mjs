import {
  compareLatestStateRows,
  latestStateKey,
  serializeLatestState,
} from "../uk_aq_latest_snapshot_cloud_run/latest_state_core.mjs";
import { PilotError } from "./config.mjs";
import { decoder, isSha256, jsonBytes, MiB, readBytes, sameObject, sha256 } from "./io.mjs";
import {
  buildMetadataIndex,
  coreMetadataTableKeys,
  mapConnectorRows,
  mapNetworkRows,
  mapObservedPropertyRows,
  mapPhenomenonRows,
  mapStationMatchRows,
  mapStationRows,
  mapTimeseriesRows,
  normalizeCoreMetadataCacheFile,
  normalizeTimestamp,
  parseCoreManifest,
  parseNdjsonRows,
  resolveEligibleStateRows,
  shiftIsoDay,
} from "./model.ts";

const MAX_STATE_ENTRIES = 50_000;
const MAX_STATE_BYTES = 8 * MiB;
const MAX_METADATA_BYTES = 8 * MiB;
const CORE_LOOKBACK_DAYS = 14;
const TABLE_MAPPERS = {
  connectors: mapConnectorRows,
  networks: mapNetworkRows,
  stations: mapStationRows,
  station_matches: mapStationMatchRows,
  timeseries: mapTimeseriesRows,
  phenomena: mapPhenomenonRows,
  observed_properties: mapObservedPropertyRows,
};

export async function loadCheckpoint(r2, config) {
  if (!config.seedKey) {
    const state = await r2.load(config.stateKey, MAX_STATE_BYTES, parseState);
    if (!state?.value) throw new PilotError("missing_or_invalid_durable_state");
    return { state, seedHash: null };
  }
  const seed = await r2.load(config.seedKey, 16 * 1024, (value) => {
    const created = normalizeTimestamp(value?.subscription_created_at);
    const captured = normalizeTimestamp(value?.captured_at);
    if (value?.schema_version !== 1 || value.subscription !== config.subscription ||
      value.core_metadata_prefix !== config.core || !isSha256(value.state_sha256) ||
      !isSha256(value.source_manifest_sha256) || !isSha256(value.source_metadata_cache_sha256) ||
      !created || !captured || created > captured || Date.parse(captured) > Date.now()) return null;
    return value;
  });
  if (!seed?.value) throw new PilotError("missing_or_invalid_pilot_seed");

  const state = await r2.load(config.stateKey, MAX_STATE_BYTES, parseState);
  if (!state?.value) throw new PilotError("missing_or_invalid_durable_state");
  // A baseline has the exact captured hash. Every checkpoint the pilot
  // commits carries the hash of the immutable enrolment record.
  const lineage = state.object.customMetadata?.pilot_seed_sha256;
  if (lineage ? lineage !== seed.hash : state.hash !== seed.value.state_sha256) {
    throw new PilotError("state_seed_lineage_mismatch");
  }
  return { state, seedHash: seed.hash };
}

function parseState(value) {
  if (value?.schema_version !== 1 || !normalizeTimestamp(value.updated_at) || !Array.isArray(value.entries) ||
    !value.entries.length || value.entries.length > MAX_STATE_ENTRIES) return null;
  const entries = new Map();
  for (const row of value.entries) {
    const observedAt = normalizeTimestamp(row?.observed_at);
    const ingestedAt = normalizeTimestamp(row?.ingested_at);
    if (!observedAt || (row.ingested_at != null && !ingestedAt) ||
      !Number.isInteger(row.connector_id) || row.connector_id <= 0 ||
      !Number.isInteger(row.timeseries_id) || row.timeseries_id <= 0 ||
      !Number.isFinite(row.value) ||
      (row.value_float8_hex != null && typeof row.value_float8_hex !== "string") ||
      (row.status != null && typeof row.status !== "string")) return null;
    const key = latestStateKey(row.connector_id, row.timeseries_id);
    if (entries.has(key)) return null;
    entries.set(key, {
      connector_id: row.connector_id,
      timeseries_id: row.timeseries_id,
      observed_at: observedAt,
      value: row.value,
      status: row.status ?? null,
      value_float8_hex: row.value_float8_hex ?? null,
      ingested_at: ingestedAt,
    });
  }
  return entries;
}

async function newestCoreManifest(r2, prefix) {
  const today = new Date().toISOString().slice(0, 10);
  for (let offset = 0; offset <= CORE_LOOKBACK_DAYS; offset++) {
    const day = shiftIsoDay(today, -offset);
    const key = `${prefix}/day_utc=${day}/manifest.json`;
    const object = await r2.coreHead(key);
    if (object?.version && object.etag && object.uploaded instanceof Date) return { day, key, object };
    if (object) throw new PilotError("core_manifest_identity_missing");
  }
  throw new PilotError("core_manifest_missing");
}

export async function loadMetadata(r2, config, summary) {
  const newest = await newestCoreManifest(r2, config.core);
  const cached = await r2.load(config.metadataKey, MAX_METADATA_BYTES, (value) => {
    const document = normalizeCoreMetadataCacheFile(value);
    return document ? { document, index: null } : null;
  });
  if (cached?.value) {
    const { document } = cached.value;
    const generated = Date.parse(document.generated_at);
    const now = Date.now();
    if (document.source_core_prefix === config.core && document.source_day_utc === newest.day &&
      generated >= newest.object.uploaded.getTime() && generated <= now && now - generated <= config.ttlMs &&
      document.source_core_manifest_version === newest.object.version &&
      document.source_core_manifest_etag === newest.object.etag) {
      cached.value.index ??= buildMetadataIndex(document);
      summary.metadata = { day_utc: newest.day, refreshed: false };
      return { index: cached.value.index, hash: cached.hash, refreshed: false };
    }
  }

  const input = await r2.coreGet(newest.key, 512 * 1024);
  if (!sameObject(input?.object, newest.object)) throw new PilotError("core_manifest_changed_during_read");
  const text = decoder.decode(input.bytes);
  let manifest;
  let tables;
  let inventory;
  try {
    manifest = parseCoreManifest(text);
    tables = coreMetadataTableKeys(manifest);
    inventory = JSON.parse(text).tables;
  } catch {
    throw new PilotError("core_manifest_invalid_or_incomplete");
  }
  if (manifest.day_utc !== null && manifest.day_utc !== newest.day) throw new PilotError("core_manifest_day_mismatch");
  const document = {
    source_core_prefix: config.core,
    schema_version: 2,
    generated_at: null,
    source_day_utc: newest.day,
    source_core_manifest_version: newest.object.version,
    source_core_manifest_etag: newest.object.etag,
    station_matches: [],
  };
  let expandedBytes = 0;
  for (const [table, key] of tables) {
    const dayPath = `${config.core}/day_utc=${newest.day}/`;
    if (!key.startsWith(dayPath) || !/^[a-z0-9_./=-]+$/i.test(key) ||
      key.split("/").some((part) => !part || part === ".." || part === ".")) {
      throw new PilotError("core_table_outside_snapshot");
    }
    const object = await r2.coreGet(key, 8 * MiB);
    if (!object) throw new PilotError("core_table_missing");
    const expectedHash = inventory.find((entry) => entry?.key === key)?.sha256;
    if (expectedHash !== undefined && (!isSha256(expectedHash) || expectedHash !== await sha256(object.bytes))) {
      throw new PilotError("core_table_checksum_mismatch");
    }
    const expanded = key.endsWith(".gz")
      ? await readBytes(new Blob([object.bytes]).stream().pipeThrough(new DecompressionStream("gzip")), 12 * MiB)
      : object.bytes;
    expandedBytes += expanded.byteLength;
    if (expandedBytes > 32 * MiB) throw new PilotError("core_expanded_byte_budget");
    let rows;
    try {
      rows = parseNdjsonRows(decoder.decode(expanded), 50_000);
    } catch (error) {
      if (error instanceof RangeError) throw new PilotError("core_table_row_budget");
      throw error;
    }
    document[table] = TABLE_MAPPERS[table](rows);
  }

  const verified = await newestCoreManifest(r2, config.core);
  if (verified.key !== newest.key || !sameObject(verified.object, newest.object)) {
    throw new PilotError("core_manifest_changed_during_refresh");
  }
  document.generated_at = new Date().toISOString();
  const index = buildMetadataIndex(document);
  const bytes = jsonBytes(document);
  if (bytes.byteLength > MAX_METADATA_BYTES) throw new PilotError("metadata_cache_byte_budget");
  const hash = await sha256(bytes);
  if (hash !== cached?.hash) {
    await r2.put(config.metadataKey, bytes, {
      previous: cached?.object,
      hash,
      value: { document, index },
    });
  }
  summary.metadata = { day_utc: newest.day, refreshed: true, expanded_table_bytes: expandedBytes };
  return { index, hash, refreshed: true };
}

export async function applyAndPersist(r2, config, checkpoint, rows, metadata, ingestedAt, summary) {
  const connectorCounts = new Map();
  function connector(id) {
    const key = connectorCounts.has(id) || connectorCounts.size < 31 ? id : "other";
    let totals = connectorCounts.get(key);
    if (!totals) {
      totals = { received: 0, eligible: 0, transitions: 0, changed_timeseries: 0 };
      connectorCounts.set(key, totals);
    }
    return totals;
  }

  for (const row of rows) connector(row.connector_id).received++;
  const eligible = resolveEligibleStateRows(rows, metadata.index);
  summary.state_policy = eligible.summary;
  const stats = summary.state;
  const changedKeys = new Set();
  const state = checkpoint.state;
  const candidate = eligible.rows.length ? new Map(state.value) : state.value;

  // Keep the Cloud Run application loop's semantics. The direct comparator
  // reuse lets us classify accepted ties and genuine changes in the same pass.
  for (const row of eligible.rows) {
    const totals = connector(row.connector_id);
    totals.eligible++;
    const key = latestStateKey(row.connector_id, row.timeseries_id);
    const current = candidate.get(key);
    const next = { ...row, ingested_at: ingestedAt };
    if (current) {
      const comparison = compareLatestStateRows(current, next);
      if (comparison >= 0) {
        if (comparison === 0) stats.skipped_duplicate++;
        else stats.skipped_older++;
        continue;
      }
      const sameObservation = row.observed_at === current.observed_at &&
        Object.is(row.value, current.value) && row.value_float8_hex === current.value_float8_hex &&
        row.status === current.status;
      if (sameObservation) stats.identical_same_timestamp_accepted++;
      else stats.genuine_measurement_changes++;
      stats.applied_newer++;
    } else {
      stats.applied_new++;
      stats.genuine_measurement_changes++;
    }
    candidate.set(key, next);
    totals.transitions++;
    if (!changedKeys.has(key)) {
      changedKeys.add(key);
      totals.changed_timeseries++;
    }
  }
  summary.connectors = Object.fromEntries(connectorCounts);
  stats.transitions = stats.applied_new + stats.applied_newer;
  stats.unique_changed_timeseries = changedKeys.size;
  stats.entries = candidate.size;
  if (candidate.size > MAX_STATE_ENTRIES) throw new PilotError("state_entry_budget");
  if (!stats.transitions) return state;

  const bytes = new TextEncoder().encode(serializeLatestState(candidate, ingestedAt));
  if (bytes.byteLength > MAX_STATE_BYTES) throw new PilotError("state_byte_budget");
  const hash = await sha256(bytes);
  if (hash === state.hash) return state;
  // The current build uses Cloud Run's application order. The next run sees
  // canonical persisted order, including latest rows tied on display labels.
  const persistedOrder = [...candidate.entries()].sort(([, left], [, right]) =>
    left.connector_id - right.connector_id || left.timeseries_id - right.timeseries_id);
  const persisted = new Map(persistedOrder.map(([key, row]) => [
    key, Object.is(row.value, -0) ? { ...row, value: 0 } : row,
  ]));
  const saved = await r2.put(config.stateKey, bytes, {
    previous: state.object,
    hash,
    customMetadata: checkpoint.seedHash ? { pilot_seed_sha256: checkpoint.seedHash } : undefined,
    value: persisted,
  });
  stats.written = true;
  return { ...saved, value: candidate };
}

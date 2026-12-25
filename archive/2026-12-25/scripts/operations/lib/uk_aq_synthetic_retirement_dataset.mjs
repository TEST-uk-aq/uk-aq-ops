// Synthetic TEST acceptance input. This module never contacts a provider.
import { buildHistoryV2PartKey, buildHistoryV2ConnectorManifest, buildHistoryV2DayManifest,
  buildHistoryV2ConnectorManifestKey, buildHistoryV2DayManifestKey } from "../../../workers/shared/uk_aq_r2_history_canonical.mjs";
import { buildCanonicalObservationTimeseriesAlignedFiles } from "../../../workers/shared/uk_aq_observation_history_target_writer.mjs";
import { ACCEPTED_OBSERVATION_HISTORY_WRITER_LIMITS_V3 as writerLimits } from "../../../workers/shared/uk_aq_observation_history_writer_limits_v3.mjs";
import { buildObservationHistoryV3SteadyStatePartition } from "../../../workers/shared/uk_aq_observation_history_steady_state_writer_v3.mjs";

export const syntheticConnectors = Object.freeze([900000001, 900000002, 900000003]);
export const syntheticDays = Object.freeze(["2099-01-01", "2099-01-02"]);
export const syntheticPollutants = Object.freeze(["no2", "o3", "pm10"]);
const seriesPerScope = 200;
const maxFiles = 3000;
const maxBytes = 50 * 1024 * 1024;
const targetBytes = 25_000_000;

// Two consecutive days in one month of a synthetic year, so a fresh dataset has
// the same shape as the original and owns its whole year prefix.
export function syntheticDaysFrom(startDay) {
  const start = new Date(`${startDay}T00:00:00.000Z`);
  if (!/^209\d-\d{2}-\d{2}$/.test(startDay ?? "") || Number.isNaN(start.getTime()) ||
      start.toISOString().slice(0, 10) !== startDay) throw new Error("Synthetic start day must be a real date in 2090-2099");
  const next = new Date(start.getTime() + 86_400_000).toISOString().slice(0, 10);
  if (next.slice(0, 7) !== startDay.slice(0, 7)) throw new Error("Synthetic days must fall within one month");
  return Object.freeze([startDay, next]);
}

export function buildSyntheticRetirementPartitions(days = syntheticDays) {
  const partitions = [];
  for (const day_utc of days) {
    for (const [connectorOrdinal, connector_id] of syntheticConnectors.entries()) {
      for (const [pollutantOrdinal, pollutant_code] of syntheticPollutants.entries()) {
        const rows = [];
        for (let series = 0; series < seriesPerScope; series += 1) {
          const timeseries_id = 900000001 + connectorOrdinal * 1000000 + pollutantOrdinal * 10000 + series;
          const station_id = 800000001 + connectorOrdinal * 10000 + pollutantOrdinal * 1000 + series;
          for (let ordinal = 0; ordinal < (series % 2 === 0 ? 2 : 1); ordinal += 1) {
            rows.push({ connector_id, station_id, timeseries_id, pollutant_code,
              observed_at_utc: new Date(Date.parse(`${day_utc}T00:00:00.000Z`) +
                (series * 3 + ordinal) * 60000).toISOString(),
              value: Number((pollutantOrdinal + connectorOrdinal / 10 + series / 1000 + ordinal / 10000).toFixed(4)),
              verification_status: null });
          }
        }
        partitions.push({ scope: { day_utc, connector_id, pollutant_code }, rows });
      }
    }
  }
  return partitions;
}

export function previewSyntheticRetirementPartitions(partitions = buildSyntheticRetirementPartitions()) {
  const connectors = new Set(partitions.map(x => x.scope.connector_id));
  const days = new Set(partitions.map(x => x.scope.day_utc));
  const folders = new Set(partitions.map(x =>
    `${x.scope.day_utc}/${x.scope.connector_id}/${x.scope.pollutant_code}`));
  if (connectors.size > 3 || days.size > 5 || folders.size > 20) {
    throw new Error("Synthetic scope exceeds connector, day or pollutant-folder limit");
  }
  let parquet_files = 0;
  let parquet_bytes = 0;
  let canonical_manifest_bytes = 0;
  let index_bytes = 0;
  let index_objects = 0;
  const preparedPartitions = [];
  let min_file_bytes = Infinity;
  let max_file_bytes = 0;
  for (const { scope, rows } of partitions) {
    const built = buildCanonicalObservationTimeseriesAlignedFiles(rows, {
      partition: scope, limits: writerLimits,
      fileKeyForOrdinal: ordinal => buildHistoryV2PartKey(
        "history/v3/observations", scope.day_utc, scope.connector_id, scope.pollutant_code, ordinal),
    });
    parquet_files += built.metadata.file_count;
    const prepared = buildObservationHistoryV3SteadyStatePartition({ source: "supported_backfill",
      scope, rows, targetWriterGitSha: "0000000000000000000000000000000000000000" });
    preparedPartitions.push(prepared);
    if (prepared.file_intents.length !== built.metadata.file_count) throw new Error("Preview file count drift");
    canonical_manifest_bytes += prepared.canonical_pollutant_manifest.byte_size;
    index_bytes += prepared.v3_hierarchy.publication_objects.reduce((n, object) => n + object.byte_size, 0);
    index_objects += prepared.v3_hierarchy.publication_objects.length;
    for (const file of built.metadata.files) {
      parquet_bytes += file.byte_size;
      min_file_bytes = Math.min(min_file_bytes, file.byte_size);
      max_file_bytes = Math.max(max_file_bytes, file.byte_size);
    }
    if (parquet_files > maxFiles || parquet_bytes > maxBytes) throw new Error("Synthetic Parquet limit exceeded");
  }
  const parentPayloads = [];
  for (const day of days) {
    const dayConnectors = [];
    for (const connector of connectors) {
      const childManifests = preparedPartitions.filter(x => x.scope.day_utc === day &&
        x.scope.connector_id === connector).map(x => x.canonical_pollutant_manifest.payload);
      const manifest = buildHistoryV2ConnectorManifest({ domain: "observations", dayUtc: day,
        connectorId: connector, manifestKey: buildHistoryV2ConnectorManifestKey("history/v3/observations", day, connector),
        pollutantManifests: childManifests, writerGitSha: "0000000000000000000000000000000000000000", backedUpAtUtc: null });
      parentPayloads.push(manifest);
      dayConnectors.push(manifest);
    }
    parentPayloads.push(buildHistoryV2DayManifest({ domain: "observations", dayUtc: day,
      manifestKey: buildHistoryV2DayManifestKey("history/v3/observations", day),
      connectorManifests: dayConnectors, writerGitSha: "0000000000000000000000000000000000000000", backedUpAtUtc: null }));
  }
  const parent_manifest_bytes = parentPayloads.reduce((n, x) => n + Buffer.byteLength(JSON.stringify(x)), 0);
  // Reserve for changed month/year/root and the global latest registry delta.
  const aggregate_reserve_bytes = 500_000;
  const bounded_total_bytes = parquet_bytes + canonical_manifest_bytes + index_bytes +
    parent_manifest_bytes + aggregate_reserve_bytes;
  if (bounded_total_bytes > maxBytes || bounded_total_bytes > targetBytes) {
    throw new Error("Synthetic artifact byte budget exceeded");
  }
  return { days: days.size, connectors: connectors.size, pollutant_folders: folders.size,
    partitions: partitions.length, rows: partitions.reduce((n, x) => n + x.rows.length, 0),
    parquet_files, parquet_bytes, min_file_bytes, max_file_bytes,
    canonical_manifest_bytes, index_bytes, index_objects, parent_manifest_bytes, aggregate_reserve_bytes,
    bounded_total_bytes, within_25mb_target: true };
}

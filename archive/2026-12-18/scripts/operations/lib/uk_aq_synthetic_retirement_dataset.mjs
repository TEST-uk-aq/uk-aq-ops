import {
  buildCanonicalObservationTimeseriesAlignedFiles,
} from "../../../workers/shared/uk_aq_observation_history_target_writer.mjs";

const CONNECTOR_IDS = Object.freeze([900000001, 900000002, 900000003]);
const POLLUTANT_CODES = Object.freeze([
  "no2", "no", "nox", "o3", "pm10", "pm2.5", "pm1", "so2", "co", "bc",
  "temperature", "humidity", "pressure", "wind_speed", "wind_direction",
  "rainfall", "uv", "daq", "nh3", "voc",
]);
const DAYS = Object.freeze([
  "2099-01-01", "2099-01-02", "2099-01-03", "2099-01-04", "2099-01-05",
]);
const ROWS_PER_SCOPE = 7;
const MAX_FILES = 3000;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const TARGET_PARQUET_BYTES = 25 * 1024 * 1024;
const ESTIMATED_MANIFEST_BYTES = 256 * 1024;

function assertWithinHardLimits({ rows, fileCount, parquetBytes, manifestBytes }) {
  const connectorCount = new Set(rows.map((row) => row.connector_id)).size;
  const dayCount = new Set(rows.map((row) => row.observed_at_utc.slice(0, 10))).size;
  const folderCount = new Set(rows.map((row) => row.pollutant_code)).size;
  if (fileCount > MAX_FILES) throw new RangeError(`Planned files ${fileCount} exceed ${MAX_FILES}`);
  if (parquetBytes + manifestBytes > MAX_TOTAL_BYTES) {
    throw new RangeError(`Planned bytes ${parquetBytes + manifestBytes} exceed ${MAX_TOTAL_BYTES}`);
  }
  if (dayCount > 5) throw new RangeError(`Planned days ${dayCount} exceed 5`);
  if (connectorCount > 3) throw new RangeError(`Planned connectors ${connectorCount} exceed 3`);
  if (folderCount > 20) throw new RangeError(`Planned pollutant folders ${folderCount} exceed 20`);
  if (parquetBytes > TARGET_PARQUET_BYTES) {
    throw new RangeError(`Planned Parquet bytes ${parquetBytes} exceed ${TARGET_PARQUET_BYTES}`);
  }
}

function makeRows() {
  const rows = [];
  for (let dayIndex = 0; dayIndex < DAYS.length; dayIndex += 1) {
    for (let connectorIndex = 0; connectorIndex < CONNECTOR_IDS.length; connectorIndex += 1) {
      for (let pollutantIndex = 0; pollutantIndex < POLLUTANT_CODES.length; pollutantIndex += 1) {
        for (let rowIndex = 0; rowIndex < ROWS_PER_SCOPE; rowIndex += 1) {
          const secondOfDay = connectorIndex * 20_000 + pollutantIndex * 100 + rowIndex;
          const timestamp = new Date(Date.parse(`${DAYS[dayIndex]}T00:00:00.000Z`) + secondOfDay * 1000);
          const timeseriesId = 900_000_000 + connectorIndex * 100_000 + pollutantIndex * 100 + rowIndex + 1;
          rows.push({
            connector_id: CONNECTOR_IDS[connectorIndex],
            station_id: 800_000_000 + connectorIndex * 1000 + 1,
            timeseries_id: timeseriesId,
            pollutant_code: POLLUTANT_CODES[pollutantIndex],
            observed_at_utc: timestamp.toISOString(),
            value: Number((pollutantIndex + rowIndex / 10 + connectorIndex / 100).toFixed(3)),
            verification_status: null,
          });
        }
      }
    }
  }
  return rows;
}

function partitionRows(rows) {
  const scopes = new Map();
  for (const row of rows) {
    const day_utc = row.observed_at_utc.slice(0, 10);
    const scope = { day_utc, connector_id: row.connector_id, pollutant_code: row.pollutant_code };
    const key = `${day_utc}/${row.connector_id}/${row.pollutant_code}`;
    if (!scopes.has(key)) scopes.set(key, { scope, rows: [] });
    scopes.get(key).rows.push(row);
  }
  return [...scopes.values()].sort((a, b) =>
    a.scope.day_utc.localeCompare(b.scope.day_utc) ||
    a.scope.connector_id - b.scope.connector_id ||
    a.scope.pollutant_code.localeCompare(b.scope.pollutant_code));
}

function targetForPartition(partition, limits) {
  return buildCanonicalObservationTimeseriesAlignedFiles(partition.rows, {
    partition: partition.scope,
    limits,
    fileKeyForOrdinal: (ordinal) =>
      `history/v2/observations/day_utc=${partition.scope.day_utc}/connector_id=${partition.scope.connector_id}/pollutant_code=${partition.scope.pollutant_code}/part-${String(ordinal).padStart(5, "0")}.parquet`,
  });
}

export function buildUkAqSyntheticRetirementDataset() {
  const rows = makeRows();
  const partitions = partitionRows(rows);
  const fileCount = rows.length;
  // A deterministic conservative estimate for per-partition/day/parent JSON manifests.
  const manifestBytes = partitions.length * ESTIMATED_MANIFEST_BYTES;
  assertWithinHardLimits({ rows, fileCount, parquetBytes: 0, manifestBytes });
  return {
    rows,
    partitions,
    limits: Object.freeze({
      max_files: MAX_FILES,
      max_total_bytes: MAX_TOTAL_BYTES,
      max_days: 5,
      max_connectors: 3,
      max_pollutant_folders: 20,
      target_parquet_bytes: TARGET_PARQUET_BYTES,
    }),
    estimated_manifest_bytes: manifestBytes,
  };
}

export function previewUkAqSyntheticRetirementDataset({
  limits = { max_file_rows: 1, max_file_bytes: 1024 * 1024 },
} = {}) {
  const dataset = buildUkAqSyntheticRetirementDataset();
  const sample = dataset.partitions[0];
  const oneRow = { ...sample, rows: [sample.rows[0]] };
  const built = targetForPartition(oneRow, limits);
  const metadata = built.metadata;
  const parquetBytes = metadata.files.reduce((sum, file) => sum + file.byte_size, 0);
  const fileCount = dataset.rows.length;
  assertWithinHardLimits({
    rows: dataset.rows,
    fileCount,
    parquetBytes: 0,
    manifestBytes: dataset.estimated_manifest_bytes,
  });
  return {
    row_count: 1,
    preview_file_count: metadata.file_count,
    preview_parquet_bytes: parquetBytes,
    preview_file_sizes: metadata.files.map((file) => file.byte_size),
    dataset_row_count: dataset.rows.length,
    dataset_partition_count: dataset.partitions.length,
    planned_file_count: fileCount,
    estimated_manifest_bytes: dataset.estimated_manifest_bytes,
    limits: dataset.limits,
  };
}

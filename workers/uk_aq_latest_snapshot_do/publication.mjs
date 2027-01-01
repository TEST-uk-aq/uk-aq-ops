import { JSON_CONTENT_TYPE, SnapshotError, POLLUTANTS } from "./config.mjs";
import { hex, isSha256, jsonBytes, MiB, sha256 } from "./io.mjs";
import {
  asRecord,
  buildSourceRows,
  deriveNextCursor,
  matrixId,
  minMaxObservedAt,
  sortSnapshotRows,
} from "./model.ts";

function isTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validPhysicalEntry(entry, config, pollutant) {
  if (!entry || !POLLUTANTS.includes(pollutant)) return false;
  const { min_observed_at: min, max_observed_at: max } = entry;
  return entry.id === matrixId("all", pollutant, "all") &&
    entry.network_group === "all" && entry.window === "all" && entry.pollutant === pollutant &&
    entry.object_key === config.products[pollutant] && entry.content_type === JSON_CONTENT_TYPE &&
    entry.content_encoding === null && isSha256(entry.sha256) && entry.etag === `"sha256-${entry.sha256}"` &&
    isNonNegativeInteger(entry.row_count) && isNonNegativeInteger(entry.bytes) &&
    (entry.row_count === 0 ? min === null && max === null
      : isTimestamp(min) && isTimestamp(max) && Date.parse(min) <= Date.parse(max)) &&
    isTimestamp(entry.generated_at) && isNonNegativeInteger(entry.build_duration_ms) &&
    (entry.previous_sha256 === null || isSha256(entry.previous_sha256)) && typeof entry.changed === "boolean";
}

function matchesProduct(object, hash, size) {
  const checksum = object?.checksums?.sha256;
  return checksum && object.size === size && object.httpMetadata?.contentType === JSON_CONTENT_TYPE &&
    !object.httpMetadata?.contentEncoding && hex(checksum) === hash;
}

// Fast-path gates ported from Cloud Run, plus native R2 checksum verification
// of the physical products to recover from interrupted or external writes.
function fastPathRejection(manifest, config, state, metadata, byPollutant, products, transitions) {
  if (transitions) return "state_transition";
  if (metadata.refreshed) return "metadata_refreshed";
  if (!manifest) return "previous_manifest_missing";
  const { source, matrix, build } = manifest;
  if (manifest.schema_version !== 1 || manifest.snapshot_family !== "latest" || manifest.version !== "v2" ||
    !isTimestamp(manifest.generated_at) || source?.type !== "pubsub_observation_state" ||
    source.pubsub_subscription !== config.subscription || source.state_key !== config.stateKey ||
    source.core_metadata_prefix !== config.core || source.core_metadata_day_utc !== metadata.index.source_day_utc ||
    matrix?.network_group !== "all" || !Array.isArray(matrix.pollutants) || matrix.pollutants.length !== 3 ||
    !POLLUTANTS.every((pollutant) => matrix.pollutants.includes(pollutant)) ||
    !Array.isArray(matrix.windows) || matrix.windows.length !== 1 || matrix.windows[0] !== "all") {
    return "previous_manifest_identity";
  }
  if (build?.ok !== true || build.partial_failure !== false || build.failure_count !== 0 || build.success_count !== 3 ||
    !isTimestamp(build.started_at) || !isTimestamp(build.finished_at) ||
    Date.parse(build.started_at) > Date.parse(build.finished_at) || !isNonNegativeInteger(build.duration_ms)) {
    return "previous_build_incomplete";
  }
  if (source.state_sha256 !== state.hash || source.core_metadata_cache_sha256 !== metadata.hash) {
    return "durable_input_mismatch";
  }
  if (manifest.snapshots?.length !== 3 || byPollutant.size !== 3) return "previous_entries_incomplete";
  for (const pollutant of POLLUTANTS) {
    const entry = byPollutant.get(pollutant);
    if (entry.error !== null || !matchesProduct(products.get(pollutant), entry.sha256, entry.bytes)) {
      return "physical_product_mismatch";
    }
  }
  return null;
}

function previousEntries(manifest, config) {
  const entries = new Map();
  const duplicates = new Set();
  if (Array.isArray(manifest?.snapshots)) {
    for (const entry of manifest.snapshots) {
      if (!validPhysicalEntry(entry, config, entry?.pollutant)) continue;
      if (entries.has(entry.pollutant)) duplicates.add(entry.pollutant);
      entries.set(entry.pollutant, entry);
    }
  }
  for (const pollutant of duplicates) entries.delete(pollutant);
  return entries;
}

function physicalEntry(pollutant) {
  return {
    id: matrixId("all", pollutant, "all"),
    network_group: "all",
    pollutant,
    window: "all",
    object_key: null,
    content_type: JSON_CONTENT_TYPE,
    content_encoding: null,
    sha256: null,
    etag: null,
    row_count: null,
    bytes: null,
    min_observed_at: null,
    max_observed_at: null,
  };
}

export async function publish(r2, config, state, metadata, summary, runStarted, checkBudget, triggerMode = "scheduler") {
  const prior = await r2.load(config.manifestKey, 256 * 1024, asRecord);
  const manifest = prior?.value;
  const byPollutant = previousEntries(manifest, config);
  const products = new Map();
  const publication = summary.publication;
  for (const pollutant of POLLUTANTS) {
    const actual = await r2.outputHead(config.products[pollutant]);
    products.set(pollutant, actual);
    const previous = byPollutant.get(pollutant);
    if ((previous && !matchesProduct(actual, previous.sha256, previous.bytes)) || (!previous && actual)) {
      publication.products_out_of_sync++;
    }
  }

  const reason = triggerMode === "manual" ? "manual_rebuild" :
    fastPathRejection(manifest, config, state, metadata, byPollutant, products, summary.state.transitions);
  publication.fast_path_rejection_reason = reason;
  publication.build_path = reason ? "full" : "unchanged_fast_path";
  publication.recovery_needed = Boolean(publication.products_out_of_sync ||
    (prior && (!manifest?.build?.ok || reason === "previous_entries_incomplete")) ||
    (reason === "durable_input_mismatch" && !summary.state.transitions && !metadata.refreshed));
  const byMatrixPollutant = new Map();
  const warnings = [];
  if (reason) {
    checkBudget();
    const projection = buildSourceRows(state.value, metadata.index);
    for (const { pollutant, item } of projection.rows) {
      if (!byMatrixPollutant.has(pollutant)) byMatrixPollutant.set(pollutant, []);
      byMatrixPollutant.get(pollutant).push(item);
    }
    publication.missing_metadata_rows = projection.missingMetadata;
    if (projection.missingMetadata) warnings.push("missing_metadata_rows=" + projection.missingMetadata);
  }

  const snapshots = [];
  const recovery = publication.recovery_needed;
  for (const pollutant of POLLUTANTS) {
    const started = Date.now();
    const previous = byPollutant.get(pollutant);
    const key = config.products[pollutant];
    let entry = previous ?? physicalEntry(pollutant);
    let changed = false;
    let error = null;
    try {
      if (reason) {
        checkBudget();
        const rows = sortSnapshotRows(byMatrixPollutant.get(pollutant) ?? []);
        const cursor = deriveNextCursor(rows);
        const body = jsonBytes({
          region: null,
          pcon_code: null,
          pollutant,
          window: "all",
          since: null,
          since_id: null,
          next_since: cursor.since,
          next_since_id: cursor.sinceId,
          count: rows.length,
          data: rows,
        });
        if (body.byteLength > 12 * MiB) throw new SnapshotError("product_byte_budget");
        const hash = await sha256(body);
        const actual = products.get(pollutant);
        changed = !matchesProduct(actual, hash, body.byteLength);
        if (changed) await r2.put(key, body, { previous: actual, hash });
        const observed = minMaxObservedAt(rows);
        entry = {
          ...physicalEntry(pollutant),
          object_key: key,
          sha256: hash,
          etag: `"sha256-${hash}"`,
          row_count: rows.length,
          bytes: body.byteLength,
          min_observed_at: observed.min,
          max_observed_at: observed.max,
        };
      }
      publication.success_count++;
      if (changed) publication.changed_count++;
      else publication.skipped_unchanged_count++;
    } catch (failure) {
      error = failure instanceof SnapshotError ? failure.message : "product_build_or_write_failed";
      warnings.push(entry.id + ": " + error);
      publication.failure_count++;
      changed = false;
    }
    snapshots.push({
      ...entry,
      generated_at: new Date().toISOString(),
      build_duration_ms: Date.now() - started,
      previous_sha256: previous?.sha256 ?? null,
      changed,
      error,
    });
  }
  snapshots.sort((left, right) => left.id.localeCompare(right.id));
  const finished = new Date();
  const durationMs = finished.getTime() - runStarted.getTime();
  const ok = publication.failure_count === 0;
  const document = {
    schema_version: 1,
    snapshot_family: "latest",
    version: "v2",
    generated_at: finished.toISOString(),
    trigger_mode: triggerMode,
    source: {
      type: "pubsub_observation_state",
      pubsub_subscription: config.subscription,
      state_key: config.stateKey,
      core_metadata_prefix: config.core,
      core_metadata_day_utc: metadata.index.source_day_utc,
      state_sha256: state.hash,
      core_metadata_cache_sha256: metadata.hash,
    },
    matrix: { network_group: "all", pollutants: POLLUTANTS, windows: ["all"] },
    build: {
      started_at: runStarted.toISOString(),
      finished_at: finished.toISOString(),
      duration_ms: durationMs,
      success_count: publication.success_count,
      failure_count: publication.failure_count,
      partial_failure: !ok,
      ok,
    },
    snapshots,
  };
  const body = jsonBytes(document);
  await r2.put(config.manifestKey, body, { previous: prior?.object, hash: await sha256(body), value: document });
  publication.manifest_published = true;
  publication.recovered = recovery && ok;

  if (config.reportMode === "all" || (config.reportMode === "failures" && (triggerMode === "manual" || !ok))) {
    const key = config.runsPrefix + "/" + finished.toISOString().replace(/[:-]|\.\d{3}/g, "") + ".json";
    const report = jsonBytes({
      ok,
      trigger_mode: triggerMode,
      manifest_key: config.manifestKey,
      reports_key: key,
      duration_ms: durationMs,
      success_count: publication.success_count,
      failure_count: publication.failure_count,
      changed_count: publication.changed_count,
      skipped_unchanged_count: publication.skipped_unchanged_count,
      warnings,
    });
    try {
      await r2.put(key, report, { hash: await sha256(report) });
      publication.run_report_written = true;
    } catch {
      publication.run_report_failed = true;
      throw new SnapshotError("run_report_write_failed");
    }
  }
  if (!ok) throw new SnapshotError("partial_publication");
}

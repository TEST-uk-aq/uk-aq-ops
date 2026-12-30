import { resolveObservationHistoryGeneration, assertObservationHistoryGenerationPrefixes } from "../shared/uk_aq_observation_history_generation.mjs";
import zlib from "node:zlib";
import {
  fetchWithTimeout,
  hasRequiredR2Config,
  normalizePrefix,
  r2GetObject as getR2Object,
  r2HeadObject as headR2Object,
  r2PutObject as putR2Object,
  sha256Hex,
} from "../shared/r2_sigv4.mjs";
import {
  evaluateLatestCurrentValue,
  normalizeLatestMatrixPollutant,
} from "./latest_value_policy.mjs";
import {
  coversMoreThanOneHour,
  storedObservedInterval,
} from "./latest_averaging_policy.mjs";
import {
  applyEligibleRowsToLatestState,
  applyIntegrityCandidatesToLatestState,
  latestStateKey,
  serializeLatestState,
} from "./latest_state_core.mjs";
import { createLatestSnapshotLocalR2Cache } from "./local_r2_cache.ts";

// Count builder calls and successful object bodies. Transport retries and headers
// are owned by the shared helper and are outside these counters.
const R2_TRANSFER = {
  head_calls: 0,
  get_calls: 0,
  put_calls: 0,
  successful_get_body_bytes: 0,
  successful_put_body_bytes: 0,
};

function r2HeadObject(options: { r2: typeof R2_CONFIG; key: string; accept_encoding_identity?: boolean }) {
  R2_TRANSFER.head_calls += 1;
  return headR2Object(options);
}

async function r2GetObject(options: { r2: typeof R2_CONFIG; key: string; accept_encoding_identity?: boolean }) {
  R2_TRANSFER.get_calls += 1;
  const object = await getR2Object(options);
  R2_TRANSFER.successful_get_body_bytes += object.body.byteLength;
  return object;
}

async function r2PutObject(options: { r2: typeof R2_CONFIG; key: string; body: Uint8Array; content_type?: string }) {
  R2_TRANSFER.put_calls += 1;
  const result = await putR2Object(options);
  R2_TRANSFER.successful_put_body_bytes += result.bytes;
  return result;
}

type LatestSnapshotContractVersion = "v2";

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

type SnapshotPayload = {
  region: null;
  pcon_code: null;
  pollutant: string;
  window: string;
  since: null;
  since_id: null;
  next_since: string | null;
  next_since_id: number | null;
  count: number;
  data: LatestItem[];
};

type SnapshotManifestEntry = {
  id: string;
  network_group: string;
  pollutant: string;
  window: string;
  object_key: string | null;
  content_type: string;
  content_encoding: string | null;
  sha256: string | null;
  etag: string | null;
  row_count: number | null;
  bytes: number | null;
  min_observed_at: string | null;
  max_observed_at: string | null;
  generated_at: string;
  build_duration_ms: number;
  previous_sha256: string | null;
  changed: boolean;
  error: string | null;
};

type SnapshotManifest = {
  schema_version: number;
  snapshot_family: "latest";
  version: string;
  generated_at: string;
  trigger_mode: string;
  source: {
    type: "pubsub_observation_state";
    pubsub_subscription: string;
    state_key: string;
    core_metadata_prefix: string;
    core_metadata_day_utc: string | null;
    state_sha256: string | null;
    core_metadata_cache_sha256: string;
  };
  matrix: {
    network_group: string;
    pollutants: string[];
    windows: string[];
  };
  build: {
    started_at: string;
    finished_at: string;
    duration_ms: number;
    success_count: number;
    failure_count: number;
    partial_failure: boolean;
    ok: boolean;
  };
  snapshots: SnapshotManifestEntry[];
};

type BuildReport = {
  ok: boolean;
  trigger_mode: string;
  manifest_key: string;
  reports_key: string | null;
  duration_ms: number;
  success_count: number;
  failure_count: number;
  changed_count: number;
  skipped_unchanged_count: number;
  warnings: string[];
};

type RunReportsMode = "all" | "failures" | "off";

type RunReportsPolicy = {
  mode: RunReportsMode;
  source: "mode" | "legacy_boolean" | "default";
};

type RunReportDecision = {
  write: boolean;
  reason: string;
};

type PubsubPullMessage = {
  ackId?: unknown;
  message?: {
    data?: unknown;
  };
};

type PubsubPullResponse = {
  receivedMessages?: unknown;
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

type IntegrityReconciliationCandidate = ObservationMessageRow & {
  pollutant_code: string;
};

type IntegrityReconciliationRequest = {
  schema_version: 1;
  integrity_run_id: string;
  candidates: IntegrityReconciliationCandidate[];
};

type DecodedMessage = {
  ackId: string | null;
  row: ObservationMessageRow | null;
  payloadBytes: number;
};

type PullSummary = {
  pull_requests: number;
  ack_requests: number;
  pulled_messages: number;
  decoded_rows: number;
  malformed_messages: number;
  acked_messages: number;
  payload_bytes: number;
  duration_ms: number;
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

type LatestStateFile = {
  schema_version: 1;
  updated_at: string;
  entries: LatestStateEntry[];
};

type LoadedState = {
  stateMap: Map<string, LatestStateEntry>;
  existingHash: string | null;
  existingBytes: number;
  validForReuse: boolean;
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

type LatestCoreManifestInfo = {
  day_utc: string;
  key: string;
  last_modified: string | null;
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

type MetadataRefreshStats = {
  refreshed: boolean;
  source_day_utc: string | null;
  objects_read: number;
  bytes_read: number;
  cache_bytes_written: number;
  duration_ms: number;
};

type SnapshotSourceRow = {
  pollutant: string;
  item: LatestItem;
};

const PUBSUB_PROJECT_ID = (
  Deno.env.get("GCP_PROJECT_ID") ||
  Deno.env.get("GOOGLE_CLOUD_PROJECT") ||
  ""
).trim();

const PUBSUB_SUBSCRIPTION = (
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION") ||
  "uk-aq-latest-snapshot-sub"
).trim();

const OBSERVS_BASE_SUBSCRIPTION = (
  Deno.env.get("OBSERVS_PUBSUB_SUBSCRIPTION") ||
  ""
).trim();

const PUBSUB_PULL_MAX_MESSAGES = 1000;
const PUBSUB_MAX_BATCHES_PER_RUN = 8;
const PUBSUB_ACK_MAX_IDS_PER_REQUEST = 1000;
const PUBSUB_ACK_MAX_REQUEST_BYTES = 450_000;
const PUBSUB_PULL_RETRIES = parsePositiveInt(
  Deno.env.get("OBSERVS_PUBSUB_WRITER_PUBSUB_RETRIES"),
  3,
);

const UK_AQ_LATEST_SNAPSHOT_POLLUTANTS = parseCsvList(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_POLLUTANTS"),
  ["pm25", "pm10", "no2"],
).map((value) => normalizeMatrixPollutant(value)).filter((value): value is string => Boolean(value));

const UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW = "all";

const UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP =
  (Deno.env.get("UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP") || "all").trim().toLowerCase() || "all";
const UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION = parseContractVersion(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION") || "v2",
);
const UK_AQ_LATEST_SNAPSHOT_R2_PREFIX = normalizePrefix(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_R2_PREFIX") || `latest_snapshots/${UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION}`,
);
const UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY = normalizePrefix(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY") || `${UK_AQ_LATEST_SNAPSHOT_R2_PREFIX}/manifest.json`,
);
const UK_AQ_LATEST_SNAPSHOT_RUNS_PREFIX = normalizePrefix(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_RUNS_PREFIX") || `${UK_AQ_LATEST_SNAPSHOT_R2_PREFIX}/_runs`,
);
const UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_POLICY = resolveRunReportsPolicy();
const UK_AQ_LATEST_SNAPSHOT_STATE_PREFIX = normalizePrefix(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_STATE_PREFIX") || "latest_snapshots_state/v1",
);
const UK_AQ_LATEST_SNAPSHOT_STATE_KEY = `${UK_AQ_LATEST_SNAPSHOT_STATE_PREFIX}/latest_state.json`;
const OBSERVATION_HISTORY_GENERATION = resolveObservationHistoryGeneration(Deno.env.toObject());
const UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX = normalizePrefix(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX") || OBSERVATION_HISTORY_GENERATION.core_prefix,
);
assertObservationHistoryGenerationPrefixes(OBSERVATION_HISTORY_GENERATION, { corePrefix: UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX });
const UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_CACHE_KEY =
  `${UK_AQ_LATEST_SNAPSHOT_STATE_PREFIX}/core_metadata_cache_v2.json`;
const UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS = parsePositiveInt(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS"),
  86400,
);
const UK_AQ_LATEST_SNAPSHOT_CORE_LOOKBACK_DAYS = 14;
const UK_AQ_LATEST_SNAPSHOT_MAX_STATE_ENTRIES = 500_000;
const UK_AQ_LATEST_SNAPSHOT_LOCAL_CACHE_ENABLED = parseBoolean(
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_LOCAL_CACHE_ENABLED"),
  true,
);
const UK_AQ_LATEST_SNAPSHOT_LOCAL_CACHE_DIR = (
  Deno.env.get("UK_AQ_LATEST_SNAPSHOT_LOCAL_CACHE_DIR") ||
  "/tmp/uk-aq-latest-snapshot-cache"
).trim() || "/tmp/uk-aq-latest-snapshot-cache";

const R2_CONFIG = {
  endpoint: optionalEnvAny(["CFLARE_R2_ENDPOINT", "R2_ENDPOINT"]) || "",
  bucket: optionalEnvAny(["CFLARE_R2_BUCKET", "R2_BUCKET"]) || "",
  region: optionalEnvAny(["CFLARE_R2_REGION", "R2_REGION"]) || "auto",
  access_key_id: optionalEnvAny(["CFLARE_R2_ACCESS_KEY_ID", "R2_ACCESS_KEY_ID"]) || "",
  secret_access_key: optionalEnvAny(["CFLARE_R2_SECRET_ACCESS_KEY", "R2_SECRET_ACCESS_KEY"]) || "",
};

const INVOCATION_ID = (Deno.env.get("UK_AQ_LATEST_SNAPSHOT_INVOCATION_ID") || "").trim() ||
  crypto.randomUUID();
const LOCAL_R2_CACHE = createLatestSnapshotLocalR2Cache({
  enabled: UK_AQ_LATEST_SNAPSHOT_LOCAL_CACHE_ENABLED,
  directory: UK_AQ_LATEST_SNAPSHOT_LOCAL_CACHE_DIR,
  invocation_id: INVOCATION_ID,
});

// Per-child diagnostics only; counts do not affect cache acceptance or requests.
const LOCAL_CACHE_R2_IO = {
  read_count: 0,
  warm_hits: 0,
  head_requests: 0,
  head_duration_ms: 0,
  fallback_get_requests: 0,
  fallback_get_duration_ms: 0,
  fallback_get_bytes: 0,
};
let localCacheReadSequence = 0;

const TEXT_ENCODER = new TextEncoder();

function optionalEnvAny(names: string[]): string | null {
  for (const name of names) {
    const value = (Deno.env.get(name) || "").trim();
    if (value) {
      return value;
    }
  }
  return null;
}

async function loadDurableR2Object(
  key: string,
): Promise<{ parsed: unknown; bytes: number; sha256: string } | { body: Uint8Array }> {
  const readSequence = ++localCacheReadSequence;
  LOCAL_CACHE_R2_IO.read_count += 1;
  const startedMs = performance.now();
  let headRequests = 0;
  let headDurationMs = 0;
  let getRequests = 0;
  let getDurationMs = 0;
  let getBytes = 0;
  let result = "error";
  const before = LOCAL_R2_CACHE.summary();
  try {
    const local = await LOCAL_R2_CACHE.readValidated(key, async () => {
      const headStarted = performance.now();
      headRequests += 1;
      LOCAL_CACHE_R2_IO.head_requests += 1;
      try {
        const head = await r2HeadObject({
          r2: R2_CONFIG,
          key,
          accept_encoding_identity: true,
        });
        return {
          exists: Boolean(head.exists),
          etag: "etag" in head && typeof head.etag === "string" ? head.etag : null,
          sha256: "sha256" in head && typeof head.sha256 === "string" ? head.sha256 : null,
          bytes: "bytes" in head && typeof head.bytes === "number" ? head.bytes : null,
          last_modified: "last_modified" in head && typeof head.last_modified === "string"
            ? head.last_modified : null,
        };
      } finally {
        const duration = performance.now() - headStarted;
        headDurationMs += duration;
        LOCAL_CACHE_R2_IO.head_duration_ms += duration;
      }
    });
    if (local) {
      result = "warm_hit";
      LOCAL_CACHE_R2_IO.warm_hits += 1;
      return local;
    }

    getRequests += 1;
    LOCAL_CACHE_R2_IO.fallback_get_requests += 1;
    const getStarted = performance.now();
    let object: Awaited<ReturnType<typeof r2GetObject>>;
    try {
      object = await r2GetObject({
        r2: R2_CONFIG,
        key,
        accept_encoding_identity: true,
      });
    } finally {
      const duration = performance.now() - getStarted;
      getDurationMs += duration;
      LOCAL_CACHE_R2_IO.fallback_get_duration_ms += duration;
    }
    getBytes += object.body.byteLength;
    LOCAL_CACHE_R2_IO.fallback_get_bytes += object.body.byteLength;
    const stored = await LOCAL_R2_CACHE.store(key, object.body, object.etag);
    if (!stored) {
      console.warn(JSON.stringify({
        event: "latest_snapshot_local_cache_write_warning",
        invocation_id: INVOCATION_ID,
        key,
      }));
    }
    result = "fallback_get";
    return object;
  } finally {
    const after = LOCAL_R2_CACHE.summary();
    console.log(JSON.stringify({
      event: "latest_snapshot_local_cache_r2_read",
      invocation_id: INVOCATION_ID,
      child_pid: Deno.pid,
      read_sequence: readSequence,
      key,
      result,
      cache_mismatch_delta: after.fingerprint_mismatch - before.fingerprint_mismatch,
      cache_cold_miss_delta: after.cold_miss - before.cold_miss,
      cache_corrupt_delta: after.corrupt - before.corrupt,
      cache_validation_error_delta: after.validation_error - before.validation_error,
      head_requests: headRequests,
      head_duration_ms: Math.round(headDurationMs),
      fallback_get_requests: getRequests,
      fallback_get_duration_ms: Math.round(getDurationMs),
      fallback_get_bytes: getBytes,
      duration_ms: Math.round(performance.now() - startedMs),
    }));
  }
}

async function updateLocalR2CacheAfterPut(
  key: string,
  body: Uint8Array,
  etag: string | null,
): Promise<void> {
  const stored = await LOCAL_R2_CACHE.store(key, body, etag);
  if (!stored) {
    console.warn(JSON.stringify({
      event: "latest_snapshot_local_cache_write_warning",
      key,
    }));
  }
}

function parsePositiveInt(raw: string | undefined | null, fallback: number): number {
  const value = Number(raw || "");
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.trunc(value);
}

function parseBoolean(raw: string | undefined | null, fallback: boolean): boolean {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "y", "on"].includes(value)) return true;
  if (["0", "false", "no", "n", "off"].includes(value)) return false;
  return fallback;
}

function resolveRunReportsPolicy(): RunReportsPolicy {
  const modeRaw = Deno.env.get("UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE");
  const mode = String(modeRaw || "").trim().toLowerCase();
  if (mode) {
    if (mode === "all" || mode === "failures" || mode === "off") {
      return { mode, source: "mode" };
    }
    throw new Error(`Unsupported UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE: ${modeRaw}`);
  }

  const legacyRaw = Deno.env.get("UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_ENABLED");
  if (String(legacyRaw || "").trim()) {
    return {
      mode: parseBoolean(legacyRaw, true) ? "all" : "off",
      source: "legacy_boolean",
    };
  }
  return { mode: "failures", source: "default" };
}

function resolveRunReportDecision(
  mode: RunReportsMode,
  triggerMode: string,
  failureCount: number,
): RunReportDecision {
  if (mode === "off") return { write: false, reason: "mode_off" };
  if (mode === "all") return { write: true, reason: "mode_all" };
  if (triggerMode === "manual") return { write: true, reason: "manual_invocation" };
  if (failureCount > 0) return { write: true, reason: "completed_failure" };
  return { write: false, reason: "scheduled_success" };
}

function parseContractVersion(raw: string | undefined | null): LatestSnapshotContractVersion {
  const normalized = String(raw || "").trim().toLowerCase();
  if (normalized === "v2" || normalized === "2") return "v2";
  throw new Error(`Unsupported UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION: ${raw}`);
}

function isUnderSnapshotVersionPrefix(path: string, version: string): boolean {
  const normalized = normalizePrefix(path);
  const versionPrefix = `latest_snapshots/${version}`;
  return normalized === versionPrefix || normalized.startsWith(`${versionPrefix}/`);
}

function validateSnapshotContractPaths(
  contractVersion: LatestSnapshotContractVersion,
  paths: Array<{ name: string; value: string | null | undefined }>,
): void {
  const rejectedVersion = "v1";
  for (const path of paths) {
    const value = normalizePrefix(path.value || "");
    if (!value) continue;
    if (isUnderSnapshotVersionPrefix(value, rejectedVersion)) {
      throw new Error(
        `${path.name}=${value} is under latest_snapshots/${rejectedVersion} but ` +
          `UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION=${contractVersion}. Use a matching latest_snapshots/${contractVersion} path or a custom non-versioned prefix.`,
      );
    }
  }
}

function parseCsvList(raw: string | undefined | null, fallback: string[]): string[] {
  const source = String(raw || "").trim();
  if (!source) return [...fallback];
  const values = source.split(",").map((value) => value.trim()).filter(Boolean);
  return values.length ? values : [...fallback];
}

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

function measureUtf8Bytes(value: string): number {
  if (!value) return 0;
  return TEXT_ENCODER.encode(value).byteLength;
}

function utcNowIso(): string {
  return new Date().toISOString();
}

function compactTimestamp(iso: string): string {
  return iso.replace(/[:-]|\.\d{3}/g, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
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

function snapshotKey(networkGroup: string, pollutant: string, windowLabel: string): string {
  return `${UK_AQ_LATEST_SNAPSHOT_R2_PREFIX}/network_group=${networkGroup}/pollutant=${pollutant}/window=${windowLabel}.json`;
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

function subscriptionPath(): string {
  if (PUBSUB_SUBSCRIPTION.startsWith("projects/")) return PUBSUB_SUBSCRIPTION;
  return `projects/${PUBSUB_PROJECT_ID}/subscriptions/${PUBSUB_SUBSCRIPTION}`;
}

let googleAccessToken: { token: string; reuseUntilMs: number } | null = null;

async function fetchGoogleAccessToken(): Promise<string> {
  const requestedAtMs = performance.now();
  if (googleAccessToken && requestedAtMs < googleAccessToken.reuseUntilMs) {
    return googleAccessToken.token;
  }
  googleAccessToken = null;
  const response = await fetchWithTimeout(
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } },
  );
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Metadata token request failed (${response.status}): ${text}`);
  }
  const payload = await response.json().catch(() => null);
  const token = typeof payload?.access_token === "string" ? payload.access_token.trim() : "";
  if (!token) throw new Error("Metadata token response missing access_token");

  const expiresIn = payload?.expires_in;
  if (typeof expiresIn === "number" && Number.isSafeInteger(expiresIn) && expiresIn > 30) {
    // Count request latency against the lifetime and refresh before expiry.
    const reuseUntilMs = requestedAtMs + (expiresIn - 30) * 1000;
    if (performance.now() < reuseUntilMs) googleAccessToken = { token, reuseUntilMs };
  }
  return token;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

async function pubsubPost(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let lastError = "";
  for (let attempt = 1; attempt <= PUBSUB_PULL_RETRIES; attempt += 1) {
    try {
      const token = await fetchGoogleAccessToken();
      const response = await fetchWithTimeout(`https://pubsub.googleapis.com/v1/${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

      const payload = await response.json().catch(() => ({}));
      if (response.ok) return asRecord(payload) || {};

      googleAccessToken = null;
      const message = asRecord(payload)?.error
        ? JSON.stringify(asRecord(payload)?.error)
        : `HTTP ${response.status}`;
      lastError = message;
      if (attempt < PUBSUB_PULL_RETRIES && isRetryableStatus(response.status)) {
        await sleep(Math.min(5000, attempt * 1000));
        continue;
      }
      throw new Error(message);
    } catch (error) {
      googleAccessToken = null;
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt < PUBSUB_PULL_RETRIES) {
        await sleep(Math.min(5000, attempt * 1000));
        continue;
      }
      throw new Error(`Pub/Sub request failed: ${lastError}`);
    }
  }
  throw new Error(`Pub/Sub request failed: ${lastError || "unknown"}`);
}

async function pullPubsubMessages(maxMessages: number): Promise<PubsubPullMessage[]> {
  const payload = await pubsubPost(`${subscriptionPath()}:pull`, {
    maxMessages,
    returnImmediately: true,
  }) as PubsubPullResponse;
  if (!Array.isArray(payload?.receivedMessages)) return [];
  return payload.receivedMessages as PubsubPullMessage[];
}

function chunkPubsubAckIds(ackIds: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];

  for (const ackId of ackIds) {
    const candidate = [...current, ackId];
    const candidateBytes = measureUtf8Bytes(JSON.stringify({ ackIds: candidate }));
    if (
      current.length > 0 &&
      (candidate.length > PUBSUB_ACK_MAX_IDS_PER_REQUEST || candidateBytes > PUBSUB_ACK_MAX_REQUEST_BYTES)
    ) {
      chunks.push(current);
      current = [ackId];
      continue;
    }
    current = candidate;
  }

  if (current.length) chunks.push(current);
  return chunks;
}

async function ackPubsubMessages(ackIds: string[]): Promise<number> {
  if (!ackIds.length) return 0;
  const chunks = chunkPubsubAckIds(ackIds);
  for (const chunk of chunks) {
    await pubsubPost(`${subscriptionPath()}:acknowledge`, { ackIds: chunk });
  }
  return chunks.length;
}

function decodeMessageRow(message: PubsubPullMessage): DecodedMessage {
  const ackId = typeof message.ackId === "string" && message.ackId.trim() ? message.ackId : null;
  const data = message.message?.data;
  if (!ackId || typeof data !== "string" || !data.trim()) {
    return { ackId, row: null, payloadBytes: 0 };
  }
  try {
    const decoded = atob(data);
    const payloadBytes = measureUtf8Bytes(decoded);
    const parsed = JSON.parse(decoded);
    const record = asRecord(parsed);
    if (!record) return { ackId, row: null, payloadBytes };

    const connectorId = Number(record.connector_id);
    const timeseriesId = Number(record.timeseries_id);
    const observedAt = normalizeTimestamp(record.observed_at);
    if (!Number.isInteger(connectorId) || connectorId <= 0) return { ackId, row: null, payloadBytes };
    if (!Number.isInteger(timeseriesId) || timeseriesId <= 0) return { ackId, row: null, payloadBytes };
    if (!observedAt) return { ackId, row: null, payloadBytes };

    const valueRaw = record.value;
    const value = valueRaw === null || valueRaw === undefined ? null : Number(valueRaw);
    if (value !== null && !Number.isFinite(value)) return { ackId, row: null, payloadBytes };

    return {
      ackId,
      payloadBytes,
      row: {
        connector_id: Math.trunc(connectorId),
        timeseries_id: Math.trunc(timeseriesId),
        observed_at: observedAt,
        value,
        value_float8_hex: record.value_float8_hex === null || record.value_float8_hex === undefined
          ? null
          : String(record.value_float8_hex),
        status: record.status === null || record.status === undefined ? null : String(record.status),
      },
    };
  } catch {
    return { ackId, row: null, payloadBytes: 0 };
  }
}

async function loadState(strict = false): Promise<LoadedState> {
  try {
    const existing = await loadDurableR2Object(UK_AQ_LATEST_SNAPSHOT_STATE_KEY);
    let parsed: unknown = null;
    try {
      parsed = "body" in existing
        ? JSON.parse(new TextDecoder().decode(existing.body))
        : existing.parsed;
    } catch {
      if (strict) throw new Error("Durable latest-state object is not valid JSON.");
      parsed = null;
    }
    const parsedRecord = asRecord(parsed);
    let validForReuse = parsedRecord?.schema_version === 1 && Array.isArray(parsedRecord.entries);
    if (strict && (
      parsedRecord?.schema_version !== 1 || !Array.isArray(parsedRecord.entries)
    )) {
      throw new Error("Durable latest-state object does not match state schema version 1.");
    }
    const stateMap = new Map<string, LatestStateEntry>();
    const rows = Array.isArray(parsedRecord?.entries)
      ? parsedRecord.entries as unknown[]
      : [];
    for (const row of rows) {
      const record = asRecord(row);
      if (!record) {
        validForReuse = false;
        if (strict) throw new Error("Durable latest-state object contains a non-object entry.");
        continue;
      }
      const connectorId = Number(record.connector_id);
      const timeseriesId = Number(record.timeseries_id);
      const observedAt = normalizeTimestamp(record.observed_at);
      const value = record.value === null || record.value === undefined ? null : Number(record.value);
      if (
        typeof record.connector_id !== "number" ||
        typeof record.timeseries_id !== "number" ||
        typeof record.observed_at !== "string" ||
        typeof record.value !== "number" ||
        (record.value_float8_hex !== null && record.value_float8_hex !== undefined && typeof record.value_float8_hex !== "string") ||
        (record.status !== null && record.status !== undefined && typeof record.status !== "string") ||
        (record.ingested_at !== null && record.ingested_at !== undefined &&
          (typeof record.ingested_at !== "string" || !normalizeTimestamp(record.ingested_at)))
      ) validForReuse = false;
      if (
        !Number.isInteger(connectorId) || connectorId <= 0 ||
        !Number.isInteger(timeseriesId) || timeseriesId <= 0 ||
        !observedAt || typeof value !== "number" || !Number.isFinite(value)
      ) {
        validForReuse = false;
        if (strict) throw new Error("Durable latest-state object contains an invalid entry.");
        continue;
      }
      const key = latestStateKey(Math.trunc(connectorId), Math.trunc(timeseriesId));
      if (stateMap.has(key)) validForReuse = false;
      stateMap.set(
        key,
        {
          connector_id: Math.trunc(connectorId),
          timeseries_id: Math.trunc(timeseriesId),
          observed_at: observedAt,
          value,
          value_float8_hex: record.value_float8_hex === null || record.value_float8_hex === undefined
            ? null
            : String(record.value_float8_hex),
          status: record.status === null || record.status === undefined ? null : String(record.status),
          ingested_at: normalizeTimestamp(record.ingested_at),
        },
      );
    }
    return {
      stateMap,
      existingHash: "body" in existing ? sha256Hex(existing.body) : existing.sha256,
      existingBytes: "body" in existing ? existing.body.byteLength : existing.bytes,
      validForReuse,
    };
  } catch (error) {
    if (strict) throw error;
    return {
      stateMap: new Map<string, LatestStateEntry>(),
      existingHash: null,
      existingBytes: 0,
      validForReuse: false,
    };
  }
}

async function loadIntegrityReconciliationRequest(): Promise<IntegrityReconciliationRequest | null> {
  const path = (Deno.env.get("UK_AQ_LATEST_SNAPSHOT_RECONCILE_REQUEST_FILE") || "").trim();
  if (!path) return null;
  const parsed = JSON.parse(await Deno.readTextFile(path));
  const record = asRecord(parsed);
  if (
    record?.schema_version !== 1 ||
    typeof record.integrity_run_id !== "string" ||
    !record.integrity_run_id.trim() ||
    !Array.isArray(record.candidates)
  ) {
    throw new Error("Integrity reconciliation request is invalid.");
  }
  return parsed as IntegrityReconciliationRequest;
}

function decodeCoreTableText(body: Uint8Array, tableKey: string): string {
  const decoder = new TextDecoder();
  if (tableKey.endsWith(".gz")) {
    const uncompressed = zlib.gunzipSync(body);
    return decoder.decode(uncompressed);
  }
  return decoder.decode(body);
}

function parseNdjsonRows(text: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === "object" && !Array.isArray(row)) {
        rows.push(row as Record<string, unknown>);
      }
    } catch {
      continue;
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

function isMetadataCacheFresh(cache: CoreMetadataCacheFile): boolean {
  const generatedAt = normalizeTimestamp(cache.generated_at);
  if (!generatedAt) return false;
  const ageMs = Date.now() - Date.parse(generatedAt);
  return ageMs <= UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS * 1000;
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

function metadataCacheRepresentsLatestCoreManifest(
  cache: CoreMetadataCacheFile,
  latestManifestInfo: LatestCoreManifestInfo,
): boolean {
  if ((cache.source_core_prefix || "history/v2/core") !== UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX) return false;
  if (cache.source_day_utc !== latestManifestInfo.day_utc) return false;
  const generatedAt = normalizeTimestamp(cache.generated_at);
  const manifestLastModified = normalizeTimestamp(latestManifestInfo.last_modified);
  if (!generatedAt || !manifestLastModified) return false;
  return Date.parse(generatedAt) >= Date.parse(manifestLastModified);
}

async function findLatestCoreManifestKey(): Promise<LatestCoreManifestInfo | null> {
  const todayUtc = utcNowIso().slice(0, 10);
  for (let offset = 0; offset <= UK_AQ_LATEST_SNAPSHOT_CORE_LOOKBACK_DAYS; offset += 1) {
    const dayUtc = shiftIsoDay(todayUtc, -offset);
    const key = `${UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX}/day_utc=${dayUtc}/manifest.json`;
    const head = await r2HeadObject({ r2: R2_CONFIG, key });
    if (head.exists) {
      return {
        day_utc: dayUtc,
        key,
        last_modified: head.last_modified,
      };
    }
  }
  return null;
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

async function loadMetadataIndex(): Promise<{
  metadata: MetadataIndex;
  stats: MetadataRefreshStats;
  durableHash: string;
}> {
  const startedMs = Date.now();
  let objectsRead = 0;
  let bytesRead = 0;

  const latestManifestInfo = await findLatestCoreManifestKey();
  if (!latestManifestInfo) {
    throw new Error("No core snapshot manifest found in R2 lookback window.");
  }

  try {
    const cacheObject = await loadDurableR2Object(UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_CACHE_KEY);
    objectsRead += 1;
    bytesRead += "body" in cacheObject ? cacheObject.body.byteLength : cacheObject.bytes;
    const parsed = normalizeCoreMetadataCacheFile(
      "body" in cacheObject
        ? JSON.parse(new TextDecoder().decode(cacheObject.body))
        : cacheObject.parsed,
    );
    if (
      parsed &&
      isMetadataCacheFresh(parsed) &&
      metadataCacheRepresentsLatestCoreManifest(parsed, latestManifestInfo)
    ) {
      return {
        metadata: buildMetadataIndex(parsed),
        durableHash: "body" in cacheObject ? sha256Hex(cacheObject.body) : cacheObject.sha256,
        stats: {
          refreshed: false,
          source_day_utc: parsed.source_day_utc || null,
          objects_read: objectsRead,
          bytes_read: bytesRead,
          cache_bytes_written: 0,
          duration_ms: Date.now() - startedMs,
        },
      };
    }
  } catch {
    // fall through to refresh
  }

  const manifestObject = await r2GetObject({ r2: R2_CONFIG, key: latestManifestInfo.key });
  objectsRead += 1;
  bytesRead += manifestObject.body.byteLength;
  const manifestText = new TextDecoder().decode(manifestObject.body);
  const manifest = parseCoreManifest(manifestText);

  const tableRows = new Map<string, Array<Record<string, unknown>>>();
  const metadataTableKeys = coreMetadataTableKeys(manifest);
  for (const [tableName, key] of metadataTableKeys) {
    const object = await r2GetObject({ r2: R2_CONFIG, key });
    objectsRead += 1;
    bytesRead += object.body.byteLength;
    const ndjsonText = decodeCoreTableText(object.body, key);
    tableRows.set(tableName, parseNdjsonRows(ndjsonText));
  }

  const cachePayload: CoreMetadataCacheFile = {
    source_core_prefix: UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX,
    schema_version: 3,
    generated_at: utcNowIso(),
    source_day_utc: manifest.day_utc || latestManifestInfo.day_utc,
    connectors: mapConnectorRows(tableRows.get("connectors") || []),
    stations: mapStationRows(tableRows.get("stations") || []),
    station_matches: mapStationMatchRows(tableRows.get("station_matches") || []),
    networks: mapNetworkRows(tableRows.get("networks") || []),
    timeseries: mapTimeseriesRows(tableRows.get("timeseries") || []),
    phenomena: mapPhenomenonRows(tableRows.get("phenomena") || []),
    observed_properties: mapObservedPropertyRows(tableRows.get("observed_properties") || []),
  };
  const cacheBytes = TEXT_ENCODER.encode(`${toStableJson(cachePayload)}\n`);
  const metadataCachePut = await r2PutObject({
    r2: R2_CONFIG,
    key: UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_CACHE_KEY,
    body: cacheBytes,
    content_type: "application/json; charset=utf-8",
  });
  await updateLocalR2CacheAfterPut(
    UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_CACHE_KEY,
    cacheBytes,
    metadataCachePut.etag,
  );

  return {
    metadata: buildMetadataIndex(cachePayload),
    durableHash: sha256Hex(cacheBytes),
    stats: {
      refreshed: true,
      source_day_utc: cachePayload.source_day_utc,
      objects_read: objectsRead,
      bytes_read: bytesRead,
      cache_bytes_written: cacheBytes.byteLength,
      duration_ms: Date.now() - startedMs,
    },
  };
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

function resolveIntegrityReconciliationCandidates(
  rows: IntegrityReconciliationCandidate[],
  metadata: MetadataIndex,
): {
  rows: EligibleObservationMessageRow[];
  eligible_count: number;
  skipped_invalid_current_value_count: number;
  skipped_unsupported_pollutant_count: number;
  skipped_metadata_unresolved_count: number;
} {
  const eligibleRows: EligibleObservationMessageRow[] = [];
  const summary = {
    eligible_count: 0,
    skipped_invalid_current_value_count: 0,
    skipped_unsupported_pollutant_count: 0,
    skipped_metadata_unresolved_count: 0,
  };

  for (const row of rows) {
    const requestedPollutant = normalizeMatrixPollutant(row.pollutant_code);
    if (!requestedPollutant) {
      summary.skipped_unsupported_pollutant_count += 1;
      continue;
    }
    const series = metadata.timeseriesById.get(row.timeseries_id);
    if (!series) {
      summary.skipped_metadata_unresolved_count += 1;
      continue;
    }
    if (series.connector_id !== row.connector_id) {
      throw new Error(
        `Integrity candidate connector mismatch for timeseries_id=${row.timeseries_id}.`,
      );
    }
    const phenomenon = series.phenomenon_id
      ? metadata.phenomenaById.get(series.phenomenon_id) || null
      : null;
    const observedProperty = phenomenon?.observed_property_id
      ? metadata.observedPropertyById.get(phenomenon.observed_property_id) || null
      : null;
    const resolvedPollutant = normalizeMatrixPollutant(normalizePollutant(
      observedProperty?.code ??
        phenomenon?.notation ??
        phenomenon?.pollutant_label ??
        phenomenon?.label ??
        null,
    ));
    if (!resolvedPollutant) {
      summary.skipped_unsupported_pollutant_count += 1;
      continue;
    }
    if (resolvedPollutant !== requestedPollutant) {
      throw new Error(
        `Integrity candidate pollutant mismatch for timeseries_id=${row.timeseries_id}.`,
      );
    }
    const decision = evaluateLatestCurrentValue({
      matrixPollutant: resolvedPollutant,
      value: row.value,
    });
    if (!decision.eligible || typeof row.value !== "number") {
      summary.skipped_invalid_current_value_count += 1;
      continue;
    }
    eligibleRows.push({
      connector_id: row.connector_id,
      timeseries_id: row.timeseries_id,
      observed_at: row.observed_at,
      value: row.value,
      value_float8_hex: row.value_float8_hex,
      status: row.status,
    });
    summary.eligible_count += 1;
  }
  eligibleRows.sort((a, b) =>
    a.connector_id - b.connector_id ||
    a.timeseries_id - b.timeseries_id ||
    Date.parse(a.observed_at) - Date.parse(b.observed_at) ||
    String(a.value_float8_hex ?? "").localeCompare(String(b.value_float8_hex ?? "")) ||
    String(a.status ?? "").localeCompare(String(b.status ?? ""))
  );
  return { rows: eligibleRows, ...summary };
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
  contractVersion: LatestSnapshotContractVersion = UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION,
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

async function flushPubsubRows(): Promise<{ rows: ObservationMessageRow[]; validAckIds: string[]; summary: PullSummary }> {
  const startedMs = Date.now();
  const outputRows: ObservationMessageRow[] = [];
  const validAckIds: string[] = [];
  const summary: PullSummary = {
    pull_requests: 0,
    ack_requests: 0,
    pulled_messages: 0,
    decoded_rows: 0,
    malformed_messages: 0,
    acked_messages: 0,
    payload_bytes: 0,
    duration_ms: 0,
  };

  for (let batch = 0; batch < PUBSUB_MAX_BATCHES_PER_RUN; batch += 1) {
    summary.pull_requests += 1;
    const pulled = await pullPubsubMessages(PUBSUB_PULL_MAX_MESSAGES);
    if (!pulled.length) break;
    summary.pulled_messages += pulled.length;

    const malformedAckIds: string[] = [];
    const batchValidAckIds: string[] = [];
    const batchRows: ObservationMessageRow[] = [];

    for (const message of pulled) {
      const decoded = decodeMessageRow(message);
      summary.payload_bytes += decoded.payloadBytes;
      if (!decoded.ackId) {
        summary.malformed_messages += 1;
        continue;
      }
      if (!decoded.row) {
        malformedAckIds.push(decoded.ackId);
        summary.malformed_messages += 1;
        continue;
      }
      batchValidAckIds.push(decoded.ackId);
      batchRows.push(decoded.row);
    }

    if (malformedAckIds.length) {
      summary.ack_requests += await ackPubsubMessages(malformedAckIds);
      summary.acked_messages += malformedAckIds.length;
    }
    summary.decoded_rows += batchRows.length;
    validAckIds.push(...batchValidAckIds);
    outputRows.push(...batchRows);
  }

  summary.duration_ms = Date.now() - startedMs;
  return { rows: outputRows, validAckIds, summary };
}

async function loadExistingManifest(): Promise<SnapshotManifest | null> {
  try {
    const existing = await loadDurableR2Object(UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY);
    const parsed: unknown = "body" in existing
      ? JSON.parse(new TextDecoder().decode(existing.body))
      : existing.parsed;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as SnapshotManifest;
  } catch {
    return null;
  }
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && Number.isFinite(Date.parse(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function reusablePhysicalEntries(
  previousManifest: SnapshotManifest | null,
  triggerMode: string,
  stateTransitionCount: number,
  stateLoaded: LoadedState,
  durableStateHash: string | null,
  metadataResult: Awaited<ReturnType<typeof loadMetadataIndex>>,
): { entries: SnapshotManifestEntry[] | null; reason: string | null } {
  const reject = (reason: string) => ({ entries: null, reason });
  if (triggerMode !== "scheduler") return reject("non_scheduler");
  if (stateTransitionCount !== 0) return reject("state_transition");
  if (metadataResult.stats.refreshed) return reject("metadata_refreshed");
  if (!stateLoaded.validForReuse || !isSha256(durableStateHash)) return reject("state_untrusted");
  if (!isSha256(metadataResult.durableHash)) return reject("metadata_untrusted");
  if (!previousManifest) return reject("previous_manifest_missing");

  const manifest = asRecord(previousManifest);
  const source = asRecord(manifest?.source);
  const matrix = asRecord(manifest?.matrix);
  const build = asRecord(manifest?.build);
  const priorPollutants = matrix?.pollutants;
  const expectedPollutants = ["pm25", "pm10", "no2"];
  const configured = UK_AQ_LATEST_SNAPSHOT_POLLUTANTS;
  if (
    configured.length !== 3 ||
    new Set(configured).size !== 3 ||
    !expectedPollutants.every((pollutant) => configured.includes(pollutant))
  ) return reject("configured_matrix_mismatch");
  if (
    manifest?.schema_version !== 1 ||
    manifest.snapshot_family !== "latest" ||
    manifest.version !== "v2" ||
    !isTimestamp(manifest.generated_at) ||
    source?.type !== "pubsub_observation_state" ||
    source.pubsub_subscription !== subscriptionPath() ||
    source.state_key !== UK_AQ_LATEST_SNAPSHOT_STATE_KEY ||
    source.core_metadata_prefix !== UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX ||
    typeof source.core_metadata_day_utc !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(source.core_metadata_day_utc) ||
    source.core_metadata_day_utc !== metadataResult.metadata.source_day_utc ||
    matrix?.network_group !== UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP ||
    !Array.isArray(priorPollutants) ||
    priorPollutants.length !== 3 ||
    new Set(priorPollutants).size !== 3 ||
    !expectedPollutants.every((pollutant) => priorPollutants.includes(pollutant)) ||
    !Array.isArray(matrix.windows) ||
    matrix.windows.length !== 1 ||
    matrix.windows[0] !== UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW
  ) return reject("previous_manifest_identity");
  if (
    build?.ok !== true ||
    build.partial_failure !== false ||
    build.failure_count !== 0 ||
    build.success_count !== 3 ||
    !isTimestamp(build.started_at) ||
    !isTimestamp(build.finished_at) ||
    Date.parse(build.started_at) > Date.parse(build.finished_at) ||
    !isNonNegativeInteger(build.duration_ms)
  ) return reject("previous_build_incomplete");
  if (
    !isSha256(source.state_sha256) ||
    !isSha256(source.core_metadata_cache_sha256) ||
    source.state_sha256 !== durableStateHash ||
    source.core_metadata_cache_sha256 !== metadataResult.durableHash
  ) return reject("durable_input_mismatch");
  if (!Array.isArray(manifest.snapshots) || manifest.snapshots.length !== 3) {
    return reject("previous_entries_incomplete");
  }

  const entries: SnapshotManifestEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of manifest.snapshots) {
    const entry = asRecord(candidate);
    const pollutant = entry?.pollutant;
    if (typeof pollutant !== "string" || !expectedPollutants.includes(pollutant) || seen.has(pollutant)) {
      return reject("previous_entry_identity");
    }
    seen.add(pollutant);
    const expectedId = matrixId(UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP, pollutant, UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW);
    const expectedKey = snapshotKey(UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP, pollutant, UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW);
    const min = entry?.min_observed_at;
    const max = entry?.max_observed_at;
    if (
      entry?.id !== expectedId ||
      entry.network_group !== UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP ||
      entry.window !== UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW ||
      entry.object_key !== expectedKey ||
      entry.content_type !== "application/json; charset=utf-8" ||
      entry.content_encoding !== null ||
      !isSha256(entry.sha256) ||
      entry.etag !== `"sha256-${entry.sha256}"` ||
      !isNonNegativeInteger(entry.row_count) ||
      !isNonNegativeInteger(entry.bytes) ||
      (entry.row_count === 0 ? min !== null || max !== null : !isTimestamp(min) || !isTimestamp(max) || Date.parse(min) > Date.parse(max)) ||
      !isTimestamp(entry.generated_at) ||
      !isNonNegativeInteger(entry.build_duration_ms) ||
      (entry.previous_sha256 !== null && !isSha256(entry.previous_sha256)) ||
      typeof entry.changed !== "boolean" ||
      entry.error !== null
    ) return reject("previous_entry_invalid");
    entries.push(candidate as SnapshotManifestEntry);
  }
  return { entries, reason: null };
}

async function main(): Promise<void> {
  if (Deno.env.get("UK_AQ_LATEST_SNAPSHOT_OWNER") !== "cloud-run") {
    throw new Error("Latest Snapshot Cloud Run owner is fenced");
  }
  const reconciliationRequest = await loadIntegrityReconciliationRequest();
  const isReconciliation = reconciliationRequest !== null;
  if (!hasRequiredR2Config(R2_CONFIG)) {
    throw new Error("Missing required R2 configuration (CFLARE_R2_*).");
  }
  if (!UK_AQ_LATEST_SNAPSHOT_R2_PREFIX) {
    throw new Error("UK_AQ_LATEST_SNAPSHOT_R2_PREFIX resolved empty.");
  }
  if (!UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY) {
    throw new Error("UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY resolved empty.");
  }
  validateSnapshotContractPaths(UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION, [
    { name: "UK_AQ_LATEST_SNAPSHOT_R2_PREFIX", value: UK_AQ_LATEST_SNAPSHOT_R2_PREFIX },
    { name: "UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY", value: UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY },
    { name: "UK_AQ_LATEST_SNAPSHOT_RUNS_PREFIX", value: UK_AQ_LATEST_SNAPSHOT_RUNS_PREFIX },
  ]);
  if (!isReconciliation && !PUBSUB_PROJECT_ID) {
    throw new Error("Missing GCP_PROJECT_ID (or GOOGLE_CLOUD_PROJECT).");
  }
  if (!isReconciliation && !PUBSUB_SUBSCRIPTION) {
    throw new Error("UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION resolved empty.");
  }
  if (!isReconciliation && OBSERVS_BASE_SUBSCRIPTION && OBSERVS_BASE_SUBSCRIPTION === PUBSUB_SUBSCRIPTION) {
    throw new Error("Snapshot Pub/Sub subscription must be dedicated (must not equal OBSERVS_PUBSUB_SUBSCRIPTION).");
  }
  if (UK_AQ_LATEST_SNAPSHOT_POLLUTANTS.length === 0) {
    throw new Error("UK_AQ_LATEST_SNAPSHOT_POLLUTANTS resolved empty.");
  }

  const triggerMode = isReconciliation
    ? "integrity_reconciliation"
    : (Deno.env.get("UK_AQ_LATEST_SNAPSHOT_TRIGGER_MODE") || "manual").trim().toLowerCase() || "manual";
  const startedAt = utcNowIso();
  const startedMs = Date.now();
  const warnings: string[] = [];

  const previousManifest = await loadExistingManifest();
  const previousById = new Map<string, SnapshotManifestEntry>();
  for (const entry of Array.isArray(previousManifest?.snapshots) ? previousManifest.snapshots : []) {
    if (entry && typeof entry.id === "string") previousById.set(entry.id, entry as SnapshotManifestEntry);
  }

  const stateLoaded = await loadState(isReconciliation);
  // Resolve metadata before pulling so an unavailable metadata source cannot
  // consume or acknowledge Pub/Sub messages.
  const metadataResult = await loadMetadataIndex();

  const ingestedAt = utcNowIso();
  const pulled = isReconciliation ? {
    rows: [] as ObservationMessageRow[],
    validAckIds: [] as string[],
    summary: {
      pull_requests: 0,
      ack_requests: 0,
      pulled_messages: 0,
      decoded_rows: 0,
      malformed_messages: 0,
      acked_messages: 0,
      payload_bytes: 0,
      duration_ms: 0,
    } satisfies PullSummary,
  } : await flushPubsubRows();
  const reconciliationEligible = isReconciliation
    ? resolveIntegrityReconciliationCandidates(
      reconciliationRequest.candidates,
      metadataResult.metadata,
    )
    : null;
  const scheduledEligible = isReconciliation
    ? null
    : resolveEligibleStateRows(pulled.rows, metadataResult.metadata);
  const eligibleRows = reconciliationEligible?.rows || scheduledEligible?.rows || [];
  const reconciliationStateApply = isReconciliation
    ? applyIntegrityCandidatesToLatestState(stateLoaded.stateMap, eligibleRows, ingestedAt)
    : null;
  const scheduledStateApply = isReconciliation
    ? null
    : applyEligibleRowsToLatestState(stateLoaded.stateMap, eligibleRows, ingestedAt);
  const stateApply = reconciliationStateApply || scheduledStateApply;
  if (stateLoaded.stateMap.size > UK_AQ_LATEST_SNAPSHOT_MAX_STATE_ENTRIES) {
    throw new Error(
      `Latest snapshot state exceeded max entries (${stateLoaded.stateMap.size} > ${UK_AQ_LATEST_SNAPSHOT_MAX_STATE_ENTRIES}).`,
    );
  }

  const stateTransitionCount = isReconciliation
    ? reconciliationStateApply!.applied_new_count + reconciliationStateApply!.applied_newer_count +
      reconciliationStateApply!.applied_same_timestamp_correction_count
    : scheduledStateApply!.applied_new + scheduledStateApply!.applied_newer;
  let durableStateHash = stateLoaded.existingHash;
  if (stateTransitionCount > 0) {
    const stateBytes = TEXT_ENCODER.encode(serializeLatestState(stateLoaded.stateMap, ingestedAt));
    const nextStateHash = sha256Hex(stateBytes);
    if (nextStateHash !== stateLoaded.existingHash) {
      const statePut = await r2PutObject({
        r2: R2_CONFIG,
        key: UK_AQ_LATEST_SNAPSHOT_STATE_KEY,
        body: stateBytes,
        content_type: "application/json; charset=utf-8",
      });
      await updateLocalR2CacheAfterPut(
        UK_AQ_LATEST_SNAPSHOT_STATE_KEY,
        stateBytes,
        statePut.etag,
      );
      durableStateHash = nextStateHash;
    }
  }

  if (!isReconciliation && pulled.validAckIds.length) {
    pulled.summary.ack_requests += await ackPubsubMessages(pulled.validAckIds);
    pulled.summary.acked_messages += pulled.validAckIds.length;
  }


  console.log(JSON.stringify({
    event: "latest_snapshot_state_apply",
    invocation_id: INVOCATION_ID,
    child_pid: Deno.pid,
    timestamp: utcNowIso(),
    pull: pulled.summary,
    state_apply: stateApply,
    state_policy: isReconciliation ? {
      eligible_count: reconciliationEligible!.eligible_count,
      skipped_invalid_current_value_count: reconciliationEligible!.skipped_invalid_current_value_count,
      skipped_unsupported_pollutant_count: reconciliationEligible!.skipped_unsupported_pollutant_count,
      skipped_metadata_unresolved_count: reconciliationEligible!.skipped_metadata_unresolved_count,
    } : scheduledEligible!.summary,
    state_transition_count: stateTransitionCount,
    integrity_run_id: reconciliationRequest?.integrity_run_id ?? null,
  }));

  const reuse = reusablePhysicalEntries(
    previousManifest,
    triggerMode,
    stateTransitionCount,
    stateLoaded,
    durableStateHash,
    metadataResult,
  );
  const buildPath = reuse.entries ? "unchanged_fast_path" : "full";
  const entries: SnapshotManifestEntry[] = [];
  let successCount = 0;
  let failureCount = 0;
  let changedCount = 0;
  let skippedUnchangedCount = 0;

  if (reuse.entries) {
    for (const previous of reuse.entries) {
      const itemStarted = Date.now();
      entries.push({
        id: previous.id,
        network_group: previous.network_group,
        pollutant: previous.pollutant,
        window: previous.window,
        object_key: previous.object_key,
        content_type: previous.content_type,
        content_encoding: previous.content_encoding,
        sha256: previous.sha256,
        etag: previous.etag,
        row_count: previous.row_count,
        bytes: previous.bytes,
        min_observed_at: previous.min_observed_at,
        max_observed_at: previous.max_observed_at,
        generated_at: utcNowIso(),
        build_duration_ms: Date.now() - itemStarted,
        previous_sha256: previous.sha256,
        changed: false,
        error: null,
      });
    }
    successCount = 3;
    skippedUnchangedCount = 3;
  } else {
    const sourceRows = buildSourceRows(stateLoaded.stateMap, metadataResult.metadata);
    if (sourceRows.missingMetadata > 0) {
      warnings.push(`missing_metadata_rows=${sourceRows.missingMetadata}`);
    }

    const sourceRowsByPollutant = new Map<string, LatestItem[]>();
    for (const sourceRow of sourceRows.rows) {
      const rows = sourceRowsByPollutant.get(sourceRow.pollutant);
      if (rows) {
        rows.push(sourceRow.item);
      } else {
        sourceRowsByPollutant.set(sourceRow.pollutant, [sourceRow.item]);
      }
    }

    for (const pollutant of UK_AQ_LATEST_SNAPSHOT_POLLUTANTS) {
      const itemStarted = Date.now();
      const id = matrixId(
        UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP,
        pollutant,
        UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW,
      );
      const key = snapshotKey(
        UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP,
        pollutant,
        UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW,
      );
      const previous = previousById.get(id) || null;
      try {
        const rows = [...(sourceRowsByPollutant.get(pollutant) || [])];

        sortSnapshotRows(rows);
        const nextCursor = deriveNextCursor(rows);
        const payload: SnapshotPayload = {
          region: null,
          pcon_code: null,
          pollutant,
          window: UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW,
          since: null,
          since_id: null,
          next_since: nextCursor.since,
          next_since_id: nextCursor.sinceId,
          count: rows.length,
          data: rows,
        };

        const body = `${toStableJson(payload)}\n`;
        const bodyBytes = TEXT_ENCODER.encode(body);
        const hash = sha256Hex(bodyBytes);
        const etag = `"sha256-${hash}"`;
        const changed = previous?.sha256 !== hash || previous?.object_key !== key;
        const itemDurationMs = Date.now() - itemStarted;

        if (changed) {
          await r2PutObject({
            r2: R2_CONFIG,
            key,
            body: bodyBytes,
            content_type: "application/json; charset=utf-8",
          });
          changedCount += 1;
        } else {
          skippedUnchangedCount += 1;
        }

        const observed = minMaxObservedAt(rows);
        entries.push({
          id,
          network_group: UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP,
          pollutant,
          window: UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW,
          object_key: key,
          content_type: "application/json; charset=utf-8",
          content_encoding: null,
          sha256: hash,
          etag,
          row_count: rows.length,
          bytes: bodyBytes.byteLength,
          min_observed_at: observed.min,
          max_observed_at: observed.max,
          generated_at: utcNowIso(),
          build_duration_ms: itemDurationMs,
          previous_sha256: previous?.sha256 ?? null,
          changed,
          error: null,
        });
        successCount += 1;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failureCount += 1;
        warnings.push(`${id}: ${message}`);
        if (previous) {
          entries.push({
            ...previous,
            build_duration_ms: Date.now() - itemStarted,
            generated_at: utcNowIso(),
            changed: false,
            error: message,
          });
        } else {
          entries.push({
            id,
            network_group: UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP,
            pollutant,
            window: UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW,
            object_key: null,
            content_type: "application/json; charset=utf-8",
            content_encoding: null,
            sha256: null,
            etag: null,
            row_count: null,
            bytes: null,
            min_observed_at: null,
            max_observed_at: null,
            generated_at: utcNowIso(),
            build_duration_ms: Date.now() - itemStarted,
            previous_sha256: null,
            changed: false,
            error: message,
          });
        }
      }
    }
  }

  entries.sort((a, b) => a.id.localeCompare(b.id));

  const finishedAt = utcNowIso();
  const durationMs = Date.now() - startedMs;

  const manifest: SnapshotManifest = {
    schema_version: 1,
    snapshot_family: "latest",
    version: UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION,
    generated_at: finishedAt,
    trigger_mode: triggerMode,
    source: {
      type: "pubsub_observation_state",
      pubsub_subscription: subscriptionPath(),
      state_key: UK_AQ_LATEST_SNAPSHOT_STATE_KEY,
      core_metadata_prefix: UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX,
      core_metadata_day_utc: metadataResult.metadata.source_day_utc,
      state_sha256: durableStateHash,
      core_metadata_cache_sha256: metadataResult.durableHash,
    },
    matrix: {
      network_group: UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP,
      pollutants: [...UK_AQ_LATEST_SNAPSHOT_POLLUTANTS],
      windows: [UK_AQ_LATEST_SNAPSHOT_PHYSICAL_WINDOW],
    },
    build: {
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      success_count: successCount,
      failure_count: failureCount,
      partial_failure: failureCount > 0,
      ok: failureCount === 0,
    },
    snapshots: entries,
  };

  const manifestBody = TEXT_ENCODER.encode(`${toStableJson(manifest)}\n`);
  let manifestFailed = false;
  try {
    const manifestPut = await r2PutObject({
      r2: R2_CONFIG,
      key: UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY,
      body: manifestBody,
      content_type: "application/json; charset=utf-8",
    });
    await updateLocalR2CacheAfterPut(
      UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY,
      manifestBody,
      manifestPut.etag,
    );
  } catch (error) {
    if (!isReconciliation) throw error;
    manifestFailed = true;
    warnings.push(`manifest: ${error instanceof Error ? error.message : String(error)}`);
  }

  let reportKey: string | null = null;
  const runReportDecision = resolveRunReportDecision(
    UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_POLICY.mode,
    triggerMode,
    failureCount,
  );
  if (runReportDecision.write && UK_AQ_LATEST_SNAPSHOT_RUNS_PREFIX && !manifestFailed) {
    reportKey = `${UK_AQ_LATEST_SNAPSHOT_RUNS_PREFIX}/${compactTimestamp(finishedAt)}.json`;
    const report: BuildReport = {
      ok: failureCount === 0,
      trigger_mode: triggerMode,
      manifest_key: UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY,
      reports_key: reportKey,
      duration_ms: durationMs,
      success_count: successCount,
      failure_count: failureCount,
      changed_count: changedCount,
      skipped_unchanged_count: skippedUnchangedCount,
      warnings,
    };
    try {
      await r2PutObject({
        r2: R2_CONFIG,
        key: reportKey,
        body: TEXT_ENCODER.encode(`${toStableJson(report)}\n`),
        content_type: "application/json; charset=utf-8",
      });
    } catch (error) {
      if (!isReconciliation) throw error;
      warnings.push(`run_report: ${error instanceof Error ? error.message : String(error)}`);
      reportKey = null;
    }
  }

  const report: BuildReport = {
    ok: failureCount === 0,
    trigger_mode: triggerMode,
    manifest_key: UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY,
    reports_key: reportKey,
    duration_ms: durationMs,
    success_count: successCount,
    failure_count: failureCount,
    changed_count: changedCount,
    skipped_unchanged_count: skippedUnchangedCount,
    warnings,
  };
  console.log(JSON.stringify({
    event: "latest_snapshot_job_summary",
    invocation_id: INVOCATION_ID,
    child_pid: Deno.pid,
    timestamp: new Date().toISOString(),
    ...report,
    build_path: buildPath,
    fast_path_rejection_reason: reuse.reason,
    manifest_published: !manifestFailed,
    r2_transfer: R2_TRANSFER,
    local_cache: LOCAL_R2_CACHE.summary(),
    local_cache_r2_io: {
      ...LOCAL_CACHE_R2_IO,
      head_duration_ms: Math.round(LOCAL_CACHE_R2_IO.head_duration_ms),
      fallback_get_duration_ms: Math.round(LOCAL_CACHE_R2_IO.fallback_get_duration_ms),
    },
    run_reports: {
      mode: UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_POLICY.mode,
      source: UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_POLICY.source,
      write: Boolean(reportKey),
      reason: runReportDecision.reason,
    },
  }));

  if (isReconciliation) {
    const reconciliationResponse = {
      ok: failureCount === 0 && !manifestFailed,
      trigger_mode: triggerMode,
      integrity_run_id: reconciliationRequest.integrity_run_id,
      candidate_count: reconciliationRequest.candidates.length,
      eligible_count: reconciliationEligible!.eligible_count,
      applied_new_count: reconciliationStateApply!.applied_new_count,
      applied_newer_count: reconciliationStateApply!.applied_newer_count,
      applied_same_timestamp_correction_count:
        reconciliationStateApply!.applied_same_timestamp_correction_count,
      skipped_equal_count: reconciliationStateApply!.skipped_equal_count,
      skipped_older_count: reconciliationStateApply!.skipped_older_count,
      skipped_invalid_current_value_count:
        reconciliationEligible!.skipped_invalid_current_value_count,
      skipped_unsupported_pollutant_count:
        reconciliationEligible!.skipped_unsupported_pollutant_count,
      skipped_metadata_unresolved_count:
        reconciliationEligible!.skipped_metadata_unresolved_count,
      state_changed: stateTransitionCount > 0,
      product_success_count: successCount,
      product_failure_count: failureCount,
      changed_product_count: changedCount,
      skipped_unchanged_product_count: skippedUnchangedCount,
      manifest_key: UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY,
      manifest_written: !manifestFailed,
      warnings,
    };
    console.log(`UK_AQ_LATEST_SNAPSHOT_RECONCILE_RESULT ${JSON.stringify(reconciliationResponse)}`);
    if (!reconciliationResponse.ok) {
      throw new Error("Integrity reconciliation completed with a partial durable outcome.");
    }
  }

  if (failureCount > 0) {
    throw new Error(`Snapshot build completed with ${failureCount} failed matrix item(s).`);
  }
}

export {
  buildMetadataIndex,
  buildSourceRows,
  coreMetadataTableKeys,
  mapConnectorRows,
  mapNetworkRows,
  mapObservedPropertyRows,
  mapPhenomenonRows,
  mapStationRows,
  mapTimeseriesRows,
  metadataCacheRepresentsLatestCoreManifest,
  normalizeCoreMetadataCacheFile,
  parseContractVersion,
  validateSnapshotContractPaths,
};

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    Deno.exit(1);
  });
}

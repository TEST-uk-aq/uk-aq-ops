import { createHash } from "node:crypto";
import { Client } from "pg";

import { normalizeConnectorDayPair } from "./uk_aq_connector_day_gate.mjs";

// Keep the canonical object construction surface on the shared writer API.
// Source adapters may prepare rows independently, but every production writer
// uses these implementations for bytes, keys, manifests and validation.
export {
  buildHistoryV2ConnectorManifest,
  buildHistoryV2DayManifest,
  buildHistoryV2PartKey,
  buildHistoryV2PollutantManifest,
  buildHistoryV2PollutantManifestKey,
  serializeCanonicalAqilevelDataV2Parquet,
  serializeCanonicalAqilevelDebugV2Parquet,
  serializeCanonicalObservationV2Parquet,
  validateCanonicalHistoryV2Manifest,
} from "./uk_aq_r2_history_canonical.mjs";

export const HISTORY_LOCK_NAMESPACES = Object.freeze({
  connectorDay: "connector_day",
  dayFinalization: "day_finalisation",
  globalIndex: "global_index_finalisation",
});

export const OBSERVATIONS_GLOBAL_OPERATION_LOCK_LOGICAL_IDENTITY =
  "uk_aq:r2_history:v2:observations_global_operation";

export const OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV = Object.freeze({
  held: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_HELD",
  owner: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_OWNER",
  runId: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_RUN_ID",
  logicalIdentity: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_IDENTITY",
  classId: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_CLASS_ID",
  objectId: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_OBJECT_ID",
  nonce: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_NONCE",
  acquired: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_ACQUIRED",
  waitMs: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_WAIT_MS",
  outcome: "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_OUTCOME",
});

const HISTORY_LOCK_APPLICATION_NAMESPACE = "uk_aq:r2_history:v1";

const ISO_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function normalizeDay(dayUtc) {
  const day = String(dayUtc || "").trim();
  const parsed = new Date(`${day}T00:00:00.000Z`);
  if (!ISO_DAY_PATTERN.test(day) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new Error(`Invalid history writer UTC day: ${String(dayUtc || "")}`);
  }
  return day;
}

function lockResource({ namespace, dayUtc, connectorId }) {
  if (namespace === HISTORY_LOCK_NAMESPACES.connectorDay) {
    const pair = normalizeConnectorDayPair(dayUtc, connectorId);
    return `${pair.day_utc}|${pair.connector_id}`;
  }
  if (namespace === HISTORY_LOCK_NAMESPACES.dayFinalization) return normalizeDay(dayUtc);
  if (namespace === HISTORY_LOCK_NAMESPACES.globalIndex) return "";
  throw new Error(`Unknown history writer lock namespace: ${String(namespace || "")}`);
}

export function historyWriterLockIdentity({ namespace, dayUtc, connectorId }) {
  const resource = lockResource({ namespace, dayUtc, connectorId });
  const canonical = `${HISTORY_LOCK_APPLICATION_NAMESPACE}:${namespace}${resource ? `:${resource.replace("|", ":")}` : ""}`;
  const digest = createHash("sha256").update(canonical, "utf8").digest();
  return {
    namespace,
    resource,
    logical_identity: canonical,
    class_id: digest.readInt32BE(0),
    object_id: digest.readInt32BE(4),
  };
}

function canonicalAdvisoryLockIdentity(logicalIdentity) {
  const canonical = String(logicalIdentity || "").trim();
  if (!canonical) throw new Error("Advisory lock logical identity is required");
  const digest = createHash("sha256").update(canonical, "utf8").digest();
  return Object.freeze({
    logical_identity: canonical,
    class_id: digest.readInt32BE(0),
    object_id: digest.readInt32BE(4),
  });
}

export function observationsGlobalOperationLockIdentity() {
  return canonicalAdvisoryLockIdentity(OBSERVATIONS_GLOBAL_OPERATION_LOCK_LOGICAL_IDENTITY);
}

function requireDiagnosticValue(value, label) {
  const normalized = String(value || "").trim();
  if (!normalized) throw new Error(`Observations global operation lock ${label} is required`);
  return normalized;
}

export function observationsGlobalOperationLockContext({
  env = process.env,
  expectedOwner,
  expectedRunId,
} = {}) {
  const identity = observationsGlobalOperationLockIdentity();
  const held = String(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.held] || "").toLowerCase() === "true";
  const owner = String(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.owner] || "").trim();
  const runId = String(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.runId] || "").trim();
  const logicalIdentity = String(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.logicalIdentity] || "").trim();
  const classId = Number(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.classId]);
  const objectId = Number(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.objectId]);
  const nonce = String(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.nonce] || "").trim();
  const acquired = String(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.acquired] || "").toLowerCase() === "true";
  const waitMs = Number(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.waitMs]);
  const outcome = String(env?.[OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV.outcome] || "").trim();
  const valid = held && acquired && owner && runId && nonce &&
    logicalIdentity === identity.logical_identity &&
    classId === identity.class_id && objectId === identity.object_id &&
    Number.isFinite(waitMs) && waitMs >= 0 && outcome === "held" &&
    (!expectedOwner || owner === expectedOwner) &&
    (!expectedRunId || runId === String(expectedRunId));
  return Object.freeze({
    held: Boolean(held),
    valid: Boolean(valid),
    owner: owner || null,
    run_id: runId || null,
    nonce: nonce || null,
    acquired: Boolean(acquired),
    wait_ms: Number.isFinite(waitMs) ? waitMs : null,
    outcome: outcome || null,
    ...identity,
  });
}

export function requireObservationsGlobalOperationLockContext(options = {}) {
  const context = observationsGlobalOperationLockContext(options);
  if (!context.valid) {
    throw new Error(
      "A valid coordinator-owned observations global operation lock context is required",
    );
  }
  return context;
}

function recordDiagnostic(diagnostics, event) {
  if (Array.isArray(diagnostics)) diagnostics.push(event);
}

export async function withObservationsGlobalOperationLock({
  client,
  owner,
  runId,
  timeoutMs = 60_000,
  retryMs = 500,
  heartbeatMs = 5_000,
  diagnostics,
  diagnosticEnvironment,
  signal,
  now = Date.now,
  sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
}, callback) {
  if (!client?.query) throw new Error("Observations global operation lock requires a PostgreSQL client");
  if (typeof callback !== "function") throw new Error("Observations global operation lock callback is required");
  const diagnosticOwner = requireDiagnosticValue(owner, "owner");
  const diagnosticRunId = requireDiagnosticValue(runId, "run_id");
  const identity = observationsGlobalOperationLockIdentity();
  const environment = String(diagnosticEnvironment || "").trim();
  const metadata = {
    lock: "observations_global_operation_lock",
    owner: diagnosticOwner,
    run_id: diagnosticRunId,
    ...(environment ? { diagnostic_environment: environment } : {}),
  };
  // pg expects one active query per client. Queue the lock's SQL and its
  // ownership decisions on the owning session only, never the protected work.
  let queryTail = Promise.resolve();
  const enqueue = (run) => {
    const pending = queryTail.then(run);
    queryTail = pending.then(() => {}, () => {});
    return pending;
  };
  const startedMs = now();
  const deadlineMs = startedMs + Math.max(0, Number(timeoutMs) || 0);
  let attempts = 0;
  let acquired = false;
  while (!acquired) {
    if (signal?.aborted) throw signal.reason || new Error("Global operation lock acquisition cancelled");
    attempts += 1;
    const result = await enqueue(() => client.query(
      "select pg_try_advisory_lock($1::integer, $2::integer) as acquired",
      [identity.class_id, identity.object_id],
    ));
    acquired = result.rows?.[0]?.acquired === true;
    if (acquired) break;
    if (now() >= deadlineMs) {
      const error = new Error("Timed out acquiring observations global operation lock");
      error.code = "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_TIMEOUT";
      error.lock = identity;
      recordDiagnostic(diagnostics, {
        event: "lock_timeout",
        outcome: "blocked_timeout",
        ...identity,
        ...metadata,
        attempts,
        wait_ms: Math.max(0, now() - startedMs),
      });
      throw error;
    }
    await sleep(Math.min(Math.max(1, Number(retryMs) || 1), Math.max(1, deadlineMs - now())));
  }

  const lostController = new AbortController();
  const lostError = (error) => {
    if (lostController.signal.aborted) return;
    const lockError = new Error(
      `Observations global operation lock session lost: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error instanceof Error ? error : undefined },
    );
    lockError.code = "UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_LOST";
    recordDiagnostic(diagnostics, {
      event: "lock_lost",
      outcome: "failed_closed",
      ...identity,
      ...metadata,
      error: lockError.message,
    });
    lostController.abort(lockError);
  };
  const clientErrorListener = (error) => lostError(error);
  client.on?.("error", clientErrorListener);
  let operationActive = true, originalSessionPid = null;
  let heartbeatRunning = false;
  const heartbeatDelay = Math.max(250, Number(heartbeatMs) || 5_000);
  const heartbeat = async () => {
    if (!operationActive || heartbeatRunning || lostController.signal.aborted) return;
    heartbeatRunning = true;
    try {
      await enqueue(async () => {
        if (!operationActive || lostController.signal.aborted) return;
        try {
          await client.query("select 1 as observations_global_operation_lock_heartbeat");
        } catch (error) {
          lostError(error);
        }
      });
    } finally {
      heartbeatRunning = false;
    }
  };
  const heartbeatTimer = setInterval(heartbeat, heartbeatDelay);
  heartbeatTimer.unref?.();
  recordDiagnostic(diagnostics, {
    event: "lock_acquired",
    outcome: "acquired",
    ...identity,
    ...metadata,
    attempts,
    wait_ms: Math.max(0, now() - startedMs),
  });

  let callbackError;
  const assertHeld = () => {
    if (!operationActive) throw Object.assign(new Error('Original observations operation has ended'),
      { code: 'UK_AQ_OBSERVATIONS_GLOBAL_OPERATION_LOCK_LOST' });
    if (lostController.signal.aborted) throw lostController.signal.reason;
  };
  try {
    return await callback(identity, {
      signal: lostController.signal,
      assertHeld,
      async assertOwned() {
        assertHeld();
        return enqueue(async () => {
          assertHeld();
          try {
            // Only the owning client can assert continuity. Never reacquire here.
            const result = await client.query(`select pg_backend_pid() as session_pid,
              exists (select 1 from pg_locks where locktype = 'advisory'
                and pid = pg_backend_pid() and classid = $1::oid and objid = $2::oid
                and objsubid = 2 and mode = 'ExclusiveLock' and granted) as held`,
            [identity.class_id >>> 0, identity.object_id >>> 0]);
            const row = result.rows?.[0];
            if (row?.held !== true || !Number.isSafeInteger(row.session_pid) || row.session_pid <= 0
              || (originalSessionPid !== null && row.session_pid !== originalSessionPid)) {
              throw new Error("original lock ownership/session changed");
            }
            originalSessionPid = row.session_pid;
          } catch (error) {
            lostError(error);
            throw lostController.signal.reason;
          }
          assertHeld();
          return originalSessionPid;
        });
      },
    });
  } catch (error) {
    callbackError = error;
    throw error;
  } finally {
    operationActive = false;
    clearInterval(heartbeatTimer);
    // Drain running checks before releasing. Queued checks that have yet to
    // start observe the closed operation and never submit new ownership SQL.
    await queryTail;
    try {
      if (lostController.signal.aborted) throw lostController.signal.reason;
      const result = await enqueue(() => client.query(
        "select pg_advisory_unlock($1::integer, $2::integer) as released",
        [identity.class_id, identity.object_id],
      ));
      if (lostController.signal.aborted) throw lostController.signal.reason;
      if (result.rows?.[0]?.released !== true) {
        throw new Error("PostgreSQL did not release observations global operation lock");
      }
      recordDiagnostic(diagnostics, {
        event: "lock_released",
        outcome: "released",
        ...identity,
        ...metadata,
      });
    } catch (releaseError) {
      recordDiagnostic(diagnostics, {
        event: "lock_release_failed",
        outcome: "failed_closed",
        ...identity,
        ...metadata,
        error: releaseError instanceof Error ? releaseError.message : String(releaseError),
      });
      if (!callbackError) throw releaseError;
    } finally {
      client.off?.("error", clientErrorListener);
    }
  }
}

export async function withHistoryWriterLock({
  client,
  environment,
  namespace,
  dayUtc,
  connectorId,
  timeoutMs = 15_000,
  retryMs = 250,
  diagnostics,
  diagnosticEnvironment,
  signal,
  now = Date.now,
  sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
}, callback) {
  if (!client?.query) throw new Error("History writer lock requires a PostgreSQL client");
  if (typeof callback !== "function") throw new Error("History writer lock callback is required");
  const identity = historyWriterLockIdentity({ namespace, dayUtc, connectorId });
  const diagnosticMetadata = String(diagnosticEnvironment || environment || "").trim()
    ? { diagnostic_environment: String(diagnosticEnvironment || environment).trim() }
    : {};
  const startedMs = now();
  const deadlineMs = startedMs + Math.max(0, Number(timeoutMs) || 0);
  let attempts = 0;
  let acquired = false;
  while (!acquired) {
    if (signal?.aborted) throw signal.reason || new Error("History writer lock acquisition cancelled");
    attempts += 1;
    const result = await client.query(
      "select pg_try_advisory_lock($1::integer, $2::integer) as acquired",
      [identity.class_id, identity.object_id],
    );
    acquired = result.rows?.[0]?.acquired === true;
    if (acquired) break;
    if (now() >= deadlineMs) {
      const error = new Error(
        `Timed out acquiring ${identity.namespace} history writer lock for ${identity.resource}`,
      );
      error.code = "UK_AQ_HISTORY_LOCK_TIMEOUT";
      error.lock = identity;
      recordDiagnostic(diagnostics, {
        event: "lock_timeout",
        ...identity,
        ...diagnosticMetadata,
        attempts,
        waited_ms: Math.max(0, now() - startedMs),
      });
      throw error;
    }
    await sleep(Math.min(Math.max(1, Number(retryMs) || 1), Math.max(1, deadlineMs - now())));
  }
  recordDiagnostic(diagnostics, {
    event: "lock_acquired",
    ...identity,
    ...diagnosticMetadata,
    attempts,
    waited_ms: Math.max(0, now() - startedMs),
  });
  let callbackError;
  try {
    return await callback(identity);
  } catch (error) {
    callbackError = error;
    throw error;
  } finally {
    try {
      const result = await client.query(
        "select pg_advisory_unlock($1::integer, $2::integer) as released",
        [identity.class_id, identity.object_id],
      );
      if (result.rows?.[0]?.released !== true) {
        throw new Error(`PostgreSQL did not release ${identity.namespace} history writer lock for ${identity.resource}`);
      }
      recordDiagnostic(diagnostics, { event: "lock_released", ...identity, ...diagnosticMetadata });
    } catch (releaseError) {
      recordDiagnostic(diagnostics, {
        event: "lock_release_failed",
        ...identity,
        ...diagnosticMetadata,
        error: releaseError instanceof Error ? releaseError.message : String(releaseError),
      });
      if (!callbackError) throw releaseError;
    }
  }
}

export function withConnectorDayHistoryLock(options, callback) {
  return withHistoryWriterLock({ ...options, namespace: HISTORY_LOCK_NAMESPACES.connectorDay }, callback);
}

export async function runCanonicalConnectorDayWriter({
  client,
  dayUtc,
  connectorId,
  write,
  verify,
  diagnostics,
  ...lockOptions
}) {
  if (typeof write !== "function" || typeof verify !== "function") {
    throw new Error("Canonical connector-day writer requires write and verify callbacks");
  }
  return await withConnectorDayHistoryLock({
    client,
    dayUtc,
    connectorId,
    diagnostics,
    ...lockOptions,
  }, async () => {
    const written = await write();
    const verified = await verify(written);
    return { written, verified };
  });
}

export function withDayFinalizationHistoryLock(options, callback) {
  return withHistoryWriterLock({ ...options, namespace: HISTORY_LOCK_NAMESPACES.dayFinalization }, callback);
}

export async function runCanonicalDayFinalizer({ client, dayUtc, finalize, verify, ...lockOptions }) {
  if (typeof finalize !== "function") throw new Error("Canonical day finalizer callback is required");
  return await withDayFinalizationHistoryLock({ client, dayUtc, ...lockOptions }, async () => {
    const finalized = await finalize();
    return typeof verify === "function" ? await verify(finalized) : finalized;
  });
}

export function isConfirmedR2ObjectAbsentError(error) {
  const rawStatus = error?.status ?? error?.statusCode ?? error?.response?.status;
  if (rawStatus !== undefined && rawStatus !== null && rawStatus !== "") {
    return Number(rawStatus) === 404;
  }

  const code = String(error?.code || error?.name || "").trim().toLowerCase();
  if (["nosuchkey", "no_such_key", "notfound", "not_found"].includes(code)) return true;

  const message = String(error instanceof Error ? error.message : error || "").trim();
  return /^R2 GET failed \(404\) key=/.test(message);
}

export async function readParentManifestForBoundedRecovery({
  getObject,
  r2,
  key,
  validate,
}) {
  if (typeof getObject !== "function") throw new Error("Parent-manifest reader requires a getObject adapter");
  if (typeof validate !== "function") throw new Error("Parent-manifest reader requires a structural validator");

  let object;
  try {
    object = await getObject({ r2, key });
  } catch (error) {
    if (isConfirmedR2ObjectAbsentError(error)) {
      return {
        state: "absent",
        manifest: null,
        value: null,
        validation_error: error,
      };
    }
    throw error;
  }

  try {
    if (object?.body === undefined || object?.body === null) {
      throw new Error(`Parent manifest body is missing: ${key}`);
    }
    const manifest = JSON.parse(Buffer.from(object.body).toString("utf8"));
    const value = await validate(manifest);
    return {
      state: "valid",
      manifest,
      value,
      validation_error: null,
    };
  } catch (error) {
    return {
      state: "structurally_invalid",
      manifest: null,
      value: null,
      validation_error: error,
    };
  }
}

export function withGlobalIndexHistoryLock(options, callback) {
  return withHistoryWriterLock({ ...options, namespace: HISTORY_LOCK_NAMESPACES.globalIndex }, callback);
}

export async function runCanonicalGlobalIndexFinalizer({ client, finalize, ...lockOptions }) {
  if (typeof finalize !== "function") throw new Error("Canonical global index finalizer callback is required");
  return await withGlobalIndexHistoryLock({ client, ...lockOptions }, finalize);
}

export async function withHistoryWriterClient(databaseUrl, callback, options = {}) {
  const connectionString = String(databaseUrl || "").trim();
  if (!connectionString) throw new Error("History writer requires SUPABASE_DB_URL (or DATABASE_URL)");
  const client = new Client({
    connectionString,
    statement_timeout: Number(options.statementTimeoutMs || 30_000),
    query_timeout: Number(options.queryTimeoutMs || 30_000),
    connectionTimeoutMillis: Number(options.connectionTimeoutMs || 15_000),
    application_name: String(options.applicationName || "uk-aq-r2-history-writer"),
  });
  await client.connect();
  try {
    return await callback(client);
  } finally {
    await client.end();
  }
}

export function mergeConnectorManifestReferences(existing = [], replacements = []) {
  const byConnector = new Map();
  for (const reference of [...existing, ...replacements]) {
    const connectorId = Number(reference?.connector_id);
    const manifestKey = String(reference?.manifest_key || "").trim();
    if (!Number.isSafeInteger(connectorId) || connectorId <= 0 || !manifestKey) {
      throw new Error("Invalid connector manifest reference");
    }
    byConnector.set(connectorId, { ...reference, connector_id: connectorId, manifest_key: manifestKey });
  }
  return Array.from(byConnector.values()).sort((left, right) => left.connector_id - right.connector_id);
}

export const INTEGRITY_SOURCE_CONNECTOR_CODES = Object.freeze({
  openaq: "openaq",
  sensorcommunity: "sensorcommunity",
  sos: "sos",
});

export async function readIntegrityIngestBoundaries(client, requestedSources) {
  const sources = Array.from(new Set(requestedSources.map((value) => String(value || "").trim().toLowerCase()))).sort();
  if (!sources.length || sources.some((source) => !INTEGRITY_SOURCE_CONNECTOR_CODES[source])) {
    throw new Error(`Invalid Integrity source scope: ${sources.join(",") || "(empty)"}`);
  }
  const connectorCodes = sources.map((source) => INTEGRITY_SOURCE_CONNECTOR_CODES[source]);
  const result = await client.query(
    `
select
  c.id::integer as connector_id,
  lower(btrim(c.connector_code)) as connector_code,
  min((o.observed_at at time zone 'UTC')::date)::text as earliest_ingest_day_utc
from uk_aq_core.connectors c
left join uk_aq_core.observations o on o.connector_id = c.id
where lower(btrim(c.connector_code)) = any($1::text[])
group by c.id, lower(btrim(c.connector_code))
order by lower(btrim(c.connector_code)), c.id
`,
    [connectorCodes],
  );
  const rows = result.rows || [];
  for (const connectorCode of connectorCodes) {
    const matches = rows.filter((row) => row.connector_code === connectorCode);
    if (matches.length !== 1) {
      throw new Error(`Integrity boundary requires exactly one connector for ${connectorCode}; found ${matches.length}`);
    }
  }
  return rows.map((row) => ({
    source: row.connector_code,
    connector_id: Number(row.connector_id),
    earliest_ingest_day_utc: row.earliest_ingest_day_utc || null,
  }));
}

export function evaluateIntegrityIngestBoundary({ requestedToDayUtc, boundaries }) {
  const requestedToDay = normalizeDay(requestedToDayUtc);
  const results = boundaries.map((boundary) => {
    const earliest = boundary.earliest_ingest_day_utc
      ? normalizeDay(boundary.earliest_ingest_day_utc)
      : null;
    return {
      ...boundary,
      earliest_ingestdb_day: earliest,
      requested_to_day_utc: requestedToDay,
      allowed: earliest === null || requestedToDay < earliest,
    };
  });
  return {
    allowed: results.length > 0 && results.every((result) => result.allowed),
    requested_to_day_utc: requestedToDay,
    connectors: results,
    blockers: results.filter((result) => !result.allowed),
  };
}

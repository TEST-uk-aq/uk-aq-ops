#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  isStrongR2Etag, r2DeleteObjects, r2GetObject, r2HeadObject, r2ListAllObjects,
  r2PutObjectConditional, sha256Hex,
} from "../../workers/shared/r2_sigv4.mjs";
import { computeObservationContentHash } from "../../workers/shared/uk_aq_observation_content_hash.mjs";
import { readObservationHistoryExactLeafDailyMetadataV3 } from "../../workers/shared/uk_aq_observation_history_exact_leaf_reader_v3.mjs";
import { resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { runDisconnectedSelectedScopeReconciliationObservationHistoryV3Writer } from "../../workers/shared/uk_aq_observation_history_operational_writer_v3.mjs";
import {
  beginFrozenV3Publication, classifyV3PublicationKey, parseV3Latest, publicationTrackingEnabled,
  v3PublicationOperation,
} from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import {
  buildObservationHistoryV3SteadyStatePartition, OBSERVATION_HISTORY_V3_STEADY_STATE_SOURCES,
} from "../../workers/shared/uk_aq_observation_history_steady_state_writer_v3.mjs";
import { buildHistoryV2ConnectorManifestKey, buildHistoryV2DayManifestKey } from "../../workers/shared/uk_aq_r2_history_canonical.mjs";
import { resolveR2HistoryIndexConfig, r2PutObjectIfChanged } from "../../workers/shared/uk_aq_r2_history_index.mjs";
import {
  OBSERVATIONS_GLOBAL_OPERATION_LOCK_ENV as LOCK,
  withHistoryWriterClient, withObservationsGlobalOperationLock,
} from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import {
  buildR2HistoryV2ObservationsMonthManifestKey, buildR2HistoryV2ObservationsYearManifestKey,
  validateR2HistoryV2ObservationsAggregateManifest,
} from "../../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";
import { observationHistoryV3ReaderIndex } from "../../workers/uk_aq_observs_history_r2_api_worker/worker_v3.mjs";
import { currentConnectorManifest, readCurrentPollutantState } from "../ukair_bc/uk_aq_ukair_bc_observation_reconciler_locked.mjs";

const CONNECTOR_ID = 6;
const KIND = "uk_aq_openaq_averaged_r2_history_cleanup";
const OWNER = "openaq_averaged_r2_history_cleanup";
const SHA256 = /^[a-f0-9]{64}$/;
// A batch keeps its kept rows in memory and in one plan file, and is short
// enough to APPLY before the next daily Prune changes the authority it pins.
const MAX_BATCH_DAYS = 31;
const READ_CONCURRENCY = 8;
const PLAN_SCHEMA_VERSION = 2;
const HELP = `OpenAQ averaged observation-history cleanup
  PLAN             --from-day <YYYY-MM-DD> --to-day <YYYY-MM-DD> --output-dir <new-directory>
                   (inclusive UTC days, at most ${MAX_BATCH_DAYS})
  APPLY            --plan <plan.json> --expected-plan-sha256 <sha256>
  FINISH-DELETIONS --plan <plan.json> --expected-plan-sha256 <sha256>
  VERIFY           --plan <plan.json> --expected-plan-sha256 <sha256>`;

class CleanupError extends Error {}

function requireThat(condition, message) {
  if (!condition) throw new CleanupError(message);
}

function isUtcDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function dayRange(from, to) {
  requireThat(isUtcDay(from) && isUtcDay(to) && from <= to &&
    (Date.parse(to) - Date.parse(from)) / 86_400_000 < MAX_BATCH_DAYS,
  `--from-day and --to-day must be real UTC days, in order, covering at most ${MAX_BATCH_DAYS} days.`);
  return { from_day: from, to_day: to };
}

export function argumentsFor(argv) {
  const [mode, ...flags] = argv;
  if (mode === "PLAN" && flags.length === 6 && flags[0] === "--from-day" && flags[2] === "--to-day" &&
      flags[4] === "--output-dir" && flags[5]) {
    return { mode, range: dayRange(flags[1], flags[3]), outputDir: path.resolve(flags[5]) };
  }
  if (["APPLY", "FINISH-DELETIONS", "VERIFY"].includes(mode) && flags.length === 4 && flags[0] === "--plan" &&
      flags[1] && flags[2] === "--expected-plan-sha256" && SHA256.test(flags[3])) {
    return { mode, planPath: path.resolve(flags[1]), expectedSha256: flags[3] };
  }
  throw new CleanupError(HELP);
}

function configuration(env) {
  const environment = env.UK_AQ_ENV_NAME?.trim();
  requireThat(environment && env.UK_AQ_R2_HISTORY_VERSION === "v3",
    "Set UK_AQ_ENV_NAME and select UK_AQ_R2_HISTORY_VERSION=v3 in the Ops environment.");
  const generation = resolveObservationHistoryGeneration(env);
  const { r2 } = resolveR2HistoryIndexConfig(env);
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  requireThat(/^[a-f0-9]{32}$/.test(account ?? "") &&
    r2.endpoint === `https://${account}.r2.cloudflarestorage.com` &&
    /^[a-z0-9][a-z0-9-]*$/.test(r2.bucket) && r2.access_key_id && r2.secret_access_key,
  "The R2 account, bucket or credentials are missing or inconsistent.");
  for (const [field, names] of Object.entries({
    endpoint: ["CFLARE_R2_ENDPOINT", "R2_ENDPOINT"],
    bucket: ["CFLARE_R2_BUCKET", "R2_BUCKET"],
    region: ["CFLARE_R2_REGION", "R2_REGION"],
    access_key_id: ["CFLARE_R2_ACCESS_KEY_ID", "R2_ACCESS_KEY_ID"],
    secret_access_key: ["CFLARE_R2_SECRET_ACCESS_KEY", "R2_SECRET_ACCESS_KEY"],
  })) {
    requireThat(names.every(name => !env[name]?.trim() || env[name].trim() === r2[field]),
      `Conflicting R2 configuration for ${field}.`);
  }

  let database;
  let projectRef;
  try {
    database = new URL(env.SUPABASE_DB_URL);
    const supabase = env.SUPABASE_URL ? new URL(env.SUPABASE_URL) : null;
    const urlRef = supabase && supabase.protocol === "https:" &&
      /^([a-z0-9]+)\.supabase\.co$/.exec(supabase.hostname)?.[1];
    projectRef = env.SUPABASE_PROJECT_REF || urlRef;
    if (supabase && urlRef !== projectRef) throw new Error();
  } catch {
    throw new CleanupError("SUPABASE_DB_URL and the IngestDB project configuration are missing or invalid.");
  }
  const direct = database.hostname === `db.${projectRef}.supabase.co`;
  const pooler = database.hostname.endsWith(".pooler.supabase.com") &&
    database.username === `postgres.${projectRef}`;
  requireThat(/^[a-z0-9]+$/.test(projectRef ?? "") && ["postgres:", "postgresql:"].includes(database.protocol) &&
    (direct || pooler) && (!database.port || database.port === "5432") &&
    ["DATABASE_URL", "UK_AQ_INGEST_DATABASE_URL"].every(name => !env[name] || env[name] === env.SUPABASE_DB_URL),
  "SUPABASE_DB_URL must target the configured IngestDB over a session connection.");
  return {
    env, environment, r2, generation, databaseUrl: env.SUPABASE_DB_URL, tracking: publicationTrackingEnabled(env),
    target: { endpoint: r2.endpoint, bucket: r2.bucket, region: r2.region, ingest_project_ref: projectRef },
  };
}

async function averagedSeries(client) {
  // Match the eligibility migration's input grammar and greater-than-one-hour rule.
  const { rows } = await client.query(`
    select t.id::text as id, period.observed_interval,
           case when period.observed_interval ~ '^[0-9]{1,6}:[0-5][0-9]:[0-5][0-9]([.][0-9]{1,6})?$'
                then period.observed_interval::interval > interval '1 hour' end as averaged
    from uk_aq_core.timeseries t
    join uk_aq_core.connectors c on c.id = t.connector_id
    cross join lateral (select t.metadata #>> '{openaq_averaging,observed_interval}' as observed_interval) period
    where t.connector_id = $1 and c.connector_code = 'openaq'
    order by t.id`, [CONNECTOR_ID]);
  requireThat(rows.length > 0, "IngestDB returned no OpenAQ catalogue for connector 6.");
  const selected = [];
  let unreadable = 0;
  for (const row of rows) {
    requireThat(Number.isSafeInteger(Number(row.id)) && Number(row.id) > 0, "Invalid OpenAQ timeseries ID.");
    if (row.averaged) selected.push({ timeseries_id: Number(row.id), observed_interval: row.observed_interval });
    if (row.averaged === null && row.observed_interval !== null) unreadable++;
  }
  return { selected, unreadable };
}

function makeSnapshot(context, lock) {
  const pins = new Map();
  async function get(key, { optional = false } = {}) {
    lock.assertHeld();
    let object;
    try {
      object = await r2GetObject({ r2: context.r2, key, accept_encoding_identity: true });
    } catch (error) {
      if (error.status !== 404) {
        const detail = Number.isInteger(error.status) ? ` (HTTP ${error.status})` : "";
        throw new CleanupError(`R2 read failed${detail} for ${key}.`);
      }
      object = null;
    }
    lock.assertHeld();
    const pin = object ? { sha256: sha256Hex(object.body), bytes: object.body.length, etag: object.etag } : null;
    if (pins.has(key)) requireThat(isDeepStrictEqual(pin, pins.get(key)), `R2 object changed during inspection: ${key}`);
    pins.set(key, pin);
    if (!object && !optional) throw new CleanupError(`Required R2 object is missing: ${key}`);
    return object;
  }
  const r2 = {
    ...context.r2,
    adapter: {
      getObject: ({ key }) => get(key),
      headObject: async ({ key }) => {
        // The reused reconciler reader probes for existence before its GET.
        const head = await r2HeadObject({ r2: context.r2, key, accept_encoding_identity: true });
        lock.assertHeld();
        return head;
      },
    },
  };
  const caches = { dayCache: new Map(), connectorCache: new Map() };
  return { r2, get, pins, ...caches };
}

function canonicalDay(snapshot, generation, day) {
  const key = buildHistoryV2DayManifestKey(generation.observations_prefix, day);
  return { key, manifest: snapshot.dayCache.get(day) };
}

function scopePrefix(root, scope) {
  return `${root}/day_utc=${scope.day_utc}/connector_id=${CONNECTOR_ID}/pollutant_code=${scope.pollutant_code}/`;
}

function scopeIdentity(scope) {
  return `${scope.day_utc}/${scope.pollutant_code}`;
}

function readSelector(object, descriptor, rowCount) {
  const selector = JSON.parse(object.body);
  requireThat(sha256Hex(object.body) === descriptor.sha256 && object.body.length === descriptor.byte_size &&
    selector.day_utc === descriptor.day_utc && selector.connector_id === CONNECTOR_ID &&
    selector.pollutant_code === descriptor.pollutant_code &&
    selector.coverage?.row_count === rowCount && selector.leaves_by_timeseries_id,
  `Exact selector disagrees with canonical R2 history: ${descriptor.key}`);
  const ids = Object.keys(selector.leaves_by_timeseries_id).map(Number).sort((a, b) => a - b);
  requireThat(ids.every(id => Number.isSafeInteger(id) && id > 0) && (ids.length > 0 || rowCount === 0),
    `Exact selector series are invalid: ${descriptor.key}`);
  return { selector, ids };
}

function checkExactSelector(object, descriptor, rows) {
  const { selector, ids } = readSelector(object, descriptor, rows.length);
  const rowIds = [...new Set(rows.map(row => row.timeseries_id))].sort((a, b) => a - b);
  requireThat(isDeepStrictEqual(ids, rowIds),
    `Exact selector series disagree with canonical Parquet: ${descriptor.key}`);
  return selector;
}

// Results keep input order. The first failure stops new items starting, and
// nothing is still running when it is thrown, so no read outlives the lock.
export async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failure && next < items.length) {
      const index = next++;
      try {
        results[index] = await work(items[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  }));
  if (failure) throw failure.error;
  return results;
}

async function scan(context, snapshot, catalogue, latest, range) {
  const { generation } = context;
  const selected = new Set(catalogue.selected.map(row => row.timeseries_id));
  const rootsByDay = new Map();
  for (const root of latest.roots) {
    if (root.connector_id !== CONNECTOR_ID || root.day_utc < range.from_day || root.day_utc > range.to_day) continue;
    if (!rootsByDay.has(root.day_utc)) rootsByDay.set(root.day_utc, new Map());
    rootsByDay.get(root.day_utc).set(root.pollutant_code, root);
  }
  const progress = { days: 0, scopesRead: 0, scopesSkipped: 0 };
  const perDay = await mapLimit([...rootsByDay], READ_CONCURRENCY, async ([day, roots]) => {
    const connector = await currentConnectorManifest({
      r2: snapshot.r2, generation, scope: { day_utc: day, connector_id: CONNECTOR_ID },
      cache: snapshot.connectorCache, dayCache: snapshot.dayCache,
    });
    requireThat(connector?.pollutant_manifests.length === roots.size &&
      connector.pollutant_manifests.every(child => roots.has(child.pollutant_code)),
    `Canonical connector and exact latest list different OpenAQ scopes on ${day}.`);
    const changes = [];
    for (const [pollutant, descriptor] of roots) {
      const scope = { day_utc: day, connector_id: CONNECTOR_ID, pollutant_code: pollutant };
      // The exact index lists the series in a scope and is what the history API
      // reads, so a scope listing no selected series needs no Parquet read.
      const { ids } = readSelector(await snapshot.get(descriptor.key), descriptor, descriptor.row_count);
      if (!ids.some(id => selected.has(id))) {
        progress.scopesSkipped++;
        continue;
      }
      const current = await readCurrentPollutantState({
        r2: snapshot.r2, generation, scope, dayCache: snapshot.dayCache, connectorCache: snapshot.connectorCache,
      });
      requireThat(current.manifest && current.rows.length === descriptor.row_count,
        `Exact latest row count differs from canonical Parquet for ${scopeIdentity(scope)}.`);
      progress.scopesRead++;
      const removed = current.rows.filter(row => selected.has(row.timeseries_id));
      if (!removed.length) continue;
      const kept = current.rows.filter(row => !selected.has(row.timeseries_id));
      changes.push({ scope, kept, descriptor, removed,
        removedIds: [...new Set(removed.map(row => row.timeseries_id))].sort((a, b) => a - b) });
    }
    progress.days++;
    process.stderr.write(`Scanned ${progress.days}/${rootsByDay.size} days (${day}); ` +
      `scopes read ${progress.scopesRead}, skipped by index ${progress.scopesSkipped}.\n`);
    return changes;
  });
  return { changes: perDay.flat(), daysScanned: rootsByDay.size };
}

async function assertCanonicalParents(context, snapshot, day) {
  const { generation } = context;
  const prefix = generation.observations_prefix;
  const { key: dayKey, manifest } = canonicalDay(snapshot, generation, day);
  const [year, month] = day.split("-");
  const monthKey = buildR2HistoryV2ObservationsMonthManifestKey(prefix, year, month);
  const yearKey = buildR2HistoryV2ObservationsYearManifestKey(prefix, year);
  const rootKey = generation.observations_root_key;
  const cache = snapshot.aggregateCache ??= new Map();
  async function aggregate(key) {
    if (!cache.has(key)) {
      const object = await snapshot.get(key);
      cache.set(key, validateR2HistoryV2ObservationsAggregateManifest(JSON.parse(object.body), { basePrefix: prefix }));
    }
    return cache.get(key);
  }
  const monthManifest = await aggregate(monthKey);
  const yearManifest = await aggregate(yearKey);
  const root = await aggregate(rootKey);
  requireThat(manifest && monthManifest.children.some(entry => entry.manifest_key === dayKey &&
    entry.manifest_hash === manifest.manifest_hash) &&
    yearManifest.children.some(entry => entry.manifest_key === monthKey && entry.content_hash === monthManifest.content_hash) &&
    root.children.some(entry => entry.manifest_key === yearKey && entry.content_hash === yearManifest.content_hash),
  `Canonical aggregate authority disagrees with day ${day}.`);
  return [dayKey, monthKey, yearKey, rootKey];
}

async function listScopeIndexKeys(context, scope) {
  const prefix = scopePrefix(context.generation.observations_timeseries_index_prefix, scope);
  const entries = await r2ListAllObjects({ r2: context.r2, prefix });
  return [...new Set(entries.map(entry => entry.key))].sort();
}

function exactKeyInScope(key, scope) {
  const entry = classifyV3PublicationKey(key);
  return entry?.kind === "scope" && entry.layout === "exact" && entry.prefix === false &&
    entry.scope.connector_id === CONNECTOR_ID && scope.connector_id === CONNECTOR_ID &&
    entry.scope.day_utc === scope.day_utc && entry.scope.pollutant_code === scope.pollutant_code;
}

async function staleKeys(context, scope, descriptor, selector) {
  const keys = await listScopeIndexKeys(context, scope);
  for (const key of keys) {
    requireThat(exactKeyInScope(key, scope), `Unrecognised stale exact index key in ${scopeIdentity(scope)}: ${key}`);
  }
  const listed = new Set(keys);
  requireThat(listed.has(descriptor.key) &&
    Object.values(selector.leaves_by_timeseries_id).every(tuple => Array.isArray(tuple) && listed.has(tuple[0])),
  `R2 listing omitted a referenced exact key for ${scopeIdentity(scope)}.`);
  return keys;
}

function totals(scopes) {
  const timeseriesRemoved = new Set(scopes.flatMap(scope => scope.removed_timeseries_ids));
  return scopes.reduce((total, scope) => {
    total.series_days_removed += scope.series_removed;
    total.readings_removed += scope.readings_removed;
    total.readings_kept += scope.readings_kept;
    total[scope.action]++;
    total.stale_index_keys += scope.stale_index_keys.length;
    return total;
  }, { distinct_series_removed: timeseriesRemoved.size, series_days_removed: 0, readings_removed: 0,
    readings_kept: 0, replace: 0, remove_scope: 0, stale_index_keys: 0 });
}

async function inspect(context, snapshot, client, range) {
  const { generation } = context;
  const latest = parseV3Latest(await snapshot.get(generation.observations_timeseries_latest_key));
  await snapshot.get(generation.observations_root_key);
  const control = await snapshot.get(generation.observations_publication_state_key, { optional: true });
  const catalogue = await averagedSeries(client);
  return { latest, control, catalogue, ...await scan(context, snapshot, catalogue, latest, range) };
}

function publicationBlocker(tracking, control, hasChanges) {
  if (control && !tracking) return "The R2 publication control exists while publication tracking is disabled in this shell.";
  if (control && JSON.parse(control.body).state !== "clean") {
    return "R2 publication state is not clean. Use the existing publication recovery procedures.";
  }
  if (tracking && hasChanges && !control) return "Tracked publication requires an accepted R2 publication control record.";
  return "";
}

async function buildPlan(context, snapshot, client, writerSha, range, backup) {
  const { environment, generation, tracking, target } = context;
  const { latest, control, catalogue, changes, daysScanned } = await inspect(context, snapshot, client, range);
  const partitions = [];
  const removedScopes = [];
  const reports = [];
  const writerKeys = new Set();
  const deleteKeys = new Set();
  const blockers = new Set();
  const affectedDays = new Set();
  for (const { scope, kept, descriptor, removed, removedIds } of changes) {
    const current = await snapshot.get(descriptor.key);
    const selector = checkExactSelector(current, descriptor, [...kept, ...removed]);
    const remove = kept.length === 0;
    const stale = remove ? await staleKeys(context, scope, descriptor, selector) : [];
    for (const key of stale) deleteKeys.add(key);
    reports.push({
      ...scope, action: remove ? "remove_scope" : "replace", series_removed: removedIds.length,
      removed_timeseries_ids: removedIds, readings_before: kept.length + removed.length,
      readings_removed: removed.length, readings_kept: kept.length, stale_index_keys: stale,
    });
    affectedDays.add(scope.day_utc);
    if (remove) {
      removedScopes.push(scope);
      continue;
    }
    partitions.push({ scope, rows: kept });
    if (selector.schema_version !== 1) {
      blockers.add("The selected-scope writer cannot replace an exact-only schema-2 scope.");
      continue;
    }
    const prepared = buildObservationHistoryV3SteadyStatePartition({
      source: OBSERVATION_HISTORY_V3_STEADY_STATE_SOURCES.selectedScopeReconciliation,
      scope, rows: kept, targetWriterGitSha: writerSha,
    });
    for (const artifact of [
      ...prepared.file_intents, prepared.canonical_pollutant_manifest, ...prepared.v3_hierarchy.publication_objects,
    ]) writerKeys.add(artifact.key);
  }

  const preservation = [];
  for (const day of affectedDays) {
    for (const key of await assertCanonicalParents(context, snapshot, day)) writerKeys.add(key);
    const changed = new Set(reports.filter(report => report.day_utc === day).map(report => report.pollutant_code));
    const remaining = latest.roots.filter(root => root.day_utc === day &&
      (root.connector_id !== CONNECTOR_ID || !changed.has(root.pollutant_code)));
    const dayManifest = canonicalDay(snapshot, generation, day).manifest;
    const unrelatedConnectors = dayManifest.connector_manifests.filter(entry => entry.connector_id !== CONNECTOR_ID);
    const connector = snapshot.connectorCache.get(`${day}\u0000${CONNECTOR_ID}`);
    const keptPollutants = connector.pollutant_manifests.filter(entry => !changed.has(entry.pollutant_code));
    const connectorSurvives = keptPollutants.length > 0 || partitions.some(entry => entry.scope.day_utc === day);
    if (connectorSurvives) {
      writerKeys.add(buildHistoryV2ConnectorManifestKey(generation.observations_prefix, day, CONNECTOR_ID));
    }
    preservation.push({ day, roots: remaining, connectors: unrelatedConnectors, pollutants: keptPollutants, connectorSurvives });
  }
  if (changes.length) writerKeys.add(generation.observations_timeseries_latest_key);
  if (tracking && changes.length) writerKeys.add(generation.observations_publication_state_key);
  const publicationError = publicationBlocker(tracking, control, changes.length > 0);
  if (publicationError) blockers.add(publicationError);

  // Every destination the writer may replace: thousands of small index objects
  // in a month, so they are read several at a time.
  const keys = [...new Set([...writerKeys, ...deleteKeys])].sort();
  let keysRead = 0;
  const objects = await mapLimit(keys, READ_CONCURRENCY, async key => {
    const object = await snapshot.get(key, { optional: !deleteKeys.has(key) });
    if (object && backup) await backup(key, object.body);
    if (object && writerKeys.has(key) && !isStrongR2Etag(object.etag)) {
      blockers.add("One or more existing writer destinations lack a strong R2 ETag.");
    }
    if (++keysRead % 500 === 0 || keysRead === keys.length) {
      process.stderr.write(`Read ${keysRead}/${keys.length} objects the plan may change.\n`);
    }
    return { key, ...snapshot.pins.get(key), present: object !== null };
  });
  const readSet = [...snapshot.pins].sort(([left], [right]) => left.localeCompare(right));
  return {
    kind: KIND, schema_version: PLAN_SCHEMA_VERSION, environment, generation: generation.version, target,
    day_range: range, days_scanned: daysScanned,
    writer_git_sha: writerSha, publication_tracking: tracking, catalogue,
    authority_sha256: sha256Hex(JSON.stringify(readSet)), scopes: reports, totals: totals(reports),
    partitions, removed_scopes: removedScopes, stale_index_keys: [...deleteKeys].sort(),
    writer_keys: [...writerKeys].sort(), objects, preservation, apply_blockers: [...blockers],
  };
}

function backupPath(directory, key) {
  const parts = key.split("/");
  requireThat(parts.every(part => /^[a-zA-Z0-9_=.-]+$/.test(part) && part !== "." && part !== ".."),
    "An R2 key cannot be represented safely in the backup directory.");
  return path.join(directory, "objects", ...parts);
}

async function saveBackup(directory, key, body) {
  const filename = backupPath(directory, key);
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  await fs.writeFile(filename, body, { flag: "wx", mode: 0o600 });
}

async function assertBackups(directory, plan) {
  for (const object of plan.objects) {
    if (!object.present) continue;
    const body = await fs.readFile(backupPath(directory, object.key)).catch(() => null);
    requireThat(body && body.length === object.bytes && sha256Hex(body) === object.sha256,
      `Local backup is missing or changed: ${object.key}`);
  }
}

async function loadApprovedPlan(args, context) {
  const body = await fs.readFile(args.planPath).catch(() => null);
  requireThat(body && sha256Hex(body) === args.expectedSha256, "The plan file is missing or its SHA-256 differs.");
  const plan = JSON.parse(body);
  requireThat(plan?.kind === KIND && plan.schema_version === PLAN_SCHEMA_VERSION &&
    plan.environment === context.environment && plan.generation === context.generation.version &&
    isDeepStrictEqual(plan.target, context.target) &&
    ["objects", "scopes", "partitions", "removed_scopes", "stale_index_keys", "preservation", "apply_blockers"]
      .every(field => Array.isArray(plan[field])),
  "The plan is not for this environment, IngestDB and v3 R2 target.");
  dayRange(plan.day_range?.from_day, plan.day_range?.to_day);
  return plan;
}

async function assertCurrentAuthority(context, snapshot, client, inspectedCatalogue) {
  const { generation } = context;
  await snapshot.get(generation.observations_timeseries_latest_key);
  await snapshot.get(generation.observations_root_key);
  await snapshot.get(generation.observations_publication_state_key, { optional: true });
  requireThat(isDeepStrictEqual(await averagedSeries(client), inspectedCatalogue),
    "OpenAQ averaging eligibility changed during inspection. Create a fresh PLAN.");
}

function writerRevision() {
  const cwd = new URL("../../", import.meta.url);
  const sha = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  requireThat(/^[a-f0-9]{40}$/.test(sha), "Cannot identify the local Ops writer revision.");
  return sha;
}

async function writeApprovedChanges(context, plan, lock, identity, { runId, nonce }) {
  const { generation, r2 } = context;
  const writerEnv = {
    ...context.env,
    [LOCK.held]: "true",
    [LOCK.acquired]: "true",
    [LOCK.owner]: OWNER,
    [LOCK.runId]: runId,
    [LOCK.logicalIdentity]: identity.logical_identity,
    [LOCK.classId]: String(identity.class_id),
    [LOCK.objectId]: String(identity.object_id),
    [LOCK.nonce]: nonce,
    [LOCK.waitMs]: "0",
    [LOCK.outcome]: "held",
  };
  const writerKeys = new Set(plan.writer_keys);
  const predecessors = new Map(plan.objects.map(object => [object.key, object.present ? object.etag : null]));
  async function putObject({ key, body, content_type, sha256 }) {
    requireThat(writerKeys.has(key), `Writer attempted a destination outside the backed-up plan: ${key}`);
    const etag = predecessors.get(key);
    await lock.assertOwned();
    let result;
    try {
      result = await r2PutObjectConditional({
        r2, key, body, content_type, sha256,
        ...(etag ? { if_match: etag } : { if_none_match: "*" }),
      });
    } catch {
      throw new CleanupError(`Conditional writer PUT failed for ${key}. Check its current state before retrying.`);
    }
    lock.assertHeld();
    predecessors.set(key, result.etag);
    return result;
  }

  const writerR2 = { ...r2, adapter: { putObject } };
  await withHistoryWriterClient(context.databaseUrl, async client => {
    await lock.assertOwned();
    const result = await runDisconnectedSelectedScopeReconciliationObservationHistoryV3Writer({
      env: writerEnv, client, r2,
      partitions: plan.partitions, removedScopes: plan.removed_scopes,
      targetWriterGitSha: plan.writer_git_sha,
      observationsPrefix: generation.observations_prefix,
      indexRoot: generation.observations_timeseries_index_prefix,
      latestKey: generation.observations_timeseries_latest_key,
      diagnosticEnvironment: context.environment,
      expectedObservationsGlobalOperationLockOwner: OWNER,
      expectedObservationsGlobalOperationLockRunId: runId,
      putObject,
      putIfChanged: request => r2PutObjectIfChanged({ ...request, r2: writerR2 }),
      deleteObjects: () => { throw new CleanupError("The shared writer attempted an unplanned deletion."); },
      ...(context.tracking ? { publicationOperation: {
        assertOwned: () => lock.assertOwned(),
        identity: v3PublicationOperation({ owner: OWNER, runId, nonce, writerGitSha: plan.writer_git_sha }),
      } } : {}),
    });
    requireThat(result.ok === true, "The selected-scope writer did not confirm success.");
  }, { applicationName: OWNER });
}

async function finishDeletions(context, plan, lock, { runId, nonce, planSha }) {
  const { generation, tracking } = context;
  const keys = plan.stale_index_keys;
  requireThat(keys.length > 0, "The reviewed plan has no stale index keys to delete.");
  await lock.assertOwned();
  const snapshot = makeSnapshot(context, lock);
  const control = await snapshot.get(generation.observations_publication_state_key, { optional: true });
  const publicationError = publicationBlocker(tracking, control, true);
  requireThat(!publicationError, publicationError);

  const latest = parseV3Latest(await snapshot.get(generation.observations_timeseries_latest_key));
  const latestScopes = new Set(latest.roots.filter(root => root.connector_id === CONNECTOR_ID).map(scopeIdentity));
  const confirmedKeys = [];
  for (const scope of plan.removed_scopes) {
    requireThat(scope.connector_id === CONNECTOR_ID, "The reviewed plan contains a non-OpenAQ removal scope.");
    const id = scopeIdentity(scope);
    const connector = await currentConnectorManifest({
      r2: snapshot.r2, generation, scope, cache: snapshot.connectorCache, dayCache: snapshot.dayCache,
    });
    await assertCanonicalParents(context, snapshot, scope.day_utc);
    requireThat(!latestScopes.has(id) &&
      !connector?.pollutant_manifests.some(child => child.pollutant_code === scope.pollutant_code),
    `Removed scope still has canonical or latest authority: ${id}`);
    const planned = keys.filter(key => exactKeyInScope(key, scope));
    const scopedKey = `${scopePrefix(generation.observations_timeseries_index_prefix, scope)}manifest.json`;
    requireThat(planned.includes(scopedKey) && isDeepStrictEqual(await listScopeIndexKeys(context, scope), planned),
      `The stale index inventory no longer matches the reviewed plan for ${id}.`);
    confirmedKeys.push(...planned);
  }
  requireThat(isDeepStrictEqual(confirmedKeys.sort(), keys),
    "The reviewed deletion keys do not match the confirmed removed scopes.");

  const plannedObjects = new Map(plan.objects.map(object => [object.key, object]));
  for (const key of keys) {
    const predecessor = plannedObjects.get(key);
    requireThat(predecessor?.present, `No approved pre-deletion identity for ${key}.`);
    const { sha256, bytes, etag } = predecessor;
    await snapshot.get(key);
    requireThat(isDeepStrictEqual(snapshot.pins.get(key), { sha256, bytes, etag }),
      `Stale index changed after publication: ${key}. Review before deleting any stale keys.`);
  }
  await publishStaleIndexDeletions({
    context, keys, lock, planSha,
    operationIdentity: v3PublicationOperation({
      owner: `${OWNER}_stale_index_deletion`, runId, nonce, writerGitSha: plan.writer_git_sha,
    }),
  });
}

export async function publishStaleIndexDeletions({
  context, keys, lock, planSha, operationIdentity, deleteObjects = r2DeleteObjects,
}) {
  const { r2, tracking } = context;
  let publication;
  if (tracking) {
    try {
      publication = await beginFrozenV3Publication({
        r2, proposal: { objects: keys.map(key => ({ key })), prefixes: [] },
        operationIdentity, assertOwned: () => lock.assertOwned(), planSha,
      });
    } catch {
      throw new CleanupError("The tracked deletion operation could not start. Check publication state before retrying.");
    }
  }
  const adapters = { deleteObjects };
  const remove = (publication?.adapters(adapters) ?? adapters).deleteObjects;
  for (let offset = 0; offset < keys.length; offset += 1000) {
    const batch = keys.slice(offset, offset + 1000);
    await lock.assertOwned();
    const result = await remove({ r2, keys: batch, max_attempts: 1, assertHeld: lock.assertHeld });
    requireThat(result.errors.length === 0 && isDeepStrictEqual([...result.deleted_keys].sort(), batch),
      "R2 did not acknowledge every requested stale index deletion. Inspect with VERIFY before retrying.");
  }
  const afterDeletion = makeSnapshot(context, lock);
  for (const key of keys) {
    requireThat(!await afterDeletion.get(key, { optional: true }), `Stale index key still exists: ${key}`);
  }
  await lock.assertOwned();
  if (publication) {
    try {
      await publication.finish();
    } catch {
      throw new CleanupError("Tracked deletions could not close cleanly. Check publication state and use the existing recovery procedures if dirty.");
    }
  }
}

async function verifyPlan(context, snapshot, client, plan) {
  const { generation } = context;
  const { latest, catalogue, changes } = await inspect(context, snapshot, client, plan.day_range);
  requireThat(changes.length === 0,
    "A fresh scan of the plan's days still finds averaged OpenAQ readings in exact latest.");
  const latestByScope = new Map(latest.roots.filter(root => root.connector_id === CONNECTOR_ID)
    .map(root => [scopeIdentity(root), root]));
  const partitions = new Map(plan.partitions.map(entry => [scopeIdentity(entry.scope), entry.rows]));
  let checked = 0;
  const verified = await mapLimit(plan.scopes, READ_CONCURRENCY, async report => {
    const id = scopeIdentity(report);
    const current = await readCurrentPollutantState({
      r2: snapshot.r2, generation, scope: report, dayCache: snapshot.dayCache, connectorCache: snapshot.connectorCache,
    });
    const plannedRows = partitions.get(id);
    const descriptor = latestByScope.get(id);
    if (report.action === "remove_scope") {
      requireThat(!current.child && !descriptor && !plannedRows, `Removed scope still has authority: ${id}`);
      const scopedKey = `${scopePrefix(generation.observations_timeseries_index_prefix, report)}manifest.json`;
      requireThat(!await snapshot.get(scopedKey, { optional: true }), `Direct-read scoped manifest still exists: ${id}`);
      requireThat((await listScopeIndexKeys(context, report)).length === 0,
        `Removed scope still contains exact index objects: ${id}`);
    } else {
      requireThat(descriptor && current.manifest && plannedRows && current.rows.length === report.readings_kept &&
        plannedRows.length === report.readings_kept &&
        computeObservationContentHash(current.rows).observation_content_hash ===
          computeObservationContentHash(plannedRows).observation_content_hash,
      `Retained canonical rows differ from the reviewed plan: ${id}`);
      const selectorObject = await snapshot.get(descriptor.key);
      checkExactSelector(selectorObject, descriptor, current.rows);
      const startUtc = `${report.day_utc}T00:00:00.000Z`;
      const endUtc = new Date(Date.parse(startUtc) + 86_400_000).toISOString();
      const sampleId = plannedRows[0].timeseries_id;
      const metadata = await readObservationHistoryExactLeafDailyMetadataV3({
        source: { async getIndexObject({ key, maxBytes }) {
          const object = key === descriptor.key ? selectorObject : await snapshot.get(key);
          requireThat(object.body.length <= maxBytes, `Exact reader index budget exceeded: ${key}`);
          return { body: object.body, byte_size: object.body.length };
        } },
        timeseriesId: sampleId, connectorId: CONNECTOR_ID, pollutantCode: report.pollutant_code,
        startUtc, endUtc, index: observationHistoryV3ReaderIndex(generation.observations_timeseries_index_prefix),
      });
      requireThat(metadata.response_complete && metadata.rows[0]?.row_count ===
        plannedRows.filter(row => row.timeseries_id === sampleId).length,
      `The exact reader leaf for a kept series differs from canonical Parquet: ${id}`);
    }
    process.stderr.write(`Checked ${++checked}/${plan.scopes.length} changed scopes (${id}).\n`);
    return { day_utc: report.day_utc, pollutant_code: report.pollutant_code, readings_kept: report.readings_kept };
  });
  for (const key of plan.stale_index_keys) {
    requireThat(!await snapshot.get(key, { optional: true }), `Planned stale index key still exists: ${key}`);
  }
  for (const item of plan.preservation) {
    await assertCanonicalParents(context, snapshot, item.day);
    const { manifest } = canonicalDay(snapshot, generation, item.day);
    const connector = snapshot.connectorCache.get(`${item.day}\u0000${CONNECTOR_ID}`);
    const check = (expected, actual) => expected.every(entry =>
      actual.some(current => isDeepStrictEqual(current, entry)));
    requireThat(Boolean(connector) === item.connectorSurvives &&
      check(item.connectors, manifest.connector_manifests) &&
      check(item.pollutants, connector?.pollutant_manifests ?? []) &&
      check(item.roots, latest.roots),
    `Unselected scope or parent authority differs from the reviewed plan on ${item.day}.`);
  }
  await assertCurrentAuthority(context, snapshot, client, catalogue);
  return { mode: "VERIFY", ok: true, day_range: plan.day_range, remaining_readings_to_remove: 0,
    verified_scopes: verified,
    stale_index_keys_absent: plan.stale_index_keys.length };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--help") {
    console.log(HELP);
    return;
  }
  const args = argumentsFor(argv);
  const context = configuration(process.env);
  const approved = args.mode === "PLAN" ? null : await loadApprovedPlan(args, context);
  if (args.mode === "APPLY" || args.mode === "FINISH-DELETIONS") {
    requireThat(approved.apply_blockers.length === 0, approved.apply_blockers.join(" "));
    requireThat(context.tracking === approved.publication_tracking,
      "Publication tracking differs from the reviewed plan. Create a fresh PLAN.");
    await assertBackups(path.dirname(args.planPath), approved);
  }

  const operation = { runId: randomUUID(), nonce: randomUUID(), planSha: args.expectedSha256 };
  const result = await withHistoryWriterClient(context.databaseUrl, client =>
    withObservationsGlobalOperationLock({
      client, owner: OWNER, runId: operation.runId, diagnosticEnvironment: context.environment,
    },
      async (identity, lock) => {
        await lock.assertOwned();
        const snapshot = makeSnapshot(context, lock);
        if (args.mode === "VERIFY") return verifyPlan(context, snapshot, client, approved);
        if (args.mode === "FINISH-DELETIONS") {
          await finishDeletions(context, approved, lock, operation);
          return { mode: args.mode, ok: true, plan_sha256: args.expectedSha256,
            stale_index_keys_deleted: approved.stale_index_keys.length };
        }

        const writerSha = writerRevision();
        if (args.mode === "PLAN") {
          await fs.mkdir(args.outputDir, { mode: 0o700 });
          const plan = await buildPlan(context, snapshot, client, writerSha, args.range,
            (key, body) => saveBackup(args.outputDir, key, body));
          await assertCurrentAuthority(context, snapshot, client, plan.catalogue);
          const bytes = Buffer.from(`${JSON.stringify(plan)}\n`);
          const planPath = path.join(args.outputDir, "plan.json");
          const temporary = path.join(args.outputDir, "plan.json.tmp");
          await fs.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
          await fs.rename(temporary, planPath);
          return { mode: "PLAN", plan: planPath, plan_sha256: sha256Hex(bytes),
            day_range: plan.day_range, days_scanned: plan.days_scanned,
            selected_series: plan.catalogue.selected.length, unreadable_intervals: plan.catalogue.unreadable,
            scopes: plan.scopes.map(scope => `${scopeIdentity(scope)} ${scope.action} ` +
              `removed=${scope.readings_removed} kept=${scope.readings_kept}`),
            totals: plan.totals, apply_blockers: plan.apply_blockers };
        }

        const current = await buildPlan(context, snapshot, client, writerSha, approved.day_range);
        requireThat(current.apply_blockers.length === 0, current.apply_blockers.join(" "));
        requireThat(isDeepStrictEqual(current, approved),
          "Current R2 authority, averaging eligibility or writer revision differs from the reviewed plan.");
        await assertCurrentAuthority(context, snapshot, client, current.catalogue);
        if (current.scopes.length) await writeApprovedChanges(context, current, lock, identity, operation);
        if (current.stale_index_keys.length) await finishDeletions(context, current, lock, operation);
        return { mode: "APPLY", ok: true, plan_sha256: args.expectedSha256, day_range: current.day_range,
          totals: current.totals };
      }), { applicationName: OWNER });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
  // Provider errors and nested causes can carry request details. Keep CLI output
  // confined to explicitly authored diagnostics and safe provider status codes.
  console.error(error instanceof CleanupError ? error.message :
    "Cleanup stopped during database, R2, canonical validation, or local file work. If a mutation had started, check publication state before retrying.");
  process.exitCode = 1;
});

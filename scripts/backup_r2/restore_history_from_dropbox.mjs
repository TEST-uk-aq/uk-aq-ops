#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  r2GetObjectBounded, r2HeadObject, r2PutObjectConditional, sha256Hex,
} from "../../workers/shared/r2_sigv4.mjs";
import { publicationTrackingEnabled } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import {
  assertObservationHistoryGenerationPrefixes, resolveObservationHistoryGeneration,
} from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import {
  buildR2HistoryV2ObservationsMonthManifestKey,
  buildR2HistoryV2ObservationsYearManifestKey,
  OBSERVATIONS_AGGREGATE_MANIFEST_KINDS,
  validateR2HistoryV2ObservationsAggregateManifest,
} from "../../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";
import {
  OBSERVATION_VERIFICATION_LATEST_KEY,
  OBSERVATION_VERIFICATION_ROOT,
  validateObservationVerificationConnectorManifest,
  validateObservationVerificationLatest,
} from "../../workers/shared/uk_aq_observation_verification_overlay.mjs";
import { configuredHistoryDropboxRoot, resolveHistoryBackupR2 } from "./lib/history_backup_targets.mjs";
import { normalizeDay, stableJson, validateHierarchicalStateRoot } from "./lib/hierarchical_backup_v2.mjs";
import { authenticateObservationDayParquetFiles } from "./lib/observation_parquet_reuse.mjs";
import { joinTargetPath, normalizePrefix } from "./lib/rclone.mjs";

const DOMAINS = ["observations", "core", "verification"];
const MAX_OBJECT_BYTES = 256 * 1024 * 1024;
const MAX_METADATA_BYTES = 32 * 1024 * 1024;
const DEFAULT_REPORT_OUT = String(process.env.UK_AQ_R2_HISTORY_BACKUP_REPORT_OUT || "").trim();
const SHA256 = /^[a-f0-9]{64}$/;

function usage() {
  console.log([
    "Usage: node scripts/backup_r2/restore_history_from_dropbox.mjs",
    "  --source-root <configured Dropbox backup root> --dest-root uk_aq_r2:<configured bucket>[/restore/<id>]",
    "  [--domain observations|core|verification] [--day-utc YYYY-MM-DD]",
    "  [--rclone-bin <path>] [--report-out <file>] [--dry-run | --apply]",
    "",
    "Dry-run is the default. Apply requires an isolated restore/<id> prefix",
    "and a completed, stable backup with no other writers to the restore prefix.",
    "Select the generation via UK_AQ_R2_HISTORY_VERSION.",
    "Repeat --domain to select multiple domains.",
  ].join("\n"));
}

function parseArgs(argv) {
  const args = {
    domains: [],
    rclone_bin: String(process.env.UK_AQ_R2_HISTORY_BACKUP_RCLONE_BIN || "").trim() || "rclone",
    report_out: DEFAULT_REPORT_OUT,
  };
  const valueOptions = new Map([
    ["--source-root", "source_root"], ["--dest-root", "dest_root"],
    ["--day-utc", "day_utc"], ["--rclone-bin", "rclone_bin"], ["--report-out", "report_out"],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--apply" || flag === "--dry-run") {
      if (args.mode && args.mode !== flag) throw new Error("Choose either --apply or --dry-run");
      args.mode = flag;
      continue;
    }
    if (flag !== "--domain" && !valueOptions.has(flag)) throw new Error("Unknown restore option");
    const value = argv[++i]?.trim();
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    if (flag === "--domain") {
      if (value === "aqilevels") throw new Error("Calculated AQI is excluded from Dropbox history restore");
      if (!DOMAINS.includes(value)) throw new Error("Unknown restore domain");
      args.domains.push(value);
    } else {
      args[valueOptions.get(flag)] = value;
    }
  }
  return args;
}

function configureArgs(args) {
  if (!args.source_root) throw new Error("--source-root is required");
  if (args.source_root !== configuredHistoryDropboxRoot()) {
    throw new Error("--source-root must match the configured Dropbox backup root");
  }
  const target = /^uk_aq_r2:([a-z0-9][a-z0-9-]{1,61}[a-z0-9])(?:\/(restore\/[a-z0-9][a-z0-9-]{0,62}))?$/
    .exec(args.dest_root);
  if (!target) throw new Error("--dest-root must be uk_aq_r2:<bucket>[/restore/<id>]");
  args.r2 = resolveHistoryBackupR2();
  if (target[1] !== args.r2.bucket) {
    throw new Error("--dest-root must use the configured R2 bucket");
  }
  args.dest_prefix = target[2];
  args.dry_run = args.mode !== "--apply";
  if (!args.dry_run && !args.dest_prefix) {
    throw new Error("Apply requires an isolated destination under restore/<id>");
  }

  const generation = resolveObservationHistoryGeneration(process.env);
  args.generation = generation;
  if (args.day_utc) args.day_utc = normalizeDay(args.day_utc);
  args.optional_verification = !args.domains.length && generation.version === "v3" && !args.day_utc;
  args.domains = args.domains.length ? [...new Set(args.domains)] : ["observations", "core"];
  if (args.optional_verification) args.domains.push("verification");
  if (args.domains.includes("verification") && (args.day_utc || generation.version !== "v3")) {
    throw new Error("Verification requires generation v3 and a whole-domain selection");
  }
  if (!args.dry_run && generation.version === "v3" && args.domains.includes("observations") &&
      publicationTrackingEnabled()) {
    throw new Error("Generic Dropbox restore cannot mutate tracked v3 observations; use isolated restore and locked baseline recovery");
  }
  args.prefixes = {
    observations: normalizePrefix(process.env.UK_AQ_R2_HISTORY_V2_OBSERVATIONS_PREFIX || generation.observations_prefix),
    core: normalizePrefix(process.env.UK_AQ_R2_HISTORY_V2_CORE_PREFIX || generation.core_prefix),
    verification: OBSERVATION_VERIFICATION_ROOT,
  };
  assertObservationHistoryGenerationPrefixes(generation, {
    observationsPrefix: args.prefixes.observations, corePrefix: args.prefixes.core,
  });
}

function writeReport(filename, report) {
  if (filename) {
    const output = path.resolve(filename);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  }
}

function safeKey(key) {
  if (typeof key !== "string" || !/^[A-Za-z0-9._=/-]+$/.test(key) ||
      key.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("Invalid restore object key");
  }
  return key;
}

function runRclone(args, command, key, { input, optional = false, maxBuffer = MAX_METADATA_BYTES } = {}) {
  const result = spawnSync(args.rclone_bin, command, {
    input, maxBuffer, timeout: 180_000,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
  });
  const operation = `rclone ${command[0]} for ${key}`;
  if (result.signal) throw new Error(`${operation} terminated by ${result.signal}`);
  if (result.error) throw new Error(`${operation} execution failed (${result.error.code || "unknown error"})`);
  if (!Number.isInteger(result.status)) throw new Error(`${operation} returned no exit status`);
  // rclone defines 3 and 4 as directory and file absence. Only an exact
  // optional stat may use those results to omit a source object.
  if (optional && (result.status === 3 || result.status === 4)) return null;
  if (result.status !== 0) {
    const reason = result.status === 3 || result.status === 4 ? "source missing" : "read failed";
    throw new Error(`${operation}: ${reason} (exit ${result.status})`);
  }
  return result.stdout;
}

function sourceFailure(key, message) {
  return Object.assign(new Error(`${message}: ${key}`), { sourceKey: key });
}

function json(buffer, key) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
  } catch {
    throw sourceFailure(key, "Invalid source JSON");
  }
}

function sourceStat(args, key) {
  const target = joinTargetPath(args.source_root, safeKey(key));
  const result = runRclone(args, ["lsjson", target, "--stat", "--no-modtime", "--no-mimetype"], key, { optional: true });
  if (result === null) return null;
  const stat = json(result, key);
  if (stat?.IsDir !== false || !Number.isSafeInteger(stat.Size) || stat.Size < 0) {
    throw new Error(`Source path is not a verifiable file: ${key}`);
  }
  return stat;
}

function readSource(args, key, maxBytes = MAX_OBJECT_BYTES) {
  safeKey(key);
  // A direct cat of a folder would concatenate its children. Read only the
  // exact key, relative to the source root, with no path-pattern expansion.
  const body = runRclone(args, [
    "cat", args.source_root, "--files-from-raw", "-", "--no-traverse",
  ], key, { input: `${key}\n`, maxBuffer: maxBytes });
  if (!body.length) {
    const stat = sourceStat(args, key);
    throw new Error(stat === null ? `Required source object missing: ${key}` : `Required source object empty or unreadable: ${key}`);
  }
  return body;
}

function assertIdentity(entry, actual, expected) {
  if ((expected.byte_size !== undefined && actual.byte_size !== expected.byte_size) ||
      (expected.sha256 !== undefined && actual.sha256 !== expected.sha256)) {
    throw new Error(`Source identity mismatch: ${entry.key}`);
  }
}

function identity(body) {
  return { byte_size: body.length, sha256: sha256Hex(body) };
}

function addSource(args, summary, key, { order = 0, expected = {}, maxBytes = MAX_OBJECT_BYTES } = {}) {
  safeKey(key);
  if (summary.objects.has(key)) throw new Error(`Duplicate restore object: ${key}`);
  const entry = {
    key,
    destination_key: args.dest_prefix ? `${args.dest_prefix}/${key}` : key,
    order,
    planned_action: null,
    outcome: "pending",
    verified: false,
  };
  summary.objects.set(key, entry);
  try {
    const body = readSource(args, key, maxBytes);
    const actual = identity(body);
    assertIdentity(entry, actual, expected);
    Object.assign(entry, actual);
    return body;
  } catch (error) {
    error.sourceKey = key;
    throw error;
  }
}

function validateManifest(key, validate) {
  try {
    return validate();
  } catch (error) {
    if (error.sourceKey) throw error;
    throw sourceFailure(key, "Source manifest validation failed");
  }
}

function planCoreDay(args, summary, day) {
  const prefix = `${summary.prefix}/day_utc=${day}`;
  const manifestKey = `${prefix}/manifest.json`;
  const manifest = json(addSource(args, summary, manifestKey, { order: 2, maxBytes: MAX_METADATA_BYTES }), manifestKey);
  const { manifest_hash: manifestHash, ...payload } = manifest ?? {};
  if (manifest?.schema_name !== "uk_aq_core_snapshot" || manifest.schema_version !== 1 ||
      manifest.day_utc !== day || manifest.prefix !== summary.prefix || manifest.file_format !== "ndjson.gz" ||
      !Array.isArray(manifest.tables) || !manifest.tables.length || manifest.tables.length !== manifest.totals?.table_count ||
      !SHA256.test(manifestHash) || sha256Hex(JSON.stringify(payload)) !== manifestHash) {
    throw sourceFailure(manifestKey, "Invalid core day manifest");
  }

  const checksumsKey = `${prefix}/checksums.sha256`;
  if (manifest.checksums?.key !== checksumsKey || manifest.checksums.algorithm !== "sha256" ||
      !SHA256.test(manifest.checksums.sha256)) {
    throw sourceFailure(manifestKey, "Invalid core checksums reference");
  }

  const checksumLines = [];
  for (const table of manifest.tables) {
    const relative = safeKey(table?.relative_path);
    if (!relative.endsWith(".ndjson.gz") || table.key !== `${prefix}/${relative}` ||
        !SHA256.test(table.sha256) || !Number.isSafeInteger(table.compressed_bytes) || table.compressed_bytes < 1) {
      throw sourceFailure(manifestKey, "Invalid core table reference");
    }
    addSource(args, summary, table.key, {
      expected: { byte_size: table.compressed_bytes, sha256: table.sha256 },
    });
    checksumLines.push(`${table.sha256}  ${relative}\n`);
  }

  const checksums = addSource(args, summary, checksumsKey, {
    order: 1, expected: { sha256: manifest.checksums.sha256 }, maxBytes: MAX_METADATA_BYTES,
  });
  if (!checksums.equals(Buffer.from(checksumLines.join("")))) {
    throw sourceFailure(checksumsKey, "Core checksums disagree with the day manifest");
  }
}

function discoverCoreDays(args, prefix) {
  const listing = json(runRclone(args, [
    "lsjson", joinTargetPath(args.source_root, prefix), "--dirs-only", "--max-depth", "1",
    "--no-modtime", "--no-mimetype",
  ], prefix), prefix);
  if (!Array.isArray(listing)) throw new Error(`Invalid source directory listing: ${prefix}`);
  const days = new Set();
  for (const entry of listing) {
    if (entry?.IsDir !== true || typeof entry.Path !== "string") {
      throw new Error(`Invalid source directory entry: ${prefix}`);
    }
    if (entry.Path.startsWith("day_utc=")) {
      const day = validateManifest(prefix, () => normalizeDay(entry.Path.slice("day_utc=".length)));
      if (days.has(day)) throw new Error(`Duplicate source day: ${prefix}/day_utc=${day}`);
      days.add(day);
    }
  }
  if (!days.size) throw new Error(`Required source domain has no day folders: ${prefix}`);
  return [...days].sort();
}

function assertObservationAliases(manifest, alias, key) {
  if (stableJson(manifest?.[alias] ?? null) !== stableJson(manifest?.child_manifests ?? null)) {
    throw sourceFailure(key, "Contradictory observation child references");
  }
}

function planObservationDay(args, summary, day, expectedManifestHash) {
  const key = `${summary.prefix}/day_utc=${day}/manifest.json`;
  const manifest = json(addSource(args, summary, key, { order: 3, maxBytes: MAX_METADATA_BYTES }), key);
  assertObservationAliases(manifest, "connector_manifests", key);
  const files = validateManifest(key, () => authenticateObservationDayParquetFiles({
    dayUtc: day,
    dayManifestKey: key,
    expectedDayManifestHash: expectedManifestHash ?? manifest?.manifest_hash,
    dayManifest: manifest,
    readManifest: (childKey) => {
      const child = json(addSource(args, summary, childKey, { maxBytes: MAX_METADATA_BYTES }), childKey);
      if (child?.manifest_kind === "connector") assertObservationAliases(child, "pollutant_manifests", childKey);
      summary.objects.get(childKey).order = child?.manifest_kind === "pollutant" ? 1 : 2;
      return child;
    },
  }));
  if (!files.length) throw sourceFailure(key, "Required observation day has no Parquet payload");
  for (const file of files) addSource(args, summary, file.key, { expected: file });
}

function planObservationAggregate(args, summary, key, level, expectedHash) {
  const order = { month: 4, year: 5, root: 6 }[level];
  const manifest = json(addSource(args, summary, key, { order, maxBytes: MAX_METADATA_BYTES }), key);
  const aggregate = validateManifest(key, () =>
    validateR2HistoryV2ObservationsAggregateManifest(manifest, { basePrefix: summary.prefix }));
  const canonicalKey = level === "root" ? args.generation.observations_root_key
    : level === "year" ? buildR2HistoryV2ObservationsYearManifestKey(summary.prefix, aggregate.year)
    : buildR2HistoryV2ObservationsMonthManifestKey(summary.prefix, aggregate.year, aggregate.month);
  if (aggregate.kind !== OBSERVATIONS_AGGREGATE_MANIFEST_KINDS[level] || key !== canonicalKey ||
      (expectedHash !== undefined && aggregate.content_hash !== expectedHash)) {
    throw sourceFailure(key, "Contradictory observation hierarchy reference");
  }
  const declaredKeys = new Set(manifest.children.map((child) => child?.manifest_key));
  if (aggregate.children.some((child) => !declaredKeys.has(child.manifest_key))) {
    throw sourceFailure(key, "Missing or invalid observation hierarchy child key");
  }
  for (const child of aggregate.children) {
    if (level === "month") planObservationDay(args, summary, child.day_utc, child.manifest_hash);
    else planObservationAggregate(args, summary, child.manifest_key, level === "root" ? "year" : "month", child.content_hash);
  }
  return aggregate.content_hash;
}

function planVerification(args, summary, observationRootHash) {
  const key = OBSERVATION_VERIFICATION_LATEST_KEY;
  if (args.optional_verification && sourceStat(args, key) === null) {
    const checkpointKey = `${args.generation.backup_state_prefix}/root.json`;
    const checkpoint = json(readSource(args, checkpointKey, MAX_METADATA_BYTES), checkpointKey);
    const state = validateManifest(checkpointKey, () => {
      if (!checkpoint) throw new Error("Missing checkpoint");
      return validateHierarchicalStateRoot(checkpoint, args.generation.backup_state_prefix, args.generation);
    });
    if (state.verification) throw sourceFailure(key, "Required verification selector is missing after activation");
    if (!observationRootHash || state.observations.processed_source_root_hash !== observationRootHash) {
      throw sourceFailure(checkpointKey, "Checkpoint does not establish verification coverage for the selected backup");
    }
    summary.skipped_reason = "Verification selector absent and matching validated backup checkpoint records no activation";
    return;
  }
  const latest = json(addSource(args, summary, key, { order: 1, maxBytes: MAX_METADATA_BYTES }), key);
  const validated = validateManifest(key, () => validateObservationVerificationLatest(latest));
  for (const connector of validated.connectors) {
    const manifest = json(addSource(args, summary, connector.key, {
      expected: connector, maxBytes: MAX_METADATA_BYTES,
    }), connector.key);
    const parsed = validateManifest(connector.key, () => validateObservationVerificationConnectorManifest(manifest));
    if (parsed.connector_id !== connector.connector_id) {
      throw sourceFailure(connector.key, "Verification connector identity mismatch");
    }
  }
}

async function destinationState(r2, entry) {
  const key = entry.destination_key;
  let head;
  try { head = await r2HeadObject({ r2, key, accept_encoding_identity: true }); }
  catch { throw new Error(`R2 destination stat failed: ${key}`); }
  if (!head.exists) return "missing";
  if (head.bytes !== null && head.bytes !== entry.byte_size) return "different";
  return await destinationMatches(r2, entry) ? "identical" : "different";
}

async function destinationMatches(r2, entry) {
  const key = entry.destination_key;
  let stored;
  try {
    stored = await r2GetObjectBounded({
      r2, key, max_bytes: entry.byte_size, accept_encoding_identity: true,
    });
  } catch {
    throw new Error(`R2 exact-byte readback failed: ${key}`);
  }
  return stored.bytes === entry.byte_size && sha256Hex(stored.body) === entry.sha256;
}

function conflict(entry, message) {
  entry.outcome = "conflicting";
  entry.failure = message;
}

async function restoreObject(args, entry) {
  const body = readSource(args, entry.key, entry.byte_size);
  assertIdentity(entry, identity(body), entry);
  const key = entry.destination_key;
  if (entry.planned_action === "create") {
    const content_type = key.endsWith(".json") ? "application/json"
      : key.endsWith(".ndjson.gz") ? "application/gzip"
      : key.endsWith(".sha256") ? "text/plain; charset=utf-8" : "application/octet-stream";
    try {
      await r2PutObjectConditional({ r2: args.r2, key, body, if_none_match: "*", content_type, sha256: entry.sha256 });
    } catch (error) {
      if (error.code === "R2_PRECONDITION_FAILED") {
        conflict(entry, `Destination object appeared after preflight: ${key}`);
        throw new Error(entry.failure);
      }
      throw new Error(`Conditional create failed or its outcome is uncertain: ${key}; inspect before retrying`);
    }
    entry.outcome = "copied";
  }
  // Dependencies are ordered before manifests. Verify each before allowing
  // publication of any later object that might reference it.
  if (!await destinationMatches(args.r2, entry)) throw new Error(`R2 destination changed: ${key}`);
  if (entry.planned_action === "reuse") entry.outcome = "reused";
}

async function main(args, report) {
  let observationRootHash;
  for (const domain of args.domains) {
    const summary = report.domains[domain];
    try {
      if (domain === "core") {
        const days = args.day_utc ? [args.day_utc] : discoverCoreDays(args, summary.prefix);
        for (const day of days) planCoreDay(args, summary, day);
      } else if (domain === "verification") {
        planVerification(args, summary, observationRootHash);
      } else if (args.day_utc) {
        planObservationDay(args, summary, args.day_utc);
      } else {
        observationRootHash = planObservationAggregate(args, summary, args.generation.observations_root_key, "root");
      }
      summary.source_validated = true;
    } catch (error) {
      const entry = summary.objects.get(error.sourceKey);
      if (entry) {
        entry.outcome = "failed";
        entry.failure = error.message;
      }
      summary.failure = error.message;
      throw error;
    }
  }

  const entries = Object.values(report.domains)
    .flatMap((summary) => [...summary.objects.values()])
    .sort((left, right) => left.order - right.order);
  if (!entries.length) throw new Error("No required payload was selected");
  for (const entry of entries) {
    try {
      const state = await destinationState(args.r2, entry);
      if (state === "different") conflict(entry, `Destination differs: ${entry.destination_key}`);
      else entry.planned_action = state === "missing" ? "create" : "reuse";
    } catch (error) {
      entry.failure = error.message;
      entry.outcome = "failed";
      throw error;
    }
  }

  if (entries.some((entry) => entry.outcome === "conflicting")) {
    throw new Error("Destination conflicts blocked the entire restore");
  }
  if (args.dry_run) return;

  for (const entry of entries) {
    try {
      await restoreObject(args, entry);
    } catch (error) {
      entry.failure = error.message;
      if (entry.outcome === "pending") entry.outcome = "failed";
      throw error;
    }
  }
  // A fresh pass covers the full selected payload after all writes, including
  // reused objects and every published manifest.
  for (const entry of entries) {
    try {
      if (!await destinationMatches(args.r2, entry)) {
        throw new Error(`Final payload verification mismatch: ${entry.destination_key}`);
      }
      entry.verified = true;
    } catch (error) {
      entry.failure = error.message;
      throw error;
    }
  }
  report.restore_complete = true;
}

function finishReport(report) {
  const objects = Object.values(report.domains).flatMap((summary) => [...summary.objects.values()]);
  report.totals = {
    planned_objects: objects.filter((entry) => entry.sha256).length,
    planned_creates: objects.filter((entry) => entry.planned_action === "create").length,
    planned_reuses: objects.filter((entry) => entry.planned_action === "reuse").length,
    copied_objects: objects.filter((entry) => entry.outcome === "copied").length,
    reused_objects: objects.filter((entry) => entry.outcome === "reused").length,
    skipped_domains: Object.values(report.domains).filter((summary) => summary.skipped_reason).length,
    skipped_objects: objects.filter((entry) => !report.dry_run && !report.ok && entry.outcome === "pending").length,
    conflicting_objects: objects.filter((entry) => entry.outcome === "conflicting").length,
    failed_objects: objects.filter((entry) => entry.failure && entry.outcome !== "conflicting").length,
    verified_objects: objects.filter((entry) => entry.verified).length,
  };
  for (const summary of Object.values(report.domains)) {
    summary.objects = [...summary.objects.values()].map(({ order: _order, ...entry }) => ({
      ...entry,
      outcome: !report.dry_run && !report.ok && entry.outcome === "pending" ? "skipped" : entry.outcome,
    }));
  }
  report.completed_at = new Date().toISOString();
}

if (["--help", "-h"].some((flag) => process.argv.includes(flag))) {
  usage();
} else {
  let args;
  const report = { ok: false, started_at: new Date().toISOString(), restore_complete: false, domains: {} };
  try {
    args = parseArgs(process.argv.slice(2));
    configureArgs(args);
    Object.assign(report, {
      source_root: args.source_root,
      dest_root: args.dest_root,
      generation: args.generation.version,
      dry_run: args.dry_run,
      day_utc: args.day_utc || null,
      domains: Object.fromEntries(args.domains.map((domain) => [domain, {
        prefix: args.prefixes[domain], source_validated: false, objects: new Map(),
      }])),
    });
    // Replace any prior run's report before entering the restore phases.
    try {
      writeReport(args.report_out, { ...report, completed_at: null });
    } catch {
      throw new Error("Could not initialize the local restore report");
    }
    await main(args, report);
    report.ok = true;
  } catch (error) {
    report.error = error.message;
    process.exitCode = 1;
  }
  finishReport(report);
  try {
    writeReport(args?.report_out || DEFAULT_REPORT_OUT, report);
  } catch {
    report.ok = false;
    report.restore_complete = false;
    report.error = "Could not write the local restore report";
    process.exitCode = 1;
  }
  // The artifact contains the complete key/identity ledger. Keep workflow
  // logs compact for a whole-domain plan.
  if (args?.report_out) {
    const { domains, ...summary } = report;
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
}

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { getObservationHistoryGeneration } from "../../../workers/shared/uk_aq_observation_history_generation.mjs";

export const inactive = getObservationHistoryGeneration("v2");
export const active = getObservationHistoryGeneration("v3");
export const packParent = inactive.timeseries_binding_pack_prefix;
export const stores = ["r2", "dropbox"];
export const shaPattern = /^[a-f0-9]{64}$/;
export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const hashBytes = value => createHash("sha256").update(value).digest("hex");
export function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function safeKey(key, marker = false) {
  if (typeof key !== "string" || !key.isWellFormed() || /[\\\x00-\x1f\x7f]/.test(key)) return false;
  const body = marker && key.endsWith("/") ? key.slice(0, -1) : key;
  return Buffer.byteLength(key) <= 4096 && body.split("/").every(part => part && part !== "." && part !== "..");
}

export function selectedScopes(selection) {
  return [
    { name: "history", base: "history/v2" },
    { name: "index", base: inactive.index_root_prefix },
    ...(selection.backup_state ? [{ name: "backup_state", base: inactive.backup_state_prefix }] : []),
    ...(selection.binding_packs ? [{ name: "binding_packs", base: packParent }] : []),
  ];
}

// Dropbox paths are case insensitive and use the provider's returned path_lower.
export function protectedPackPath(key) {
  const relative = key.toLowerCase().slice(packParent.length + 1);
  return key.toLowerCase().startsWith(packParent + "/") &&
    relative.split("/").some(part => part.startsWith("generation="));
}

const observationAggregate = /^observations\/_manifests\/(?:year=\d{4}\/(?:month=\d{2}\/)?)?manifest\.json$/;
const observationDay = /^observations\/day_utc=\d{4}-\d{2}-\d{2}\/(?:connector_id=\d+\/(?:pollutant_code=[a-z0-9_]+\/)?)?(?:manifest\.json|part-\d+\.parquet)$/;
const coreArtifact = /^core\/day_utc=\d{4}-\d{2}-\d{2}\/(?:manifest\.json|checksums\.sha256|table=[a-z0-9_]+\/rows\.ndjson\.gz)$/;
const runManifest = /^_ops\/observations\/runs\/run_id=[^/]+\/run_manifest\.json$/;
const bindingArtifact = /^timeseries_binding\/(?:timeseries_id=\d+\.json|_manifests\/(?:root|_refresh_state|range=\d+-\d+)\.json)$/;
const observationIndex = /^observations_timeseries\/(?:_aligned\/)?day_utc=\d{4}-\d{2}-\d{2}\/connector_id=\d+(?:\/pollutant_code=[a-z0-9_]+)?\/(?:manifest\.json|range=\d+-\d+\.json|timeseries_id=\d+\.json)$/;

export function classify(scope, key, store) {
  const bareMarker = (store === "r2" || store === "both") && key === scope.base;
  requireThat(safeKey(key, true) && (bareMarker || key.startsWith(scope.base + "/")), `Unsafe or out-of-scope object: ${key}`);
  if (scope.name === "binding_packs" && protectedPackPath(key)) return "protected";
  if (bareMarker || key.endsWith("/")) return "marker";
  const relative = key.slice(scope.base.length + 1);
  switch (scope.name) {
    case "history":
      if (observationAggregate.test(relative) || observationDay.test(relative)) return "observations";
      if (coreArtifact.test(relative)) return "core";
      if (runManifest.test(relative)) return "operation_evidence";
      break;
    case "index":
      if (bindingArtifact.test(relative)) return "binding_metadata";
      if (observationIndex.test(relative) || relative === "observations_timeseries_latest.json") return "derived_index";
      if (/^backup_inventory_v2(?:\.json|\/.*\.json)$/.test(relative)) return "backup_inventory";
      break;
    case "backup_state":
      if (/^(root\.json|(observations|observation_prune_audit|global|core|timeseries_binding|timeseries_binding_packs|verification)\/.+\.json)$/.test(relative)) return "backup_state";
      break;
    case "binding_packs":
      if (/^(root\.json|range=\d{6,}-\d{6,}\/[a-f0-9]{64}\.pack\.json)$/.test(relative)) return "legacy_pack";
      break;
  }
  return "unknown";
}

const bearing = ["v3_runtime_and_v2_routes_excluded", "v3_cutover_accepted", "complete_v3_dropbox_backup_verified",
  "v2_rollback_closed_and_loss_accepted", "in_flight_v2_settled_or_isolated", "other_maintenance_resolved"];
const dispositions = ["preserved", "disposal_authorised", "reconstructable", "obsolete"];
const derivable = ["derived_index", "legacy_pack", "marker"];
const classes = ["observations", "core", "operation_evidence", "binding_metadata", "backup_inventory",
  "derived_index", "backup_state", "legacy_pack", "marker", "unknown"];
const validText = value => typeof value === "string" && value.trim().length && value.length <= 1500;
const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value);

export async function fileHash(filename, maxBytes = Infinity) {
  const before = await lstat(filename);
  requireThat(before.isFile() && before.size <= maxBytes, `Expected a regular evidence file within its byte limit: ${filename}`);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(filename)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  const after = await lstat(filename);
  requireThat(bytes === before.size && ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every(key => after[key] === before[key]),
    `Evidence changed while reading: ${filename}`);
  return hash.digest("hex");
}

export async function readJson(filename, limit = 8 * 1024 * 1024) {
  const info = await lstat(filename);
  requireThat(info.isFile() && info.size <= limit, `Expected a bounded regular JSON file: ${filename}`);
  const body = await readFile(filename);
  requireThat(body.length === info.size, `JSON file changed while reading: ${filename}`);
  return JSON.parse(body.toString("utf8"));
}

export async function loadEvidence(filename, selection) {
  const evidence = await readJson(filename);
  const scopes = selectedScopes(selection);
  requireThat(evidence?.version === 1 && validText(evidence.operator) && Array.isArray(evidence.artifacts) &&
    Array.isArray(evidence.rules) && evidence.admission && evidence.artifacts.length <= 5000 && evidence.rules.length <= 5000,
  "Evidence requires version 1, operator identity, admission, artifacts and rules");
  const artifacts = new Map();
  for (const item of evidence.artifacts) {
    requireThat(validId(item.id) && !artifacts.has(item.id) && validText(item.reference) && shaPattern.test(item.sha256) &&
      typeof item.file === "string" && path.isAbsolute(item.file),
    "Each evidence artifact needs a unique id, reference, absolute file and SHA-256");
    artifacts.set(item.id, item);
  }
  const validateFinding = (finding, label) => requireThat(validText(finding?.reference) &&
    Array.isArray(finding.artifacts) && finding.artifacts.length > 0 && finding.artifacts.every(id => artifacts.has(id)),
  `Missing reviewed finding and supporting artifacts: ${label}`);
  for (const name of [...bearing, ...(selection.binding_packs ? ["legacy_packs_unreferenced_by_retained_authority"] : [])]) {
    validateFinding(evidence.admission[name], name);
  }
  const closure = evidence.admission.v2_rollback_closed_and_loss_accepted;
  requireThat(closure.closed === true && typeof closure.closed_at_utc === "string" &&
    /^\d{4}-\d{2}-\d{2}T.*Z$/.test(closure.closed_at_utc) && Number.isFinite(Date.parse(closure.closed_at_utc)) &&
    validText(closure.accepted_v3_identity) && validText(closure.first_v3_backup_identity),
  "Rollback closure requires its UTC timestamp, accepted v3 identity, and first v3 backup identity");
  const rules = new Map();
  const ids = new Set();
  for (const rule of evidence.rules) {
    const scope = scopes.find(scope => scope.name === rule.namespace);
    requireThat(scope && validId(rule.id) && !ids.has(rule.id) && classes.includes(rule.class) &&
      [...stores, "both"].includes(rule.store) && dispositions.includes(rule.disposition), "Invalid preservation rule");
    ids.add(rule.id);
    validateFinding(rule, rule.id);
    const exact = rule.key !== undefined;
    const key = exact ? rule.key : rule.prefix;
    requireThat(typeof key === "string" && (exact ? rule.prefix === undefined : key.endsWith("/")) &&
      classify(scope, key, rule.store) !== "protected" && (!exact || classify(scope, key, rule.store) === rule.class),
    `Invalid preservation boundary: ${rule.id}`);
    requireThat(!["marker", "unknown"].includes(rule.class) || (exact && validText(rule.ownership_reference)),
      `Unknown objects and prefix markers require exact keys and reviewed ownership: ${rule.id}`);
    requireThat(rule.disposition !== "disposal_authorised" || validText(rule.disposal_approval),
      `Unique-data disposal requires a separate approval: ${rule.id}`);
    requireThat(rule.disposition !== "reconstructable" || derivable.includes(rule.class),
      `Reconstructability cannot substitute for canonical or evidence coverage: ${rule.id}`);
    requireThat(rule.disposition !== "obsolete" || [...derivable, "backup_state", "backup_inventory"].includes(rule.class),
      `Obsolescence cannot substitute for canonical or evidence coverage: ${rule.id}`);
    requireThat(rule.disposition !== "preserved" || ["accepted_v3", "independent_archive"].includes(rule.retained_in),
      `Preservation requires verified retained v3 or independent archive authority: ${rule.id}`);
    const address = JSON.stringify([rule.namespace, rule.class, exact ? "key" : "prefix", key]);
    const options = rules.get(address) || [];
    requireThat(!options.some(other => other.store === rule.store || [rule.store, other.store].includes("both")),
      `Overlapping preservation rules at ${key}`);
    options.push(rule);
    rules.set(address, options);
  }

  const stamps = new Map();
  const stamp = async filename => {
    const info = await lstat(filename);
    return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs];
  };
  return {
    evidence,
    async verify() {
      for (const item of artifacts.values()) {
        const before = await stamp(item.file);
        requireThat(await realpath(item.file) === item.file &&
          await fileHash(item.file, 256 * 1024 * 1024) === item.sha256 && equal(await stamp(item.file), before),
        `Evidence file unavailable or changed: ${item.id}`);
        stamps.set(item.id, before);
      }
    },
    async assertUnchanged() {
      for (const item of artifacts.values()) {
        requireThat(equal(await stamp(item.file), stamps.get(item.id)), `Evidence changed under the lock: ${item.id}`);
      }
    },
    ruleFor(store, namespace, kind, key) {
      const byAddress = (type, value) => rules.get(JSON.stringify([namespace, kind, type, value]))
        ?.find(rule => rule.store === "both" || rule.store === store);
      // A reviewed exact decision can override a broader coverage finding.
      const exact = byAddress("key", key);
      if (exact) return exact;
      const parts = key.split("/");
      parts.pop();
      while (parts.length) {
        const match = byAddress("prefix", parts.join("/") + "/");
        if (match) return match;
        parts.pop();
      }
      return null;
    },
  };
}

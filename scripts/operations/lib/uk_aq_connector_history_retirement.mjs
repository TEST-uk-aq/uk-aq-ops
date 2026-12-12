import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, opendir, realpath, readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { sha256Hex } from "../../../workers/shared/r2_sigv4.mjs";
import { getObservationHistoryGeneration } from "../../../workers/shared/uk_aq_observation_history_generation.mjs";
import {
  buildHistoryV2ConnectorManifestKey, buildHistoryV2DayManifestKey, buildHistoryV2PollutantManifestKey,
  buildHistoryV2ConnectorManifest, buildHistoryV2DayManifest, validateCanonicalHistoryV2Manifest,
} from "../../../workers/shared/uk_aq_r2_history_canonical.mjs";
import {
  buildR2HistoryV2ObservationsMonthManifest, buildR2HistoryV2ObservationsYearManifest,
  buildR2HistoryV2ObservationsRootManifest, serializeR2HistoryV2ObservationsAggregateManifest,
  validateR2HistoryV2ObservationsAggregateManifest,
} from "../../../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";
import {
  encodeObservationHistoryIndexV3Json, updateObservationHistoryExactLeafIndexV3Latest,
} from "../../../workers/shared/uk_aq_observation_history_exact_leaf_index_v3.mjs";
import {
  assertScopedRootDescriptor, classifyV3PublicationKey, encodeV3PublicationState, parseV3Latest,
  publicationObjectIdentity,
} from "../../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import {
  crossCheckExactV3RegistryCatalogue, inspectExactV3PollutantManifestCatalogueEntry,
} from "../../backup_r2/uk_aq_plan_sos_light_v3_observation_metadata.mjs";

export const generation = getObservationHistoryGeneration("v3");
export const APPLY_AUTHORITY_BLOCK = "R2 APPLY requires approved operator-retirement and exact physical cleanup authority";
const canonicalRoot = generation.observations_prefix;
const indexRoot = generation.observations_timeseries_index_prefix;
const latestKey = generation.observations_timeseries_latest_key;
const rootKey = generation.observations_root_key;
const controlKey = generation.observations_publication_state_key;
const sha = /^[a-f0-9]{64}$/;
const pollutant = /^[a-z0-9_]+$/;
const scopePathPattern = /^day_utc=(\d{4}-\d{2}-\d{2})\/connector_id=(\d+)(?:\/pollutant_code=([^/]+))?\/(.+)$/;
const revisionPath = /^_exact_v2\/timeseries_id=(\d{9})\/revision=[a-f0-9]{64}\.json$/;
const compare = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));
const byKey = (left, right) => compare(left.key, right.key);
const scopeId = scope => `${scope.day_utc}\0${scope.connector_id}\0${scope.pollutant_code}`;
const scopePath = scope => `day_utc=${scope.day_utc}/connector_id=${scope.connector_id}/pollutant_code=${scope.pollutant_code}`;
const digest = value => sha256Hex(JSON.stringify(value));
const identity = object => publicationObjectIdentity(object, object.key, false);
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

function validDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value ?? "") && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

export function normalizeSelection({ connector_id, all_dates, start_day, end_day, all_pollutants, pollutants }) {
  requireThat(/^[1-9]\d*$/.test(String(connector_id)) && Number(connector_id) <= 2_147_483_647,
    "Select exactly one canonical positive connector ID");
  requireThat(all_dates ? start_day === undefined && end_day === undefined
    : validDay(start_day) && validDay(end_day) && start_day <= end_day,
  "Select --all-dates or one inclusive UTC date range");
  requireThat(all_pollutants ? pollutants === undefined : Array.isArray(pollutants) && pollutants.length > 0 &&
    pollutants.every(code => typeof code === "string" && pollutant.test(code)) && new Set(pollutants).size === pollutants.length,
  "Select --all-pollutants or unique canonical pollutant codes");
  return {
    connector_id: Number(connector_id),
    ...(all_dates ? { all_dates: true } : { start_day, end_day }),
    ...(all_pollutants ? { all_pollutants: true } : { pollutants: [...pollutants].sort(compare) }),
  };
}

function inDates(selection, day) {
  return selection.all_dates || (day >= selection.start_day && day <= selection.end_day);
}

function selected(selection, scope) {
  return scope.connector_id === selection.connector_id && inDates(selection, scope.day_utc) &&
    (selection.all_pollutants || selection.pollutants.includes(scope.pollutant_code));
}

function scopedKey(key) {
  const prefix = [canonicalRoot, `${indexRoot}/_aligned`, indexRoot].find(value => key.startsWith(`${value}/`));
  const match = prefix && scopePathPattern.exec(key.slice(prefix.length + 1));
  if (!match) return null;
  const [, day_utc, connector, pollutant_code, name] = match;
  const connector_id = Number(connector);
  requireThat(validDay(day_utc) && Number.isSafeInteger(connector_id), `Invalid observation key scope: ${key}`);
  const layout = prefix === canonicalRoot ? "canonical" : prefix === indexRoot ? "exact" : "aligned";
  const canonical = connector_id > 0 && String(connector_id) === connector &&
    (pollutant_code === undefined || pollutant.test(pollutant_code));
  const classification = canonical && classifyV3PublicationKey(key);
  const revision = canonical && layout === "exact" && Number(revisionPath.exec(name)?.[1]) > 0;
  return {
    day_utc, connector_id, pollutant_code,
    kind: revision ? "revisioned_index" : !classification || classification.prefix ? "unsupported"
      : !pollutant_code ? "connector_manifest" : name === "manifest.json" ? `${layout}_manifest`
      : layout === "canonical" ? "parquet" : `${layout}_child`,
  };
}

function canonicalManifest(object, kind, fields) {
  const value = JSON.parse(object.body);
  validateCanonicalHistoryV2Manifest(value, { manifest_kind: kind, manifest_key: object.key, domain: "observations", ...fields });
  return value;
}

function assertReference(ref, value) {
  for (const field of Object.keys(ref)) {
    if (field === "manifest_key" && value.kind) continue;
    requireThat(isDeepStrictEqual(ref[field], value[field]), `Canonical reference disagrees on ${field}: ${ref.manifest_key}`);
  }
}

function childRefs(value, field, id) {
  const refs = value[field];
  requireThat(Array.isArray(refs) && isDeepStrictEqual(refs, value.child_manifests)
    && new Set(refs.map(ref => ref[id])).size === refs.length, `Ambiguous canonical children: ${value.manifest_key}`);
  return refs;
}

function registerFileReferences(manifest, scope, refs) {
  for (const file of manifest.files) {
    const found = scopedKey(file.key);
    requireThat(found?.kind === "parquet" && scopeId(found) === scopeId(scope),
      `Parquet reference escapes its canonical scope: ${file.key}`);
    const record = { key: file.key, kind: "parquet", byte_size: Number(file.bytes),
      sha256: [file.sha256, file.etag_or_hash].find(value => sha.test(value ?? "")) ?? null };
    requireThat(!refs.has(file.key) || isDeepStrictEqual(refs.get(file.key), record), `Conflicting Parquet identity: ${file.key}`);
    refs.set(file.key, record);
  }
}

function manifestEntry(object) {
  const entry = inspectExactV3PollutantManifestCatalogueEntry({ manifestKey: object.key, manifestObject: object });
  return {
    key: entry.key, scope: entry.scope, scope_id: entry.scope_id, summary: entry.summary,
    canonical_source: { ...entry.identity, manifest_hash: entry.manifest.manifest_hash,
      row_count: entry.summary.row_count, observation_content_hash: entry.manifest.observation_content_hash },
  };
}

// Follow only committed references. Keep full child bodies for a day at a time.
async function readHierarchy(origin, selection, writerSha) {
  const entries = new Map(), references = new Map(), removed = new Map(), selectedFiles = new Map();
  const changes = [], committedDays = new Set(), committedConnectors = new Set();
  const readAggregate = async (ref, level, fields) => {
    const object = await origin.get(ref.manifest_key);
    const value = validateR2HistoryV2ObservationsAggregateManifest(JSON.parse(object.body), { basePrefix: canonicalRoot });
    requireThat(value.kind === `uk_aq_observations_${level}_manifest` &&
      Object.entries(fields).every(([key, expected]) => value[key] === expected) &&
      serializeR2HistoryV2ObservationsAggregateManifest(value, { basePrefix: canonicalRoot }).equals(object.body),
    `Invalid committed ${level} manifest: ${object.key}`);
    assertReference(ref, value);
    return { object, value };
  };
  const changed = (object, payload, stage) => {
    const body = payload === null ? null : stage === "connector" || stage === "day"
      ? Buffer.from(JSON.stringify(payload, null, 2))
      : serializeR2HistoryV2ObservationsAggregateManifest(payload, { basePrefix: canonicalRoot });
    if (!body || !body.equals(object.body)) {
      changes.push({ key: object.key, stage, before: { ...identity(object), etag: object.etag }, body });
    }
    return payload;
  };
  const backupTimestamp = manifests => manifests.map(item => item.backed_up_at_utc).filter(Boolean).sort(compare).at(-1) ?? null;
  const readDay = async ref => {
    const dayUtc = ref.day_utc;
    const object = await origin.get(ref.manifest_key);
    const day = canonicalManifest(object, "day", { day_utc: dayUtc });
    assertReference(ref, day);
    committedDays.add(object.key);
    const retained = [];
    let retire = false;
    for (const child of childRefs(day, "connector_manifests", "connector_id")) {
      const connectorId = child.connector_id;
      const key = buildHistoryV2ConnectorManifestKey(canonicalRoot, dayUtc, connectorId);
      requireThat(key === child.manifest_key, `Invalid committed connector key: ${child.manifest_key}`);
      const connectorObject = await origin.get(key);
      const connector = canonicalManifest(connectorObject, "connector", { day_utc: dayUtc, connector_id: connectorId });
      assertReference(child, connector);
      committedConnectors.add(key);
      const pollutants = [];
      let removeFromConnector = false;
      for (const ref of childRefs(connector, "pollutant_manifests", "pollutant_code")) {
        const pollutantKey = buildHistoryV2PollutantManifestKey(canonicalRoot, dayUtc, connectorId, ref.pollutant_code);
        requireThat(pollutantKey === ref.manifest_key, `Invalid committed pollutant key: ${ref.manifest_key}`);
        const pollutantObject = await origin.get(pollutantKey);
        const manifest = canonicalManifest(pollutantObject, "pollutant", {
          day_utc: dayUtc, connector_id: connectorId, pollutant_code: ref.pollutant_code,
        });
        assertReference(ref, manifest);
        const entry = manifestEntry(pollutantObject);
        requireThat(entries.size < 75_000, "Canonical scope budget exceeded");
        requireThat(!entries.has(entry.scope_id), `Duplicate committed scope: ${pollutantKey}`);
        entries.set(entry.scope_id, entry);
        const fileRefs = new Map();
        registerFileReferences(manifest, entry.scope, fileRefs);
        if (selected(selection, entry.scope)) {
          removeFromConnector = true;
          removed.set(entry.scope_id, { scope: entry.scope, manifest: identity(pollutantObject),
            manifest_hash: manifest.manifest_hash, row_count: manifest.row_count, total_bytes: manifest.total_bytes });
          for (const [fileKey, detail] of fileRefs) selectedFiles.set(fileKey, detail);
        } else {
          pollutants.push(manifest);
          for (const [fileKey, detail] of fileRefs) {
            requireThat(references.size < 2_500_000, "Retained Parquet identity budget exceeded");
            references.set(fileKey, detail.byte_size);
          }
        }
      }
      if (!removeFromConnector) retained.push(connector);
      else {
        retire = true;
        const updated = changed(connectorObject, pollutants.length ? buildHistoryV2ConnectorManifest({
          domain: "observations", dayUtc, connectorId, manifestKey: key, pollutantManifests: pollutants,
          writerGitSha: writerSha, backedUpAtUtc: backupTimestamp(pollutants),
        }) : null, "connector");
        if (updated) retained.push(updated);
      }
    }
    if (!retire) return ref;
    const updated = changed(object, retained.length ? buildHistoryV2DayManifest({
      domain: "observations", dayUtc, manifestKey: object.key, connectorManifests: retained,
      writerGitSha: writerSha, backedUpAtUtc: backupTimestamp(retained),
    }) : null, "day");
    return updated && { day_utc: dayUtc, manifest_key: object.key, manifest_hash: updated.manifest_hash };
  };
  const root = await readAggregate({ manifest_key: rootKey }, "root", {});
  const finalYears = [];
  for (const yearRef of root.value.children) {
    const { year } = yearRef;
    const yearManifest = await readAggregate(yearRef, "year", { year });
    const finalMonths = [];
    for (const monthRef of yearManifest.value.children) {
      const { month } = monthRef;
      const monthManifest = await readAggregate(monthRef, "month", { year, month });
      const finalDays = [];
      const monthDays = monthManifest.value.children;
      for (let offset = 0; offset < monthDays.length; offset += 4) {
        const days = await Promise.all(monthDays.slice(offset, offset + 4).map(readDay));
        finalDays.push(...days.filter(Boolean));
      }
      const updated = changed(monthManifest.object, finalDays.length ? buildR2HistoryV2ObservationsMonthManifest({
        basePrefix: canonicalRoot, year, month, dayManifests: finalDays,
      }) : null, "month");
      if (updated) finalMonths.push({ ...monthRef, year, content_hash: updated.content_hash });
    }
    const updated = changed(yearManifest.object, finalMonths.length ? buildR2HistoryV2ObservationsYearManifest({
      basePrefix: canonicalRoot, year, monthManifests: finalMonths,
    }) : null, "year");
    if (updated) finalYears.push({ ...yearRef, content_hash: updated.content_hash });
  }
  const finalRoot = finalYears.length ? changed(root.object, buildR2HistoryV2ObservationsRootManifest({
    basePrefix: canonicalRoot, yearManifests: finalYears,
  }), "root") : null;
  const scopedOrder = ([left], [right]) => compare(left, right);
  return { root: identity(root.object), finalRoot, entries: new Map([...entries].sort(scopedOrder)),
    removed: new Map([...removed].sort(scopedOrder)), references, selectedFiles, changes, committedDays, committedConnectors };
}

function assertIndexScope(payload, key, scope) {
  requireThat(payload.key === key && payload.index_generation === "v3" && payload.domain === "observations"
    && scopeId(payload) === scopeId(scope), `Index scope identity differs: ${key}`);
}

async function verifyRetainedIndexes(origin, entries, roots) {
  const catalogue = { entries: [...entries.values()], by_scope: entries };
  crossCheckExactV3RegistryCatalogue({ registryRoots: roots, finalCatalogue: catalogue,
    delta: { affected_scope_ids: new Set(), removed_scope_ids: new Set() } });
  for (let offset = 0; offset < roots.length; offset += 8) {
    await Promise.all(roots.slice(offset, offset + 8).map(async reference => {
      const scopedObject = await origin.get(reference.key);
      const scoped = assertScopedRootDescriptor(scopedObject, reference);
      assertIndexScope(scoped, reference.key, reference);
      requireThat(scoped.schema_version === 1, `Retained scope is outside the current strict schema-1 baseline: ${reference.key}`);
      const alignedKey = `${indexRoot}/_aligned/${scopePath(reference)}/manifest.json`;
      const aligned = await origin.get(alignedKey);
      const payload = JSON.parse(aligned.body);
      assertIndexScope(payload, alignedKey, reference);
      requireThat(payload.schema_version === 1 && payload.kind === "observation_timeseries_aligned_source_manifest" &&
        isDeepStrictEqual(identity(aligned), scoped.source_aligned_scoped_manifest) &&
        aligned.body.equals(Buffer.from(encodeObservationHistoryIndexV3Json(payload))) &&
        isDeepStrictEqual(payload.canonical_source_manifest, entries.get(scopeId(reference)).canonical_source),
      `Retained aligned source does not authenticate its canonical scope: ${alignedKey}`);
    }));
  }
}

function addIndexReference(references, scope, descriptor, kind) {
  const target = scopedKey(descriptor?.key ?? "");
  requireThat(target?.kind === kind && scopeId(target) === scopeId(scope) &&
    Number.isSafeInteger(descriptor.byte_size) && descriptor.byte_size > 0 && sha.test(descriptor.sha256),
  `Invalid selected index reference: ${descriptor?.key}`);
  references.set(descriptor.key, { key: descriptor.key, kind, byte_size: descriptor.byte_size, sha256: descriptor.sha256 });
}

async function readSelectedIndexReferences(origin, scope, listed, registry, references) {
  const key = `${indexRoot}/${scopePath(scope)}/manifest.json`;
  const alignedKey = `${indexRoot}/_aligned/${scopePath(scope)}/manifest.json`;
  if (registry) addIndexReference(references, scope, registry, "exact_manifest");
  const object = listed.has(key) ? await origin.get(key) : null;
  let revisioned = registry?.exact_index_schema_version === 2;
  if (object) {
    const scoped = JSON.parse(object.body);
    assertIndexScope(scoped, key, scope);
    if (registry) assertScopedRootDescriptor(object, registry);
    requireThat([1, 2].includes(scoped.schema_version), `Unknown selected index format: ${key}`);
    revisioned = scoped.schema_version === 2;
    requireThat(scoped.leaves_by_timeseries_id && !Array.isArray(scoped.leaves_by_timeseries_id),
      `Invalid selected index leaf descriptors: ${key}`);
    for (const [leafKey, byte_size, leafSha] of Object.values(scoped.leaves_by_timeseries_id)) {
      addIndexReference(references, scope, { key: leafKey, byte_size, sha256: leafSha }, revisioned ? "revisioned_index" : "exact_child");
    }
    if (!revisioned) {
      requireThat(scoped.source_aligned_scoped_manifest?.key === alignedKey, `Invalid selected aligned root: ${key}`);
      addIndexReference(references, scope, scoped.source_aligned_scoped_manifest, "aligned_manifest");
    }
  }
  if (!object && !registry) references.set(key, { key, kind: "exact_manifest", byte_size: null, sha256: null });
  if (!revisioned && !references.has(alignedKey)) {
    references.set(alignedKey, { key: alignedKey, kind: "aligned_manifest", byte_size: null, sha256: null });
  }
  if (listed.has(alignedKey)) {
    const aligned = await origin.get(alignedKey);
    const payload = JSON.parse(aligned.body);
    assertIndexScope(payload, alignedKey, scope);
    const expected = references.get(alignedKey);
    requireThat(payload.kind === "observation_timeseries_aligned_source_manifest" && payload.schema_version === 1 &&
      Array.isArray(payload.children) && (!expected?.sha256 || identity(aligned).sha256 === expected.sha256) &&
      (!expected?.byte_size || aligned.body.length === expected.byte_size), `Invalid selected aligned authority: ${alignedKey}`);
    for (const child of payload.children) addIndexReference(references, scope, child, "aligned_child");
  }
}

async function listArchiveDirectory(directory) {
  const info = await lstat(directory).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return [];
  requireThat(info.isDirectory() && !info.isSymbolicLink(), `Archive directory is not a real directory: ${directory}`);
  const entries = [];
  for await (const entry of await opendir(directory)) {
    requireThat(entries.length < 250_000, `Archive directory budget exceeded: ${directory}`);
    entries.push(entry);
  }
  return entries.sort((left, right) => compare(left.name, right.name));
}

async function readArchive(archiveRoot, selection) {
  const root = await realpath(archiveRoot);
  const locations = ["", "history/v3/observations", "history/v2/observations", "observations"];
  const candidates = [];
  for (const location of locations) {
    const directory = path.join(root, location);
    const entries = await listArchiveDirectory(directory);
    const days = entries.filter(entry => /^day_utc=/.test(entry.name));
    if (days.length) {
      requireThat(await realpath(directory) === directory, `Archive layout crosses a symbolic link: ${directory}`);
      candidates.push({ directory, days });
    }
  }
  requireThat(candidates.length <= 1, "Multiple observation layouts found in the archive");
  const objects = new Map(), scopes = new Map(), gaps = [];
  const archiveReferences = new Map();
  async function record(directory, entry, key, kind) {
    const filename = path.join(directory, entry.name);
    requireThat(entry.isFile() && !entry.isSymbolicLink(), `Archive entry is not a regular file: ${filename}`);
    const before = await lstat(filename);
    requireThat(before.isFile() && before.size > 0 && before.size <= 256 * 1024 * 1024 &&
      objects.size < 500_000, `Archive evidence budget exceeded: ${filename}`);
    const hash = createHash("sha256"), md5 = createHash("md5");
    for await (const chunk of createReadStream(filename, { flags: "r" })) {
      hash.update(chunk);
      md5.update(chunk);
    }
    const after = await lstat(filename);
    requireThat(before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs, `Archive file changed while hashing: ${filename}`);
    const evidence = { key, path: path.relative(root, filename), kind, byte_size: after.size,
      sha256: hash.digest("hex"), md5: md5.digest("hex") };
    objects.set(key, evidence);
    return evidence;
  }
  const archive = candidates[0];
  for (const day of archive?.days ?? []) {
    const dayUtc = day.name.slice("day_utc=".length);
    requireThat(validDay(dayUtc), `Invalid archive UTC day: ${day.name}`);
    if (!inDates(selection, dayUtc)) continue;
    const connectorId = selection.connector_id;
    const directory = path.join(archive.directory, day.name, `connector_id=${connectorId}`);
    const dayDirectory = path.dirname(directory);
    requireThat(day.isDirectory() && await realpath(dayDirectory) === dayDirectory, `Unsafe archive day path: ${dayDirectory}`);
    const connectorKey = buildHistoryV2ConnectorManifestKey(canonicalRoot, dayUtc, connectorId);
    for (const entry of await listArchiveDirectory(directory)) {
      if (entry.name === "manifest.json") {
        await record(directory, entry, connectorKey, "connector_manifest");
        continue;
      }
      if (!entry.name.startsWith("pollutant_code=")) continue;
      const code = entry.name.slice("pollutant_code=".length);
      requireThat(pollutant.test(code), `Invalid archive pollutant: ${entry.name}`);
      const scope = { day_utc: dayUtc, connector_id: connectorId, pollutant_code: code };
      if (!selected(selection, scope)) continue;
      scopes.set(scopeId(scope), scope);
      const pollutantDirectory = path.join(directory, entry.name);
      const manifestKey = buildHistoryV2PollutantManifestKey(canonicalRoot, dayUtc, connectorId, code);
      const keyPrefix = manifestKey.slice(0, -"manifest.json".length);
      for (const file of await listArchiveDirectory(pollutantDirectory)) {
        const key = keyPrefix + file.name;
        const kind = scopedKey(key)?.kind;
        if (kind !== "parquet" && kind !== "canonical_manifest") continue;
        const evidence = await record(pollutantDirectory, file, key, kind);
        if (kind !== "canonical_manifest") continue;
        requireThat(evidence.byte_size <= 64 * 1024 * 1024, `Archive manifest exceeds byte budget: ${key}`);
        const body = await readFile(path.join(root, evidence.path));
        requireThat(sha256Hex(body) === evidence.sha256, `Archive manifest changed: ${evidence.path}`);
        const parsed = JSON.parse(body);
        const archivePrefix = [canonicalRoot, "history/v2/observations"].find(prefix =>
          parsed.manifest_key === prefix + key.slice(canonicalRoot.length));
        requireThat(archivePrefix, `Archive manifest path does not match its scope: ${evidence.path}`);
        const manifest = canonicalManifest({ key: parsed.manifest_key, body }, "pollutant", scope);
        registerFileReferences({ files: manifest.files.map(file => {
          requireThat(file.key.startsWith(`${archivePrefix}/`), `Archive file reference escapes generation: ${file.key}`);
          return { ...file, key: canonicalRoot + file.key.slice(archivePrefix.length) };
        }) }, scope, archiveReferences);
        evidence.manifest_hash = manifest.manifest_hash;
        evidence.row_count = manifest.row_count;
      }
      if (!objects.has(manifestKey)) gaps.push({ key: manifestKey, reason: "missing_archive_pollutant_manifest" });
    }
  }
  for (const ref of archiveReferences.values()) {
    const object = objects.get(ref.key);
    if (!object || object.byte_size !== ref.byte_size || (ref.sha256 && object.sha256 !== ref.sha256)) {
      gaps.push({ key: ref.key, reason: object ? "archive_manifest_file_identity_disagrees" : "missing_archive_manifest_file" });
    }
  }
  return { root, scopes, objects, gaps, archiveReferences };
}

const inventoryPrefixes = [
  `${canonicalRoot}/`, `${indexRoot}/`, latestKey, `${generation.core_prefix}/`,
  `${generation.timeseries_binding_index_prefix}/`, `${generation.timeseries_binding_pack_prefix}/`,
];

async function inventory(origin, exclude, collect) {
  const result = {};
  for (const prefix of inventoryPrefixes) {
    const hash = createHash("sha256");
    let count = 0, previous = null;
    for await (const object of origin.list(prefix)) {
      const { key, size, etag, last_modified } = object;
      requireThat(typeof key === "string" && key.startsWith(prefix) &&
        (previous === null || compare(previous, key) < 0) && key.split("/").every(part => part && part !== "." && part !== "..") &&
        !/[\\\x00-\x1f\x7f]/.test(key) && Number.isSafeInteger(size) && size >= 0 &&
        typeof etag === "string" && etag.length && last_modified && Number.isFinite(Date.parse(last_modified)),
      `Invalid or unordered R2 listing: ${key}`);
      previous = key;
      if (prefix === latestKey && key !== latestKey) continue;
      const listed = { key, byte_size: size, etag, last_modified };
      const parsed = scopedKey(key);
      await collect(listed, parsed);
      if (exclude(key, parsed)) continue;
      hash.update(JSON.stringify(listed) + "\n");
      count++;
    }
    result[prefix] = { count, sha256: hash.digest("hex") };
  }
  return result;
}

async function originAuthority(origin) {
  const root = await origin.get(rootKey);
  const latest = await origin.get(latestKey);
  const control = await origin.getOptional(controlKey);
  const value = control ? JSON.parse(control.body) : null;
  if (control) requireThat(encodeV3PublicationState(value).equals(control.body), "Publication control bytes are invalid");
  return { canonical_root: publicationObjectIdentity(root, rootKey), latest_global: publicationObjectIdentity(latest, latestKey),
    control: control ? { identity: publicationObjectIdentity(control, controlKey), value } : null, registry: parseV3Latest(latest) };
}

function pins({ canonical_root, latest_global, control }) {
  return { canonical_root, latest_global, control: control?.identity ?? null };
}

function publicationAdmission(origin, authority) {
  const state = authority.control?.value;
  if (!origin.tracking) return state ? "tracking_disabled_with_existing_control" : "strict_initial_untracked";
  if (!state || state.state !== "clean") return "tracked_authority_requires_operator_recovery";
  if (!isDeepStrictEqual(state.accepted, { canonical_root: authority.canonical_root, latest_global: authority.latest_global })) {
    return "tracked_predecessor_drift";
  }
  return state.verification_mode === "strict" ? "tracked_strict" : "incremental_retirement_unaccepted";
}

const publicationStages = ["connector", "day", "month", "year", "root", "latest"];
const cleanupStage = entry => {
  const stage = ["year", "month", "day", "connector"].indexOf(entry.kind);
  return stage >= 0 ? stage : 4;
};

export async function buildRetirementPlan({ origin, selection: requested, archiveRoot, reason, writerSha }) {
  const selection = normalizeSelection(requested);
  requireThat(typeof reason === "string" && reason.trim() === reason && reason.length > 0 && reason.length <= 500 &&
    /^[a-f0-9]{40}$/.test(writerSha), "A retirement reason and full writer Git SHA are required");
  const authority = await originAuthority(origin);
  const hierarchy = await readHierarchy(origin, selection, writerSha);
  requireThat(hierarchy.root.sha256 === authority.canonical_root.sha256, "Canonical root changed during discovery");
  const { entries, removed, selectedFiles, changes } = hierarchy;
  const retained = new Map([...entries].filter(([id]) => !removed.has(id)));
  const latestSelected = authority.registry.roots.filter(scope => selected(selection, scope));
  const retainedRoots = authority.registry.roots.filter(scope => !selected(selection, scope));
  await verifyRetainedIndexes(origin, retained, retainedRoots);

  const blockers = [];
  const admission = publicationAdmission(origin, authority);
  if (!["strict_initial_untracked", "tracked_strict"].includes(admission)) blockers.push({ reason: admission });
  const archive = await readArchive(archiveRoot, selection);
  const selectedObjects = new Map(), orphanConnectorScopes = [], priorShared = new Map(), unknown = [];
  const changesByKey = new Map(changes.map(change => [change.key, change]));
  const knownDays = new Set([...removed.values()].map(({ scope }) => scope.day_utc));
  const shouldExclude = (key, item) => changesByKey.has(key) || key === latestKey ||
    (item?.pollutant_code && selected(selection, item) && item.kind !== "unsupported") ||
    (item?.kind === "connector_manifest" && item.connector_id === selection.connector_id &&
      selectedObjects.has(key));
  const preservation = await inventory(origin, shouldExclude, async (object, item) => {
    const key = object.key;
    if (changesByKey.has(key) || key === latestKey) priorShared.set(key, object);
    const retainedSize = hierarchy.references.get(key);
    if (retainedSize !== undefined) {
      requireThat(retainedSize === object.byte_size, `Retained canonical Parquet byte size disagrees: ${key}`);
      hierarchy.references.delete(key);
    }
    if (item?.connector_id === selection.connector_id && inDates(selection, item.day_utc)) {
      if (item.kind === "unsupported" && (!item.pollutant_code || selected(selection, item))) {
        unknown.push({ key, reason: "unsupported_selected_key" });
      } else if (item.pollutant_code && selected(selection, item)) {
        requireThat(selectedObjects.size < 750_000, "Selected inventory entry budget exceeded");
        selectedObjects.set(key, { ...object, item });
      }
    }
    if (item?.kind === "connector_manifest" && item.connector_id === selection.connector_id &&
        inDates(selection, item.day_utc) && !hierarchy.committedConnectors.has(key)) {
      const current = await origin.get(key);
      const connector = canonicalManifest(current, "connector", { day_utc: item.day_utc, connector_id: item.connector_id });
      const refs = childRefs(connector, "pollutant_manifests", "pollutant_code");
      const members = refs.map(ref => ({
        day_utc: item.day_utc, connector_id: item.connector_id, pollutant_code: ref.pollutant_code,
      }));
      const owned = refs.every((ref, index) => pollutant.test(ref.pollutant_code) && selected(selection, members[index]) &&
        ref.manifest_key === buildHistoryV2PollutantManifestKey(canonicalRoot, item.day_utc, item.connector_id, ref.pollutant_code));
      if (owned && (members.length || selection.all_pollutants)) {
        if (!members.length && origin.tracking) {
          unknown.push({ key, reason: "empty_orphan_connector_scope_requires_tracking_review" });
        }
        orphanConnectorScopes.push(...members);
        selectedObjects.set(key, { ...object, item, body_identity: identity(current) });
      } else unknown.push({ key, reason: "orphan_connector_manifest_requires_separate_review" });
    }
    if (key.startsWith(`${canonicalRoot}/day_utc=`) && /^day_utc=[^/]+\/manifest\.json$/.test(key.slice(canonicalRoot.length + 1)) &&
      !hierarchy.committedDays.has(key)) {
      const day = key.slice(canonicalRoot.length + 9, canonicalRoot.length + 19);
      if (inDates(selection, day)) unknown.push({ key, reason: "uncommitted_day_manifest_in_selected_dates" });
    }
  });
  requireThat(!hierarchy.references.size, `Retained canonical Parquet is missing: ${hierarchy.references.keys().next().value}`);
  for (const [key, row] of priorShared) {
    const before = changesByKey.get(key)?.before ?? authority.latest_global;
    requireThat(before.byte_size === row.byte_size && (!before.etag || before.etag.replace(/^"|"$/g, "") === row.etag),
      `Changed authority disagrees with listing: ${key}`);
  }
  for (const key of [...changesByKey.keys(), latestKey]) {
    requireThat(priorShared.has(key), `Changed authority is missing from listing: ${key}`);
  }

  const scopes = new Map();
  function discovered(scope, source) {
    const id = scopeId(scope);
    if (!scopes.has(id)) scopes.set(id, { day_utc: scope.day_utc, connector_id: scope.connector_id,
      pollutant_code: scope.pollutant_code, evidence: [] });
    const evidence = scopes.get(id).evidence;
    if (!evidence.includes(source)) evidence.push(source);
  }
  for (const { scope } of removed.values()) discovered(scope, "canonical");
  const latestByScope = new Map(latestSelected.map(scope => [scopeId(scope), scope]));
  for (const scope of latestSelected) discovered(scope, "latest");
  for (const { item } of selectedObjects.values()) discovered(item, "r2_listing");
  for (const scope of archive.scopes.values()) discovered(scope, "archive");
  for (const scope of orphanConnectorScopes) discovered(scope, "orphan_connector");
  for (const [key, { item, byte_size }] of selectedObjects) {
    if (item.kind !== "canonical_manifest") continue;
    if (!removed.has(scopeId(item))) {
      const object = await origin.get(key);
      requireThat(object.body.length === byte_size, `Orphan pollutant manifest disagrees with listing: ${key}`);
      const manifest = canonicalManifest(object, "pollutant", {
        day_utc: item.day_utc, connector_id: item.connector_id, pollutant_code: item.pollutant_code,
      });
      registerFileReferences(manifest, item, selectedFiles);
    }
  }
  const indexReferences = new Map();
  for (const scope of [...scopes.values()].sort((left, right) => compare(scopeId(left), scopeId(right)))) {
    if (scope.evidence.some(item => item !== "archive")) {
      await readSelectedIndexReferences(origin, scope, selectedObjects, latestByScope.get(scopeId(scope)), indexReferences);
    }
  }
  for (const found of unknown) blockers.push(found);
  const unresolvedDays = unknown.filter(item => item.reason === "uncommitted_day_manifest_in_selected_dates")
    .map(item => item.key).sort(compare);
  const physical = [], missing = [];
  const expect = new Map([...selectedFiles, ...indexReferences]);
  for (const { manifest } of removed.values()) expect.set(manifest.key, { ...manifest, kind: "canonical_manifest" });
  for (const [key, { item, ...object }] of selectedObjects) {
    const reference = expect.get(key);
    if (reference?.byte_size != null) requireThat(reference.byte_size === object.byte_size, `Selected listing identity disagrees: ${key}`);
    physical.push({ ...object, kind: item.kind, orphan: !reference,
      ...(reference ? { expected_reference: reference } : {}),
      ...(item.pollutant_code ? { scope_id: scopeId(item) } : {}) });
    if (item.kind === "revisioned_index" && origin.tracking) blockers.push({ key, reason: "revisioned_key_unsupported_by_scoped_tracking" });
  }
  for (const [key, reference] of expect) {
    if (!selectedObjects.has(key)) {
      requireThat(reference.kind !== "canonical_manifest", `Selected committed manifest missing from listing: ${key}`);
      missing.push(reference);
    }
  }
  // Preserve an archive-backed copy of every selected canonical object being removed,
  // including missing Parquet recorded by a current or orphaned selected manifest.
  const gaps = [...archive.gaps];
  const needsArchive = new Map([...selectedFiles]);
  for (const object of physical) {
    if (["parquet", "canonical_manifest", "connector_manifest"].includes(object.kind)) {
      needsArchive.set(object.key, expect.get(object.key) ?? object.body_identity ?? object);
    }
  }
  for (const change of changes) {
    if (change.stage === "connector" && !change.body) needsArchive.set(change.key, change.before);
  }
  for (const [key, expected] of needsArchive) {
    const archived = archive.objects.get(key);
    if (!archived) { gaps.push({ key, reason: "missing_archive_copy" }); continue; }
    if (archived.byte_size !== expected.byte_size || (expected.sha256 && archived.sha256 !== expected.sha256)) {
      gaps.push({ key, reason: "archive_copy_identity_disagrees" });
    } else if (!expected.sha256 && selectedObjects.has(key)) {
      const listed = selectedObjects.get(key);
      if (/^[a-f0-9]{32}$/.test(listed.etag)) {
        if (listed.etag !== archived.md5) gaps.push({ key, reason: "archive_copy_etag_disagrees" });
      } else {
        const object = await origin.get(key);
        if (identity(object).sha256 !== archived.sha256) gaps.push({ key, reason: "archive_copy_identity_disagrees" });
      }
    } else if (!expected.sha256 && !archive.archiveReferences.has(key)) {
      gaps.push({ key, reason: "absent_object_lacks_archive_manifest_evidence" });
    }
    if (expected.sha256 && selectedObjects.has(key) && selectedObjects.get(key).etag !== archived.md5) {
      const object = await origin.get(key);
      if (identity(object).sha256 !== expected.sha256) gaps.push({ key, reason: "origin_copy_identity_disagrees" });
    }
  }
  if (gaps.length) blockers.push({ reason: "archive_preservation_gaps", count: gaps.length });
  if (!hierarchy.finalRoot || !retainedRoots.length) blockers.push({ reason: "empty_generation_not_supported" });

  const unresolved = [...scopes.values()].filter(scope => scope.evidence.includes("canonical") !== scope.evidence.includes("latest"));
  let latest = null;
  if (retainedRoots.length) {
    latest = updateObservationHistoryExactLeafIndexV3Latest({
      existingLatest: authority.registry.artifact, removedScopes: latestSelected,
    });
    if (latest.sha256 !== authority.latest_global.sha256) changes.push({
      key: latestKey, stage: "latest", before: authority.latest_global, body: Buffer.from(latest.body),
    });
  }
  const finalRootChange = changes.find(change => change.key === rootKey);
  const puts = changes.filter(change => change.body).sort((left, right) =>
    publicationStages.indexOf(left.stage) - publicationStages.indexOf(right.stage) || byKey(left, right));
  const deletes = [...physical, ...changes.filter(change => !change.body).map(change => ({
    ...priorShared.get(change.key), kind: change.stage, before: change.before, orphan: false,
  }))].sort((left, right) => cleanupStage(left) - cleanupStage(right) || byKey(left, right));
  const deleteKeys = new Set(deletes.map(entry => entry.key));
  requireThat(deleteKeys.size === deletes.length, "Duplicate deletion schedule key");
  const putPositions = new Map(puts.map(({ key }, position) => [key, position]));
  requireThat(putPositions.size === puts.length, "Duplicate publication schedule key");
  for (const [position, entry] of puts.entries()) {
    requireThat(!deleteKeys.has(entry.key), `A key is scheduled for both PUT and DELETE: ${entry.key}`);
    const proposed = JSON.parse(entry.body);
    const childKeys = entry.stage === "latest" ? latest.dependencies.map(reference => reference.key)
      : (proposed.child_manifests ?? proposed.children).map(reference => reference.manifest_key);
    for (const key of childKeys) {
      requireThat(!deleteKeys.has(key) && (!putPositions.has(key) || putPositions.get(key) < position),
        `Unresolved or misordered retirement dependency: ${entry.key} -> ${key}`);
    }
    entry.dependency_count = childKeys.length;
    entry.changed_dependencies = childKeys.filter(key => putPositions.has(key));
  }
  requireThat(isDeepStrictEqual(pins(authority), pins(await originAuthority(origin))), "Publication predecessor changed during planning");
  await origin.assertOwned();
  const report = {
    schema_version: 1, target: origin.target, generation: generation.version, writer_git_sha: writerSha, selection, reason,
    admission, predecessor: pins(authority),
    publication_control: authority.control ? { epoch_id: authority.control.value.epoch_id,
      revision: authority.control.value.revision, mode: authority.control.value.verification_mode,
      proposed_transitions: admission === "tracked_strict" && (puts.length || deletes.length)
        ? ["begin_dirty", "prepare_origin_pair", "finish_clean_after_verified_cleanup"] : [],
    } : null,
    archive: {
      root: archive.root, objects: [...archive.objects.values()].sort(byKey), gaps: gaps.sort((left, right) => byKey(left, right) || compare(left.reason, right.reason)),
      scopes: [...archive.scopes.values()].sort((a, b) => compare(scopeId(a), scopeId(b))),
    },
    scopes: [...scopes.values()].sort((a, b) => compare(scopeId(a), scopeId(b))),
    selected_canonical: [...removed.values()], selected_latest: latestSelected, membership_disagreements: unresolved,
    missing: missing.sort(byKey), protected_inventory: preservation, unsupported_objects: unknown.sort(byKey),
    affected_days: [...knownDays].sort(compare), uncommitted_day_manifests: unresolvedDays,
    intended_puts: puts.map(({ key, stage, before, body, dependency_count, changed_dependencies }) => ({
      key, stage, before, sha256: sha256Hex(body), byte_size: body.length, dependency_count, changed_dependencies,
    })),
    intended_deletes: deletes,
    expected: {
      root_sha256: hierarchy.finalRoot ? (finalRootChange ? sha256Hex(finalRootChange.body) : hierarchy.root.sha256) : null,
      root_content_hash: hierarchy.finalRoot?.content_hash ?? null, latest_sha256: latest?.sha256 ?? null,
      retained_latest_count: retainedRoots.length, retained_latest_sha256: digest(retainedRoots),
      retained_canonical_count: retained.size, retained_canonical_sha256: digest([...retained.values()]),
    },
    totals: { selected_canonical_rows: [...removed.values()].reduce((sum, item) => sum + item.row_count, 0),
      selected_canonical_bytes: [...removed.values()].reduce((sum, item) => sum + item.total_bytes, 0),
      present_objects: deletes.length, present_bytes: deletes.reduce((sum, item) => sum + item.byte_size, 0),
      missing_objects: missing.length, orphan_objects: physical.filter(item => item.orphan).length,
      archive_objects: archive.objects.size, archive_bytes: [...archive.objects.values()].reduce((sum, item) => sum + item.byte_size, 0),
    },
    blockers: blockers.sort((a, b) => compare(a.reason, b.reason) || compare(a.key ?? "", b.key ?? "")),
    authority_block: APPLY_AUTHORITY_BLOCK,
  };
  return { report, approvedSha256: digest(report), puts };
}

export function authenticateRetirementPlan(envelope, approvedSha256) {
  const { report, approvedSha256: recorded } = envelope ?? {};
  requireThat(report?.schema_version === 1 && report.generation === "v3" &&
    report.authority_block === APPLY_AUTHORITY_BLOCK && sha.test(approvedSha256 ?? "") &&
    recorded === approvedSha256 && digest(report) === recorded, "Retirement approval digest disagrees with the reviewed plan");
  requireThat(isDeepStrictEqual(normalizeSelection(report.selection), report.selection), "Invalid approved selection");
  requireThat(report?.archive?.root && path.isAbsolute(report.archive.root) &&
    report.expected && report.predecessor && report.protected_inventory &&
    ["blockers", "intended_puts", "intended_deletes"].every(field => Array.isArray(report[field])),
  "Reviewed plan is missing required evidence");

  return report;
}

export async function verifyRetirement({ origin, envelope, approvedSha256 }) {
  const plan = authenticateRetirementPlan(envelope, approvedSha256);
  requireThat(isDeepStrictEqual(origin.target, plan.target), "Verification target differs from the reviewed plan");
  const selection = plan.selection;
  const deleted = new Set(plan.intended_deletes.map(object => object.key));
  const approved = new Set([...plan.intended_puts.map(object => object.key), ...deleted, latestKey]);
  const outstanding = [], connectorKeys = [];
  const failures = [];
  let logical = false, physical = false, preserved = false, publication = false;
  try {
    const preservation = await inventory(origin, key => approved.has(key), (listed, item) => {
      if (item?.kind === "connector_manifest" && item.connector_id === selection.connector_id && inDates(selection, item.day_utc)) {
        connectorKeys.push(listed.key);
      }
      if ((item?.pollutant_code && selected(selection, item)) || deleted.has(listed.key) ||
          (item?.kind === "unsupported" && !item.pollutant_code &&
           item.connector_id === selection.connector_id && inDates(selection, item.day_utc))) outstanding.push(listed.key);
    });
    preserved = isDeepStrictEqual(preservation, plan.protected_inventory);
    if (!preserved) failures.push("Protected R2 inventory differs from the reviewed predecessor");
    physical = outstanding.length === 0;
    if (!physical) failures.push("Selected or scheduled physical objects still exist");
  } catch (error) { failures.push(error.message); }
  try {
    const authority = await originAuthority(origin);
    const hierarchy = await readHierarchy(origin, selection, plan.writer_git_sha);
    await verifyRetainedIndexes(origin, hierarchy.entries, authority.registry.roots);
    const unexpectedConnectors = connectorKeys.filter(key => !hierarchy.committedConnectors.has(key));
    if (unexpectedConnectors.length) {
      outstanding.push(...unexpectedConnectors);
      physical = false;
      failures.push("Uncommitted selected connector manifests still exist");
    }
    logical = !hierarchy.removed.size && !authority.registry.roots.some(scope => selected(selection, scope)) &&
      authority.canonical_root.sha256 === plan.expected.root_sha256 &&
      authority.latest_global.sha256 === plan.expected.latest_sha256 &&
      hierarchy.finalRoot?.content_hash === plan.expected.root_content_hash &&
      digest([...hierarchy.entries.values()]) === plan.expected.retained_canonical_sha256 &&
      digest(authority.registry.roots) === plan.expected.retained_latest_sha256;
    if (!logical) failures.push("Committed hierarchy or latest membership differs from the approved final state");
    for (const entry of plan.intended_puts) {
      const object = await origin.get(entry.key);
      if (identity(object).sha256 !== entry.sha256 || object.body.length !== entry.byte_size) {
        logical = false;
        failures.push(`Approved final object differs: ${entry.key}`);
      }
    }
    const mode = publicationAdmission(origin, authority);
    const approvedControl = plan.publication_control;
    const current = authority.control?.value;
    publication = plan.admission === "strict_initial_untracked" ? mode === "strict_initial_untracked"
      : plan.admission === "tracked_strict" && mode === "tracked_strict" &&
        current.epoch_id === approvedControl.epoch_id && current.revision >= approvedControl.revision &&
        (plan.intended_puts.length + plan.intended_deletes.length === 0 || current.revision > approvedControl.revision);
    if (!publication) failures.push(`Publication control is incompatible with the reviewed operation: ${mode}`);
    requireThat(isDeepStrictEqual(pins(authority), pins(await originAuthority(origin))), "Publication authority changed during verification");
    await origin.assertOwned();
  } catch (error) {
    failures.push(error.message);
    logical = false;
  }
  if (plan.blockers.length) failures.push("The reviewed plan contains outstanding blockers");
  return { ok: !failures.length && logical && physical && preserved && publication, approved_sha256: approvedSha256,
    target: origin.target, logical_absence: logical, physical_absence: physical,
    protected_inventory_preserved: preserved, publication_control_consistent: publication,
    outstanding: [...new Set(outstanding)].sort(compare), failures };
}

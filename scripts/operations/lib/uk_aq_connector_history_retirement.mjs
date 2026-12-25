import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, opendir, realpath, readFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

import { isStrongR2Etag, sha256Hex } from "../../../workers/shared/r2_sigv4.mjs";
import { getObservationHistoryGeneration } from "../../../workers/shared/uk_aq_observation_history_generation.mjs";
import {
  buildHistoryV2ConnectorManifestKey, buildHistoryV2DayManifestKey, buildHistoryV2PollutantManifestKey,
  buildHistoryV2ConnectorManifest, buildHistoryV2DayManifest, validateCanonicalHistoryV2Manifest,
} from "../../../workers/shared/uk_aq_r2_history_canonical.mjs";
import {
  buildR2HistoryV2ObservationsMonthManifest, buildR2HistoryV2ObservationsYearManifest,
  buildR2HistoryV2ObservationsMonthManifestKey, buildR2HistoryV2ObservationsYearManifestKey,
  buildR2HistoryV2ObservationsRootManifest, serializeR2HistoryV2ObservationsAggregateManifest,
  validateR2HistoryV2ObservationsAggregateManifest,
} from "../../../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";
import {
  encodeObservationHistoryIndexV3Json, scopedRootDescriptor, updateObservationHistoryExactLeafIndexV3Latest,
} from "../../../workers/shared/uk_aq_observation_history_exact_leaf_index_v3.mjs";
import {
  assertScopedRootDescriptor, classifyV3PublicationKey, createV3PublicationState, encodeV3PublicationState,
  parseV3Latest, publicationObjectIdentity,
} from "../../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import {
  inspectExactV3PollutantManifestCatalogueEntry,
} from "../../backup_r2/uk_aq_plan_sos_light_v3_observation_metadata.mjs";

export const generation = getObservationHistoryGeneration("v3");
const canonicalRoot = generation.observations_prefix;
const indexRoot = generation.observations_timeseries_index_prefix;
const latestKey = generation.observations_timeseries_latest_key;
const rootKey = generation.observations_root_key;
const controlKey = generation.observations_publication_state_key;
const sha = /^[a-f0-9]{64}$/;
const pollutant = /^[a-z0-9_]+$/;
const scopePathPattern = /^day_utc=(\d{4}-\d{2}-\d{2})\/connector_id=(\d+)(?:\/pollutant_code=([^/]+))?(?:\/(.+))?$/;
const revisionPath = /^_exact_v2\/timeseries_id=(\d{9})\/revision=[a-f0-9]{64}\.json$/;
const compare = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));
const byKey = (left, right) => compare(left.key, right.key);
const scopeId = scope => `${scope.day_utc}\0${scope.connector_id}\0${scope.pollutant_code}`;
const scopePath = scope => `day_utc=${scope.day_utc}/connector_id=${scope.connector_id}/pollutant_code=${scope.pollutant_code}`;
const digest = value => sha256Hex(JSON.stringify(value));
const identity = object => publicationObjectIdentity(object, object.key, false);
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const etagFromListing = entry => `"${entry.etag}"`;
const samePin = (object, expected) => isDeepStrictEqual(publicationObjectIdentity(object, object.key), expected);

async function timed(origin, field, run) {
  const start = performance.now();
  try { return await run(); }
  finally { if (origin.diagnostics) origin.diagnostics[field] += Math.round(performance.now() - start); }
}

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
  const revision = canonical && layout === "exact" && Number(revisionPath.exec(name ?? "")?.[1]) > 0;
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

function referencesFor(parent, field, id, keyFor) {
  const refs = childRefs(parent, field, id);
  for (const ref of refs) {
    requireThat(ref.manifest_key === keyFor(ref[id]) && sha.test(ref.manifest_hash),
      `Invalid committed child reference: ${ref.manifest_key}`);
  }
  return refs;
}

// Aggregate references contain all the information their builders need. Day and
// connector builders also need child schema/timestamp fields absent from their refs.
async function readHierarchy(origin, selection, writerSha, rootObject, days, { rebuild = false, scanCommittedDays = false } = {}) {
  const removed = new Map(), selectedFiles = new Map(), selectedEntries = new Map();
  const changes = [], retainedReferences = [], committed = new Set(), readPins = new Map(), parentRefs = new Map();
  const referencedDays = new Set();
  const recordRead = (key, object) => {
    committed.add(key);
    readPins.set(key, publicationObjectIdentity(object, key));
    return object;
  };
  const read = async key => recordRead(key, key === rootKey ? rootObject : await origin.get(key));
  const readAggregate = async (ref, level, fields) => {
    const object = await read(ref.manifest_key);
    const value = validateR2HistoryV2ObservationsAggregateManifest(JSON.parse(object.body), { basePrefix: canonicalRoot });
    requireThat(value.kind === `uk_aq_observations_${level}_manifest` &&
      Object.entries(fields).every(([key, expected]) => value[key] === expected) &&
      serializeR2HistoryV2ObservationsAggregateManifest(value, { basePrefix: canonicalRoot }).equals(object.body),
    `Invalid committed ${level} manifest: ${object.key}`);
    assertReference(ref, value);
    parentRefs.set(object.key, value.children);
    return { object, value };
  };
  const record = (object, previous, result, stage, changedKeys) => {
    const body = result === null ? null : stage === "connector" || stage === "day"
      ? Buffer.from(JSON.stringify(result, null, 2))
      : serializeR2HistoryV2ObservationsAggregateManifest(result, { basePrefix: canonicalRoot });
    const retained = previous.filter(ref => !changedKeys.has(ref.manifest_key));
    const previousKeys = new Set(previous.map(ref => ref.manifest_key));
    const newChildren = new Map((result?.child_manifests ?? result?.children ?? []).map(ref => [ref.manifest_key, ref]));
    requireThat(retained.every(ref => isDeepStrictEqual(ref, newChildren.get(ref.manifest_key))) &&
      [...newChildren.keys()].every(key => previousKeys.has(key)),
    `Rebuilt authority changes an unrelated reference: ${object.key}`);
    retainedReferences.push({ key: object.key, changed_children: [...changedKeys].sort(compare),
      count: retained.length, sha256: digest(retained) });
    changes.push({ key: object.key, stage, before: readPins.get(object.key), body });
    return result;
  };
  const readChild = async (ref, kind, fields) => {
    const object = await read(ref.manifest_key);
    const value = canonicalManifest(object, kind, fields);
    assertReference(ref, value);
    return { object, value };
  };
  const backupTimestamp = manifests => manifests.map(item => item.backed_up_at_utc).filter(Boolean).sort(compare).at(-1) ?? null;
  const readDay = async (ref, object) => {
    const { day_utc } = ref;
    const day = canonicalManifest(object, "day", { day_utc, manifest_key: ref.manifest_key });
    assertReference(ref, day);
    origin.progress?.advance("scopes_processed");
    const connectors = referencesFor(day, "connector_manifests", "connector_id",
      id => buildHistoryV2ConnectorManifestKey(canonicalRoot, day_utc, id));
    const connector_id = selection.connector_id;
    const connectorKey = buildHistoryV2ConnectorManifestKey(canonicalRoot, day_utc, connector_id);
    const child = connectors.find(item => item.manifest_key === connectorKey);
    // An authenticated day reference set proves absence without descending
    // into unrelated connectors or retaining their day metadata in memory.
    if (!child && !days.has(day_utc)) return ref;
    recordRead(ref.manifest_key, object);
    parentRefs.set(object.key, connectors);
    if (!child) return ref;
    referencedDays.add(day_utc);
    const { object: connectorObject, value: connector } = await readChild(child, "connector", { day_utc, connector_id });
    const pollutants = referencesFor(connector, "pollutant_manifests", "pollutant_code",
      code => buildHistoryV2PollutantManifestKey(canonicalRoot, day_utc, connector_id, code));
    parentRefs.set(connectorObject.key, pollutants);
    const retired = pollutants.filter(item => selected(selection, { ...item, day_utc, connector_id }));
    for (const pollutantRef of retired) {
      const scope = { day_utc, connector_id, pollutant_code: pollutantRef.pollutant_code };
      const id = scopeId(scope);
      requireThat(!removed.has(id) && removed.size < 75_000, `Duplicate selected scope or scope budget exceeded: ${id}`);
      if (!rebuild) {
        removed.set(id, { scope });
        continue;
      }
      const pollutantObject = await read(pollutantRef.manifest_key);
      const { manifest, summary } = inspectExactV3PollutantManifestCatalogueEntry({
        manifestKey: pollutantObject.key, manifestObject: pollutantObject,
      });
      assertReference(pollutantRef, manifest);
      selectedEntries.set(id, summary);
      registerFileReferences(manifest, scope, selectedFiles);
      removed.set(id, { scope, manifest: readPins.get(pollutantObject.key), manifest_hash: manifest.manifest_hash,
        row_count: manifest.row_count, total_bytes: manifest.total_bytes });
    }
    if (!rebuild || !retired.length) return ref;
    const retiredKeys = new Set(retired.map(item => item.manifest_key));
    const retainedPollutants = [];
    for (const sibling of pollutants) {
      if (!retiredKeys.has(sibling.manifest_key)) {
        retainedPollutants.push((await readChild(sibling, "pollutant", { day_utc, connector_id,
          pollutant_code: sibling.pollutant_code })).value);
      }
    }
    const updatedConnector = record(connectorObject, pollutants, retainedPollutants.length ? buildHistoryV2ConnectorManifest({
      domain: "observations", dayUtc: day_utc, connectorId: connector_id, manifestKey: connectorObject.key,
      pollutantManifests: retainedPollutants, writerGitSha: writerSha, backedUpAtUtc: backupTimestamp(retainedPollutants),
    }) : null, "connector", retiredKeys);
    const retainedConnectors = updatedConnector ? [updatedConnector] : [];
    for (const sibling of connectors) {
      if (sibling !== child) retainedConnectors.push((await readChild(sibling, "connector", {
        day_utc, connector_id: sibling.connector_id,
      })).value);
    }
    const updatedDay = record(object, connectors, retainedConnectors.length ? buildHistoryV2DayManifest({
      domain: "observations", dayUtc: day_utc, manifestKey: object.key, connectorManifests: retainedConnectors,
      writerGitSha: writerSha, backedUpAtUtc: backupTimestamp(retainedConnectors),
    }) : null, "day", new Set([connectorObject.key]));
    return updatedDay && { ...ref, manifest_hash: updatedDay.manifest_hash };
  };
  const months = new Map();
  for (const day of days) {
    const year = Number(day.slice(0, 4)), month = day.slice(5, 7);
    if (!months.has(year)) months.set(year, new Map());
    const periods = months.get(year);
    if (!periods.has(month)) periods.set(month, new Set());
    periods.get(month).add(day);
  }
  const root = await readAggregate({ manifest_key: rootKey }, "root", {});
  const finalYears = [], changedYears = new Set();
  for (const yearRef of root.value.children) {
    const { year } = yearRef;
    if (!scanCommittedDays && !months.has(year)) { finalYears.push(yearRef); continue; }
    const yearManifest = await readAggregate(yearRef, "year", { year });
    const finalMonths = [], changedMonths = new Set();
    for (const monthRef of yearManifest.value.children) {
      const { month } = monthRef;
      const candidates = months.get(year)?.get(month);
      if (!scanCommittedDays && !candidates) { finalMonths.push({ ...monthRef, year }); continue; }
      const monthManifest = await readAggregate(monthRef, "month", { year, month });
      const finalDays = [], changedDays = new Set();
      const refs = monthManifest.value.children;
      const batchSize = scanCommittedDays ? 4 : 1;
      for (let offset = 0; offset < refs.length; offset += batchSize) {
        const batch = refs.slice(offset, offset + batchSize);
        const bodies = await Promise.all(batch.map(ref => scanCommittedDays || candidates.has(ref.day_utc)
          ? origin.get(ref.manifest_key) : null));
        for (const [index, dayRef] of batch.entries()) {
          const result = bodies[index] ? await readDay(dayRef, bodies[index]) : dayRef;
          if (result !== dayRef) changedDays.add(dayRef.manifest_key);
          if (result) finalDays.push(result);
        }
      }
      if (!changedDays.size) { finalMonths.push({ ...monthRef, year }); continue; }
      const updated = record(monthManifest.object, monthManifest.value.children, finalDays.length ?
        buildR2HistoryV2ObservationsMonthManifest({ basePrefix: canonicalRoot, year, month, dayManifests: finalDays }) : null,
      "month", changedDays);
      changedMonths.add(monthRef.manifest_key);
      if (updated) finalMonths.push({ ...monthRef, year, content_hash: updated.content_hash });
    }
    if (!changedMonths.size) { finalYears.push(yearRef); continue; }
    const updated = record(yearManifest.object, yearManifest.value.children, finalMonths.length ?
      buildR2HistoryV2ObservationsYearManifest({ basePrefix: canonicalRoot, year, monthManifests: finalMonths }) : null,
    "year", changedMonths);
    changedYears.add(yearRef.manifest_key);
    if (updated) finalYears.push({ ...yearRef, content_hash: updated.content_hash });
  }
  const finalRoot = !changedYears.size ? root.value : finalYears.length ?
    record(root.object, root.value.children, buildR2HistoryV2ObservationsRootManifest({
      basePrefix: canonicalRoot, yearManifests: finalYears,
    }), "root", changedYears) : null;
  return { finalRoot, removed, selectedEntries, selectedFiles, changes, committed, readPins,
    parentRefs, referencedDays, retainedReferences: retainedReferences.sort(byKey) };
}

function assertIndexScope(payload, key, scope) {
  requireThat(payload.key === key && payload.index_generation === "v3" && payload.domain === "observations"
    && scopeId(payload) === scopeId(scope), `Index scope identity differs: ${key}`);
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
    assertListedBody(object, listed.get(key));
    assertIndexScope(scoped, key, scope);
    if (registry) assertScopedRootDescriptor(object, registry);
    else {
      scopedRootDescriptor({ ...identity(object), payload: scoped });
      requireThat(object.body.equals(Buffer.from(encodeObservationHistoryIndexV3Json(scoped))),
        `Orphan selected index bytes are invalid: ${key}`);
    }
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
    assertListedBody(aligned, listed.get(alignedKey));
    assertIndexScope(payload, alignedKey, scope);
    const expected = references.get(alignedKey);
    requireThat(payload.kind === "observation_timeseries_aligned_source_manifest" && payload.schema_version === 1 &&
      Array.isArray(payload.children) && (!expected?.sha256 || identity(aligned).sha256 === expected.sha256) &&
      (!expected?.byte_size || aligned.body.length === expected.byte_size), `Invalid selected aligned authority: ${alignedKey}`);
    for (const child of payload.children) addIndexReference(references, scope, child, "aligned_child");
  }
  return revisioned;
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

async function readArchive(archiveRoot, selection, origin, neededConnectors = null) {
  const { diagnostics } = origin;
  const root = await realpath(archiveRoot);
  const locations = ["", "history/v3/observations", "history/v2/observations", "observations"];
  const candidates = [];
  for (const location of locations) {
    const directory = path.join(root, location);
    const days = selection.all_dates ? (await listArchiveDirectory(directory)).filter(entry => /^day_utc=/.test(entry.name))
      : (await Promise.all(daysInRange(selection).map(async day => {
        const name = `day_utc=${day}`;
        const info = await lstat(path.join(directory, name)).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        return info && { name, isDirectory: () => info.isDirectory() };
      }))).filter(Boolean);
    if (days.length) {
      requireThat(await realpath(directory) === directory, `Archive layout crosses a symbolic link: ${directory}`);
      candidates.push({ directory, days });
    }
  }
  requireThat(candidates.length <= 1, "Multiple observation layouts found in the archive");
  const objects = new Map(), scopes = new Map(), gaps = [];
  const archiveReferences = new Map(), connectorFiles = new Map();
  async function record(directory, entry, key, kind) {
    const filename = path.join(directory, entry.name);
    requireThat(entry.isFile() && !entry.isSymbolicLink(), `Archive entry is not a regular file: ${filename}`);
    const before = await lstat(filename);
    requireThat(before.isFile() && before.size > 0 && before.size <= 256 * 1024 * 1024 &&
      objects.size < 500_000, `Archive evidence budget exceeded: ${filename}`);
    const hash = createHash("sha256"), md5 = createHash("md5");
    const body = kind === "canonical_manifest" ? await readFile(filename) : null;
    if (body) {
      requireThat(body.length === before.size && body.length <= 64 * 1024 * 1024, `Archive manifest byte budget: ${key}`);
      hash.update(body);
      md5.update(body);
    } else {
      for await (const chunk of createReadStream(filename, { flags: "r" })) {
        hash.update(chunk);
        md5.update(chunk);
      }
    }
    const after = await lstat(filename);
    requireThat(before.ino === after.ino && before.size === after.size && before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs, `Archive file changed while hashing: ${filename}`);
    if (diagnostics) {
      diagnostics.archive_files_hashed++;
      diagnostics.archive_bytes_hashed += after.size;
    }
    const evidence = { key, path: path.relative(root, filename), kind, byte_size: after.size,
      sha256: hash.digest("hex"), md5: md5.digest("hex") };
    objects.set(key, evidence);
    return { evidence, body };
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
        connectorFiles.set(connectorKey, { directory, entry });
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
        const { evidence, body } = await record(pollutantDirectory, file, key, kind);
        if (kind !== "canonical_manifest") continue;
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
      origin.progress?.advance("scopes_processed");
    }
  }
  for (const ref of archiveReferences.values()) {
    const object = objects.get(ref.key);
    if (!object || object.byte_size !== ref.byte_size || (ref.sha256 && object.sha256 !== ref.sha256)) {
      gaps.push({ key: ref.key, reason: object ? "archive_manifest_file_identity_disagrees" : "missing_archive_manifest_file" });
    }
  }
  async function readConnectors(keys) {
    for (const key of keys) {
      const file = connectorFiles.get(key);
      if (file) await record(file.directory, file.entry, key, "connector_manifest");
    }
  }
  if (neededConnectors) await readConnectors(neededConnectors);
  return { root, scopes, objects, gaps, archiveReferences, readConnectors };
}

const historyLayouts = [canonicalRoot, indexRoot, `${indexRoot}/_aligned`];

function daysInRange(selection) {
  const days = [];
  for (const date = new Date(selection.start_day);;) {
    const day = date.toISOString().slice(0, 10);
    days.push(day);
    if (day === selection.end_day) return days;
    requireThat(days.length < 75_000, "Date range exceeds the retirement scope budget");
    date.setUTCDate(date.getUTCDate() + 1);
  }
}

async function* listScope(origin, prefix, delimiter) {
  let previous = null;
  for await (const row of origin.list(prefix, delimiter)) {
    const key = row.common_prefix ?? row.key;
    requireThat(typeof key === "string" && key.startsWith(prefix) &&
      (previous === null || compare(previous, key) < 0) &&
      key.replace(/\/$/, "").split("/").every(part => part && part !== "." && part !== "..") &&
      !/[\\\x00-\x1f\x7f]/.test(key), `Invalid or unordered R2 listing: ${key}`);
    previous = key;
    if (row.common_prefix) {
      requireThat(delimiter && key.endsWith(delimiter) && !key.slice(prefix.length, -1).includes(delimiter),
        `Invalid R2 common prefix: ${key}`);
      yield row;
    } else {
      requireThat((!delimiter || !key.slice(prefix.length).includes(delimiter)) &&
        Number.isSafeInteger(row.size) && row.size >= 0 && typeof row.etag === "string" && isStrongR2Etag(`"${row.etag}"`) &&
        row.last_modified && Number.isFinite(Date.parse(row.last_modified)), `Invalid R2 object identity: ${key}`);
      yield { key, byte_size: row.size, etag: row.etag, last_modified: row.last_modified };
    }
  }
}

async function exactListed(origin, key) {
  for await (const row of listScope(origin, key)) {
    if (row.key === key) return row;
  }
  return null;
}

// Delimited date discovery only enumerates names. Recursive listings start at
// the selected connector (all pollutants) or exact pollutant prefixes.
async function discoverPhysical(origin, selection) {
  const selectedObjects = new Map(), connectorObjects = new Map(), unknown = [];
  const days = new Set(), jobs = [];
  const explicit = selection.all_dates ? null : daysInRange(selection);
  for (const layout of historyLayouts) {
    if (explicit) {
      for (const day of explicit) jobs.push({ layout, day });
      continue;
    }
    const base = `${layout}/day_utc=`;
    for await (const row of listScope(origin, base, "/")) {
      const date = row.common_prefix?.slice(base.length, -1);
      if (validDay(date)) jobs.push({ layout, day: date });
      else unknown.push({ key: row.common_prefix ?? row.key, reason: "unsupported_selected_date_layout" });
    }
  }
  const collect = (row, day) => {
    const item = scopedKey(row.key);
    if (item?.kind === "connector_manifest") {
      connectorObjects.set(row.key, { ...row, item });
    } else if (item?.pollutant_code && selected(selection, item) && item.kind !== "unsupported") {
      requireThat(selectedObjects.size < 750_000, "Selected inventory entry budget exceeded");
      selectedObjects.set(row.key, { ...row, item });
    } else {
      unknown.push({ key: row.key, reason: "unsupported_selected_key" });
    }
    days.add(day);
  };
  for (let offset = 0; offset < jobs.length; offset += 8) {
    await Promise.all(jobs.slice(offset, offset + 8).map(async ({ layout, day }) => {
      const connectorPrefix = `${layout}/day_utc=${day}/connector_id=`;
      const base = `${connectorPrefix}${selection.connector_id}/`;
      let present = false;
      for await (const row of listScope(origin, connectorPrefix, "/")) {
        if (row.common_prefix === base) present = true;
        else {
          const key = row.common_prefix ?? row.key;
          const connector = key.slice(connectorPrefix.length).replace(/\/$/, "");
          if (Number(connector) === selection.connector_id) {
            unknown.push({ key, reason: "unsupported_selected_connector_layout" });
            days.add(day);
          }
        }
      }
      origin.progress?.advance("paths_processed");
      if (!present) return;
      if (selection.all_pollutants) {
        for await (const row of listScope(origin, base)) collect(row, day);
      } else {
        for await (const row of listScope(origin, base, "/")) {
          if (!row.common_prefix) { collect(row, day); continue; }
          const match = /^pollutant_code=([a-z0-9_]+)\/$/.exec(row.common_prefix.slice(base.length));
          if (!match) {
            unknown.push({ key: row.common_prefix, reason: "unsupported_selected_key" });
            days.add(day);
          } else if (selection.pollutants.includes(match[1])) {
            for await (const object of listScope(origin, row.common_prefix)) collect(object, day);
          }
        }
      }
    }));
  }
  return { selectedObjects, connectorObjects, unknown, days };
}

function discoveryDays(selection, physical, latest, archiveScopes, additional = []) {
  return new Set([...(selection.all_dates ? physical.days : daysInRange(selection)),
    ...latest.map(scope => scope.day_utc), ...[...archiveScopes].map(scope => scope.day_utc), ...additional]);
}

function assertListedBody(object, listed) {
  requireThat(object.body.length === listed.byte_size && object.etag === etagFromListing(listed),
    `Origin body disagrees with listing: ${listed.key}`);
}

async function originAuthority(origin) {
  await origin.assertOwned();
  const [root, latest, control] = await Promise.all([origin.get(rootKey), origin.get(latestKey), origin.getOptional(controlKey)]);
  const value = control ? JSON.parse(control.body) : null;
  if (control) requireThat(encodeV3PublicationState(value).equals(control.body), "Publication control bytes are invalid");
  await origin.assertOwned();
  return { canonical_root: publicationObjectIdentity(root, rootKey), latest_global: publicationObjectIdentity(latest, latestKey),
    control: control ? { identity: publicationObjectIdentity(control, controlKey), value } : null,
    root, latest, registry: parseV3Latest(latest) };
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
const cleanupStages = ["year", "month", "day", "connector", "exact_manifest", "exact_child",
  "aligned_manifest", "aligned_child", "canonical_manifest", "parquet", "revisioned_index"];
const cleanupStage = entry => cleanupStages.indexOf(entry.kind === "connector_manifest" ? "connector" : entry.kind);
const strictAdmissions = ["strict_initial_untracked", "tracked_strict"];

export async function buildRetirementPlan(options) {
  return timed(options.origin, "planning_ms", () => options.recovery ? planRecovery(options) : planRetirement(options));
}

async function planRetirement({ origin, selection: requested, archiveRoot, reason, writerSha, writerWorktreeSha256 }) {
  const selection = normalizeSelection(requested);
  requireThat(typeof reason === "string" && reason.trim() === reason && reason.length > 0 && reason.length <= 500 &&
    /^[a-f0-9]{40}$/.test(writerSha) && sha.test(writerWorktreeSha256), "A retirement reason and writer revision are required");
  origin.progress?.stage("predecessor");
  const authority = await originAuthority(origin);
  const latestSelected = authority.registry.roots.filter(scope => selected(selection, scope));
  const retainedRoots = authority.registry.roots.filter(scope => !selected(selection, scope));
  const blockers = [];
  const admission = publicationAdmission(origin, authority);
  if (!strictAdmissions.includes(admission)) blockers.push({ reason: admission });

  origin.progress?.stage("selected_archive");
  const archive = await readArchive(archiveRoot, selection, origin);
  origin.progress?.stage("selected_r2_listings");
  const physicalDiscovery = await discoverPhysical(origin, selection);
  const { selectedObjects, connectorObjects, unknown } = physicalDiscovery;
  const candidateDays = discoveryDays(selection, physicalDiscovery, latestSelected, archive.scopes.values());
  origin.progress?.stage("canonical_paths");
  const hierarchy = await readHierarchy(origin, selection, writerSha, authority.root, candidateDays, {
    rebuild: true, scanCommittedDays: selection.all_dates,
  });
  const { removed, selectedFiles, changes } = hierarchy;
  const priorShared = new Map(), orphanConnectorScopes = [], orphanReferences = new Map(), needsConnectorArchive = new Set();
  for (const change of changes) {
    if (change.body) continue;
    const listed = connectorObjects.get(change.key) ?? await exactListed(origin, change.key);
    requireThat(listed && change.before.byte_size === listed.byte_size && change.before.etag === etagFromListing(listed),
      `Obsolete authority disagrees with listing: ${change.key}`);
    const { item: _item, ...identity } = listed;
    priorShared.set(change.key, identity);
    if (change.stage === "connector") needsConnectorArchive.add(change.key);
  }
  for (const [key, object] of connectorObjects) {
    if (hierarchy.committed.has(key)) continue;
    const { item } = object;
    const current = await origin.get(key);
    assertListedBody(current, object);
    const connector = canonicalManifest(current, "connector", { day_utc: item.day_utc, connector_id: item.connector_id });
    const refs = referencesFor(connector, "pollutant_manifests", "pollutant_code", code =>
      buildHistoryV2PollutantManifestKey(canonicalRoot, item.day_utc, item.connector_id, code));
    const members = refs.map(ref => ({
      day_utc: item.day_utc, connector_id: item.connector_id, pollutant_code: ref.pollutant_code,
    }));
    if (members.every(scope => selected(selection, scope)) && (members.length || selection.all_pollutants)) {
      orphanConnectorScopes.push(...members);
      for (const ref of refs) orphanReferences.set(ref.manifest_key, ref);
      needsConnectorArchive.add(key);
      selectedObjects.set(key, { ...object, body_identity: publicationObjectIdentity(current, key) });
    } else unknown.push({ key, reason: "orphan_connector_manifest_requires_separate_review" });
  }
  for (const day of new Set([...physicalDiscovery.days, ...latestSelected.map(scope => scope.day_utc)])) {
    const key = buildHistoryV2DayManifestKey(canonicalRoot, day);
    if (!hierarchy.committed.has(key) && await exactListed(origin, key)) {
      unknown.push({ key, reason: "uncommitted_day_manifest_in_selected_dates" });
    }
  }
  for (const scope of latestSelected) {
    const entry = hierarchy.selectedEntries.get(scopeId(scope));
    if (entry) requireThat(Object.entries(entry).every(([field, value]) => scope[field] === value),
      `Selected canonical and latest scope summaries disagree: ${scope.key}`);
  }
  await archive.readConnectors([...needsConnectorArchive].sort(compare));
  origin.progress?.stage("selected_object_identities");

  const scopes = new Map();
  function discovered(scope, source) {
    requireThat(pollutant.test(scope.pollutant_code ?? ""), "Retirement requires an exact pollutant scope");
    const id = scopeId(scope);
    if (!scopes.has(id)) scopes.set(id, { day_utc: scope.day_utc, connector_id: scope.connector_id,
      pollutant_code: scope.pollutant_code, evidence: [] });
    const evidence = scopes.get(id).evidence;
    if (!evidence.includes(source)) evidence.push(source);
  }
  for (const { scope } of removed.values()) discovered(scope, "canonical");
  const latestByScope = new Map(latestSelected.map(scope => [scopeId(scope), scope]));
  for (const scope of latestSelected) discovered(scope, "latest");
  for (const { item } of selectedObjects.values()) {
    if (item.pollutant_code !== undefined) discovered(item, "r2_listing");
  }
  for (const scope of archive.scopes.values()) discovered(scope, "archive");
  for (const scope of orphanConnectorScopes) discovered(scope, "orphan_connector");
  for (const [key, listed] of selectedObjects) {
    const { item } = listed;
    if (item.kind !== "canonical_manifest") continue;
    if (!removed.has(scopeId(item))) {
      const object = await origin.get(key);
      assertListedBody(object, listed);
      listed.body_identity = publicationObjectIdentity(object, key);
      const { manifest } = inspectExactV3PollutantManifestCatalogueEntry({ manifestKey: key, manifestObject: object });
      if (orphanReferences.has(key)) assertReference(orphanReferences.get(key), manifest);
      registerFileReferences(manifest, item, selectedFiles);
    }
  }
  const indexReferences = new Map();
  for (const scope of [...scopes.values()].sort((left, right) => compare(scopeId(left), scopeId(right)))) {
    if (scope.evidence.some(item => item !== "archive")) {
      if (await readSelectedIndexReferences(origin, scope, selectedObjects, latestByScope.get(scopeId(scope)), indexReferences)) {
        blockers.push({ key: `${indexRoot}/${scopePath(scope)}/manifest.json`, reason: "revisioned_index_format_unsupported" });
      }
    }
    origin.progress?.advance("scopes_processed");
  }
  for (const found of unknown) blockers.push(found);
  const unresolvedDays = unknown.filter(item => item.reason === "uncommitted_day_manifest_in_selected_dates")
    .map(item => item.key).sort(compare);
  const physical = [], missing = [];
  const committedPollutants = new Set([...removed.values()].map(item => item.manifest.key));
  const expect = new Map([...selectedFiles, ...indexReferences]);
  for (const [key, ref] of orphanReferences) {
    expect.set(key, { key, kind: "canonical_manifest", manifest_hash: ref.manifest_hash,
      ...selectedObjects.get(key)?.body_identity });
  }
  for (const { manifest } of removed.values()) expect.set(manifest.key, { ...manifest, kind: "canonical_manifest" });
  for (const [key, { item, ...object }] of selectedObjects) {
    const reference = expect.get(key);
    if (reference?.byte_size != null) requireThat(reference.byte_size === object.byte_size, `Selected listing identity disagrees: ${key}`);
    if (reference?.etag) requireThat(reference.etag === etagFromListing(object), `Selected manifest ETag disagrees: ${key}`);
    physical.push({ ...object, kind: item.kind, orphan: !reference,
      ...(reference ? { expected_reference: reference } : {}),
      ...(item.pollutant_code ? { scope_id: scopeId(item) } : {}) });
    if (item.kind === "revisioned_index") blockers.push({ key, reason: "revisioned_index_key_unsupported" });
  }
  for (const [key, reference] of expect) {
    if (!selectedObjects.has(key)) {
      requireThat(!committedPollutants.has(key), `Selected committed manifest missing from listing: ${key}`);
      missing.push(reference);
    }
  }
  // Preserve an archive-backed copy of every selected canonical object being removed,
  // including missing Parquet recorded by a current or orphaned selected manifest.
  const gaps = [...archive.gaps];
  const needsArchive = new Map([...selectedFiles, ...[...orphanReferences.keys()].map(key => [key, expect.get(key)])]);
  for (const object of physical) {
    if (["parquet", "canonical_manifest", "connector_manifest"].includes(object.kind)) {
      needsArchive.set(object.key, expect.get(object.key) ?? object.body_identity ?? object);
    }
  }
  for (const change of changes) {
    if (change.stage === "connector" && !change.body) needsArchive.set(change.key, change.before);
  }
  origin.progress?.stage("preservation_proof");
  for (const [key, expected] of needsArchive) {
    const archived = archive.objects.get(key);
    if (!archived) { gaps.push({ key, reason: "missing_archive_copy" }); continue; }
    if ((expected.byte_size != null && archived.byte_size !== expected.byte_size) ||
        (expected.sha256 && archived.sha256 !== expected.sha256) ||
        (expected.manifest_hash && archived.manifest_hash !== expected.manifest_hash)) {
      gaps.push({ key, reason: "archive_copy_identity_disagrees" });
    } else if (!expected.sha256 && selectedObjects.has(key)) {
      const listed = selectedObjects.get(key);
      if (/^[a-f0-9]{32}$/.test(listed.etag)) {
        if (listed.etag !== archived.md5) gaps.push({ key, reason: "archive_copy_etag_disagrees" });
      } else {
        const object = await origin.get(key);
        assertListedBody(object, listed);
        if (identity(object).sha256 !== archived.sha256) gaps.push({ key, reason: "archive_copy_identity_disagrees" });
      }
    } else if (!expected.sha256 && !expected.manifest_hash && !archive.archiveReferences.has(key)) {
      gaps.push({ key, reason: "absent_object_lacks_archive_manifest_evidence" });
    }
    if (expected.sha256 && !expected.etag && selectedObjects.has(key) && selectedObjects.get(key).etag !== archived.md5) {
      const object = await origin.get(key);
      assertListedBody(object, selectedObjects.get(key));
      if (identity(object).sha256 !== expected.sha256) gaps.push({ key, reason: "origin_copy_identity_disagrees" });
    }
  }
  if (gaps.length) blockers.push({ reason: "archive_preservation_gaps", count: gaps.length });
  if (!hierarchy.finalRoot || !retainedRoots.length) blockers.push({ reason: "empty_generation_not_supported" });

  const unresolved = [...scopes.values()].filter(scope => scope.evidence.includes("canonical") !== scope.evidence.includes("latest"));
  let latest = retainedRoots.length ? authority.registry.artifact : null;
  if (latestSelected.length && retainedRoots.length) {
    latest = updateObservationHistoryExactLeafIndexV3Latest({
      existingLatest: authority.registry.artifact, removedScopes: latestSelected,
    });
    requireThat(isDeepStrictEqual(parseV3Latest(latest).roots, retainedRoots),
      "Latest update changes unrelated registry entries");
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
  await assertAuthorityCurrent(origin, pins(authority), "Publication predecessor changed during planning");
  const coverage = retirementCoverage(deletes, removed, latestSelected);
  const report = {
    schema_version: 3, target: origin.target, generation: generation.version, writer_git_sha: writerSha,
    writer_worktree_sha256: writerWorktreeSha256, selection, reason,
    admission, predecessor: pins(authority), coverage,
    publication_control: authority.control ? { epoch_id: authority.control.value.epoch_id,
      key: controlKey, revision: authority.control.value.revision, mode: authority.control.value.verification_mode,
      baseline_proof_sha256: authority.control.value.baseline_proof_sha256,
      proposed_transitions: admission === "tracked_strict" && (puts.length || deletes.length)
        ? ["begin_dirty", "prepare_origin_pair", "finish_clean_after_verified_cleanup"] : [],
    } : null,
    archive: {
      root: archive.root, objects: [...archive.objects.values()].sort(byKey), gaps: gaps.sort((left, right) => byKey(left, right) || compare(left.reason, right.reason)),
      scopes: [...archive.scopes.values()].sort((a, b) => compare(scopeId(a), scopeId(b))),
    },
    scopes: [...scopes.values()].sort((a, b) => compare(scopeId(a), scopeId(b))),
    selected_canonical: [...removed.values()], selected_latest: latestSelected, membership_disagreements: unresolved,
    missing: missing.sort(byKey), retained_references: hierarchy.retainedReferences, unsupported_objects: unknown.sort(byKey),
    affected_days: [...new Set([...removed.values()].map(({ scope }) => scope.day_utc))].sort(compare),
    discovered_days: [...new Set([...candidateDays, ...hierarchy.referencedDays])].sort(compare),
    ...(selection.all_dates ? { canonical_day_discovery: "all_committed_days" } : {}),
    uncommitted_day_manifests: unresolvedDays,
    intended_puts: puts.map(({ key, stage, before, body, dependency_count, changed_dependencies }) => ({
      key, stage, before, sha256: sha256Hex(body), byte_size: body.length, dependency_count, changed_dependencies,
    })),
    intended_deletes: deletes,
    expected: {
      root_sha256: hierarchy.finalRoot ? (finalRootChange ? sha256Hex(finalRootChange.body) : authority.canonical_root.sha256) : null,
      root_content_hash: hierarchy.finalRoot?.content_hash ?? null, latest_sha256: latest?.sha256 ?? null,
      retained_latest_count: retainedRoots.length, retained_latest_sha256: digest(retainedRoots),
    },
    totals: { selected_canonical_rows: [...removed.values()].reduce((sum, item) => sum + item.row_count, 0),
      selected_canonical_bytes: [...removed.values()].reduce((sum, item) => sum + item.total_bytes, 0),
      present_objects: deletes.length, present_bytes: deletes.reduce((sum, item) => sum + item.byte_size, 0),
      missing_objects: missing.length, orphan_objects: physical.filter(item => item.orphan).length,
      archive_objects: archive.objects.size, archive_bytes: [...archive.objects.values()].reduce((sum, item) => sum + item.byte_size, 0),
    },
    blockers: blockers.sort((a, b) => compare(a.reason, b.reason) || compare(a.key ?? "", b.key ?? "")),
  };
  assertMutationSchedule(report);
  return { report, approvedSha256: digest(report), puts, authority, hierarchy };
}

export function authenticateRetirementPlan(envelope, approvedSha256) {
  const { report, approvedSha256: recorded } = envelope ?? {};
  requireThat(report?.generation === generation.version &&
    sha.test(approvedSha256 ?? "") &&
    recorded === approvedSha256 && digest(report) === recorded, "Retirement approval digest disagrees with the reviewed plan");
  requireThat(report.schema_version === 3, "Earlier retirement approval or journal requires review under its original proof and the existing settlement procedure");
  requireThat(isDeepStrictEqual(normalizeSelection(report.selection), report.selection), "Invalid approved selection");
  requireThat(report?.archive?.root && path.isAbsolute(report.archive.root) &&
    report.expected && report.predecessor &&
    ["blockers", "intended_puts", "intended_deletes", "retained_references", "discovered_days"].every(field => Array.isArray(report[field])),
  "Reviewed plan is missing required evidence");

  assertMutationSchedule(report);
  return report;
}

function retirementCoverage(deletes, removed, selectedLatest) {
  const exact = new Map();
  for (const scope of [...removed.values()].map(entry => entry.scope).concat(selectedLatest,
    deletes.map(entry => scopedKey(entry.key)).filter(item => item?.pollutant_code))) {
    const { day_utc, connector_id, pollutant_code } = scope;
    exact.set(scopeId(scope), { day_utc, connector_id, pollutant_code });
  }
  const connectorDays = new Set([...exact.values()].map(scope => `${scope.day_utc}/${scope.connector_id}`));
  // An empty orphan connector has no exact child to enrol. Enrol its parent scope
  // separately, with the approved exact-key schedule still limiting real writes.
  const parents = deletes.flatMap(entry => {
    if (entry.kind !== "connector_manifest") return [];
    const { day_utc, connector_id } = scopedKey(entry.key);
    return connectorDays.has(`${day_utc}/${connector_id}`) ? [] : [{ day_utc, connector_id }];
  });
  return { kind: "scopes", scopes: [...exact.values(), ...parents].sort((a, b) => compare(scopeId(a), scopeId(b))) };
}

function assertMutationSchedule(plan) {
  const ancestors = new Map();
  for (const { scope } of plan.selected_canonical) {
    const { day_utc, connector_id } = scope;
    const year = day_utc.slice(0, 4), month = day_utc.slice(5, 7);
    ancestors.set(buildHistoryV2ConnectorManifestKey(canonicalRoot, day_utc, connector_id), "connector");
    ancestors.set(buildHistoryV2DayManifestKey(canonicalRoot, day_utc), "day");
    ancestors.set(buildR2HistoryV2ObservationsMonthManifestKey(canonicalRoot, year, month), "month");
    ancestors.set(buildR2HistoryV2ObservationsYearManifestKey(canonicalRoot, year), "year");
    ancestors.set(rootKey, "root");
  }
  const witnesses = new Set(plan.retained_references.map(entry => entry.key));
  const puts = plan.recovery?.verify_puts ?? plan.intended_puts;
  const deletes = plan.recovery?.verify_deletes ?? plan.intended_deletes;
  const used = new Set();
  for (const entry of puts) {
    const { key, stage } = entry;
    requireThat(!used.has(key) && entry.before?.key === key && (stage === "latest"
      ? key === latestKey && plan.selected_latest.length > 0
      : witnesses.has(key) && ancestors.get(key) === stage), `PUT key escapes retirement scope: ${key}`);
    used.add(key);
  }
  for (const entry of deletes) {
    const { key, kind } = entry;
    let allowed;
    if (["connector", "day", "month", "year"].includes(kind)) {
      allowed = witnesses.has(key) && ancestors.get(key) === kind && entry.before?.key === key;
    } else {
      const item = scopedKey(key);
      allowed = item?.kind === kind && item.connector_id === plan.selection.connector_id &&
        inDates(plan.selection, item.day_utc) &&
        (kind === "connector_manifest" ? entry.body_identity?.key === key : selected(plan.selection, item)) &&
        (kind !== "revisioned_index" || plan.blockers.length > 0);
    }
    requireThat(!used.has(key) && allowed, `DELETE key escapes retirement scope: ${key}`);
    used.add(key);
  }
  if (plan.recovery) for (const field of ["intended_puts", "intended_deletes"]) {
    const original = new Map((field === "intended_puts" ? puts : deletes).map(entry => [entry.key, entry]));
    const seen = new Set();
    for (const entry of plan[field]) {
      requireThat(!seen.has(entry.key) && isDeepStrictEqual(entry, original.get(entry.key)),
        `Recovery schedule exceeds the original approval: ${entry.key}`);
      seen.add(entry.key);
    }
  }
}

export async function assertAuthorityCurrent(origin, expected, message) {
  await origin.assertOwned();
  await Promise.all([[rootKey, expected.canonical_root], [latestKey, expected.latest_global], [controlKey, expected.control]]
    .map(async ([key, pin]) => {
      const object = await origin.head(key);
      requireThat(object.key === key && (pin ? object.exists && object.etag === pin.etag && object.bytes === pin.byte_size &&
        (!object.sha256 || object.sha256 === pin.sha256) : object.exists === false), message);
    }));
  await origin.assertOwned();
}

export async function inspectFinalGraph(origin, plan, { authority = null, proposedLatest = null, hierarchy = null, additionalDays = [] } = {}) {
  authority ??= await originAuthority(origin);
  const scheduled = plan.recovery?.verify_puts ?? plan.intended_puts;
  const latest = proposedLatest ? { key: latestKey, body: proposedLatest.body } : authority.latest;
  const roots = (proposedLatest ? parseV3Latest(latest) : authority.registry).roots;
  requireThat(authority.canonical_root.sha256 === plan.expected.root_sha256 &&
    (proposedLatest?.sha256 ?? authority.latest_global.sha256) === plan.expected.latest_sha256,
  "Committed hierarchy or latest membership differs from the approved final state");
  // The expected final root and unchanged references carry the reviewed
  // absence proof for other days. Pre-fix all-date plans lack that proof.
  hierarchy ??= await readHierarchy(origin, plan.selection, plan.writer_git_sha, authority.root,
    new Set([...plan.discovered_days, ...additionalDays]), {
      scanCommittedDays: plan.selection.all_dates && plan.canonical_day_discovery !== "all_committed_days",
    });
  requireThat(!hierarchy.removed.size && !roots.some(scope => selected(plan.selection, scope)) &&
    hierarchy.finalRoot.content_hash === plan.expected.root_content_hash &&
    roots.length === plan.expected.retained_latest_count && digest(roots) === plan.expected.retained_latest_sha256,
  "Committed hierarchy or latest membership differs from the approved final state");
  const finalPins = new Map([[rootKey, authority.canonical_root], [latestKey, authority.latest_global]]);
  const removedKeys = new Set((plan.recovery?.verify_deletes ?? plan.intended_deletes).map(entry => entry.key));
  for (const evidence of plan.retained_references) {
    const refs = hierarchy.parentRefs.get(evidence.key);
    const changed = new Set(evidence.changed_children);
    const retained = refs?.filter(ref => !changed.has(ref.manifest_key)) ?? [];
    requireThat((refs ? !removedKeys.has(evidence.key) : removedKeys.has(evidence.key)) &&
      retained.length === evidence.count && digest(retained) === evidence.sha256,
    `Retained canonical references differ: ${evidence.key}`);
  }
  for (const entry of scheduled) {
    const actual = entry.key === latestKey ? proposedLatest ?? authority.latest_global : hierarchy.readPins.get(entry.key);
    requireThat(actual?.byte_size === entry.byte_size && actual.sha256 === entry.sha256,
      `Approved final object differs: ${entry.key}`);
    if (entry.key !== latestKey || !proposedLatest) finalPins.set(entry.key, actual);
  }
  for (const [key, before] of [[rootKey, plan.predecessor.canonical_root], [latestKey, plan.predecessor.latest_global]]) {
    requireThat(scheduled.some(entry => entry.key === key) || isDeepStrictEqual(before, finalPins.get(key)),
      `Unchanged authority pin differs: ${key}`);
  }
  const { canonical_root, latest_global, control } = authority;
  return { authority: { canonical_root, latest_global, control }, finalPins, committed: hierarchy.committed,
    ...(proposedLatest ? {} : { currentPair: [authority.root, authority.latest] }) };
}

async function inspectFinalInventory(origin, plan, graph, { physical = null, discoverCleanup = false } = {}) {
  physical ??= await discoverPhysical(origin, plan.selection);
  const { selectedObjects, connectorObjects, unknown, days } = physical;
  const deletionByKey = new Map(plan.intended_deletes.map(object => [object.key, object]));
  const originalDeletes = plan.recovery?.verify_deletes ?? plan.intended_deletes;
  const outstanding = unknown.map(item => item.key);
  const present = new Set();
  const check = listed => {
    const { key, byte_size, etag, last_modified } = listed;
    const scheduled = deletionByKey.get(key);
    if (discoverCleanup && scheduled) {
      requireThat(byte_size === scheduled.byte_size && etag === scheduled.etag && last_modified === scheduled.last_modified,
        `Scheduled cleanup identity changed before cleanup: ${key}`);
      present.add(key);
    } else outstanding.push(key);
  };
  for (const row of selectedObjects.values()) check(row);
  for (const row of connectorObjects.values()) {
    if (!graph?.committed.has(row.key) || deletionByKey.has(row.key)) check(row);
  }
  const exactKeys = new Set(originalDeletes.filter(entry => ["year", "month", "day", "connector"].includes(entry.kind) &&
    !connectorObjects.has(entry.key)).map(entry => entry.key));
  for (const day of days) {
    const dayKey = buildHistoryV2DayManifestKey(canonicalRoot, day);
    if (!graph?.committed.has(dayKey)) exactKeys.add(dayKey);
  }
  for (const key of exactKeys) {
    if (discoverCleanup) {
      const row = await exactListed(origin, key);
      if (row) check(row);
    } else {
      const head = await origin.head(key);
      requireThat(head.key === key && typeof head.exists === "boolean", `Invalid absence evidence: ${key}`);
      if (head.exists) outstanding.push(key);
    }
  }
  return { outstanding: [...new Set(outstanding)].sort(compare), present };
}

function matchesFinalControl(origin, plan, authority) {
  const mode = publicationAdmission(origin, authority);
  if (plan.admission === "strict_initial_untracked") return mode === "strict_initial_untracked";
  if (plan.admission !== "tracked_strict" || mode !== "tracked_strict") return false;
  const previous = plan.publication_control;
  const current = authority.control.value;
  const changed = Boolean(plan.recovery) || plan.intended_puts.length + plan.intended_deletes.length > 0;
  return current.epoch_id === previous.epoch_id && current.baseline_proof_sha256 === previous.baseline_proof_sha256 &&
    current.revision === previous.revision + (changed ? 3 : 0) &&
    (changed || isDeepStrictEqual(authority.control.identity, plan.predecessor.control));
}

export async function verifyRetirement({ origin, envelope, approvedSha256, onVerifiedGraph }) {
  return timed(origin, "verification_ms", async () => {
    const plan = authenticateRetirementPlan(envelope, approvedSha256);
    requireThat(isDeepStrictEqual(origin.target, plan.target), "Verification target differs from the reviewed plan");
    const failures = [];
    let graph, outstanding = [], logical = false, physical = false, publication = false;
    try {
      origin.progress?.stage("verify_scoped_authority");
      const authority = await originAuthority(origin);
      const listing = await discoverPhysical(origin, plan.selection);
      graph = await inspectFinalGraph(origin, plan, { authority, additionalDays: listing.days });
      logical = true;
      ({ outstanding } = await inspectFinalInventory(origin, plan, graph, { physical: listing }));
      physical = outstanding.length === 0;
      if (!physical) failures.push("Selected or scheduled physical objects still exist");
      await assertAuthorityCurrent(origin, pins(authority), "Publication authority changed during verification");
      publication = matchesFinalControl(origin, plan, authority);
      if (!publication) failures.push(`Publication control is incompatible with the reviewed operation: ${publicationAdmission(origin, authority)}`);
    } catch (error) { failures.push(error.message); }
    if (plan.blockers.length) failures.push("The reviewed plan contains outstanding blockers");
    const ok = !failures.length && logical && physical && publication;
    if (ok) onVerifiedGraph?.(graph);
    return { ok, approved_sha256: approvedSha256, target: origin.target,
      logical_absence: logical, physical_absence: physical, retained_authority_preserved: logical,
      authority: graph ? pins(graph.authority) : null, publication_control_consistent: publication, outstanding, failures };
  });
}

// Later legitimate publications replace the approved final bodies, so this proves
// absence of the original selection against whatever authority is current now. It
// reads only, and grants no deletion authority. The original plan, not a recovery
// plan, supplies the complete approved scope.
export async function inspectSuccessorAuthority({ origin, plan }) {
  return timed(origin, "verification_ms", async () => {
    requireThat(isDeepStrictEqual(origin.target, plan.target) && !plan.recovery,
      "Successor verification requires the original retirement plan and its target");
    origin.progress?.stage("successor_authority");
    const authority = await originAuthority(origin);
    const admission = publicationAdmission(origin, authority);
    requireThat(strictAdmissions.includes(admission), `Current publication authority is not settled: ${admission}`);
    const reappeared = authority.registry.roots.filter(scope => selected(plan.selection, scope));
    requireThat(!reappeared.length, `Retired scope reappeared in the latest registry: ${reappeared.slice(0, 3).map(scopePath).join(", ")}`);
    const listing = await discoverPhysical(origin, plan.selection);
    origin.progress?.stage("successor_hierarchy");
    const hierarchy = await readHierarchy(origin, plan.selection, plan.writer_git_sha, authority.root,
      new Set([...plan.discovered_days, ...listing.days]), { scanCommittedDays: Boolean(plan.selection.all_dates) });
    requireThat(!hierarchy.removed.size, `Retired scope reappeared in the canonical hierarchy: ${
      [...hierarchy.removed.values()].slice(0, 3).map(({ scope }) => scopePath(scope)).join(", ")}`);
    // A registry entry whose day is missing from an inspected month is incoherent authority.
    const months = new Map();
    for (const [key, refs] of hierarchy.parentRefs) {
      const period = /\/year=(\d{4})\/month=(\d{2})\/manifest\.json$/.exec(key);
      if (period) months.set(`${period[1]}-${period[2]}`, new Set(refs.map(ref => ref.day_utc)));
    }
    for (const { day_utc } of authority.registry.roots) {
      const days = months.get(day_utc.slice(0, 7));
      requireThat(!days || days.has(day_utc), `Latest registry names a day absent from the canonical hierarchy: ${day_utc}`);
    }
    origin.progress?.stage("successor_physical_absence");
    const { outstanding } = await inspectFinalInventory(origin, plan, hierarchy, { physical: listing });
    requireThat(!outstanding.length, `Retired or unknown R2 objects are present: ${outstanding.slice(0, 5).join(", ")}`);
    const retiredKeys = [...new Set([...plan.intended_deletes, ...plan.missing].map(entry => entry.key))].sort(compare);
    for (const key of retiredKeys) requireThat(!hierarchy.committed.has(key), `Retired key is referenced by current authority: ${key}`);
    const retained = plan.intended_puts.filter(entry => entry.key.startsWith(`${canonicalRoot}/`)).map(({ key, stage }) => {
      const pin = hierarchy.readPins.get(key);
      requireThat(pin, `Retained manifest is no longer part of the canonical hierarchy: ${key}`);
      return { key, stage, sha256: pin.sha256, byte_size: pin.byte_size };
    }).sort(byKey);
    await assertAuthorityCurrent(origin, pins(authority), "Publication authority changed during successor verification");
    return { admission, source: { ...pins(authority), root_content_hash: hierarchy.finalRoot.content_hash },
      retained_manifests: retained,
      absence: { logical: true, physical: true, all_committed_days_scanned: Boolean(plan.selection.all_dates),
        committed_manifests_read: hierarchy.committed.size, committed_manifests_sha256: digest([...hierarchy.readPins.values()].sort(byKey)),
        retired_key_count: retiredKeys.length, retired_keys_sha256: digest(retiredKeys),
        latest_scope_count: authority.registry.roots.length } };
  });
}

export async function readRecoveryJournal(filename, sourceSha256, { allowCompleted = false } = {}) {
  const stat = await lstat(filename);
  requireThat(stat.isFile() && stat.size > 0 && stat.size <= 768 * 1024 * 1024,
    "Recovery requires a regular, bounded original retirement journal");
  const contents = createHash("sha256");
  const stream = createReadStream(filename);
  let lastByte, bytes = 0, pendingLine, header, plan, attempt, completed = false, verifiedCleanup = false;
  const completedDeletes = new Set(), readbacks = new Map();
  const deletions = new Set(), publications = new Set();
  const consume = line => {
    const record = JSON.parse(line);
    if (!header) {
      header = record;
      plan = authenticateRetirementPlan(header.plan, sourceSha256);
      requireThat(header.event === "approved_schedule" && header.journal_schema_version === 1 &&
        header.original_operation?.lock && header.original_operation.writer_git_sha === plan.writer_git_sha &&
        strictAdmissions.includes(plan.admission) && !plan.blockers.length, "Invalid retirement recovery journal header");
      for (const entry of plan.intended_deletes) deletions.add(entry.key);
      for (const entry of plan.intended_puts) publications.add(entry.key);
    } else if (record.event === "mutation_attempt") {
      attempt = record;
    } else if (record.event === "mutation_outcome") {
      requireThat(attempt && record.sequence === attempt.sequence && record.action === attempt.action &&
        isDeepStrictEqual(record.keys, attempt.keys), "Retirement journal checkpoint does not match its attempt");
      if (record.action === "delete") {
        for (const item of record.outcomes) {
          requireThat(attempt.keys.includes(item.key) && deletions.has(item.key), "Retirement journal contains an unknown deletion");
          if (item.status === "completed" && item.absent === true) completedDeletes.add(item.key);
        }
      }
      if (["put", "publish_latest"].includes(record.action) && record.readback) {
        const { key, byte_size, sha256, etag } = record.readback;
        requireThat(attempt.keys.length === 1 && attempt.keys[0] === key && publications.has(key),
          "Retirement journal contains an unknown publication readback");
        readbacks.set(key, { key, byte_size, sha256, etag });
      }
      attempt = null;
    } else if (record.event === "verified_authority") {
      if (record.before_cleanup === false) verifiedCleanup = true;
      for (const pin of [record.authority.canonical_root, record.authority.latest_global]) readbacks.set(pin.key, pin);
    } else if (record.event === "completed") {
      requireThat(allowCompleted && record.approved_sha256 === sourceSha256,
        "Retirement journal already records completion; run independent VERIFY");
      completed = true;
    }
  };
  stream.on("data", chunk => {
    bytes += chunk.length;
    lastByte = chunk.at(-1);
    contents.update(chunk);
  });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (pendingLine !== undefined) consume(pendingLine);
      pendingLine = line;
    }
    if (lastByte === 10 && pendingLine !== undefined) consume(pendingLine);
  } finally { stream.destroy(); }
  const after = await lstat(filename);
  requireThat(header && stat.dev === after.dev && stat.ino === after.ino && stat.size === bytes && stat.size === after.size &&
    stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs, "Recovery journal is incomplete or changed while reading");
  const { lock: _lock, ...operation } = header.original_operation;
  return { plan, operation, completedDeletes, readbacks, completed, verifiedCleanup, journalSha256: contents.digest("hex") };
}

async function planRecovery({ origin, recovery, writerSha, writerWorktreeSha256 }) {
  const { journal_path, source_sha256, settlement_evidence } = recovery;
  requireThat(typeof journal_path === "string" && path.isAbsolute(journal_path) && sha.test(source_sha256 ?? "") &&
    typeof settlement_evidence === "string" && settlement_evidence.trim() === settlement_evidence &&
    settlement_evidence.length > 0 && settlement_evidence.length <= 500 && /^[a-f0-9]{40}$/.test(writerSha) &&
    sha.test(writerWorktreeSha256), "Recovery requires the original plan digest, journal and reviewed settlement evidence");
  origin.progress?.stage("recovery_journal");
  const { plan: source, operation, completedDeletes, readbacks, journalSha256 } = await readRecoveryJournal(journal_path, source_sha256);
  requireThat(isDeepStrictEqual(source.target, origin.target), "Recovery journal targets a different R2 configuration");
  origin.progress?.stage("recovery_predecessor");
  const authority = await originAuthority(origin);
  const predecessor = pins(authority);
  const accepted = source.recovery?.accepted ?? {
    canonical_root: source.predecessor.canonical_root, latest_global: source.predecessor.latest_global,
  };
  const control = authority.control?.value;
  if (source.admission === "tracked_strict") {
    const prior = source.publication_control;
    requireThat(origin.tracking && control?.state === "dirty" && control.verification_mode === "strict" &&
      control.epoch_id === prior.epoch_id && control.baseline_proof_sha256 === prior.baseline_proof_sha256 &&
      isDeepStrictEqual(control.accepted, accepted) && isDeepStrictEqual(control.pending.operation, operation) &&
      control.pending.coverage.kind === "scopes" &&
      digest(control.pending.coverage.scopes) === digest([...source.coverage.scopes].sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)))) &&
      (control.pending.prepared === null ? control.revision === prior.revision + 1
        : control.revision === prior.revision + 2 && control.pending.prepared.plan_sha256 === source_sha256 &&
          control.pending.prepared.canonical_root.sha256 === source.expected.root_sha256 &&
          control.pending.prepared.latest_global.sha256 === source.expected.latest_sha256),
    "Recovery requires the exact failed operation's dirty strict control; inspect status and use VERIFY if already clean");
  } else requireThat(publicationAdmission(origin, authority) === "strict_initial_untracked",
    "Recovery requires the same untracked strict admission and an absent control object");

  const verifyPuts = source.recovery?.verify_puts ?? source.intended_puts;
  requireThat(authority.canonical_root.sha256 === source.expected.root_sha256,
    "Recovery requires the exact approved final canonical root; reconcile incomplete canonical publication separately");
  const latestIntent = verifyPuts.find(entry => entry.key === latestKey);
  let proposedLatest = null, puts = [];
  if (authority.latest_global.sha256 !== source.expected.latest_sha256) {
    requireThat(latestIntent && isDeepStrictEqual(authority.latest_global, latestIntent.before),
      "Recovery latest is neither the approved final bytes nor the strong approved predecessor");
    const artifact = updateObservationHistoryExactLeafIndexV3Latest({
      existingLatest: authority.registry.artifact, removedScopes: source.selected_latest,
    });
    requireThat(artifact.sha256 === latestIntent.sha256 && artifact.byte_size === latestIntent.byte_size,
      "Recovered latest does not match the original approved identity");
    proposedLatest = { ...artifact, body: Buffer.from(artifact.body) };
    puts = [{ ...latestIntent, body: proposedLatest.body }];
  }
  // Keep normal orphan discovery unchanged. Only prior approved keys can be
  // admitted here, with a fresh final-graph proof and exact origin identities.
  origin.progress?.stage("recovery_scoped_authority");
  const physical = await discoverPhysical(origin, source.selection);
  const graph = await inspectFinalGraph(origin, source, { authority, proposedLatest, additionalDays: physical.days });
  for (const [key, pin] of readbacks) {
    requireThat(isDeepStrictEqual(graph.finalPins.get(key), pin), `Verified publication identity changed after interruption: ${key}`);
  }
  const inventory = await inspectFinalInventory(origin, source, graph, { physical, discoverCleanup: true });
  requireThat(!inventory.outstanding.length, `Unexpected scoped object during recovery: ${inventory.outstanding[0]}`);
  const deletes = source.intended_deletes.filter(entry => inventory.present.has(entry.key));
  for (const entry of deletes) {
    requireThat(!completedDeletes.has(entry.key), `A previously verified deletion reappeared: ${entry.key}`);
    checkDeleteScope(entry, source, graph);
  }
  origin.progress?.stage("recovery_preservation");
  const archive = await readArchive(source.archive.root, source.selection, origin,
    source.archive.objects.filter(entry => entry.kind === "connector_manifest").map(entry => entry.key));
  requireThat(archive.root === source.archive.root && !archive.gaps.length &&
    isDeepStrictEqual([...archive.objects.values()].sort(byKey), source.archive.objects) &&
    isDeepStrictEqual([...archive.scopes.values()].sort((a, b) => compare(scopeId(a), scopeId(b))), source.archive.scopes),
  "Preservation archive differs from the original reviewed evidence");
  await assertAuthorityCurrent(origin, predecessor, "Recovery authority changed during planning");
  const report = {
    ...source, writer_git_sha: writerSha, writer_worktree_sha256: writerWorktreeSha256,
    predecessor, intended_puts: puts.map(({ body: _body, ...entry }) => entry), intended_deletes: deletes,
    publication_control: control ? { ...source.publication_control, revision: control.revision,
      proposed_transitions: ["begin_scoped_recovery", "prepare_origin_pair", "finish_clean_after_verified_cleanup"] } : null,
    totals: { ...source.totals, present_objects: deletes.length, present_bytes: deletes.reduce((sum, entry) => sum + entry.byte_size, 0) },
    recovery: { journal_path, source_sha256, settlement_evidence, journal_sha256: journalSha256, accepted, verify_puts: verifyPuts,
      verify_deletes: source.recovery?.verify_deletes ?? source.intended_deletes,
      already_absent_count: source.intended_deletes.length - deletes.length },
  };
  assertMutationSchedule(report);
  return { report, approvedSha256: digest(report), puts, authority, recoveryControl: authority.control };
}

export async function createJournal(directory, plan, approval, originalOperation) {
  const canonical = await realpath(directory);
  const archiveRelative = path.relative(plan.report.archive.root, canonical);
  requireThat(archiveRelative === ".." || archiveRelative.startsWith(`..${path.sep}`) || path.isAbsolute(archiveRelative),
    "Journal directory must be outside the preservation archive");
  const filename = path.join(canonical, `retirement-${plan.approvedSha256}.jsonl`);
  const file = await open(filename, "ax", 0o600);
  const append = async (event, details) => {
    await file.writeFile(JSON.stringify({ at_utc: new Date().toISOString(), event, ...details }) + "\n");
    await file.sync();
  };
  try {
    await append("approved_schedule", { journal_schema_version: 1, plan, execution_approval: approval,
      original_operation: originalOperation });
    const dir = await open(canonical, "r");
    try { await dir.sync(); } finally { await dir.close(); }
  } catch (error) {
    await file.close();
    throw new Error(`Could not establish durable operation journal at ${filename}`, { cause: error });
  }
  return { filename, append, close: () => file.close() };
}

const deleteBatchSize = 100;
const deleteProbeConcurrency = 8;

async function probeBatch(entries, probe) {
  const results = [];
  for (let offset = 0; offset < entries.length; offset += deleteProbeConcurrency) {
    results.push(...await Promise.allSettled(entries.slice(offset, offset + deleteProbeConcurrency).map(probe)));
  }
  return results;
}

function checkDeleteScope(entry, plan, graph) {
  const { key } = entry;
  const classification = classifyV3PublicationKey(key);
  requireThat(classification && !classification.prefix && key !== latestKey && key !== rootKey &&
    !graph.finalPins.has(key) && !graph.committed.has(key),
  `Cleanup key is unsupported or required by final authority: ${key}`);
  if (["year", "month", "day", "connector"].includes(entry.kind)) {
    requireThat(entry.before?.key === key && ["aggregate", "parent"].includes(classification.kind),
      `Cleanup lacks an authenticated deauthorised ancestor: ${key}`);
  } else {
    const item = scopedKey(key);
    requireThat(item?.kind === entry.kind && item.kind !== "revisioned_index" &&
      item.connector_id === plan.selection.connector_id && inDates(plan.selection, item.day_utc) &&
      (item.pollutant_code === undefined ? item.kind === "connector_manifest" : selected(plan.selection, item)),
    `Cleanup key escapes the approved removal: ${key}`);
  }
}

async function confirmDeletePredecessor(origin, entry) {
  const { key } = entry;
  const head = await origin.head(key);
  const listedModified = typeof entry.last_modified === "string" ? Date.parse(entry.last_modified) : NaN;
  const headModified = typeof head.last_modified === "string" ? Date.parse(head.last_modified) : NaN;
  // R2 LIST can include fractional seconds, while HTTP Last-Modified cannot.
  requireThat(head.exists && head.key === key && head.bytes === entry.byte_size &&
    isStrongR2Etag(head.etag) && head.etag === etagFromListing(entry) &&
    Number.isFinite(listedModified) && Number.isFinite(headModified) &&
    Math.floor(listedModified / 1000) === Math.floor(headModified / 1000),
  `Cleanup predecessor changed or disappeared: ${key}`);
  if (["parent", "aggregate"].includes(classifyV3PublicationKey(key).kind)) {
    const object = await origin.get(key);
    requireThat(samePin(object, entry.before ?? entry.body_identity), `Cleanup ancestor body changed: ${key}`);
    return object;
  }
  return null;
}

async function deleteAndVerify(origin, keys) {
  await origin.assertOwned();
  const result = await origin.deleteObjects(keys);
  await origin.assertOwned();
  const deleted = result.deleted_keys;
  const errors = result.errors;
  requireThat(Array.isArray(deleted) && Array.isArray(errors) && result.deleted_count === deleted.length,
    "R2 did not return individual deletion results");
  const byKey = new Map([...deleted.map(key => [key, null]), ...errors.map(error => [error.key, error])]);
  requireThat(byKey.size === keys.length && byKey.size === deleted.length + errors.length && keys.every(key => byKey.has(key)),
    "R2 deletion results omit, duplicate or add keys");
  const readbacks = await probeBatch(keys, key => origin.head(key));
  await origin.assertOwned();
  const outcomes = keys.map((key, index) => {
    const readback = readbacks[index];
    const error = byKey.get(key);
    const absent = readback.status === "fulfilled" && readback.value.key === key && readback.value.exists === false;
    return { key, status: error ? "failed" : absent ? "completed" : "uncertain", absent,
      ...(error ? { origin_code: error.code } : {}) };
  });
  if (outcomes.some(item => item.status !== "completed")) {
    throw Object.assign(new Error("R2 cleanup did not verify absence for every requested key"), { outcomes });
  }
  return outcomes;
}

async function publishConditional(origin, entry) {
  const result = await origin.putConditional({ key: entry.key, body: entry.body, sha256: sha256Hex(entry.body),
    content_type: "application/json", if_match: entry.before.etag });
  const object = await origin.get(entry.key);
  await origin.assertOwned();
  requireThat(isStrongR2Etag(result.etag) && result.etag === object.etag && object.body.equals(entry.body),
    `Conditional publication readback differs: ${entry.key}`);
  return publicationObjectIdentity(object, entry.key);
}

export async function applyRetirement({ origin, envelope, approvedSha256, executionApproval, journalDirectory,
  operationIdentity, lockEvidence, writerSha, writerWorktreeSha256 }) {
  const plan = authenticateRetirementPlan(envelope, approvedSha256);
  requireThat(typeof executionApproval === "string" && executionApproval.trim() === executionApproval &&
    executionApproval.length > 0 && executionApproval.length <= 500, "Explicit reviewed execution approval is required");
  requireThat(strictAdmissions.includes(plan.admission) && !plan.blockers.length,
    `Reviewed plan has unresolved blockers or lacks strict admission: ${plan.admission}`);
  requireThat(isDeepStrictEqual(plan.target, origin.target) && plan.writer_git_sha === writerSha &&
    plan.writer_worktree_sha256 === writerWorktreeSha256, "Reviewed plan target or writer revision differs");
  await origin.assertOwned();
  const fresh = await buildRetirementPlan({ origin, selection: plan.selection, archiveRoot: plan.archive.root,
    reason: plan.reason, writerSha, writerWorktreeSha256, recovery: plan.recovery });
  requireThat(fresh.approvedSha256 === approvedSha256 && !fresh.report.blockers.length,
    "Stale approved plan: exact locked revalidation changed the reviewed predecessor, archive, or schedule");
  const { puts } = fresh;
  const deletes = fresh.report.intended_deletes;
  if (!puts.length && !deletes.length && !plan.recovery) {
    const graph = fresh.authority && await inspectFinalGraph(origin, plan, {
      authority: fresh.authority, hierarchy: fresh.hierarchy,
    });
    return { ok: true, approved_sha256: approvedSha256, target: origin.target, no_op: true,
      logical_absence: true, physical_absence: true, retained_authority_preserved: true,
      ...(graph ? { authority: pins(graph.authority) } : {}), publication_control_consistent: true };
  }
  requireThat(operationIdentity?.writer_git_sha === writerSha && lockEvidence && journalDirectory,
    "APPLY requires an original lock operation and external durable journal directory");
  await origin.assertOwned();
  const journal = await createJournal(journalDirectory, { report: plan, approvedSha256 }, executionApproval,
    { ...operationIdentity, lock: lockEvidence });
  let stage = "revalidated";
  let activeKeys = [];
  let sequence = 0;
  let state = null;
  let prepared = false;
  let beginning = true;
  let closingPair;
  const putConditional = async request => {
    await origin.assertOwned();
    if (beginning) requireThat(request.key === controlKey && request.if_match === plan.predecessor.control.etag,
      "Tracked publication control predecessor changed before dirty admission");
    if (stage === "finish_clean") requireThat(isDeepStrictEqual(JSON.parse(request.body).accepted, closingPair),
      "Strict control closure differs from the verified final authority");
    return origin.putConditional(request);
  };
  const enter = async next => {
    stage = next;
    origin.progress?.stage(next);
    activeKeys = [];
    await journal.append("stage", { stage });
  };
  const mutation = async (action, keys, run) => {
    activeKeys = keys;
    const checkpoint = { sequence: ++sequence, stage, action, keys };
    await origin.assertOwned();
    await journal.append("mutation_attempt", checkpoint);
    let result;
    try {
      await origin.assertOwned();
      result = await run();
      await origin.assertOwned();
    } catch (error) {
      const failed = ["R2_PRECONDITION_FAILED", "R2_SERVICE_FAILURE"].includes(error.code);
      await journal.append("mutation_outcome", { ...checkpoint, error: error.message,
        outcomes: error.outcomes ?? keys.map(key => ({ key, status: failed ? "failed" : "uncertain" })) });
      throw error;
    }
    await journal.append("mutation_outcome", { ...checkpoint,
      outcomes: Array.isArray(result) ? result : keys.map(key => ({ key, status: "completed" })),
      ...(action === "put" || action === "publish_latest" ? { readback: result } : {}),
      ...(action === "finish_clean_control" ? { readback: result.identity } : {}) });
    activeKeys = [];
    return result;
  };
  const prepare = async latest => {
    if (!state) return;
    const root = await origin.get(rootKey);
    const canonical_root = publicationObjectIdentity(root, rootKey);
    requireThat(canonical_root.sha256 === plan.expected.root_sha256, "Canonical root differs before latest preparation");
    await mutation("prepare_control", [controlKey], () => state.prepare({ canonical_root, latest_global: latest,
      plan_sha256: approvedSha256, authorizedChanges: new Set(plan.selected_latest.map(entry => entry.key)) }));
    prepared = true;
  };
  try {
    await timed(origin, "publication_ms", async () => {
      await enter("publication");
      await assertAuthorityCurrent(origin, plan.predecessor, "Approved predecessor changed after durable journal creation");
      if (plan.admission === "tracked_strict") {
        state = createV3PublicationState({ r2: {}, assertOwned: origin.assertOwned, assertMutationOwnership: true,
          getObject: ({ key }) => origin.get(key), putConditional });
        if (plan.recovery) {
          await mutation("begin_scoped_recovery", [controlKey], () =>
            state.beginScopedRecovery(fresh.recoveryControl, operationIdentity, plan.predecessor));
        } else await mutation("begin_dirty_control", [controlKey], () => state.begin(operationIdentity, plan.coverage));
      }
      beginning = false;
      for (const entry of puts) {
        activeKeys = [entry.key];
        if (entry.key === latestKey && state) {
          const artifact = { key: entry.key, body: entry.body, sha256: sha256Hex(entry.body), byte_size: entry.body.length };
          await prepare(artifact);
          await mutation("publish_latest", [entry.key], () => state.publishLatest(artifact));
        } else {
          const write = () => publishConditional(origin, entry);
          if (state) {
            const current = await origin.get(entry.key);
            requireThat(samePin(current, entry.before), `Publication predecessor changed: ${entry.key}`);
            await mutation("put", [entry.key], () => state.mutate([entry.key], write, { body: entry.body, predecessor: current }));
          } else await mutation(entry.key === latestKey ? "publish_latest" : "put", [entry.key], write);
        }
        origin.progress?.advance("keys_processed");
      }
      if (state && !prepared) {
        const head = await origin.head(latestKey);
        requireThat(head.exists && head.key === latestKey && head.etag === plan.predecessor.latest_global.etag &&
          head.bytes === plan.predecessor.latest_global.byte_size, "Unchanged latest predecessor drifted");
        await prepare({ ...plan.predecessor.latest_global, body: fresh.authority.latest.body });
      }
    });

    await enter("pre_cleanup_verification");
    const graph = await timed(origin, "verification_ms", async () => {
      const graph = await inspectFinalGraph(origin, plan);
      await assertAuthorityCurrent(origin, pins(graph.authority), "Authority changed during pre-cleanup verification");
      if (state) {
        const control = graph.authority.control?.value;
        requireThat(control?.state === "dirty" && control.verification_mode === "strict" &&
          control.epoch_id === plan.publication_control.epoch_id && control.revision === plan.publication_control.revision + 2 &&
          control.pending.prepared?.plan_sha256 === approvedSha256 && isDeepStrictEqual(control.pending.operation, operationIdentity),
        "Dirty prepared control no longer covers the original operation");
      } else requireThat(!graph.authority.control, "Control appeared during untracked retirement");
      return graph;
    });
    await journal.append("verified_authority", { authority: pins(graph.authority), before_cleanup: true });

    await enter("physical_cleanup");
    await timed(origin, "cleanup_ms", async () => {
      for (let offset = 0; offset < deletes.length;) {
        const category = cleanupStage(deletes[offset]);
        const batch = [];
        while (offset < deletes.length && cleanupStage(deletes[offset]) === category && batch.length < deleteBatchSize) {
          batch.push(deletes[offset++]);
        }
        const keys = batch.map(entry => entry.key);
        activeKeys = keys;
        await origin.assertOwned();
        for (const entry of batch) checkDeleteScope(entry, plan, graph);
        const probes = await probeBatch(batch, entry => confirmDeletePredecessor(origin, entry));
        const failed = probes.find(probe => probe.status === "rejected");
        if (failed) throw failed.reason;
        await origin.assertOwned();
        const remove = () => deleteAndVerify(origin, keys);
        if (state && probes[0].value) {
          // Check every parent's removal delta against frozen coverage before the
          // shared mutation gate admits the exact-key batch.
          for (const [index, key] of keys.entries()) await state.assertParentDelta(key, null, probes[index].value);
        }
        await mutation("delete", keys, state ? () => state.mutate(keys, remove) : remove);
        origin.progress?.advance("keys_processed", keys.length);
      }
    });

    await enter("final_verification");
    const authority = await timed(origin, "verification_ms", async () => {
      const inventory = await inspectFinalInventory(origin, plan, graph);
      requireThat(!inventory.outstanding.length, `Cleanup verification failed: ${inventory.outstanding[0]}`);
      await assertAuthorityCurrent(origin, pins(graph.authority), "Authority changed during physical cleanup");
      return graph.authority;
    });
    await journal.append("verified_authority", { authority: pins(authority), before_cleanup: false });
    if (state) {
      await enter("finish_clean");
      closingPair = { canonical_root: authority.canonical_root, latest_global: authority.latest_global };
      for (const object of graph.currentPair) state.observe(object);
      const finished = await mutation("finish_clean_control", [controlKey], () => state.finish({ requireObserved: true }));
      const final = { ...authority, control: finished };
      requireThat(matchesFinalControl(origin, plan, final), "Final clean control differs from the approved operation");
    }
    await origin.assertOwned();
    await journal.append("completed", { approved_sha256: approvedSha256 });
    return { ok: true, approved_sha256: approvedSha256, target: origin.target, journal_path: journal.filename,
      published: puts.length, deleted: deletes.length, logical_absence: true, physical_absence: true,
      retained_authority_preserved: true, publication_control_consistent: true };
  } catch (error) {
    try {
      await journal.append("failed", { stage, active_keys: activeKeys, error: error.message,
        recovery: "Continue maintenance exclusion and review settled outcomes against the journal before further mutation" });
    } catch (journalError) {
      throw new Error(`${error.message}; journal checkpoint failed: ${journalError.message} (${journal.filename})`, { cause: error });
    }
    throw new Error(`${error.message} (retirement journal: ${journal.filename})`, { cause: error });
  } finally { await journal.close(); }
}

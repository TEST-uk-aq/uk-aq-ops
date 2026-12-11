#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

import { getObservationHistoryGeneration, resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import {
  assertScopedRootDescriptor, createV3PublicationState, publicationObjectIdentity,
  publicationTrackingEnabled, v3PublicationOperation,
} from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import {
  DEFAULT_OBSERVATION_HISTORY_ALIGNED_SOURCE_INDEX_V3_ROOT, encodeObservationHistoryIndexV3Json,
  OBSERVATION_HISTORY_EXACT_LEAF_MANIFEST_KIND_V3, scopedRootDescriptor, updateObservationHistoryExactLeafIndexV3Latest,
} from "../../workers/shared/uk_aq_observation_history_exact_leaf_index_v3.mjs";
import { verifyObservationHistoryV3UnlistedScope } from "../../workers/shared/uk_aq_observation_history_operational_writer_v3.mjs";
import { verifyObservationHistoryV3ExternalReferences } from "../../workers/shared/uk_aq_observation_history_steady_state_writer_v3.mjs";
import {
  buildHistoryV2ConnectorManifestKey, buildHistoryV2DayManifestKey, buildHistoryV2PollutantManifestKey,
} from "../../workers/shared/uk_aq_r2_history_canonical.mjs";
import { validateCanonicalHistoryV2Manifest } from "../../workers/shared/uk_aq_r2_history_manifest_validation.mjs";
import {
  serializeR2HistoryV2ObservationsAggregateManifest, validateR2HistoryV2ObservationsAggregateManifest,
} from "../../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";
import { resolveR2HistoryIndexConfig } from "../../workers/shared/uk_aq_r2_history_index.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import { hasRequiredR2Config, r2GetObject, sha256Hex } from "../../workers/shared/r2_sigv4.mjs";
import {
  crossCheckExactV3RegistryCatalogue, inspectExactV3PollutantManifestCatalogueEntry,
} from "../backup_r2/uk_aq_plan_sos_light_v3_observation_metadata.mjs";

const generation = getObservationHistoryGeneration("v3");
const prefix = generation.observations_prefix;
const owner = "v3_publication_authority";
const noDelta = { affected_scope_ids: new Set(), removed_scope_ids: new Set() };
const sha = /^[a-f0-9]{64}$/;
const historyAuditCommand = "verify-history-and-invalidate";
const originUnavailable = "V3_HISTORY_ORIGIN_UNAVAILABLE";

function matches(scope, declared) {
  return declared.day_utc === scope.day_utc &&
    (declared.connector_id === undefined || declared.connector_id === scope.connector_id) &&
    (declared.pollutant_code === undefined || declared.pollutant_code === scope.pollutant_code);
}

// Walk committed parent references, never a flat LIST of potentially orphaned objects.
async function readCanonicalCatalogue({ getObject, authority, coverage }) {
  const affected = candidate => !coverage || coverage.some(declared =>
    candidate.day_utc === declared.day_utc && (candidate.connector_id === undefined ||
      declared.connector_id === undefined || candidate.connector_id === declared.connector_id));
  const aggregate = async (key, level, hash, pinned) => {
    const object = await getObject({ key });
    const body = object.body;
    const value = validateR2HistoryV2ObservationsAggregateManifest(JSON.parse(body), { basePrefix: prefix });
    if (object.key !== key || (pinned && !isDeepStrictEqual(publicationObjectIdentity(object, key), pinned)) ||
        value.kind !== `uk_aq_observations_${level}_manifest` ||
        (hash && value.content_hash !== hash) ||
        !serializeR2HistoryV2ObservationsAggregateManifest(value, { basePrefix: prefix }).equals(body)) {
      throw new Error(`Canonical aggregate authority disagrees: ${key}`);
    }
    return value;
  };
  const manifest = async (reference, kind, fields) => {
    const object = await getObject({ key: reference.manifest_key });
    if (object.key !== reference.manifest_key) throw new Error("Canonical origin key differs from its reference");
    const value = JSON.parse(object.body);
    validateCanonicalHistoryV2Manifest(value, { manifest_kind: kind, domain: "observations", ...fields,
      manifest_key: reference.manifest_key });
    if (value.manifest_hash !== reference.manifest_hash) throw new Error(`Canonical child identity differs: ${object.key}`);
    return { value, object };
  };
  const children = (value, field, identifier) => {
    const refs = value[field];
    if (!Array.isArray(refs) || !isDeepStrictEqual(refs, value.child_manifests) ||
        new Set(refs.map(item => item[identifier])).size !== refs.length) {
      throw new Error(`Ambiguous canonical membership: ${value.manifest_key}`);
    }
    return refs;
  };
  const entries = [];
  const by_scope = new Map();
  const root = await aggregate(generation.observations_root_key, "root", null, authority.canonical_root);
  for (const yearRef of root.children) {
    if (coverage && !coverage.some(item => Number(item.day_utc.slice(0, 4)) === yearRef.year)) continue;
    const year = await aggregate(yearRef.manifest_key, "year", yearRef.content_hash);
    if (year.year !== yearRef.year) throw new Error(`Canonical year disagrees: ${yearRef.manifest_key}`);
    for (const monthRef of year.children) {
      if (coverage && !coverage.some(item => item.day_utc.startsWith(`${yearRef.year}-${monthRef.month}-`))) continue;
      const month = await aggregate(monthRef.manifest_key, "month", monthRef.content_hash);
      if (month.year !== yearRef.year || month.month !== monthRef.month) {
        throw new Error(`Canonical month disagrees: ${monthRef.manifest_key}`);
      }
      for (const dayRef of month.children) {
        const day_utc = dayRef.day_utc;
        if (!affected({ day_utc })) continue;
        const { value: day } = await manifest(dayRef, "day", { day_utc });
        for (const connectorRef of children(day, "connector_manifests", "connector_id")) {
          const connector_id = connectorRef.connector_id;
          if (!affected({ day_utc, connector_id })) continue;
          if (connectorRef.manifest_key !== buildHistoryV2ConnectorManifestKey(prefix, day_utc, connector_id)) {
            throw new Error("Noncanonical connector manifest key");
          }
          const { value: connector } = await manifest(connectorRef, "connector", { day_utc, connector_id });
          for (const descriptor of children(connector, "pollutant_manifests", "pollutant_code")) {
            const pollutant_code = descriptor.pollutant_code;
            const scope = { day_utc, connector_id, pollutant_code };
            if (coverage && !coverage.some(declared => matches(scope, declared))) continue;
            const key = buildHistoryV2PollutantManifestKey(prefix, day_utc, connector_id, pollutant_code);
            if (descriptor.manifest_key !== key) throw new Error("Noncanonical pollutant manifest key");
            const { object } = await manifest(descriptor, "pollutant", scope);
            const entry = inspectExactV3PollutantManifestCatalogueEntry({ manifestKey: key, manifestObject: object });
            if (by_scope.has(entry.scope_id)) throw new Error(`Duplicate canonical scope: ${key}`);
            const evidence = { scope, scope_id: entry.scope_id, key, descriptor, summary: entry.summary,
              canonical_source: { ...entry.identity, manifest_hash: entry.manifest.manifest_hash,
                row_count: entry.summary.row_count, observation_content_hash: entry.manifest.observation_content_hash } };
            entries.push(evidence);
            by_scope.set(entry.scope_id, evidence);
          }
        }
      }
    }
  }
  const roots = authority.registry.roots.filter(item => !coverage || coverage.some(declared => matches(item, declared)));
  return { entries, by_scope, roots };
}

async function verifySchema1SourceChain({ getObject, entry, reference, object }) {
  const scoped = assertScopedRootDescriptor(object, reference);
  const assertFormat = (payload, key, kind) => {
    if (payload?.schema_version !== 1 || payload.kind !== kind || payload.index_generation !== "v3" ||
        payload.key !== key || payload.domain !== "observations" ||
        Object.entries(entry.scope).some(([field, value]) => payload[field] !== value)) {
      throw new Error(`Incompatible schema-1 observation scope: ${key}`);
    }
  };
  assertFormat(scoped, reference.key, OBSERVATION_HISTORY_EXACT_LEAF_MANIFEST_KIND_V3);
  const alignedKey = reference.key.replace(generation.observations_timeseries_index_prefix,
    DEFAULT_OBSERVATION_HISTORY_ALIGNED_SOURCE_INDEX_V3_ROOT);
  const aligned = await getObject({ key: alignedKey });
  if (!isDeepStrictEqual(publicationObjectIdentity(aligned, alignedKey, false), scoped.source_aligned_scoped_manifest)) {
    throw new Error(`Exact scoped root has a contradictory aligned source: ${alignedKey}`);
  }
  const payload = JSON.parse(aligned.body);
  assertFormat(payload, alignedKey, "observation_timeseries_aligned_source_manifest");
  if (!aligned.body.equals(Buffer.from(encodeObservationHistoryIndexV3Json(payload))) ||
      !isDeepStrictEqual(payload.canonical_source_manifest, entry.canonical_source)) {
    throw new Error(`Aligned source does not authenticate the committed canonical pollutant manifest: ${alignedKey}`);
  }
}

function pairMatches(accepted, authority) {
  return Boolean(accepted && isDeepStrictEqual(accepted.canonical_root, authority.canonical_root) &&
    isDeepStrictEqual(accepted.latest_global, authority.latest_global));
}

export async function verifyBaseline({ state, getObject, prior, settlement, scoped = false, audit = false }) {
  const authority = await state.pin();
  const accepted = prior?.value?.accepted;
  const pending = prior?.value?.pending;
  const currentMatchesAccepted = pairMatches(accepted, authority);
  if (audit && !currentMatchesAccepted) throw new Error("Historical authority differs from the accepted origin pair");
  if (prior && (prior.value?.state !== "clean" || !currentMatchesAccepted) && !settlement && !audit) {
    throw new Error("Unresolved state requires a reviewed reference proving settled or isolated previous writes");
  }
  const allowed = [accepted, pending?.prepared].filter(Boolean);
  const matchesIdentity = (expected, current) => expected.sha256 === current.sha256 &&
    expected.byte_size === current.byte_size && (!expected.etag || expected.etag === current.etag);
  const scopedClosure = pending?.coverage.kind === "scopes" && accepted &&
    allowed.some(pair => matchesIdentity(pair.canonical_root, authority.canonical_root)) &&
    allowed.some(pair => matchesIdentity(pair.latest_global, authority.latest_global));
  const knownScopes = scopedClosure ? pending.coverage.scopes : null;
  if (scoped && (!knownScopes || !settlement)) {
    throw new Error("Scoped recovery requires settled, complete coverage and recognised predecessor or prepared identities");
  }
  const coverage = scoped ? knownScopes : null;
  const verifyAllClosures = !audit && !knownScopes &&
    (!currentMatchesAccepted || prior?.value?.state !== "clean" || Boolean(settlement));
  const closureEntries = knownScopes ? (entry => knownScopes.some(declared => matches(entry.scope, declared)))
    : () => verifyAllClosures;
  const catalogue = await readCanonicalCatalogue({ getObject, authority, coverage });
  let verifiedAbsentScopes = 0;
  for (const declared of knownScopes ?? []) {
    if (catalogue.entries.some(entry => matches(entry.scope, declared))) continue;
    const { day_utc: day, connector_id: connector, pollutant_code: pollutant } = declared;
    const key = pollutant ? buildHistoryV2PollutantManifestKey(prefix, day, connector, pollutant)
      : connector ? buildHistoryV2ConnectorManifestKey(prefix, day, connector)
        : buildHistoryV2DayManifestKey(prefix, day);
    try {
      const object = await getObject({ key });
      if (object?.exists !== false) throw new Error(`Declared scope has a canonical manifest outside the committed catalogue: ${key}`);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    verifiedAbsentScopes++;
  }
  let proposed = null;
  const rootByScope = new Map(catalogue.roots.map(root => [
    `${root.day_utc}\u0000${root.connector_id}\u0000${root.pollutant_code}`, root,
  ]));
  const replacements = [];
  let closureCount = 0;
  for (const entry of catalogue.entries.filter(closureEntries)) {
    const current = rootByScope.get(entry.scope_id);
    if (!current) throw new Error("Recovery found missing registry scope; use the separately reviewed add-only repair");
    const { artifact } = await verifyObservationHistoryV3UnlistedScope({
      scope: entry.scope, descriptor: entry.descriptor, getObject, observationsPrefix: prefix,
      indexRoot: generation.observations_timeseries_index_prefix,
    });
    const verified = scopedRootDescriptor(artifact);
    if (!isDeepStrictEqual(current, verified)) {
      if (!scoped) throw new Error(`Rebaseline found a stale registry descriptor; reconcile the scope before acceptance: ${current.key}`);
      replacements.push(artifact);
      rootByScope.set(entry.scope_id, verified);
    }
    closureCount++;
  }
  if (replacements.length) proposed = updateObservationHistoryExactLeafIndexV3Latest({
    existingLatest: authority.registry.artifact, replacementScopedManifests: replacements,
  });
  catalogue.roots = [...rootByScope.values()];
  crossCheckExactV3RegistryCatalogue({ registryRoots: catalogue.roots, finalCatalogue: catalogue, delta: noDelta });
  const byKey = new Map(catalogue.entries.map(entry => {
    const reference = rootByScope.get(entry.scope_id);
    return [reference.key, { entry, reference }];
  }));
  const verified = await verifyObservationHistoryV3ExternalReferences({
    references: catalogue.roots,
    getObject: async ({ key }) => {
      const object = await getObject({ key });
      await verifySchema1SourceChain({ getObject, ...byKey.get(key), object });
      return object;
    },
    reuseEvidence: false,
  });
  if (verified.has_failure) {
    const confirmed = audit && verified.failures.find(({ error }) => error.code !== originUnavailable);
    throw confirmed ? confirmed.error : verified.failure;
  }
  const { registry, ...pair } = authority;
  if (audit && !pairMatches(pair, await state.pin())) throw new Error("Historical origin pair changed during verification");
  const proof = {
    mode: audit ? "historical_verification" : scoped ? "scoped_recovery" : "full_baseline",
    predecessor_state_sha256: prior?.identity.sha256 ?? null,
    settlement_evidence: settlement ?? null,
    ...pair,
    verified_scoped_roots: verified.evidence_by_key.size,
    verified_canonical_scopes: catalogue.entries.length,
    verified_affected_closures: closureCount,
    verified_absent_declared_scopes: verifiedAbsentScopes,
    closure_coverage: knownScopes ? "declared_scopes" : verifyAllClosures ? "generation" : "none",
    scope_coverage: coverage,
    proposed_latest_sha256: proposed?.sha256 ?? null,
  };
  return { proof, authority, proposed, digest: sha256Hex(JSON.stringify(proof)) };
}

export async function verifyHistoricalAuthority({ state, getObject, prior, operationIdentity }) {
  try {
    const verification = await verifyBaseline({ state, getObject, prior, audit: true });
    return { status: "verified", ...verification.proof, history_verification_sha256: verification.digest };
  } catch (error) {
    if (error.code === originUnavailable) {
      throw new Error(`${error.message}; keep writer exclusion in force pending verification or explicit invalidation`, { cause: error });
    }
    const invalidated = await state.invalidate(prior, await operationIdentity(), { kind: "generation" },
      `Historical verification: ${error.message}`.slice(0, 500));
    return { status: "invalidated", finding: error.message, publication_state: invalidated };
  }
}

export async function main({ argv = process.argv.slice(2), env = process.env } = {}) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    "approved-sha256": { type: "string" }, "settlement-evidence": { type: "string" },
    "activation-evidence": { type: "string" }, "history-verification-sha256": { type: "string" },
    "verify-and-activate": { type: "boolean" }, reason: { type: "string" },
    scope: { type: "string", multiple: true }, help: { type: "boolean" },
  } });
  const [command] = positionals;
  if (values.help) {
    console.log("Usage: status|plan-baseline|accept-baseline|plan-recovery|accept-recovery|verify-history-and-invalidate|invalidate|strict|incremental [--approved-sha256 SHA] [--settlement-evidence REF] [--activation-evidence REF] [--history-verification-sha256 SHA | --verify-and-activate] [--reason TEXT] [--scope YYYY-MM-DD[/CONNECTOR[/POLLUTANT]]]");
    return;
  }
  if (positionals.length !== 1 || !["status", "plan-baseline", "accept-baseline", "plan-recovery",
    "accept-recovery", "invalidate", "strict", "incremental", historyAuditCommand].includes(command)) {
    throw new Error("Use --help for supported operations");
  }
  if (values["verify-and-activate"] && (command !== "incremental" || values["history-verification-sha256"] !== undefined)) {
    throw new Error("--verify-and-activate is only valid for incremental without --history-verification-sha256");
  }
  if (resolveObservationHistoryGeneration(env).version !== "v3") throw new Error("Publication management requires selected v3 history");
  const { r2 } = resolveR2HistoryIndexConfig(env);
  if (!hasRequiredR2Config(r2)) throw new Error("Publication management requires selected R2 credentials");
  const settlement = values["settlement-evidence"]?.trim();
  const runId = randomUUID();
  const result = await withHistoryWriterClient(env.SUPABASE_DB_URL || env.DATABASE_URL, client =>
    withObservationsGlobalOperationLock({ client, owner, runId }, async (_identity, lock) => {
      const assertOwned = () => lock.assertOwned();
      const getObject = async ({ key }) => {
        await assertOwned();
        try {
          return await r2GetObject({ r2, key, accept_encoding_identity: true });
        } catch (error) {
          if (error.status === 404) throw error;
          throw Object.assign(new Error(`Cannot confirm historical origin for ${key}: ${error.message}`, { cause: error }),
            { code: originUnavailable, status: error.status });
        }
      };
      const state = createV3PublicationState({ r2, assertOwned, getObject });
      const prior = await state.inspect({ acceptMalformed: true });
      if (command === "status") return { status: prior ? prior.value?.state ?? "unknown" : "absent", publication_state: prior };
      const approved = values["approved-sha256"];
      const operatorIdentity = async () => v3PublicationOperation({ owner, runId, nonce: `${runId}:${await lock.assertOwned()}`,
        writerGitSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("../..", import.meta.url), encoding: "utf8" }).trim() });

      if (command.startsWith("plan-") || command.startsWith("accept-")) {
        const baseline = await verifyBaseline({
          state, prior, settlement, scoped: command.endsWith("recovery"),
          getObject,
        });
        if (command.startsWith("plan-")) return { ...baseline.proof, plan_sha256: baseline.digest };
        if (approved !== baseline.digest) throw new Error("Fresh locked verification differs from the approved proof digest");
        if (command === "accept-recovery") {
          const scopedState = createV3PublicationState({ r2, assertOwned: () => lock.assertOwned() });
          await scopedState.beginScopedRecovery(prior, await operatorIdentity(), baseline.authority);
          await scopedState.prepare({ canonical_root: baseline.authority.canonical_root,
            latest_global: baseline.proposed ?? baseline.authority.latest_global,
            plan_sha256: baseline.digest });
          if (baseline.proposed) await scopedState.publishLatest(baseline.proposed);
          return await scopedState.finish();
        }
        return await state.acceptBaseline(prior, baseline.authority, baseline.digest);
      }
      if (command === historyAuditCommand) {
        if (!publicationTrackingEnabled(env) || prior?.value?.state !== "clean" || approved !== prior.identity.sha256) {
          throw new Error("Historical verification requires active tracking and explicit approval of the current clean control SHA-256");
        }
        return await verifyHistoricalAuthority({ state, getObject, prior, operationIdentity: operatorIdentity });
      }
      if (command === "invalidate") {
        if (prior ? approved !== prior.identity.sha256 : approved !== "absent") {
          throw new Error("Explicitly approve the current control identity (or absent) before invalidation");
        }
        const scopes = (values.scope ?? []).map(value => {
          const parts = value.split("/");
          if (parts.length > 3 || parts.some(part => !part)) throw new Error("Invalid scope declaration");
          const [day_utc, id, pollutant_code] = parts;
          return { day_utc, ...(id === undefined ? {} : { connector_id: Number(id) }),
            ...(pollutant_code === undefined ? {} : { pollutant_code }) };
        });
        return await state.invalidate(prior, await operatorIdentity(), scopes.length && prior?.value?.accepted
          ? { kind: "scopes", scopes } : { kind: "generation" }, values.reason?.trim());
      }
      if (!sha.test(approved ?? "") || approved !== prior?.identity.sha256) {
        throw new Error("Verification mode change requires the approved current control SHA-256");
      }
      if (command === "incremental") {
        const activation = values["activation-evidence"]?.trim();
        const reviewedHistory = values["history-verification-sha256"];
        const singlePass = values["verify-and-activate"] === true;
        if (!publicationTrackingEnabled(env) || prior?.value?.state !== "clean" || !activation ||
            (!singlePass && !sha.test(reviewedHistory ?? ""))) {
          throw new Error("Incremental approval requires fleet tracking, clean authority, operator approval and reviewed historical verification or explicit --verify-and-activate");
        }
        if (singlePass) {
          const verification = await verifyHistoricalAuthority({ state, getObject, prior, operationIdentity: operatorIdentity });
          if (verification.status !== "verified") return verification;
          const activated = await state.setVerification(prior, command, JSON.stringify({
            operator_approval: activation, history_verification_sha256: verification.history_verification_sha256,
          }));
          return { ...verification, status: "activated", publication_state: activated };
        }
        const verification = await verifyBaseline({ state, getObject, prior, audit: true });
        if (verification.digest !== reviewedHistory) throw new Error("Current historical verification differs from the approved proof");
        return await state.setVerification(prior, command, JSON.stringify({
          operator_approval: activation, history_verification_sha256: reviewedHistory,
        }));
      }
      return await state.setVerification(prior, "strict");
    }), { applicationName: owner });
  console.log(JSON.stringify(result, null, 2));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => {
    if (result?.status === "invalidated") process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

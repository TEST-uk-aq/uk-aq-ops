#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

import { getObservationHistoryGeneration, resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import {
  assertScopedRootDescriptor, createV3PublicationState, publicationTrackingEnabled, v3PublicationOperation,
} from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { updateObservationHistoryExactLeafIndexV3Latest, scopedRootDescriptor } from "../../workers/shared/uk_aq_observation_history_exact_leaf_index_v3.mjs";
import { verifyObservationHistoryV3UnlistedScope } from "../../workers/shared/uk_aq_observation_history_operational_writer_v3.mjs";
import { verifyObservationHistoryV3ExternalReferences } from "../../workers/shared/uk_aq_observation_history_steady_state_writer_v3.mjs";
import { buildHistoryV2ConnectorManifestKey, buildHistoryV2PollutantManifestKey } from "../../workers/shared/uk_aq_r2_history_canonical.mjs";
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
  const aggregate = async (key, level, hash) => {
    const object = await getObject({ key });
    const body = object.body;
    const value = validateR2HistoryV2ObservationsAggregateManifest(JSON.parse(body), { basePrefix: prefix });
    if (object.key !== key || value.kind !== `uk_aq_observations_${level}_manifest` ||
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
  const root = await aggregate(generation.observations_root_key, "root");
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
            const evidence = { ...entry, descriptor, manifest_object: undefined, manifest: undefined };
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

async function verifyBaseline({ state, getObject, prior, settlement, scoped }) {
  const authority = await state.pin();
  let coverage = null;
  if (scoped) {
    const pending = prior?.value?.pending;
    if (!settlement || !pending || pending.coverage.kind !== "scopes" || !prior.value.accepted) {
      throw new Error("Scoped recovery requires complete declared coverage and positive settlement evidence");
    }
    const allowed = [prior.value.accepted, pending.prepared].filter(Boolean);
    const matchesIdentity = (expected, current) => expected.sha256 === current.sha256 &&
      expected.byte_size === current.byte_size && (!expected.etag || expected.etag === current.etag);
    if (!allowed.some(pair => matchesIdentity(pair.canonical_root, authority.canonical_root)) ||
        !allowed.some(pair => matchesIdentity(pair.latest_global, authority.latest_global))) {
      throw new Error("Origin is neither the accepted predecessor nor the prepared target; reconcile history or rebaseline");
    }
    coverage = pending.coverage.scopes;
  }
  const catalogue = await readCanonicalCatalogue({ getObject, authority, coverage });
  let proposed = null;
  if (coverage) {
    // Recovery derives current exact scope bytes from committed canonical authority.
    // A missing registry member remains the separate, strict add-only repair.
    const rootByScope = new Map(catalogue.roots.map(root => [
      `${root.day_utc}\u0000${root.connector_id}\u0000${root.pollutant_code}`, root,
    ]));
    const replacements = [];
    const verifiedRoots = [];
    for (const { scope, scope_id, descriptor } of catalogue.entries) {
      const current = rootByScope.get(scope_id);
      if (!current) throw new Error("Recovery found missing registry scope; use the separately reviewed add-only repair");
      const { artifact } = await verifyObservationHistoryV3UnlistedScope({
        scope, descriptor, getObject, observationsPrefix: prefix,
        indexRoot: generation.observations_timeseries_index_prefix,
      });
      const verified = scopedRootDescriptor(artifact);
      if (!isDeepStrictEqual(current, verified)) replacements.push(artifact);
      verifiedRoots.push(verified);
    }
    if (verifiedRoots.length !== catalogue.roots.length) throw new Error("Current latest retains a scope absent from canonical authority");
    catalogue.roots = verifiedRoots;
    if (replacements.length) proposed = updateObservationHistoryExactLeafIndexV3Latest({
      existingLatest: authority.registry.artifact, replacementScopedManifests: replacements,
    });
  }
  crossCheckExactV3RegistryCatalogue({ registryRoots: catalogue.roots, finalCatalogue: catalogue, delta: noDelta });
  const byKey = new Map(catalogue.roots.map(root => [root.key, root]));
  const verified = await verifyObservationHistoryV3ExternalReferences({
    references: catalogue.roots,
    getObject: async ({ key }) => {
      const object = await getObject({ key });
      assertScopedRootDescriptor(object, byKey.get(key));
      return object;
    },
    reuseEvidence: false,
  });
  if (verified.has_failure) throw verified.failure;
  const { registry, ...pair } = authority;
  const proof = {
    mode: scoped ? "scoped_recovery" : "full_baseline",
    predecessor_state_sha256: prior?.identity.sha256 ?? null,
    settlement_evidence: settlement ?? null,
    ...pair,
    verified_scoped_roots: verified.evidence_by_key.size,
    verified_canonical_scopes: catalogue.entries.length,
    scope_coverage: coverage,
    proposed_latest_sha256: proposed?.sha256 ?? null,
  };
  return { proof, authority, proposed, digest: sha256Hex(JSON.stringify(proof)) };
}

export async function main({ argv = process.argv.slice(2), env = process.env } = {}) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    "approved-sha256": { type: "string" }, "settlement-evidence": { type: "string" },
    "activation-evidence": { type: "string" }, reason: { type: "string" },
    scope: { type: "string", multiple: true }, help: { type: "boolean" },
  } });
  const [command] = positionals;
  if (values.help) {
    console.log("Usage: status|plan-baseline|accept-baseline|plan-recovery|accept-recovery|invalidate|strict|incremental [--approved-sha256 SHA] [--settlement-evidence REF] [--activation-evidence REF] [--reason TEXT] [--scope YYYY-MM-DD[/CONNECTOR[/POLLUTANT]]]");
    return;
  }
  if (positionals.length !== 1 || !["status", "plan-baseline", "accept-baseline", "plan-recovery",
    "accept-recovery", "invalidate", "strict", "incremental"].includes(command)) throw new Error("Use --help for supported operations");
  if (resolveObservationHistoryGeneration(env).version !== "v3") throw new Error("Publication management requires selected v3 history");
  const { r2 } = resolveR2HistoryIndexConfig(env);
  if (!hasRequiredR2Config(r2)) throw new Error("Publication management requires selected R2 credentials");
  const settlement = values["settlement-evidence"]?.trim();
  const runId = randomUUID();
  const result = await withHistoryWriterClient(env.SUPABASE_DB_URL || env.DATABASE_URL, client =>
    withObservationsGlobalOperationLock({ client, owner, runId }, async (_identity, lock) => {
      const state = createV3PublicationState({ r2, assertOwned: () => lock.assertOwned() });
      const prior = await state.inspect({ acceptMalformed: true });
      if (command === "status") return { status: prior ? prior.value?.state ?? "unknown" : "absent", publication_state: prior };
      const approved = values["approved-sha256"];
      const operatorIdentity = async () => v3PublicationOperation({ owner, runId, nonce: `${runId}:${await lock.assertOwned()}`,
        writerGitSha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("../..", import.meta.url), encoding: "utf8" }).trim() });

      if (command.startsWith("plan-") || command.startsWith("accept-")) {
        if (prior && prior.value?.state !== "clean" && !settlement) {
          throw new Error("Unresolved state requires a reviewed reference proving settled or isolated previous writes");
        }
        const baseline = await verifyBaseline({
          state, prior, settlement, scoped: command.endsWith("recovery"),
          getObject: async ({ key }) => {
            await lock.assertOwned();
            return await r2GetObject({ r2, key, accept_encoding_identity: true });
          },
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
      if (command === "incremental" && !publicationTrackingEnabled(env)) {
        throw new Error("Enable strict tracking across the writer fleet before incremental approval");
      }
      return await state.setVerification(prior, command, values["activation-evidence"]);
    }), { applicationName: owner });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

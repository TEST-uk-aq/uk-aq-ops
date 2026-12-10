import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { getObservationHistoryGeneration } from "./uk_aq_observation_history_generation.mjs";
import {
  scopedRootDescriptor,
  validateObservationHistoryExactLeafIndexV3LatestRegistry,
} from "./uk_aq_observation_history_exact_leaf_index_v3.mjs";
import {
  serializeR2HistoryV2ObservationsAggregateManifest,
  validateR2HistoryV2ObservationsAggregateManifest,
} from "./uk_aq_r2_observations_manifest_hierarchy.mjs";
import { isStrongR2Etag, r2GetObject, r2PutObjectConditional, R2ConditionalWriteError, sha256Hex } from "./r2_sigv4.mjs";

const generation = getObservationHistoryGeneration("v3");
export const PUBLICATION_STATE_KEY = generation.observations_publication_state_key;
export const V3_STATE_TRANSITION_BUDGET = Object.freeze({ requests: 2, lockChecks: 4, conditionalPuts: 1 });
export const V3_STATE_BEGIN_BUDGET = Object.freeze({
  requests: 3 + V3_STATE_TRANSITION_BUDGET.requests,
  lockChecks: 2 + V3_STATE_TRANSITION_BUDGET.lockChecks,
  conditionalPuts: V3_STATE_TRANSITION_BUDGET.conditionalPuts,
});
const rootKey = generation.observations_root_key;
const latestKey = generation.observations_timeseries_latest_key;
const kind = "uk_aq_observation_history_publication_state";
const shaPattern = /^[a-f0-9]{64}$/;
const epochPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const scopePath = /^day_utc=(\d{4}-\d{2}-\d{2})(?:\/connector_id=([1-9]\d*)(?:\/pollutant_code=([a-z0-9_]+))?)?(?:\/(.*))?$/;
const retainedProofs = new WeakMap();

export function readV3RetainedPublicationProof(proof) {
  const trusted = retainedProofs.get(proof);
  if (!trusted) throw fail("Retained references require authenticated publication-state authority");
  return trusted;
}

export function publicationTrackingEnabled(env = process.env) {
  const value = String(env.UK_AQ_R2_HISTORY_V3_PUBLICATION_TRACKING_ENABLED ?? "").trim();
  if (!["", "false", "true"].includes(value)) throw new Error("Invalid v3 publication tracking configuration");
  return value === "true";
}

// These origin reads supply the strong ETags used to pin and close publication.
export function v3PublicationAuthorityRead(request) {
  return request.key === rootKey || request.key === latestKey
    ? { ...request, accept_encoding_identity: true }
    : request;
}

function fail(message, code = "V3_PUBLICATION_AUTHORITY_UNACCEPTED") {
  return Object.assign(new Error(message), { code });
}

function exactIdentity(value, key, strong = false) {
  if (value?.key !== key || !shaPattern.test(value.sha256) ||
      !Number.isSafeInteger(value.byte_size) || value.byte_size < 1 ||
      (strong && !isStrongR2Etag(value.etag))) throw fail(`Invalid publication identity: ${key}`);
  return { key, byte_size: value.byte_size, sha256: value.sha256,
    ...(strong ? { etag: value.etag } : {}) };
}

export function publicationObjectIdentity(object, key, strong = true) {
  if (object?.key !== key || !Buffer.isBuffer(object.body)) throw fail(`No exact origin body: ${key}`);
  return exactIdentity({ key, byte_size: object.body.length, sha256: sha256Hex(object.body),
    etag: object.etag }, key, strong);
}

function pair(value, strong = false) {
  return {
    canonical_root: exactIdentity(value?.canonical_root, rootKey, strong),
    latest_global: exactIdentity(value?.latest_global, latestKey, strong),
  };
}

function samePair(left, right, strong) {
  return isDeepStrictEqual(pair(left, strong), pair(right, strong));
}

function scope(raw) {
  const day = raw?.day_utc;
  const date = new Date(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day ||
      (raw.connector_id !== undefined && (!Number.isSafeInteger(raw.connector_id) || raw.connector_id < 1)) ||
      (raw.pollutant_code !== undefined && (!raw.connector_id || !/^[a-z0-9_]+$/.test(raw.pollutant_code)))) {
    throw fail("Invalid declared observation publication scope");
  }
  return { day_utc: day, ...(raw.connector_id === undefined ? {} : { connector_id: raw.connector_id }),
    ...(raw.pollutant_code === undefined ? {} : { pollutant_code: raw.pollutant_code }) };
}

function coverage(raw) {
  if (raw?.kind === "generation") return { kind: "generation" };
  if (raw?.kind !== "scopes" || !Array.isArray(raw.scopes) || !raw.scopes.length) throw fail("Mutation coverage is absent");
  const scopes = new Map(raw.scopes.map(value => {
    const item = scope(value);
    return [JSON.stringify(item), item];
  }));
  return { kind: "scopes", scopes: [...scopes.keys()].sort().map(key => scopes.get(key)) };
}

function operation(raw) {
  for (const field of ["owner", "run_id", "batch_id"]) {
    if (typeof raw?.[field] !== "string" || !raw[field] || raw[field].length > 200) {
      throw fail("Publication state requires an original operation identity");
    }
  }
  if (!shaPattern.test(raw.lock_nonce_sha256) || !/^[a-f0-9]{40}$/.test(raw.writer_git_sha)) {
    throw fail("Publication operation lacks an original lock or writer revision");
  }
  return { owner: raw.owner, run_id: raw.run_id, batch_id: raw.batch_id,
    writer_git_sha: raw.writer_git_sha, lock_nonce_sha256: raw.lock_nonce_sha256 };
}

export function v3PublicationOperation({ owner, runId, nonce = randomUUID(), writerGitSha }) {
  if (typeof nonce !== "string" || !nonce) throw fail("Publication requires the retained original lock identity");
  return operation({ owner, run_id: runId, batch_id: randomUUID(), writer_git_sha: writerGitSha,
    lock_nonce_sha256: sha256Hex(nonce) });
}

function prepared(raw) {
  if (raw === null) return null;
  if (!shaPattern.test(raw?.plan_sha256)) throw fail("Invalid prepared publication plan digest");
  return { ...pair(raw), plan_sha256: raw.plan_sha256 };
}

export function encodeV3PublicationState(raw) {
  if (raw?.kind !== kind || raw.schema_version !== 1 || raw.generation !== "v3" ||
      !epochPattern.test(raw.epoch_id) || !Number.isSafeInteger(raw.revision) || raw.revision < 1 ||
      !["strict", "incremental"].includes(raw.verification_mode) ||
      !["clean", "dirty", "invalidated"].includes(raw.state)) throw fail("Unsupported v3 publication state");
  const accepted = raw.accepted === null ? null : pair(raw.accepted, true);
  const digest = raw.baseline_proof_sha256;
  const activation = raw.activation_evidence_sha256;
  if ((activation !== undefined && !shaPattern.test(activation)) ||
      (raw.verification_mode === "incremental" && !shaPattern.test(activation))) {
    throw fail("Incremental authority lacks approved activation evidence");
  }
  if ((accepted && !shaPattern.test(digest)) || (!accepted && digest !== null) ||
      (raw.state !== "invalidated" && !accepted)) throw fail("Publication state lacks a baseline");
  let pending = null;
  if (raw.state !== "clean") {
    const declaration = coverage(raw.pending?.coverage);
    const reason = raw.pending?.reason;
    if (raw.state === "invalidated" && (typeof reason !== "string" || !reason.trim() || reason.length > 500)) {
      throw fail("Authority invalidation requires a reason");
    }
    pending = { operation: operation(raw.pending?.operation), coverage: declaration,
      prepared: prepared(raw.pending?.prepared), ...(raw.state === "invalidated" ? { reason } : {}) };
  } else if (raw.pending !== null) {
    throw fail("Clean publication state has pending mutations");
  }
  return Buffer.from(JSON.stringify({
    kind, schema_version: 1, generation: "v3", epoch_id: raw.epoch_id, revision: raw.revision,
    verification_mode: raw.verification_mode, state: raw.state,
    accepted, baseline_proof_sha256: digest,
    ...(activation === undefined ? {} : { activation_evidence_sha256: activation }), pending,
  }));
}

export function parseV3Latest(object) {
  const body = Buffer.from(object.body);
  return validateObservationHistoryExactLeafIndexV3LatestRegistry({ artifact: {
    kind: "observation_history_index_v3_latest_global", publication_stage: "latest_global",
    key: latestKey, body: body.toString(), sha256: sha256Hex(body), byte_size: body.length,
    payload: JSON.parse(body.toString()),
  } });
}

function canonicalRoot(object) {
  const root = validateR2HistoryV2ObservationsAggregateManifest(JSON.parse(object.body), {
    basePrefix: generation.observations_prefix,
  });
  if (root.kind !== "uk_aq_observations_root_manifest" ||
      !serializeR2HistoryV2ObservationsAggregateManifest(root, { basePrefix: generation.observations_prefix })
        .equals(object.body)) throw fail("Canonical observations root bytes disagree");
  return root;
}

export function classifyV3PublicationKey(key) {
  if (key === latestKey) return { kind: "latest" };
  if (key === rootKey) return { kind: "aggregate", period: "" };
  if (typeof key !== "string" || key.split("/").some(part => !part || part === "." || part === "..") ||
      /[\\\x00-\x1f\x7f]/.test(key)) return null;
  const canonicalPrefix = `${generation.observations_prefix}/`;
  const indexPrefix = `${generation.observations_timeseries_index_prefix}/`;
  if (key.startsWith(canonicalPrefix)) {
    const relative = key.slice(canonicalPrefix.length);
    const aggregate = /^_manifests\/year=(\d{4})(?:\/month=(0[1-9]|1[0-2]))?\/manifest\.json$/.exec(relative);
    if (aggregate) return { kind: "aggregate", period: aggregate[2] ? `${aggregate[1]}-${aggregate[2]}` : aggregate[1] };
    return classifyScopePath(relative, "canonical");
  }
  if (key.startsWith(indexPrefix)) {
    const relative = key.slice(indexPrefix.length);
    return relative.startsWith("_aligned/")
      ? classifyScopePath(relative.slice("_aligned/".length), "aligned")
      : classifyScopePath(relative, "exact");
  }
  return null;
}

function classifyScopePath(relative, layout) {
  const match = scopePath.exec(relative);
  if (!match) return null;
  const [, day_utc, connector, pollutant_code, name] = match;
  const declared = scope({ day_utc, connector_id: connector === undefined ? undefined : Number(connector), pollutant_code });
  if (layout !== "canonical" && pollutant_code === undefined) return null;
  const filePattern = layout === "canonical" ? /^part-[0-9]+\.parquet$/
    : layout === "exact" ? /^timeseries_id=[0-9]{9,}\.json$/ : /^range=[0-9]{6,}-[0-9]{6,}\.json$/;
  if (name !== undefined && name !== "manifest.json" && (!pollutant_code || !filePattern.test(name))) return null;
  return { kind: layout === "canonical" && name === "manifest.json" && !pollutant_code ? "parent" : "scope",
    layout, scope: declared, prefix: name === undefined };
}

function contains(declared, target) {
  return declared.day_utc === target.day_utc &&
    (declared.connector_id === undefined || declared.connector_id === target.connector_id) &&
    (declared.pollutant_code === undefined || declared.pollutant_code === target.pollutant_code);
}

function covered(declaration, target) {
  return declaration.kind === "generation" || declaration.scopes.some(item => contains(item, target));
}

function allows(declaration, classification) {
  if (!classification) return false;
  if (classification.kind === "latest" || declaration.kind === "generation") return true;
  if (classification.kind === "aggregate") {
    return declaration.scopes.some(item => item.day_utc.startsWith(classification.period));
  }
  if (classification.kind === "parent") {
    const target = classification.scope;
    return declaration.scopes.some(item => item.day_utc === target.day_utc &&
      (target.connector_id === undefined || item.connector_id === undefined || item.connector_id === target.connector_id));
  }
  return covered(declaration, classification.scope);
}

function childReferences(payload) {
  return payload.children ?? payload.connector_manifests ?? payload.pollutant_manifests ?? payload.child_manifests;
}

function parentChildren(object) {
  if (!object || object.exists === false) return new Map();
  const children = childReferences(JSON.parse(object.body));
  if (!Array.isArray(children)) throw fail(`Unverifiable observation parent: ${object.key}`);
  const byKey = new Map(children.map(child => {
    if (typeof child?.manifest_key !== "string") throw fail(`Invalid child in observation parent: ${object.key}`);
    return [child.manifest_key, child];
  }));
  if (byKey.size !== children.length) throw fail(`Duplicate child in observation parent: ${object.key}`);
  return byKey;
}

export function createV3PublicationState({
  r2, assertOwned, admit = () => {}, log = () => {}, assertMutationOwnership = false,
  getObject = r2GetObject, putConditional = r2PutObjectConditional,
}) {
  if (typeof assertOwned !== "function") throw fail("Publication state requires the original global lock session");
  let record, origins, declaration, acceptedRevision;
  let started = false;
  let uncertain = false;
  let inFlight = 0;
  let pendingTransition = false;
  let mutationAssertion = Promise.resolve();
  const attemptedScopes = [];
  const attemptedParents = new Map();
  const verifiedPair = new Map();
  const read = async key => {
    admit(1, key);
    return await getObject({ r2, key, accept_encoding_identity: true });
  };
  const optional = async key => {
    try {
      const object = await read(key);
      return object?.exists === false ? null : object;
    } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
  };
  const inspect = async ({ acceptMalformed = false } = {}) => {
    await assertOwned();
    const object = await optional(PUBLICATION_STATE_KEY);
    if (!object) return null;
    const identity = publicationObjectIdentity(object, PUBLICATION_STATE_KEY);
    let value;
    try {
      value = JSON.parse(object.body);
      if (!encodeV3PublicationState(value).equals(object.body)) throw fail("Publication state bytes are not canonical");
    } catch (error) {
      if (!acceptMalformed) throw error;
      value = null;
    }
    await assertOwned();
    return { value, identity };
  };
  const pin = async () => {
    const root = await read(rootKey);
    canonicalRoot(root);
    const latest = await read(latestKey);
    return {
      canonical_root: publicationObjectIdentity(root, rootKey),
      latest_global: publicationObjectIdentity(latest, latestKey),
      registry: parseV3Latest(latest),
    };
  };
  const transition = async (prior, next) => {
    if (pendingTransition) throw fail("Overlapping publication-state transition");
    pendingTransition = true;
    try {
      const body = encodeV3PublicationState(next);
      const expected = sha256Hex(body);
      const { requests, lockChecks, conditionalPuts } = V3_STATE_TRANSITION_BUDGET;
      admit(requests, PUBLICATION_STATE_KEY, lockChecks, conditionalPuts);
      await assertOwned();
      let result;
      let readback;
      try {
        result = await putConditional({ r2, key: PUBLICATION_STATE_KEY, body, sha256: expected,
          content_type: "application/json", ...(prior ? { if_match: prior.identity.etag } : { if_none_match: "*" }) });
      } catch (error) {
        if (error?.code !== "R2_WRITE_AMBIGUOUS") throw error;
        // A predecessor read cannot prove an ambiguous mutation failed to land.
        try {
          readback = await inspect();
        } catch (readError) {
          if (readError?.code === "PHASE_B_HISTORY_BUDGET_EXHAUSTED") throw error;
          throw readError;
        }
        if (readback?.identity.sha256 !== expected || readback.identity.byte_size !== body.length) throw error;
        result = readback.identity;
      }
      try {
        readback ??= await inspect();
      } catch (cause) {
        if (cause?.code !== "PHASE_B_HISTORY_BUDGET_EXHAUSTED") throw cause;
        throw new R2ConditionalWriteError("R2_WRITE_AMBIGUOUS",
          "Publication-state PUT lacks verified readback", { cause });
      }
      if (readback?.identity.sha256 !== expected || readback.identity.byte_size !== body.length ||
          readback.identity.etag !== result.etag) throw fail("Publication state readback differs");
      await assertOwned();
      log({ state: next.state, epoch_id: next.epoch_id, revision: next.revision,
        verification_mode: next.verification_mode, operation: next.pending?.operation ?? prior?.value?.pending?.operation });
      return readback;
    } finally {
      pendingTransition = false;
    }
  };
  const next = fields => ({ ...record.value, revision: record.value.revision + 1, ...fields });
  const requireActive = () => {
    if (!record || record.value.state !== "dirty" || pendingTransition) throw fail("No active dirty publication declaration");
  };
  const observe = object => {
    if (object?.key === rootKey || object?.key === latestKey) verifiedPair.set(object.key, object);
    return object;
  };
  const assertParentDelta = async (key, body, predecessor) => {
    const classification = classifyV3PublicationKey(key);
    if (!["aggregate", "parent"].includes(classification?.kind) || declaration.kind === "generation") return [];
    const previous = parentChildren(predecessor === undefined ? await optional(key) : predecessor);
    const updated = body === null ? new Map() : parentChildren({ key, body });
    const changedPollutants = [];
    for (const child of new Set([...previous.keys(), ...updated.keys()])) {
      if (isDeepStrictEqual(previous.get(child), updated.get(child))) continue;
      const childType = classifyV3PublicationKey(child);
      if (!allows(declaration, childType)) {
        throw fail(`Canonical parent change exceeds declared coverage: ${key} -> ${child}`);
      }
      if (classification.scope?.connector_id && childType.scope?.pollutant_code) {
        changedPollutants.push(childType.scope);
      }
    }
    return changedPollutants;
  };
  const compareRegistry = (registry, authorizedChanges = null) => {
    const previous = new Map(origins.registry.roots.map(root => [root.key, root]));
    const updated = new Map(registry.roots.map(root => [root.key, root]));
    for (const key of new Set([...previous.keys(), ...updated.keys()])) {
      const before = previous.get(key), after = updated.get(key);
      if (isDeepStrictEqual(before, after)) continue;
      if (!covered(declaration, before ?? after) || (authorizedChanges && !authorizedChanges.has(key))) {
        throw fail(`Latest descriptor changed outside admitted scope: ${key}`);
      }
    }
  };

  return {
    inspect,
    pin,
    observe,
    assertParentDelta,
    get started() { return started; },
    get dirtyScopeCount() { return declaration?.scopes?.length ?? 0; },
    get incremental() { return record?.value.verification_mode === "incremental"; },
    get predecessor() { return origins; },
    get revision() { return record?.value.revision ?? null; },
    attempted(scopeValue) {
      return attemptedScopes.some(item => contains(scopeValue, item)) ||
        [...attemptedParents.values()].some(item => item && contains(scopeValue, item));
    },
    affected(scopeValue) { return attemptedScopes.some(item => contains(item, scopeValue)); },
    assertPredecessorObject(object) {
      const expected = object.key === rootKey ? origins?.canonical_root
        : object.key === latestKey ? origins?.latest_global : null;
      if (expected && !isDeepStrictEqual(publicationObjectIdentity(object, object.key), expected)) {
        throw fail(`Accepted publication predecessor changed: ${object.key}`);
      }
    },
    async begin(operationIdentity, declared) {
      const { requests, lockChecks, conditionalPuts } = V3_STATE_BEGIN_BUDGET;
      admit(requests, PUBLICATION_STATE_KEY, lockChecks, conditionalPuts);
      record = await inspect();
      if (record?.value.state !== "clean") throw fail("V3 publication authority needs locked recovery or baseline acceptance");
      origins = await pin();
      if (!samePair(record.value.accepted, origins, true)) throw fail("Accepted v3 predecessor differs from origin");
      acceptedRevision = record.value.revision;
      declaration = coverage(declared);
      record = await transition(record, next({ state: "dirty", pending: {
        operation: operation(operationIdentity), coverage: declaration, prepared: null,
      } }));
    },
    async beginScopedRecovery(prior, operationIdentity, authority) {
      const pending = prior?.value?.pending;
      if (!pending || pending.coverage.kind !== "scopes" || !prior.value.accepted) {
        throw fail("Scoped recovery requires accepted predecessor and complete coverage");
      }
      record = prior;
      declaration = coverage(pending.coverage);
      origins = await pin();
      if (!samePair(origins, authority, true)) throw fail("Recovery origin changed after independent verification");
      record = await transition(prior, next({ state: "dirty", verification_mode: "strict", pending: {
        operation: operation(operationIdentity), coverage: declaration, prepared: null,
      } }));
    },
    async extend(scopes) {
      requireActive();
      if (inFlight || uncertain || declaration.kind !== "scopes" || record.value.pending.prepared) {
        throw fail("Cannot extend unsettled or prepared publication");
      }
      declaration = coverage({ kind: "scopes", scopes: [...declaration.scopes, ...scopes] });
      record = await transition(record, next({ pending: { ...record.value.pending, coverage: declaration } }));
    },
    async mutate(keys, write, { body, predecessor, latest = false, prefix = false, generationInvalidated = false } = {}) {
      if (!generationInvalidated) requireActive();
      else if (record?.value.state !== "invalidated" || declaration?.kind !== "generation") {
        throw fail("Generation mutation requires verified invalidation");
      }
      if (uncertain) throw fail("Publication has an unsettled mutation");
      const mutations = [];
      for (const key of keys) {
        const classification = classifyV3PublicationKey(key);
        if (!allows(declaration, classification) || (classification.prefix && !(prefix || generationInvalidated)) ||
            (classification.kind === "latest" && !(latest || generationInvalidated))) {
          throw fail(`Mutation exceeds declared v3 publication coverage: ${key}`);
        }
        const changedPollutants = body === undefined ? [] : await assertParentDelta(key, body, predecessor);
        mutations.push({ key, classification, changedPollutants });
      }
      if (assertMutationOwnership && !latest) {
        mutationAssertion = mutationAssertion.then(assertOwned);
        await mutationAssertion;
      }
      if (uncertain) throw fail("Publication has an unsettled mutation");
      if (!generationInvalidated) requireActive();
      for (const { key, classification, changedPollutants } of mutations) {
        if (classification.kind === "parent" || classification.kind === "aggregate") {
          // Parent publications have their own dirty evidence. Only changed
          // pollutant references in a connector can invalidate a scoped pin.
          attemptedParents.set(key, classification.scope);
          attemptedScopes.push(...changedPollutants);
        } else if (classification.scope) {
          attemptedScopes.push(classification.scope);
        }
        verifiedPair.delete(key);
      }
      started = true;
      inFlight++;
      try {
        const result = await write();
        if (result?.ok === false || result?.errors?.length) throw fail("Observation mutation failed");
        return result;
      } catch (error) {
        uncertain = true;
        throw error;
      } finally {
        inFlight--;
      }
    },
    retainedPredecessor(existingLatest) {
      requireActive();
      if (!this.incremental) return null;
      if (!isDeepStrictEqual(exactIdentity(existingLatest, latestKey),
        exactIdentity(origins.registry.artifact, latestKey))) throw fail("Latest predecessor changed before retained evidence admission");
      return origins.registry;
    },
    retainReferences(existingLatest, references) {
      const registry = this.retainedPredecessor(existingLatest);
      if (!registry) throw fail("Retained evidence requires incremental authority");
      const validate = () => {
        const accepted = new Map(registry.roots.map(root => [root.key, root]));
        return references.map(({ key, byte_size, sha256 }) => {
          const current = accepted.get(key);
          if (!current || current.byte_size !== byte_size || current.sha256 !== sha256 || this.affected(current)) {
            throw fail(`Retained scoped root is changed or affected: ${key}`);
          }
          return Object.freeze({ key, byte_size, sha256 });
        });
      };
      const proof = Object.freeze({});
      retainedProofs.set(proof, Object.freeze({
        basis: Object.freeze({ epoch_id: record.value.epoch_id, accepted_revision: acceptedRevision }),
        references: Object.freeze(validate()),
        assertCurrent: async planSha => {
          await assertOwned();
          if (!this.retainedPredecessor(existingLatest) || record.value.pending.prepared?.plan_sha256 !== planSha ||
              uncertain || inFlight) {
            throw fail("Retained evidence lacks the prepared original operation");
          }
          validate();
        },
      }));
      return proof;
    },
    async prepare({ canonical_root, latest_global, plan_sha256, authorizedChanges = null }) {
      requireActive();
      if (uncertain || inFlight || record.value.pending.prepared) throw fail("Cannot prepare unsettled or already prepared observation mutations");
      if (latest_global.body) compareRegistry(parseV3Latest(latest_global), authorizedChanges);
      record = await transition(record, next({ pending: { ...record.value.pending,
        prepared: prepared({ canonical_root, latest_global, plan_sha256 }) } }));
    },
    async publishLatest(artifact) {
      requireActive();
      const expected = exactIdentity(artifact, latestKey);
      if (!record.value.pending.prepared || !isDeepStrictEqual(record.value.pending.prepared.latest_global, expected)) {
        throw fail("Latest PUT differs from the prepared publication");
      }
      admit(2, latestKey, 1, 1);
      await assertOwned();
      const result = await this.mutate([latestKey], () => putConditional({
        r2, key: latestKey, body: Buffer.from(artifact.body), sha256: artifact.sha256,
        content_type: artifact.content_type ?? "application/json",
        if_match: origins.latest_global.etag,
      }), { latest: true });
      const object = observe(await read(latestKey));
      const identity = publicationObjectIdentity(object, latestKey);
      if (identity.sha256 !== expected.sha256 || identity.byte_size !== expected.byte_size ||
          identity.etag !== result.etag || !object.body.equals(Buffer.from(artifact.body))) {
        throw fail("Conditional latest readback differs");
      }
      return { ...identity, verified: true, post_put_get_verified: true, status: "succeeded" };
    },
    async finish({ requireObserved = false } = {}) {
      requireActive();
      if (uncertain || inFlight || !record.value.pending.prepared) throw fail("Cannot close unfinished observation publication");
      if (requireObserved && (!verifiedPair.has(rootKey) || !verifiedPair.has(latestKey))) {
        throw fail("Prune parent batch did not capture verified root and latest readbacks");
      }
      const root = verifiedPair.get(rootKey) ?? await read(rootKey);
      const latest = verifiedPair.get(latestKey) ?? await read(latestKey);
      canonicalRoot(root);
      const authority = {
        canonical_root: publicationObjectIdentity(root, rootKey),
        latest_global: publicationObjectIdentity(latest, latestKey),
      };
      if (!samePair(authority, record.value.pending.prepared, false)) throw fail("Published root/latest differ from the prepared identities");
      compareRegistry(parseV3Latest(latest));
      record = await transition(record, next({ state: "clean", accepted: pair(authority, true), pending: null }));
      return record;
    },
    async closeWithoutMutation() {
      requireActive();
      if (started || inFlight || uncertain) throw fail("Cannot close a potentially mutated publication as a no-op");
      const { requests, lockChecks, conditionalPuts } = V3_STATE_TRANSITION_BUDGET;
      admit(2 + requests, PUBLICATION_STATE_KEY, lockChecks, conditionalPuts);
      const authority = await pin();
      if (!samePair(authority, origins, true)) throw fail("Publication predecessor changed before no-op closure");
      record = await transition(record, next({ state: "clean", pending: null }));
      return record;
    },
    async invalidate(prior, operationIdentity, declared, reason) {
      const previousCoverage = prior?.value?.pending?.coverage;
      declaration = !previousCoverage ? coverage(declared)
        : previousCoverage.kind === "generation" || declared.kind === "generation" ? { kind: "generation" }
        : coverage({ kind: "scopes", scopes: [...previousCoverage.scopes, ...declared.scopes] });
      record = await transition(prior, {
        kind, schema_version: 1, generation: "v3", epoch_id: prior?.value?.epoch_id ?? randomUUID(),
        revision: (prior?.value?.revision ?? 0) + 1, verification_mode: "strict", state: "invalidated",
        accepted: prior?.value?.accepted ?? null, baseline_proof_sha256: prior?.value?.baseline_proof_sha256 ?? null,
        pending: { operation: operation(operationIdentity), coverage: declaration, prepared: null, reason },
      });
      return record;
    },
    async acceptBaseline(prior, authority, proofDigest) {
      const live = await pin();
      if (!samePair(authority, live, true)) throw fail("Origin changed after baseline verification");
      return await transition(prior, { kind, schema_version: 1, generation: "v3", epoch_id: randomUUID(), revision: 1,
        verification_mode: "strict", state: "clean", accepted: pair(live, true),
        baseline_proof_sha256: proofDigest, pending: null });
    },
    async setVerification(prior, mode, activationEvidence) {
      if (!prior?.value || (mode === "incremental" && prior.value.state !== "clean")) {
        throw fail("Incremental verification requires clean authority");
      }
      if (mode === "incremental") {
        if (!activationEvidence?.trim()) throw fail("Incremental verification requires operator approval");
        const live = await pin();
        if (!samePair(live, prior.value.accepted, true)) throw fail("Accepted predecessor differs from origin");
      }
      const { activation_evidence_sha256: _previousActivation, ...previous } = prior.value;
      return await transition(prior, { ...previous, revision: previous.revision + 1, verification_mode: mode,
        ...(mode === "incremental" ? { activation_evidence_sha256: sha256Hex(activationEvidence) } : {}) });
    },
    async assertAcceptedAuthority() {
      admit(3, PUBLICATION_STATE_KEY, 2);
      const current = await inspect();
      if (current?.value.state !== "clean") throw fail("V3 publication authority needs locked recovery or baseline acceptance");
      if (!samePair(await pin(), current.value.accepted, true)) throw fail("Accepted v3 predecessor differs from origin");
    },
  };
}

export function assertScopedRootDescriptor(object, descriptor) {
  const actual = publicationObjectIdentity(object, descriptor.key, false);
  const payload = JSON.parse(object.body);
  if (!isDeepStrictEqual(scopedRootDescriptor({ ...actual, payload }), descriptor)) {
    throw fail(`Historical scoped-root descriptor contradicts origin: ${descriptor.key}`);
  }
  return payload;
}

export function v3CoverageForKeys({ keys, prefixes = [] }) {
  const declared = (key, removal) => {
    const classification = classifyV3PublicationKey(key.replace(/\/$/, ""));
    if (!classification) throw fail(`Unrecognised v3 proposal mutation key: ${key}`);
    return classification.scope && (classification.kind !== "parent" || removal) ? [classification.scope] : [];
  };
  const scopes = [...keys.flatMap(key => declared(key, false)), ...prefixes.flatMap(key => declared(key, true))];
  return coverage({ kind: "scopes", scopes });
}

// Frozen proposal executors retain their own validation, mutation/readback journal and ordering.
export async function beginFrozenV3Publication({
  r2, proposal, operationIdentity, assertOwned, log, planSha, getObject = r2GetObject,
}) {
  const state = createV3PublicationState({ r2, assertOwned, log, getObject, assertMutationOwnership: true });
  await state.begin(operationIdentity, v3CoverageForKeys({
    keys: proposal.objects.map(object => object.key),
    prefixes: proposal.prefixes.map(entry => entry.prefix),
  }));
  const readAuthority = key => getObject(v3PublicationAuthorityRead({ r2, key }));
  let latestPrepared = false;
  const prepareLatest = async artifact => {
    const [root, latest] = await Promise.all([readAuthority(rootKey), readAuthority(latestKey)]);
    state.assertPredecessorObject(latest);
    state.observe(root);
    state.observe(latest);
    await state.prepare({
      canonical_root: publicationObjectIdentity(root, rootKey),
      latest_global: artifact,
      plan_sha256: planSha,
    });
    latestPrepared = true;
  };
  return {
    adapters(adapters) {
      return {
        ...adapters,
        getObject: async request => state.observe(await adapters.getObject(v3PublicationAuthorityRead(request))),
        putObject: async request => {
          if (request.key !== latestKey) {
            return await state.mutate([request.key], () => adapters.putObject(request), { body: request.body });
          }
          const body = Buffer.from(request.body);
          const artifact = { ...request, body, byte_size: body.length, sha256: sha256Hex(body) };
          await prepareLatest(artifact);
          if (artifact.sha256 === state.predecessor.latest_global.sha256) return { ok: true, status: "skipped_unchanged" };
          return await state.publishLatest(artifact);
        },
        deleteObjects: request => state.mutate(request.keys, () => adapters.deleteObjects(request), { body: null }),
        ...(adapters.putAndVerifyParquet ? {
          putAndVerifyParquet: request => state.mutate([request.intent.key], () => adapters.putAndVerifyParquet(request)),
        } : {}),
      };
    },
    async finish() {
      if (!latestPrepared) {
        const latest = await readAuthority(latestKey);
        await prepareLatest({ ...publicationObjectIdentity(latest, latestKey), body: latest.body });
      }
      return await state.finish();
    },
  };
}

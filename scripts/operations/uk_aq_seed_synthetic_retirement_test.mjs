#!/usr/bin/env node
// One-off TEST acceptance seed. Uses the normal tracked v3 writer and global lock.
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { resolveR2HistoryIndexConfig } from "../../workers/shared/uk_aq_r2_history_index.mjs";
import { r2GetObjectBounded, r2ListObjectsV2, r2PutObjectConditional } from "../../workers/shared/r2_sigv4.mjs";
import { resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { buildObservationVerificationConnectorManifest, buildObservationVerificationLatest, encodeObservationVerificationJson,
  OBSERVATION_VERIFICATION_LATEST_KEY, OBSERVATION_VERIFICATION_ROOT, observationVerificationConnectorManifestKey,
  validateObservationVerificationConnectorManifest, validateObservationVerificationLatest } from "../../workers/shared/uk_aq_observation_verification_overlay.mjs";
import { publicationTrackingEnabled, v3PublicationOperation } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { runDisconnectedSupportedBackfillObservationHistoryV3Writer } from "../../workers/shared/uk_aq_observation_history_operational_writer_v3.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import { buildSyntheticRetirementPartitions, previewSyntheticRetirementPartitions, syntheticDays, syntheticDaysFrom } from "./lib/uk_aq_synthetic_retirement_dataset.mjs";

const owner = "synthetic_retirement_test_seed";

async function assertEmptyPrefix(r2, prefix, lock) {
  await lock.assertOwned();
  const page = await r2ListObjectsV2({ r2, prefix, max_keys: 1, require_valid_listing: true });
  lock.assertHeld();
  if (page.entries.length || page.common_prefixes.length || page.is_truncated) {
    throw new Error(`Synthetic prefix is not empty: ${prefix}`);
  }
}

// Small objects that give the backup domains outside the observation tree something
// to copy and compare. They are written create-only and never replace anything. The
// verification overlay covers connector 900000003, which acceptance retains. Once an
// overlay has been inventoried the bucket cannot drop it again.
export function buildSyntheticBackupDomainFixtures(startDay, env = process.env) {
  const generation = resolveObservationHistoryGeneration(env);
  const json = value => `${JSON.stringify(value, null, 2)}\n`;
  const connectorId = 900000003;
  const manifest = buildObservationVerificationConnectorManifest({ connectorId,
    semanticSourceIdentity: { source: "synthetic_retirement_acceptance" }, timeseries: [] });
  const body = encodeObservationVerificationJson(manifest);
  const sha256 = createHash("sha256").update(body).digest("hex");
  const key = observationVerificationConnectorManifestKey(connectorId, sha256);
  const latest = buildObservationVerificationLatest({ connectorManifests: [
    { connector_id: connectorId, key, byte_size: Buffer.byteLength(body), sha256 }] });
  validateObservationVerificationConnectorManifest(JSON.parse(body));
  validateObservationVerificationLatest(JSON.parse(encodeObservationVerificationJson(latest)));
  const coreDay = `${generation.core_prefix}/day_utc=${startDay}/`;
  const run = `${generation.observations_runs_prefix}/run_id=synthetic-acceptance-${startDay}/`;
  return {
    core: { prefix: coreDay, objects: [{ key: `${coreDay}manifest.json`,
      body: json({ schema_version: 1, kind: "synthetic_acceptance_core_fixture", day_utc: startDay }) }] },
    run_manifests: { prefix: run, objects: [{ key: `${run}run_manifest.json`,
      body: json({ schema_version: 1, kind: "synthetic_acceptance_run_fixture", day_utc: startDay }) }] },
    // The latest pointer is written last so that it never names a missing manifest.
    verification: { prefix: `${OBSERVATION_VERIFICATION_ROOT}/`, objects: [{ key, body },
      { key: OBSERVATION_VERIFICATION_LATEST_KEY, body: encodeObservationVerificationJson(latest) }] },
  };
}

export async function main(env = process.env) {
  const { values } = parseArgs({ options: { preflight: { type: "boolean" }, "start-day": { type: "string" } } });
  const preflightOnly = values.preflight === true;
  if (env.UK_AQ_ENV_NAME !== "TEST" || env.UK_AQ_R2_HISTORY_VERSION !== "v3" ||
      !publicationTrackingEnabled(env)) throw new Error("Seed requires the selected tracked TEST v3 profile");
  const startDay = values["start-day"];
  const days = startDay === undefined ? syntheticDays : syntheticDaysFrom(startDay);
  const fixtures = startDay === undefined ? {} : buildSyntheticBackupDomainFixtures(startDay, env);
  const partitions = buildSyntheticRetirementPartitions(days);
  const preview = previewSyntheticRetirementPartitions(partitions);
  const { r2 } = resolveR2HistoryIndexConfig(env);
  if (r2?.bucket !== "uk-aq-history-cic-test-v3-accept-20261014") throw new Error("Seed requires the isolated TEST acceptance R2 bucket");
  const writerGitSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const runId = randomUUID();
  let r2_list_requests = 0;
  const started = Date.now();
  const result = await withHistoryWriterClient(env.SUPABASE_DB_URL || env.DATABASE_URL, client =>
    withObservationsGlobalOperationLock({ client, owner, runId, diagnosticEnvironment: "TEST" },
      async (_identity, lock) => {
        const session = await lock.assertOwned();
        for (const day of days) {
          for (const prefix of [
            `history/v3/observations/day_utc=${day}/`,
            `history/_index_v3/observations_timeseries/day_utc=${day}/`,
          ]) {
            await assertEmptyPrefix(r2, prefix, lock);
            r2_list_requests += 1;
          }
        }
        for (const year of new Set(days.map(day => day.slice(0, 4)))) {
          await assertEmptyPrefix(r2, `history/v3/observations/_manifests/year=${year}/`, lock);
          r2_list_requests += 1;
        }
        // An overlay that already exists is left exactly as it is.
        if (fixtures.verification) {
          await lock.assertOwned();
          let existing = null;
          try { existing = await r2GetObjectBounded({ r2, key: OBSERVATION_VERIFICATION_LATEST_KEY, max_bytes: 1024 * 1024 }); }
          catch (error) { if (error.status !== 404) throw error; }
          lock.assertHeld();
          if (existing) {
            validateObservationVerificationLatest(JSON.parse(existing.body.toString("utf8")));
            delete fixtures.verification;
          }
        }
        for (const { prefix } of Object.values(fixtures)) {
          await assertEmptyPrefix(r2, prefix, lock);
          r2_list_requests += 1;
        }
        for (const key of ["history/v3/observations/_manifests/manifest.json",
          "history/_index_v3/observations_timeseries_latest.json"]) {
          await lock.assertOwned();
          const object = await r2GetObjectBounded({ r2, key, max_bytes: 16 * 1024 * 1024 });
          lock.assertHeld();
          if (!object?.body || days.some(day => object.body.toString("utf8").includes(day))) {
            throw new Error(`Synthetic date is already referenced by ${key}`);
          }
        }
        await lock.assertOwned();
        const publication = await r2GetObjectBounded({ r2,
          key: "history/v3/_ops/observations/publication_state.json", max_bytes: 1024 * 1024 });
        lock.assertHeld();
        const control = JSON.parse(publication.body.toString("utf8"));
        if (control.state !== "clean" || control.verification_mode !== "strict" || !control.accepted) {
          throw new Error("Synthetic seed requires clean accepted strict v3 publication control");
        }
        console.log(JSON.stringify({ event: "synthetic_seed_preflight", days, preview, r2_list_requests,
          backup_domain_fixtures: Object.keys(fixtures) }));
        if (preflightOnly) return { ok: true, preflight_only: true };
        const written = await runDisconnectedSupportedBackfillObservationHistoryV3Writer({ env, client, partitions,
          targetWriterGitSha: writerGitSha, observationsPrefix: "history/v3/observations", r2,
          diagnosticEnvironment: "TEST", publicationOperation: {
            assertOwned: () => lock.assertOwned(),
            identity: v3PublicationOperation({ owner, runId, nonce: `${runId}:${session}`, writerGitSha }),
            log: fields => console.log(JSON.stringify({ event: "synthetic_seed_publication", state: fields.state, revision: fields.revision })),
          } });
        if (written?.ok !== true) return written;
        for (const [domain, { objects }] of Object.entries(fixtures)) {
          for (const object of objects) {
            await lock.assertOwned();
            await r2PutObjectConditional({ r2, key: object.key, body: Buffer.from(object.body),
              if_none_match: "*", content_type: "application/json" });
            lock.assertHeld();
          }
          console.log(JSON.stringify({ event: "synthetic_seed_fixture", domain, keys: objects.map(object => object.key) }));
        }
        return written;
      }), { applicationName: owner });
  console.log(JSON.stringify({ event: preflightOnly ? "synthetic_seed_preflight_complete" : "synthetic_seed_complete", ok: result?.ok === true,
    result_keys: Object.keys(result || {}), preview, r2_list_requests, elapsed_seconds: (Date.now() - started) / 1000 }));
  if (result?.ok !== true) throw new Error("Synthetic seed writer did not report success");
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

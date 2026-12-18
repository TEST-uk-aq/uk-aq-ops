#!/usr/bin/env node
// One-off TEST acceptance seed. Uses the normal tracked v3 writer and global lock.
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { resolveR2HistoryIndexConfig } from "../../workers/shared/uk_aq_r2_history_index.mjs";
import { r2GetObjectBounded, r2ListObjectsV2 } from "../../workers/shared/r2_sigv4.mjs";
import { publicationTrackingEnabled, v3PublicationOperation } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { runDisconnectedSupportedBackfillObservationHistoryV3Writer } from "../../workers/shared/uk_aq_observation_history_operational_writer_v3.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import { buildSyntheticRetirementPartitions, previewSyntheticRetirementPartitions, syntheticDays } from "./lib/uk_aq_synthetic_retirement_dataset.mjs";

const owner = "synthetic_retirement_test_seed";

async function assertEmptyPrefix(r2, prefix, lock) {
  await lock.assertOwned();
  const page = await r2ListObjectsV2({ r2, prefix, max_keys: 1, require_valid_listing: true });
  lock.assertHeld();
  if (page.entries.length || page.common_prefixes.length || page.is_truncated) {
    throw new Error(`Synthetic prefix is not empty: ${prefix}`);
  }
}

export async function main(env = process.env) {
  const preflightOnly = process.argv.length === 3 && process.argv[2] === "--preflight";
  if ((process.argv.length !== 2 && !preflightOnly) || env.UK_AQ_ENV_NAME !== "TEST" || env.UK_AQ_R2_HISTORY_VERSION !== "v3" ||
      !publicationTrackingEnabled(env)) throw new Error("Seed requires the selected tracked TEST v3 profile without arguments");
  const partitions = buildSyntheticRetirementPartitions();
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
        for (const day of syntheticDays) {
          for (const prefix of [
            `history/v3/observations/day_utc=${day}/`,
            `history/_index_v3/observations_timeseries/day_utc=${day}/`,
          ]) {
            await assertEmptyPrefix(r2, prefix, lock);
            r2_list_requests += 1;
          }
        }
        await assertEmptyPrefix(r2, "history/v3/observations/_manifests/year=2099/", lock);
        r2_list_requests += 1;
        for (const key of ["history/v3/observations/_manifests/manifest.json",
          "history/_index_v3/observations_timeseries_latest.json"]) {
          await lock.assertOwned();
          const object = await r2GetObjectBounded({ r2, key, max_bytes: 16 * 1024 * 1024 });
          lock.assertHeld();
          if (!object?.body || syntheticDays.some(day => object.body.toString("utf8").includes(day))) {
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
        console.log(JSON.stringify({ event: "synthetic_seed_preflight", preview, r2_list_requests }));
        if (preflightOnly) return { ok: true, preflight_only: true };
        return runDisconnectedSupportedBackfillObservationHistoryV3Writer({ env, client, partitions,
          targetWriterGitSha: writerGitSha, observationsPrefix: "history/v3/observations", r2,
          diagnosticEnvironment: "TEST", publicationOperation: {
            assertOwned: () => lock.assertOwned(),
            identity: v3PublicationOperation({ owner, runId, nonce: `${runId}:${session}`, writerGitSha }),
            log: fields => console.log(JSON.stringify({ event: "synthetic_seed_publication", state: fields.state, revision: fields.revision })),
          } });
      }), { applicationName: owner });
  console.log(JSON.stringify({ event: preflightOnly ? "synthetic_seed_preflight_complete" : "synthetic_seed_complete", ok: result?.ok === true,
    result_keys: Object.keys(result || {}), preview, r2_list_requests, elapsed_seconds: (Date.now() - started) / 1000 }));
  if (result?.ok !== true) throw new Error("Synthetic seed writer did not report success");
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

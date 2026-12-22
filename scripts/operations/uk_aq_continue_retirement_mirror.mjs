#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { parseArgs } from "node:util";

import { configuredHistoryDropboxRoot, resolveHistoryBackupR2 } from "../backup_r2/lib/history_backup_targets.mjs";
import { resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { publicationTrackingEnabled, v3PublicationOperation } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import { execFileSync } from "node:child_process";
import {
  collectDiagnostics, createOrigin, readPlan, safeOutput, saveJson, startProgress,
} from "./uk_aq_retire_connector_observation_history.mjs";
import { mirrorTransport } from "./uk_aq_converge_retirement_mirror.mjs";
import { assertDistinctEvidenceFiles, canonicalEvidenceFile } from "./lib/uk_aq_retirement_mirror.mjs";
import { dropboxTransport } from "./lib/uk_aq_inactive_history_transport.mjs";
import {
  applyMirrorContinuation, authenticateContinuationPlan, planMirrorContinuation,
  recoverMirrorContinuation, verifyMirrorContinuation,
} from "./lib/uk_aq_retirement_mirror_continuation.mjs";

const usage = `Usage (selected v3 history backup profile)
  plan --mirror-journal PATH --mirror-approved-sha256 SHA --mirror-journal-sha256 SHA --output-dir PATH [--settlement-evidence REF]
      [--prior-continuation-journal PATH --prior-continuation-journal-sha256 SHA]
      [--preparation-evidence PATH --preparation-sha256 SHA]
  apply --plan PATH --approved-sha256 SHA --execution-approval REF --journal-dir PATH
      --mirror-journal PATH --mirror-journal-sha256 SHA
  recover --plan PATH --approved-sha256 SHA --journal PATH [--settlement-evidence REF]
  verify --plan PATH --approved-sha256 SHA --journal PATH --output-dir PATH
`;

export async function main(argv = process.argv.slice(2), env = process.env) {
  const flags = ["mirror-journal", "mirror-approved-sha256", "mirror-journal-sha256", "output-dir",
    "plan", "approved-sha256", "execution-approval", "journal-dir", "journal", "settlement-evidence", "prior-continuation-journal", "prior-continuation-journal-sha256", "preparation-evidence", "preparation-sha256"];
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true,
    options: { help: { type: "boolean" }, ...Object.fromEntries(flags.map(flag => [flag, { type: "string" }])) } });
  if (values.help) { console.log(usage); return; }
  const [mode] = positionals;
  const modes = {
    plan: ["mirror-journal", "mirror-approved-sha256", "mirror-journal-sha256", "output-dir"],
    apply: ["plan", "approved-sha256", "execution-approval", "journal-dir", "mirror-journal", "mirror-journal-sha256"],
    recover: ["plan", "approved-sha256", "journal"],
    verify: ["plan", "approved-sha256", "journal", "output-dir"],
  };
  if (positionals.length !== 1 || !modes[mode]?.every(flag => values[flag]?.trim()) ||
    Object.keys(values).some(flag => !modes[mode].includes(flag) && !(flag === "settlement-evidence" && ["plan", "recover"].includes(mode)) &&
      !(mode === "plan" && ["prior-continuation-journal", "prior-continuation-journal-sha256", "preparation-evidence", "preparation-sha256"].includes(flag)))) throw new Error(usage);
  if (["apply", "recover", "verify"].includes(mode) && !/^[a-f0-9]{64}$/.test(values["approved-sha256"] ?? "")) {
    throw new Error("--approved-sha256 must be a SHA-256 digest");
  }
  if (mode === "plan" && (!/^[a-f0-9]{64}$/.test(values["mirror-approved-sha256"] ?? "") ||
    !/^[a-f0-9]{64}$/.test(values["mirror-journal-sha256"] ?? ""))) throw new Error(usage);
  if (mode === "apply" && !/^[a-f0-9]{64}$/.test(values["mirror-journal-sha256"] ?? "")) throw new Error(usage);
  const prior = values["prior-continuation-journal"] ? { journal_path: path.resolve(values["prior-continuation-journal"]),
    journal_sha256: values["prior-continuation-journal-sha256"] } : null;
  if (!!prior !== !!values["prior-continuation-journal-sha256"] ||
    (prior && (!/^[a-f0-9]{64}$/.test(prior.journal_sha256) || !values["settlement-evidence"]?.trim()))) throw new Error(usage);

  const envelope = values.plan && await readPlan(path.resolve(values.plan));
  const plan = envelope && authenticateContinuationPlan(envelope, values["approved-sha256"]);
  const mirrorJournalPath = mode === "plan" ? path.resolve(values["mirror-journal"]) :
    path.resolve(values["mirror-journal"] ?? plan.original_mirror.journal_path);
  const mirrorApprovedSha256 = mode === "plan" ? values["mirror-approved-sha256"] : plan.original_mirror.approved_sha256;
  const mirrorJournalSha256 = mode === "plan" ? values["mirror-journal-sha256"] :
    values["mirror-journal-sha256"] ?? plan.original_mirror.journal_sha256;
  await canonicalEvidenceFile(mirrorJournalPath);
  if (mode !== "plan") await assertDistinctEvidenceFiles(values.plan, mirrorJournalPath, values.journal);
  const preparationEvidence = values["preparation-evidence"] ? {
    path: await canonicalEvidenceFile(values["preparation-evidence"]), sha256: values["preparation-sha256"] } : null;
  if (!!preparationEvidence !== !!values["preparation-sha256"] ||
    (preparationEvidence && !/^[a-f0-9]{64}$/.test(preparationEvidence.sha256 ?? ""))) throw new Error(usage);
  if (mode === "apply" && (path.resolve(plan.original_mirror.journal_path) !== mirrorJournalPath ||
    plan.original_mirror.journal_sha256 !== mirrorJournalSha256)) throw new Error("Continuation plan links to a different mirror journal");
  if (mode !== "plan" && (plan.original_mirror.approved_sha256 !== mirrorApprovedSha256 ||
    path.resolve(plan.original_mirror.journal_path) !== mirrorJournalPath)) throw new Error("Continuation plan links to a different mirror operation");

  const generation = resolveObservationHistoryGeneration(env);
  if (generation.version !== "v3") throw new Error("Retirement continuation requires selected v3 history");
  const r2 = resolveHistoryBackupR2(env);
  const target = { endpoint: r2.endpoint, bucket: r2.bucket, region: r2.region };
  const destination = configuredHistoryDropboxRoot(env);
  const owner = "observation_retirement_mirror_continuation";
  const runId = randomUUID();
  const diagnostics = collectDiagnostics();
  const progress = startProgress(diagnostics, `retirement_mirror_continuation_${mode}`);
  let result;
  let failed = false;
  try {
    result = await withHistoryWriterClient(env.SUPABASE_DB_URL || env.DATABASE_URL, client =>
      withObservationsGlobalOperationLock({ client, owner, runId }, async (identity, lock) => {
        const lockStarted = performance.now();
        try {
          const session = await lock.assertOwned();
          const mirror = mirrorTransport(destination, env.UK_AQ_R2_HISTORY_BACKUP_RCLONE_BIN || "rclone", lock.signal, diagnostics);
          const api = dropboxTransport(destination, env, lock, diagnostics);
          const origin = createOrigin(r2, publicationTrackingEnabled(env), target, lock, diagnostics, "verify", progress);
          if (mode === "plan") {
            const { report, approvedSha256 } = await planMirrorContinuation({ origin, mirror, api,
              mirrorJournalPath, mirrorApprovedSha256, mirrorJournalSha256, diagnostics, settlement: values["settlement-evidence"] ?? null, previous: prior, preparationEvidence });
            const directory = await safeOutput(path.resolve(values["output-dir"]), report.archive_root);
            result = { report, approvedSha256 };
            result.evidence_path = await saveJson(directory, `retirement-continuation-plan-${approvedSha256.slice(0, 12)}.json`, result);
            return result;
          }
          if (mode === "verify") return await verifyMirrorContinuation({ origin, mirror, api, envelope,
            approvedSha256: values["approved-sha256"], journalPath: path.resolve(values.journal), planPath: path.resolve(values.plan),
            outputDirectory: await safeOutput(path.resolve(values["output-dir"]), plan.archive_root), saveJson, diagnostics,
            verificationOperation: { owner, run_id: runId, lock: { ...identity, backend_pid: session } } });
          const writerGitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("../..", import.meta.url), encoding: "utf8" }).trim();
          const operation = { ...v3PublicationOperation({ owner, runId, writerGitSha, nonce: `${runId}:${session}` }),
            lock: { ...identity, backend_pid: session } };
          if (mode === "recover") return await recoverMirrorContinuation({ origin, mirror, api, envelope,
            approvedSha256: values["approved-sha256"], journalPath: path.resolve(values.journal),
            planPath: path.resolve(values.plan), operation, diagnostics, settlement: values["settlement-evidence"] });
          const journalDirectory = await safeOutput(await realpath(values["journal-dir"]), plan.archive_root);
          return await applyMirrorContinuation({ origin, mirror, api, envelope, approvedSha256: values["approved-sha256"],
            executionApproval: values["execution-approval"], journalDirectory, operation, planPath: path.resolve(values.plan),
            mirrorJournalPath, mirrorJournalSha256,
            diagnostics });
        } finally { diagnostics.global_lock_ms = Math.round(performance.now() - lockStarted); }
      }), { applicationName: owner });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    progress.stop();
    if (failed) console.error(JSON.stringify({ mode, diagnostics }));
  }
  if (result && mode !== "plan") result.diagnostics = diagnostics;
  if (mode !== "plan") console.log(JSON.stringify(result, null, 2));
  else console.log(JSON.stringify({ evidence_path: result.evidence_path, approved_sha256: result.approvedSha256,
    deferred_files: result.report.deferred_files, scheduled_files: result.report.scheduled_files,
    already_absent_files: result.report.already_absent_files, folder_actions: result.report.folders.length, scheduled_bytes: result.report.scheduled_bytes, diagnostics }, null, 2));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => { if (result?.ok === false) process.exitCode = 1; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

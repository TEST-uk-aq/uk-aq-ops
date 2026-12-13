#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { configuredHistoryDropboxRoot, resolveHistoryBackupR2 } from "../backup_r2/lib/history_backup_targets.mjs";
import { isRcloneNotFoundMessage, joinTargetPath } from "../backup_r2/lib/rclone.mjs";
import { resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { publicationTrackingEnabled, v3PublicationOperation } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { collectDiagnostics, createOrigin, readPlan, safeOutput, saveJson, startProgress } from "./uk_aq_retire_connector_observation_history.mjs";
import { applyMirror, authenticateMirrorPlan, planMirror, verifyMirror, generation } from "./lib/uk_aq_retirement_mirror.mjs";

const usage = `Usage (selected v3 history backup profile)
  plan --retirement-journal PATH --retirement-sha256 SHA --retirement-verify PATH
      --quarantine-dir PATH --output-dir PATH [--settlement-evidence REF]
  apply --plan PATH --approved-sha256 SHA --retirement-verify PATH --execution-approval REF --journal-dir PATH
  verify --plan PATH --approved-sha256 SHA --output-dir PATH
`;

export function mirrorTransport(target, rcloneBin, signal, diagnostics) {
  const run = promisify(execFile);
  const bounded = async (args, maxBuffer = 256 * 1024 * 1024) => {
    if (diagnostics) diagnostics.dropbox_requests++;
    return run(rcloneBin, [...args, "--retries", "1", "--low-level-retries", "1", "--timeout", "30s"],
      { signal, timeout: 120_000, maxBuffer });
  };
  const remote = key => joinTargetPath(target, key);
  const listing = async (key, stat) => {
    try {
      const { stdout } = await bounded(["lsjson", remote(key), ...(stat ? ["--stat"] : ["--recursive", "--files-only"]),
        "--hash", "--hash-type", "dropbox"]);
      const value = JSON.parse(stdout);
      if (stat && value) return { ...value, Path: path.posix.basename(key) };
      if (stat || Array.isArray(value)) return value;
      throw new Error(`Invalid Dropbox listing for ${key}`);
    } catch (error) {
      if (error.stderr && isRcloneNotFoundMessage(error.stderr)) return stat ? null : [];
      throw new Error(`Dropbox listing failed for ${key}: ${error.stderr?.trim() || error.message}`, { cause: error });
    }
  };
  return { target, async read(key) {
    const { stdout } = await bounded(["cat", remote(key)]);
    if (diagnostics) diagnostics.dropbox_read_bytes += Buffer.byteLength(stdout);
    return stdout;
  }, list: key => listing(key, false), stat: key => listing(key, true),
  async download(key, filename) {
    await bounded(["copyto", remote(key), filename], 4 * 1024 * 1024);
    if (diagnostics) diagnostics.dropbox_read_bytes += (await lstat(filename)).size;
  },
  remove: key => bounded(["deletefile", remote(key)], 4 * 1024 * 1024) };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const flags = ["retirement-journal", "retirement-sha256", "retirement-verify", "quarantine-dir", "output-dir",
    "settlement-evidence", "plan", "approved-sha256", "execution-approval", "journal-dir"];
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true,
    options: { help: { type: "boolean" }, ...Object.fromEntries(flags.map(flag => [flag, { type: "string" }])) } });
  if (values.help) { console.log(usage); return; }
  const [mode] = positionals;
  const modes = { plan: ["retirement-journal", "retirement-sha256", "retirement-verify", "quarantine-dir", "output-dir"],
    apply: ["plan", "approved-sha256", "retirement-verify", "execution-approval", "journal-dir"],
    verify: ["plan", "approved-sha256", "output-dir"] };
  if (positionals.length !== 1 || !modes[mode]?.every(flag => values[flag]?.trim()) ||
    Object.keys(values).some(flag => !modes[mode].includes(flag) && !(mode === "plan" && flag === "settlement-evidence"))) throw new Error(usage);
  const approvedSha256 = values["approved-sha256"];
  const envelope = values.plan && await readPlan(path.resolve(values.plan));
  const plan = envelope && authenticateMirrorPlan(envelope, approvedSha256);
  if (resolveObservationHistoryGeneration(env) !== generation) throw new Error("Mirror convergence requires selected v3 history");
  const r2 = resolveHistoryBackupR2(env);
  const target = { endpoint: r2.endpoint, bucket: r2.bucket, region: r2.region };
  const destination = configuredHistoryDropboxRoot(env);
  const owner = "observation_retirement_mirror";
  const runId = randomUUID();
  const verification = values["retirement-verify"] && await readPlan(path.resolve(values["retirement-verify"]));
  const diagnostics = collectDiagnostics();
  const progress = startProgress(diagnostics, `retirement_mirror_${mode}`);
  let result;
  let failed = false;
  try {
    result = await withHistoryWriterClient(env.SUPABASE_DB_URL || env.DATABASE_URL, client =>
      withObservationsGlobalOperationLock({ client, owner, runId }, async (identity, lock) => {
        const lockStarted = performance.now();
        try {
          const session = await lock.assertOwned();
          const mirror = mirrorTransport(destination, env.UK_AQ_R2_HISTORY_BACKUP_RCLONE_BIN || "rclone", lock.signal, diagnostics);
          const origin = createOrigin(r2, publicationTrackingEnabled(env), target, lock, diagnostics, "verify", progress);
          if (mode === "plan") {
            const { report, approvedSha256 } = await planMirror({ origin, mirror, verification, quarantineDirectory: values["quarantine-dir"],
              settlement: values["settlement-evidence"], input: { journal_path: path.resolve(values["retirement-journal"]),
                approved_sha256: values["retirement-sha256"] } });
            return { report, approvedSha256 };
          }
          if (mode === "verify") return await verifyMirror({ origin, mirror, plan });
          const journalDirectory = await safeOutput(await realpath(values["journal-dir"]), plan.archive.root);
          const writerGitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("../..", import.meta.url), encoding: "utf8" }).trim();
          const operation = { ...v3PublicationOperation({ owner, runId, writerGitSha, nonce: `${runId}:${session}` }), lock: { ...identity, backend_pid: session } };
          return await applyMirror({ origin, mirror, envelope, approvedSha256, verification, journalDirectory, operation,
            executionApproval: values["execution-approval"] });
        } finally {
          diagnostics.global_lock_ms = Math.round(performance.now() - lockStarted);
        }
      }), { applicationName: owner });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    progress.stop();
    if (failed) console.error(JSON.stringify({ mode, diagnostics }));
  }
  result.diagnostics = diagnostics;
  if (mode !== "apply") {
    const directory = await safeOutput(path.resolve(values["output-dir"]), (plan ?? result.report).archive.root);
    result.evidence_path = await saveJson(directory, mode === "plan" ? "mirror-plan.json" : `mirror-verify-${runId}.json`, result);
  }
  console.log(JSON.stringify(mode === "plan" ? { evidence_path: result.evidence_path, approved_sha256: result.approvedSha256,
    deletes: result.report.deletes.length, deferred: result.report.deferred.length, retired_units: result.report.units, diagnostics } : result, null, 2));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => { if (result?.ok === false) process.exitCode = 1; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import {
  hasRequiredR2Config, r2DeleteObjects, r2GetObjectBounded, r2HeadObject, r2ListObjectsV2, r2PutObjectConditional, sha256Hex,
} from "../../workers/shared/r2_sigv4.mjs";
import { resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { publicationTrackingEnabled, v3PublicationOperation } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { resolveR2HistoryIndexConfig } from "../../workers/shared/uk_aq_r2_history_index.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import {
  applyRetirement, authenticateRetirementPlan, buildRetirementPlan, generation, normalizeSelection, verifyRetirement,
} from "./lib/uk_aq_connector_history_retirement.mjs";
import { createSuccessorVerification } from "./lib/uk_aq_retirement_mirror.mjs";

const HELP = `Usage (selected v3 history profile)
  [plan] --connector-id ID
      (--all-dates | --start-day YYYY-MM-DD --end-day YYYY-MM-DD)
      (--all-pollutants | --pollutants CODE[,CODE...])
      --archive-root PATH --output-dir PATH --reason TEXT
  plan --recovery-journal PATH --original-approved-sha256 DIGEST --settlement-evidence REFERENCE --output-dir PATH
  apply --plan PATH --approved-sha256 DIGEST --execution-approval REFERENCE --journal-dir PATH
  verify --plan PATH --approved-sha256 DIGEST --output-dir PATH
  verify-successor --plan PATH --approved-sha256 DIGEST --journal PATH --retirement-verify PATH
      --settlement-evidence REFERENCE --output-dir PATH

verify-successor is read only. It proves that a completed, verified retirement still holds
after later legitimate R2 publications, and writes a separate linked receipt.
Use the operator-selected environment profile. Optional --environment is a diagnostic label.
The execution approval must attest to target review, archive durability, maintenance
exclusion and settlement or isolation of any earlier unresolved writes.
`;

export function parseRetirementArgs(argv) {
  const { values, positionals, tokens } = parseArgs({ args: argv, tokens: true, allowPositionals: true, options: {
    help: { type: "boolean" }, environment: { type: "string" }, "connector-id": { type: "string" },
    "all-dates": { type: "boolean" }, "start-day": { type: "string" }, "end-day": { type: "string" },
    "all-pollutants": { type: "boolean" }, pollutants: { type: "string" }, "archive-root": { type: "string" },
    "output-dir": { type: "string" }, plan: { type: "string" }, "approved-sha256": { type: "string" },
    reason: { type: "string" }, "execution-approval": { type: "string" }, "journal-dir": { type: "string" },
    "recovery-journal": { type: "string" }, "original-approved-sha256": { type: "string" }, "settlement-evidence": { type: "string" },
    journal: { type: "string" }, "retirement-verify": { type: "string" },
  } });
  if (values.help) return { help: true };
  const seen = new Set();
  for (const token of tokens.filter(token => token.kind === "option")) {
    if (seen.has(token.name) || token.value === "") throw new Error(`Repeat or empty option: --${token.name}`);
    seen.add(token.name);
  }
  const [mode = "plan"] = positionals;
  if (positionals.length > 1 || !["plan", "apply", "verify", "verify-successor"].includes(mode)) throw new Error("Use --help for supported commands");
  const recoveryOptions = ["recovery-journal", "original-approved-sha256", "settlement-evidence"];
  const recoveryPlan = mode === "plan" && recoveryOptions.some(option => seen.has(option));
  const allowed = recoveryPlan ? ["environment", "output-dir", ...recoveryOptions]
    : mode === "plan" ? ["environment", "output-dir", "connector-id", "all-dates", "start-day", "end-day",
    "all-pollutants", "pollutants", "archive-root", "reason"] : ["environment", "plan", "approved-sha256",
    ...(mode === "apply" ? ["execution-approval", "journal-dir"] : ["output-dir"]),
    ...(mode === "verify-successor" ? ["journal", "retirement-verify", "settlement-evidence"] : [])];
  for (const key of seen) if (!allowed.includes(key)) throw new Error(`--${key} does not belong to ${mode}`);
  if (mode !== "apply" && !values["output-dir"]) throw new Error("--output-dir is required");
  const output = values["output-dir"] && path.resolve(values["output-dir"]);
  const label = values.environment?.trim();
  if (mode !== "plan") {
    const approvedSha256 = values["approved-sha256"];
    if (!values.plan || !/^[a-f0-9]{64}$/.test(approvedSha256 ?? "")) throw new Error("A plan and SHA-256 approval are required");
    const executionApproval = values["execution-approval"]?.trim();
    const journalDirectory = values["journal-dir"] && path.resolve(values["journal-dir"]);
    if (mode === "apply" && (!executionApproval || executionApproval.length > 500 || !journalDirectory)) {
      throw new Error("APPLY requires an explicit --execution-approval and --journal-dir");
    }
    const settlement = values["settlement-evidence"]?.trim();
    if (mode === "verify-successor" && (!values.journal || !values["retirement-verify"] || !settlement || settlement.length > 500)) {
      throw new Error("Successor VERIFY requires the completed journal, original VERIFY and settlement evidence");
    }
    return { mode, label, planPath: path.resolve(values.plan), approvedSha256, output, executionApproval, journalDirectory,
      ...(mode === "verify-successor" ? { settlement, journalPath: path.resolve(values.journal),
        verificationPath: path.resolve(values["retirement-verify"]) } : {}) };
  }
  if (recoveryPlan) {
    const source_sha256 = values["original-approved-sha256"];
    const settlement_evidence = values["settlement-evidence"]?.trim();
    if (!values["recovery-journal"] || !/^[a-f0-9]{64}$/.test(source_sha256 ?? "") || !settlement_evidence || settlement_evidence.length > 500) {
      throw new Error("Recovery PLAN requires the original journal, approved digest and reviewed settlement evidence");
    }
    return { mode, label, output, recovery: { journal_path: path.resolve(values["recovery-journal"]), source_sha256, settlement_evidence } };
  }
  if (!values["archive-root"] || !values.reason?.trim()) throw new Error("An archive root and retirement reason are required");
  return { mode, label, output, archiveRoot: path.resolve(values["archive-root"]), reason: values.reason.trim(),
    selection: normalizeSelection({ connector_id: values["connector-id"], all_dates: values["all-dates"],
      start_day: values["start-day"], end_day: values["end-day"], all_pollutants: values["all-pollutants"],
      pollutants: values.pollutants?.split(","),
    }) };
}

export async function safeOutput(output, archiveRoot) {
  let existing = output;
  for (;;) {
    try { await lstat(existing); break; } catch (error) {
      if (error.code !== "ENOENT") throw error;
      existing = path.dirname(existing);
    }
  }
  const destination = path.resolve(await realpath(existing), path.relative(existing, output));
  const relative = path.relative(archiveRoot, destination);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Use an output directory outside the preservation archive");
  }
  await mkdir(destination, { recursive: true, mode: 0o700 });
  if (await realpath(destination) !== destination) throw new Error("Output directory changed while opening");
  return destination;
}

export async function saveJson(directory, name, value) {
  const output = path.join(directory, name);
  const temporary = path.join(directory, `.${name}.${randomUUID()}.pending`);
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + "\n");
      await file.sync();
    } finally { await file.close(); }
    await link(temporary, output);
  } finally { await unlink(temporary); }
  return output;
}

export async function readPlan(filename) {
  const info = await lstat(filename);
  if (!info.isFile() || info.size > 512 * 1024 * 1024) throw new Error("Invalid plan file or plan exceeds byte budget");
  return JSON.parse(await readFile(filename, "utf8"));
}

export function collectDiagnostics() {
  return { r2_list_requests: 0, r2_list_pages: 0, r2_get_requests: 0, r2_get_bytes: 0, r2_head_requests: 0,
    r2_put_requests: 0, r2_delete_requests: 0, r2_delete_keys: 0,
    dropbox_requests: 0, dropbox_read_bytes: 0, archive_files_hashed: 0, archive_bytes_hashed: 0,
    planning_ms: 0, publication_ms: 0, cleanup_ms: 0, verification_ms: 0, global_lock_ms: 0, phases: {} };
}

export function startProgress(diagnostics, mode) {
  const started = performance.now();
  const counters = Object.keys(diagnostics).filter(key => /_(requests|pages|bytes|hashed|keys)$/.test(key));
  const totals = { scopes_processed: 0, paths_processed: 0, keys_processed: 0 };
  let stageName, stageStarted, before;
  const elapsed = start => Math.round(performance.now() - start);
  const report = () => {
    const requests = counters.filter(key => key.endsWith("_requests")).reduce((sum, key) => sum + diagnostics[key], 0);
    console.error(JSON.stringify({ operation: mode, stage: stageName, ...totals, requests, elapsed_ms: elapsed(started) }));
  };
  const closeStage = () => {
    if (!stageName) return;
    const phase = diagnostics.phases[stageName];
    phase.elapsed_ms += elapsed(stageStarted);
    for (const key of counters) phase[key] = (phase[key] ?? 0) + diagnostics[key] - before[key];
  };
  const stage = name => {
    if (name === stageName) return;
    closeStage();
    stageName = name;
    stageStarted = performance.now();
    before = Object.fromEntries(counters.map(key => [key, diagnostics[key]]));
    diagnostics.phases[name] ??= { elapsed_ms: 0, scopes_processed: 0, paths_processed: 0, keys_processed: 0 };
    report();
  };
  const timer = setInterval(report, 15_000);
  timer.unref();
  stage("waiting_for_lock");
  return { stage, advance(field, amount = 1) {
    totals[field] += amount;
    diagnostics.phases[stageName][field] += amount;
  }, stop() {
    clearInterval(timer);
    closeStage();
    diagnostics.elapsed_ms = elapsed(started);
  } };
}

export function createOrigin(r2, tracking, target, lock, diagnostics, mode, progress) {
  const assertLive = async () => {
    if (lock.requireLiveOwnership) await lock.assertOwned();
    else lock.assertHeld();
  };
  const get = async key => {
    await assertLive();
    diagnostics.r2_get_requests++;
    const result = await r2GetObjectBounded({
      r2, key, max_bytes: 64 * 1024 * 1024, signal: lock.signal, accept_encoding_identity: true,
    });
    diagnostics.r2_get_bytes += result.body.length;
    lock.assertHeld();
    return result;
  };
  return {
    get, target, tracking, diagnostics, progress, assertOwned: () => lock.assertOwned(),
    async head(key) {
      await assertLive();
      diagnostics.r2_head_requests++;
      return r2HeadObject({ r2, key, accept_encoding_identity: true, assertHeld: lock.assertHeld });
    },
    ...(mode === "apply" ? {
      async putConditional(request) {
        await assertLive();
        diagnostics.r2_put_requests++;
        return await r2PutObjectConditional({ ...request, r2 });
      },
      async deleteObjects(keys) {
        await assertLive();
        diagnostics.r2_delete_requests++;
        diagnostics.r2_delete_keys += keys.length;
        return await r2DeleteObjects({ r2, keys, assertHeld: lock.assertHeld, max_attempts: 1 });
      },
    } : {}),
    async getOptional(key) {
      try { return await get(key); } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },
    async *list(prefix, delimiter) {
      let token = null;
      const visited = new Set();
      do {
        await lock.assertOwned();
        const page = await r2ListObjectsV2({ r2, prefix, delimiter, continuation_token: token, require_valid_listing: true,
          on_attempt: () => { diagnostics.r2_list_requests++; } });
        lock.assertHeld();
        const items = [...page.entries, ...page.common_prefixes.map(common_prefix => ({ common_prefix }))];
        if (items.length > 1000 || Boolean(page.next_token) !== page.is_truncated ||
            (page.is_truncated && !items.length) || visited.has(page.next_token) || visited.size >= 30_000) {
          throw new Error(`Invalid R2 listing pagination: ${prefix}`);
        }
        diagnostics.r2_list_pages++;
        yield* items.sort((left, right) => Buffer.compare(
          Buffer.from(left.key ?? left.common_prefix), Buffer.from(right.key ?? right.common_prefix)));
        token = page.next_token;
        if (token) visited.add(token);
      } while (token);
    },
  };
}

function writerRevision() {
  const cwd = new URL("../..", import.meta.url);
  const writerSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const diff = execFileSync("git", ["diff", "--binary", "--no-ext-diff", "--no-textconv", writerSha, "--",
    "scripts/operations/uk_aq_retire_connector_observation_history.mjs", "scripts/operations/lib/uk_aq_connector_history_retirement.mjs",
    "scripts/backup_r2", "workers/shared", "package-lock.json", "package.json"],
  { cwd, maxBuffer: 32 * 1024 * 1024 });
  return { writerSha, writerWorktreeSha256: sha256Hex(diff) };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseRetirementArgs(argv);
  if (args.help) { console.log(HELP); return; }
  const envelope = args.planPath && await readPlan(args.planPath);
  const approved = envelope && authenticateRetirementPlan(envelope, args.approvedSha256);
  if (resolveObservationHistoryGeneration(env) !== generation) {
    throw new Error("Retirement requires the selected v3 observation history generation");
  }
  const { r2 } = resolveR2HistoryIndexConfig(env);
  if (!hasRequiredR2Config(r2)) throw new Error("The selected R2 profile lacks required configuration");
  const endpoint = new URL(r2.endpoint);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search ||
    endpoint.hash || endpoint.pathname !== "/") throw new Error("Invalid selected R2 endpoint");
  const target = { endpoint: endpoint.origin, bucket: r2.bucket, region: r2.region };
  if (approved && !isDeepStrictEqual(target, approved.target)) throw new Error("Reviewed plan targets a different R2 configuration");

  const verifying = ["verify", "verify-successor"].includes(args.mode);
  const archiveRoot = args.recovery ? null : verifying ? approved.archive.root
    : await realpath(approved?.archive.root ?? args.archiveRoot);
  let output = args.recovery ? null : args.mode === "apply"
    ? await safeOutput(await realpath(args.journalDirectory), archiveRoot) : await safeOutput(args.output, archiveRoot);
  const owner = args.mode === "apply" ? "observation_history_retirement" : "observation_history_retirement_inspection";
  const runId = randomUUID();
  const diagnostics = collectDiagnostics();
  const tracking = publicationTrackingEnabled(env);
  const revision = verifying ? null : writerRevision();
  let lockStarted;
  let result;
  const progress = startProgress(diagnostics, args.recovery ? "retirement_recovery_plan" : `retirement_${args.mode}`);
  try {
    result = await withHistoryWriterClient(env.SUPABASE_DB_URL || env.DATABASE_URL, async client => {
      try {
        return await withObservationsGlobalOperationLock({ client, owner, runId,
          diagnosticEnvironment: args.label ?? env.UK_AQ_ENV_NAME }, async (lockIdentity, lock) => {
          lockStarted = performance.now();
          const session = await lock.assertOwned();
          const origin = createOrigin(r2, tracking, target, lock, diagnostics, args.mode, progress);
          if (args.mode === "verify") return verifyRetirement({ origin, envelope, approvedSha256: args.approvedSha256 });
          if (args.mode === "verify-successor") {
            return createSuccessorVerification({ origin, input: { journal_path: args.journalPath, approved_sha256: args.approvedSha256 },
              verificationPath: args.verificationPath, settlement: args.settlement,
              operation: { owner, run_id: runId, lock: { ...lockIdentity, backend_pid: session } } });
          }
          if (args.mode === "apply") {
            const operationIdentity = v3PublicationOperation({ owner, runId, writerGitSha: revision.writerSha,
              nonce: `${runId}:${session}` });
            return applyRetirement({ ...args, ...revision, origin, envelope, operationIdentity, journalDirectory: output,
              lockEvidence: { ...lockIdentity, backend_pid: session } });
          }
          const { report, approvedSha256 } = await buildRetirementPlan({ ...args, ...revision, origin, archiveRoot });
          return { report, approvedSha256 };
        });
      } finally {
        if (lockStarted !== undefined) diagnostics.global_lock_ms = Math.round(performance.now() - lockStarted);
      }
    }, { applicationName: owner });
  } catch (error) {
    progress.stop();
    diagnostics.peak_rss_kib = process.resourceUsage().maxRSS;
    if (!output) {
      console.error(JSON.stringify({ mode: args.mode, diagnostics }));
      throw error;
    }
    const evidence = await saveJson(output, `${args.mode}-failure-${runId}.json`, {
      ok: false, mode: args.mode, target, finding: error.message, diagnostics,
    });
    throw new Error(`${error.message} (evidence: ${evidence})`, { cause: error });
  }
  progress.stop();
  diagnostics.peak_rss_kib = process.resourceUsage().maxRSS;
  result.diagnostics = diagnostics;
  output ??= await safeOutput(args.output, result.report.archive.root);
  const filename = args.mode === "plan" ? "plan.json" : `${args.mode}-${runId}.json`;
  const evidencePath = await saveJson(output, filename, result);
  console.log(JSON.stringify({ evidence_path: evidencePath, diagnostics,
    approved_sha256: result.approvedSha256 ?? result.approved_sha256,
    ...(args.mode === "plan" ? { totals: result.report.totals, blockers: result.report.blockers }
      : args.mode === "verify-successor" ? { ok: result.ok, source: result.report.source, absence: result.report.absence } : {
      ok: result.ok, journal_path: result.journal_path, logical_absence: result.logical_absence,
      physical_absence: result.physical_absence, failures: result.failures,
    }) }, null, 2));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => { if (result?.ok === false) process.exitCode = 1; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

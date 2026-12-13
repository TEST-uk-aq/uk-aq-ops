#!/usr/bin/env node
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, writeSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal, parseArgs, promisify } from "node:util";

import { configuredHistoryDropboxRoot, resolveHistoryBackupR2 } from "../backup_r2/lib/history_backup_targets.mjs";
import { createOperatorRun, redactOperatorText } from "../index_v3_migration/operator_execution.mjs";
import { resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import {
  active, digest, fileHash, hashBytes, loadEvidence, readJson, requireThat, selectedScopes, shaPattern, stores,
} from "./lib/uk_aq_inactive_history_scope.mjs";
import { activePins, batchLimits, dropboxTransport, r2Transport, validateRetainedBackup } from "./lib/uk_aq_inactive_history_transport.mjs";
import {
  assertAbsent, authenticateLegacyPacks, createSpool, inventory, inventorySummary, loadSchedule, openJournal,
  readJournal, reconcile, recordOutcomes, remainingBatches, syncDir, writeRetainedDirectories, writeSchedule,
} from "./lib/uk_aq_inactive_history_journal.mjs";

const HELP = `Use the existing selected v3 environment profile and a durable private --work-dir.
  plan --work-dir DIR --evidence FILE --reason TEXT [--backup-state] [--legacy-binding-packs]
  apply|verify --work-dir DIR --plan FILE --approved-sha256 SHA --stage r2|dropbox
  recover-plan --work-dir DIR --plan FILE --approved-sha256 SHA --stage r2|dropbox [--settlement-evidence FILE]
  recover-apply --work-dir DIR --plan FILE --approved-sha256 SHA --stage r2|dropbox
      --recovery-plan FILE --recovery-approved-sha256 SHA
  APPLY modes also require --execution-approval REF.
  Dropbox stages also require --r2-verify FILE --r2-verify-sha256 SHA.
  See UK_AQ_INACTIVE_HISTORY_GENERATION_RETIREMENT.md for the evidence format and run sequence.
`;
const modeOptions = {
  plan: ["evidence", "reason", "backup-state", "legacy-binding-packs"],
  apply: ["execution-approval"],
  verify: [],
  "recover-plan": ["settlement-evidence"],
  "recover-apply": ["recovery-plan", "recovery-approved-sha256", "execution-approval"],
};
const approvalType = "uk_aq_inactive_history_generation_retirement_v1";
const recoveryType = "uk_aq_inactive_history_generation_recovery_v1";
const verifyType = "uk_aq_inactive_history_generation_verification_v1";
const execFile = promisify(execFileCallback);
const repo = fileURLToPath(new URL("../..", import.meta.url));

function argumentsFor(argv) {
  const flags = new Set(["work-dir", "plan", "approved-sha256", "stage", "r2-verify", "r2-verify-sha256", ...Object.values(modeOptions).flat()]);
  const booleans = new Set(["help", "backup-state", "legacy-binding-packs"]);
  const { positionals, values, tokens } = parseArgs({ args: argv, allowPositionals: true, tokens: true,
    options: Object.fromEntries([...flags, "help"].map(flag => [flag, { type: booleans.has(flag) ? "boolean" : "string" }])) });
  if (values.help) return { help: true };
  const [mode] = positionals;
  requireThat(positionals.length === 1 && Object.hasOwn(modeOptions, mode), HELP);
  const common = ["work-dir", ...(mode === "plan" ? [] : ["plan", "approved-sha256", "stage"])];
  if (values.stage === "dropbox") common.push("r2-verify", "r2-verify-sha256");
  const allowed = [...common, ...modeOptions[mode]];
  const optional = ["backup-state", "legacy-binding-packs", "settlement-evidence"];
  const present = tokens.filter(token => token.kind === "option").map(token => token.name);
  requireThat(new Set(present).size === present.length && present.every(flag => allowed.includes(flag)) &&
    allowed.every(flag => optional.includes(flag) || values[flag]?.trim()), HELP);
  if (mode !== "plan") requireThat(stores.includes(values.stage), "--stage must be r2 or dropbox");
  for (const flag of present) {
    if (flag.endsWith("sha256")) requireThat(shaPattern.test(values[flag]), `Invalid SHA-256 for --${flag}`);
  }
  if (values["execution-approval"]) requireThat(values["execution-approval"].trim().length <= 1000 &&
    !shaPattern.test(values["execution-approval"].trim()), "--execution-approval requires a separate operator reference");
  return { mode, ...values, selection: { backup_state: Boolean(values["backup-state"]), binding_packs: Boolean(values["legacy-binding-packs"]) } };
}

async function codeIdentity() {
  const git = args => execFile("git", args, { cwd: repo, maxBuffer: 32 * 1024 * 1024, encoding: "buffer" });
  const revision = (await git(["rev-parse", "HEAD"])).stdout.toString().trim();
  const dependencies = (await git(["diff", "--binary", "--no-ext-diff", "--no-textconv", revision, "--",
    "scripts/backup_r2/lib", "scripts/index_v3_migration/operator_execution.mjs", "workers/shared", "package.json", "package-lock.json"])).stdout;
  const source = [
    "scripts/operations/uk_aq_retire_inactive_history_generation.mjs",
    ...["scope", "transport", "journal"].map(part => `scripts/operations/lib/uk_aq_inactive_history_${part}.mjs`),
  ];
  const files = await Promise.all(source.map(file => fileHash(path.join(repo, file))));
  return { git_head: revision, shared_worktree_sha256: hashBytes(dependencies), source_sha256: digest(files) };
}

async function save(directory, name, object) {
  const filename = path.join(directory, name);
  const file = await open(filename, "wx", 0o600);
  try { await file.writeFile(JSON.stringify(object, null, 2) + "\n"); await file.sync(); } finally { await file.close(); }
  await syncDir(directory);
  return filename;
}

function reporter(run, args, env) {
  const started = performance.now();
  const counts = { inventoried_objects: 0, inventoried_bytes: 0, inventoried_directories: 0, scheduled: 0, deleted: 0, remaining: 0,
    already_absent: 0, uncertain: 0, r2_requests: 0, dropbox_requests: 0 };
  const durations = {};
  let phase, phaseStart, phaseDeleted, logFailed = false;
  const elapsed = () => Math.round(performance.now() - started);
  const output = event => {
    const phaseMs = Math.round(performance.now() - phaseStart);
    const delta = counts.deleted - phaseDeleted;
    const eta = phase === "delete" && delta > 0 && phaseMs > 0 ? Math.round(phaseMs * counts.remaining / delta) : null;
    const line = redactOperatorText(JSON.stringify({ ...event, phase, phase_elapsed_ms: phaseMs, elapsed_ms: elapsed(),
      eta_ms_approx: eta, ...counts }), env) + "\n";
    try { process.stderr.write(line); } catch { /* diagnostic only */ }
    try { writeSync(run.fd, line); } catch {
      if (!logFailed) {
        logFailed = true;
        try { process.stderr.write("Operator log became unwritable\n"); } catch { /* diagnostic only */ }
      }
    }
  };
  const timer = setInterval(() => output({ event: "heartbeat" }), 15_000);
  timer.unref();
  const completePhase = status => {
    if (!phase) return;
    durations[phase] = (durations[phase] ?? 0) + Math.round(performance.now() - phaseStart);
    output({ event: status });
  };
  return { counts, output, elapsed, phaseDurations() {
    return { ...durations, ...(phase ? { [phase]: (durations[phase] ?? 0) + Math.round(performance.now() - phaseStart) } : {}) };
  }, stage(name) {
    completePhase("phase_completed");
    phase = name;
    phaseStart = performance.now();
    phaseDeleted = counts.deleted;
    output({ event: "phase_started" });
  }, stop(status) {
    clearInterval(timer);
    completePhase(status);
    try { closeSync(run.fd); } catch { /* diagnostic only */ }
  } };
}

function authenticate(envelope, type, sha256) {
  const approval = envelope?.approval;
  requireThat(approval?.type === type && envelope.approved_sha256 === sha256 && digest(approval) === sha256,
    "Evidence does not match the reviewed SHA-256 digest");
  return approval;
}

const schedulePath = (directory, store) => path.join(directory, store + "-schedule.jsonl");
const journalPath = (directory, store) => path.join(directory, store + "-journal.jsonl");
const retainedDirectoryPath = directory => path.join(directory, "dropbox-retained-directories.jsonl");

async function reportRetainedDirectories(db, directory) {
  const inventory = retainedDirectoryPath(directory);
  return { ...await writeRetainedDirectories(db, inventory), inventory };
}

async function makePlan(state) {
  const { args, code, target, directory, evidence, transport, db, report, closePins, lock } = state;
  const schedules = {};
  const summaries = {};
  await save(directory, "preservation.json", evidence.evidence);
  for (const store of stores) {
    report.stage("inventory_" + store);
    await inventory({ db, store, transport, selection: args.selection, evidence, progress: report.counts, freshPlan: true });
  }
  if (args.selection.binding_packs) {
    report.stage("authenticate_legacy_pack_ownership");
    await authenticateLegacyPacks(db, transport);
  }
  report.stage("write_review_schedules");
  for (const store of stores) {
    summaries[store] = inventorySummary(db, store);
    schedules[store] = await writeSchedule(db, store, schedulePath(directory, store));
  }
  const blocked = stores.some(store => summaries[store].blocked);
  const scheduled = stores.reduce((sum, store) => sum + (blocked ? 0 : schedules[store].objects), 0);
  Object.assign(report.counts, { scheduled, remaining: scheduled });
  const directory_cleanup = await writeRetainedDirectories(db, retainedDirectoryPath(directory));
  const active_authority = await closePins();
  const approval = { type: approvalType, code, target, generation: active.version, selection: args.selection,
    reason: args.reason, evidence_sha256: digest(evidence.evidence), schedules, directory_cleanup, blocked };
  await lock.assertOwned();
  const filename = await save(directory, "plan.json", { approval, approved_sha256: digest(approval), active_authority, summaries });
  const status = scheduled || directory_cleanup.directories ? "planned" : "verified_no_op";
  return { status: blocked ? "blocked" : status,
    plan: filename, approved_sha256: digest(approval), preservation: path.join(directory, "preservation.json"),
    schedules: stores.map(store => schedulePath(directory, store)), summaries, active_authority,
    directory_cleanup: { ...directory_cleanup, inventory: retainedDirectoryPath(directory) } };
}

async function loadSettlement(filename, originalSha, store, journalSha, job) {
  const content = await readJson(path.resolve(filename), 128 * 1024);
  requireThat(content?.version === 1 && content.original_approved_sha256 === originalSha &&
    content.stage === store && content.journal_sha256 === journalSha && content.settled === true &&
    (content.dropbox_job_id ?? null) === (job ?? null) &&
    typeof content.reference === "string" && content.reference.trim() && typeof content.finding === "string" && content.finding.trim(),
  "Settlement evidence must identify the unsettled request, establish provider-side settlement or effective isolation, and bind the original approval and journal digest");
  return { content, sha256: digest(content) };
}

async function confirmR2Gate(state) {
  const { args, approval, originalDirectory, target, directory } = state;
  const file = path.resolve(args["r2-verify"]);
  requireThat(path.dirname(file) !== directory, "Dropbox execution requires a separate R2 VERIFY invocation");
  const receipt = authenticate(await readJson(file), verifyType, args["r2-verify-sha256"]);
  requireThat(receipt.stage === "r2" && receipt.original_approved_sha256 === args["approved-sha256"] &&
    equal(receipt.target, target) && ["verified", "verified_no_op"].includes(receipt.status),
  "Dropbox execution requires successful independent R2 verification for this plan");
  if (receipt.journal_sha256) {
    requireThat(receipt.journal_sha256 === await fileHash(journalPath(originalDirectory, "r2")),
      "The R2 journal changed since independent verification");
  } else requireThat(approval.schedules.r2.objects === 0, "Missing R2 retirement journal evidence");
  await refreshInventory(state, "r2");
  assertAbsent(state.db, "r2");
  return args["r2-verify-sha256"];
}

async function refreshInventory({ db, transport, approval, report }, store, phase = "inventory_" + store) {
  report.stage(phase);
  await inventory({ db, store, transport, selection: approval.selection, progress: report.counts });
}

async function loadOriginal(state) {
  const { args, code, target, db, report, approval, originalDirectory, evidence } = state;
  report.stage("authenticate_schedule");
  requireThat(!approval.blocked && approval.generation === active.version && equal(approval.target, target) &&
    equal(approval.code, code) && digest(evidence.evidence) === approval.evidence_sha256,
  "Original plan is blocked or the reviewed target, code, or evidence has changed");
  requireThat(approval.directory_cleanup?.mutation_authorised === false &&
    await fileHash(retainedDirectoryPath(originalDirectory)) === approval.directory_cleanup.sha256,
  "The reviewed Dropbox directory inventory is missing or changed");
  const revalidateDropboxBeforeR2 = args.stage === "r2" && args.mode !== "verify";
  await loadSchedule(db, args.stage, schedulePath(originalDirectory, args.stage), approval.schedules[args.stage],
    approval.selection, evidence);
  if (revalidateDropboxBeforeR2) {
    await loadSchedule(db, "dropbox", schedulePath(originalDirectory, "dropbox"), approval.schedules.dropbox, approval.selection, evidence);
  }
  report.counts.scheduled = approval.schedules[args.stage].objects;
  report.counts.remaining = report.counts.scheduled;
  return revalidateDropboxBeforeR2;
}

async function recover(state, previous, r2VerifySha) {
  const { args, db, directory, report, originalDirectory, transport } = state;
  const store = args.stage;
  const journal = journalPath(originalDirectory, store);
  requireThat(previous && !previous.completed, "Recovery requires an interrupted stage journal; VERIFY completed stages");
  const expected = args.mode === "recover-apply" && authenticate(await readJson(path.resolve(args["recovery-plan"])),
    recoveryType, args["recovery-approved-sha256"]);
  const originalSha = args["approved-sha256"];
  if (expected) requireThat(expected.original_approved_sha256 === originalSha && expected.stage === store &&
    expected.journal_sha256 === previous.sha256 && expected.r2_verify_sha256 === r2VerifySha,
  "The original journal or the R2 verification changed since the recovery review");
  report.stage("settle_previous_attempt");
  report.counts.uncertain = previous.pending?.rows.length ?? 0;
  let settlement = null;
  let settledOutcomes = null;
  if (previous.pending?.job) {
    try {
      settledOutcomes = await transport[store].poll(previous.pending.job, previous.pending.rows);
      recordOutcomes(db, store, previous.pending.keys, settledOutcomes);
    } catch (error) {
      if (error.code !== "DROPBOX_JOB_UNAVAILABLE") throw error;
    }
  }
  if (previous.pending && !settledOutcomes) {
    const source = expected?.settlement?.file ?? (args["settlement-evidence"] && path.resolve(args["settlement-evidence"]));
    requireThat(source, `An unacknowledged batch requires explicit provider settlement evidence. Journal SHA-256 ${previous.sha256}`);
    const finding = await loadSettlement(source, originalSha, store, previous.sha256, previous.pending.job);
    settlement = { file: source, sha256: finding.sha256 };
  }
  report.counts.uncertain = 0;
  await refreshInventory(state, store);
  const reconciliation = reconcile(db, store, true);
  Object.assign(report.counts, reconciliation);
  const remaining = await writeSchedule(db, store, schedulePath(directory, store), true);
  const recovery = { type: recoveryType, original_approved_sha256: originalSha, stage: store, journal_sha256: previous.sha256,
    r2_verify_sha256: r2VerifySha, settlement, settled_outcomes_sha256: settledOutcomes ? digest(settledOutcomes) : null,
    reconciliation, remaining };
  if (expected) {
    requireThat(equal(recovery, expected), "Recovery inventory, remote outcomes, or reviewed settlement changed");
    const reviewedSchedule = schedulePath(path.dirname(path.resolve(args["recovery-plan"])), store);
    requireThat(await fileHash(reviewedSchedule) === remaining.sha256, "Reviewed recovery schedule is missing or changed");
    return { reconciliation, settlement, settledOutcomes };
  }
  const active_authority = await state.closePins();
  await state.lock.assertOwned();
  const filename = await save(directory, "recovery-plan.json", {
    approval: recovery, approved_sha256: digest(recovery), journal, active_authority,
  });
  return { status: "recovery_planned", recovery_plan: filename, schedule: schedulePath(directory, store),
    approved_sha256: digest(recovery), journal, reconciliation, active_authority };
}

async function apply(state, header, previous, r2VerifySha) {
  const { args, originalDirectory, directory, db, lock, report, transport, closePins } = state;
  const store = args.stage;
  const filename = journalPath(originalDirectory, store);
  const recovering = args.mode === "recover-apply";
  requireThat(recovering || !previous, "Stage journal already exists; use recovery or VERIFY");
  const recovery = recovering ? await recover(state, previous, r2VerifySha) : null;
  if (!recovering) {
    await refreshInventory(state, store);
    Object.assign(report.counts, reconcile(db, store, false));
  }
  // Verify current locked authority just before creating the mutation journal
  // and again before committing successful completion.
  await closePins();
  await lock.assertOwned();
  const journal = await openJournal(filename, header, previous, directory);
  let sequence = previous?.sequence ?? 0;
  try {
    await journal.append("execution", { execution_approval: args["execution-approval"], run: directory,
      session: state.session, r2_verify_sha256: r2VerifySha,
      recovery_approved_sha256: args["recovery-approved-sha256"] || null,
      recovery_plan: args["recovery-plan"] ? path.resolve(args["recovery-plan"]) : null });
    if (recovery?.settledOutcomes) await journal.append("outcome", { sequence, outcomes: recovery.settledOutcomes });
    if (recovery?.settlement) await journal.append("settled", { sequence, evidence: recovery.settlement });
    report.stage("delete");
    for (const rows of remainingBatches(db, store)) {
      const keys = rows.map(row => row.key);
      await lock.assertOwned();
      await journal.append("attempt", { sequence: ++sequence, keys });
      report.counts.uncertain = keys.length;
      await lock.assertOwned();
      const outcomes = await transport[store].remove(rows, job => journal.append("job", { sequence, job }));
      await lock.assertOwned();
      recordOutcomes(db, store, keys, outcomes);
      await journal.append("outcome", { sequence, outcomes });
      const deleted = outcomes.filter(item => item.status === "deleted").length;
      report.counts.deleted += deleted;
      report.counts.remaining -= deleted;
      report.counts.uncertain = 0;
      requireThat(deleted === keys.length, `A ${store} batch reported per-file failures; inspect its journal and use recovery`);
    }
    await refreshInventory(state, store, "verify_physical_absence");
    assertAbsent(db, store);
    const directory_cleanup = store === "dropbox" ? await reportRetainedDirectories(db, directory) : null;
    const active_authority = await closePins();
    await lock.assertOwned();
    await journal.append("completed", { sequence, active_authority, deleted: report.counts.deleted,
      already_absent: report.counts.already_absent, directory_cleanup });
    const status = directory_cleanup?.directories ? "applied_with_retained_directories" : "applied";
    return { status, journal: filename, active_authority, directory_cleanup };
  } catch (error) {
    await journal.append("interrupted", { sequence, uncertain: report.counts.uncertain }).catch(() => {});
    throw error;
  } finally { await journal.close(); }
}

async function verify(state, previous, r2VerifySha) {
  const { args, approval, db, target, directory, lock, closePins, report } = state;
  const store = args.stage;
  requireThat(previous ? previous.completed && !previous.torn : approval.schedules[store].objects === 0,
    "Stage is incomplete or lacks durable execution evidence; recover or APPLY before VERIFY");
  await refreshInventory(state, store);
  assertAbsent(db, store);
  Object.assign(report.counts, reconcile(db, store, true));
  const directory_cleanup = store === "dropbox" ? await reportRetainedDirectories(db, directory) : null;
  const active_authority = await closePins();
  let status = approval.schedules[store].objects === 0 ? "verified_no_op" : "verified";
  if (directory_cleanup?.directories) status = "verified_with_retained_directories";
  const receipt = { type: verifyType, status, stage: store, target, original_approved_sha256: args["approved-sha256"],
    journal_sha256: previous?.sha256 ?? null, r2_verify_sha256: r2VerifySha, active_authority, directory_cleanup };
  await lock.assertOwned();
  const file = await save(directory, "verify.json", { approval: receipt, approved_sha256: digest(receipt) });
  return { status, verification: file, verification_sha256: digest(receipt), active_authority, directory_cleanup };
}

async function executeLocked(state) {
  const { args, approval, originalDirectory, db, report } = state;
  if (args.mode === "plan") return makePlan(state);
  const checkDestination = await loadOriginal(state);
  const r2VerifySha = args.stage === "dropbox" ? await confirmR2Gate(state) : null;
  if (checkDestination) {
    await refreshInventory(state, "dropbox");
    reconcile(db, "dropbox", false);
  }
  report.stage("authenticate_journal");
  const header = { original_approved_sha256: args["approved-sha256"], store: args.stage, schedule: approval.schedules[args.stage] };
  const previous = await readJournal(db, journalPath(originalDirectory, args.stage), header, true);
  if (args.mode === "verify") return verify(state, previous, r2VerifySha);
  if (args.mode === "recover-plan") return recover(state, previous, r2VerifySha);
  return apply(state, header, previous, r2VerifySha);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = argumentsFor(argv);
  if (args.help) { console.log(HELP); return 0; }
  const run = createOperatorRun({ root: path.resolve(args["work-dir"]), operation: "inactive_history_" + args.mode });
  const directory = run.directory;
  const report = reporter(run, args, env);
  const started = new Date().toISOString();
  const signal = new AbortController();
  const interrupts = ["SIGINT", "SIGTERM"];
  const cancel = () => signal.abort(new Error("Operator interrupted retirement"));
  for (const event of interrupts) process.once(event, cancel);
  let db, result, code, target;
  let exitCode = 1;
  const writeReport = async outcome => {
    const payload = { operation: args.mode, stage: args.stage ?? null, directory, code, target, started_at: started,
      finished_at: new Date().toISOString(), elapsed_ms: report.elapsed(), phase_durations_ms: report.phaseDurations(),
      progress: report.counts, ...outcome };
    return save(directory, "report.json", payload);
  };
  let reportFile;
  try {
    report.stage("preflight");
    report.output({ event: "started", mode: args.mode, stage: args.stage, directory, repository: repo, pid: process.pid, started_at: started });
    code = await codeIdentity();
    report.output({ event: "code", ...code });
    requireThat(resolveObservationHistoryGeneration(env) === active, "Retirement requires the shared v3 history selector");
    const r2 = resolveHistoryBackupR2(env);
    const destination = configuredHistoryDropboxRoot(env);
    const database = env.SUPABASE_DB_URL || env.DATABASE_URL;
    requireThat(database?.trim(), "A session-preserving PostgreSQL route is required");
    const dbUrl = new URL(database);
    requireThat(["postgres:", "postgresql:"].includes(dbUrl.protocol) && dbUrl.hostname, "A session-preserving PostgreSQL route is required");
    const dbTarget = { host: dbUrl.hostname, port: dbUrl.port || "5432", database: dbUrl.pathname, role: dbUrl.username };
    const planPath = args.plan && path.resolve(args.plan);
    const originalDirectory = planPath && path.dirname(planPath);
    const approval = planPath && authenticate(await readJson(planPath, 16 * 1024 * 1024), approvalType, args["approved-sha256"]);
    const selection = approval?.selection ?? args.selection;
    const evidence = await loadEvidence(approval ? path.join(originalDirectory, "preservation.json") : path.resolve(args.evidence), selection);
    const spool = path.join(directory, "inventory.sqlite");
    db = await createSpool(spool);
    report.stage("acquire_original_session_lock");
    result = await withHistoryWriterClient(database, client => withObservationsGlobalOperationLock({
      client, owner: "inactive_history_generation_retirement", runId: randomUUID(), signal: signal.signal,
    }, async (identity, ownerLock) => {
      const lock = {
        signal: AbortSignal.any([ownerLock.signal, signal.signal]),
        assertHeld() {
          signal.signal.throwIfAborted();
          ownerLock.assertHeld();
        },
        async assertOwned() {
          const pid = await ownerLock.assertOwned();
          signal.signal.throwIfAborted();
          return pid;
        },
      };
      const authority = {};
      try {
        const session = { ...identity, backend_pid: await lock.assertOwned() };
        const transport = { r2: r2Transport(r2, lock, report.counts),
          dropbox: dropboxTransport(destination, env, lock, report.counts) };
        report.stage("verify_admission_and_retained_authority");
        target = { r2: { endpoint: r2.endpoint, bucket: r2.bucket, region: r2.region },
          dropbox: await transport.dropbox.rootIdentity(), lock_database: dbTarget };
        await evidence.verify();
        await lock.assertOwned();
        const entry = authority.entry = await activePins(transport);
        const retained_backup = authority.retained_backup = await validateRetainedBackup(transport, entry, selection);
        const closePins = async () => {
          await lock.assertOwned();
          requireThat(equal(await transport.dropbox.rootIdentity(), target.dropbox),
            "The configured Dropbox mirror folder changed under the lock");
          const exit = authority.exit = await activePins(transport);
          requireThat(equal(entry, exit), "Active v3 authority changed while the original session held the lock");
          await evidence.assertUnchanged();
          await lock.assertOwned();
          return { entry, exit, retained_backup };
        };
        report.output({ event: "admitted", target, namespaces: selectedScopes(selection), retained_backup,
          evidence: args.evidence ?? path.join(originalDirectory, "preservation.json") });
        const outcome = await executeLocked({ args, approval, originalDirectory, code, target, evidence, transport,
          lock, session, directory, db, report, closePins });
        await lock.assertOwned();
        report.stage("write_completion");
        reportFile = await writeReport({ ...outcome, session, evidence_sha256: digest(evidence.evidence), exit_code: outcome.status === "blocked" ? 2 : 0 });
        return outcome;
      } catch (error) {
        const problem = redactOperatorText(error.message, env);
        report.output({ event: "error", problem });
        reportFile = await writeReport({ status: "failed", problem, exit_code: 1, active_authority: authority,
          journal: originalDirectory && journalPath(originalDirectory, args.stage) }).catch(() => null);
        throw error;
      }
    }), { applicationName: "uk-aq-inactive-history-retirement" });
    db.close();
    db = null;
    await unlink(spool).catch(error => report.output({ event: "scratch_cleanup_warning", problem: error.message }));
    exitCode = result.status === "blocked" ? 2 : 0;
    const summary = { status: result.status, directory, report: reportFile, plan: result.plan,
      approved_sha256: result.approved_sha256, recovery_plan: result.recovery_plan, journal: result.journal,
      verification: result.verification, verification_sha256: result.verification_sha256,
      directory_cleanup: result.directory_cleanup };
    report.output({ event: "result", ...summary, exit_code: exitCode });
    console.log(JSON.stringify(summary));
  } catch (error) {
    const problem = redactOperatorText(error.message, env);
    report.output({ event: "failed", problem, directory, report: reportFile });
    if (!reportFile) await writeReport({ status: "failed", problem, exit_code: 1 }).catch(() => {});
  } finally {
    if (db) db.close();
    for (const event of interrupts) process.removeListener(event, cancel);
    report.stop(exitCode ? "phase_failed" : "phase_completed");
  }
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(redactOperatorText(error.message));
    process.exitCode = 1;
  });
}

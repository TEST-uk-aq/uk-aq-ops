import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  githubTimestamp, readGitHubTaskHealthRun, reportGitHubTaskHealth,
} from "./github_task_health.mjs";

const TASK_KEY = "ops.ukair_bc_observation_reconciliation";
const JOB_NAME = "reconcile-ukair-bc-observations";
const REPORT_KIND = "uk_aq_ukair_bc_observation_reconciliation_report";
const BACKFILL_KIND = "uk_aq_ukair_bc_observation_backfill_report";
const MODES = ["selected", "range", "year", "backfill", "daily"];
const PROPERTIES = ["bc", "uv370"];
const COUNT_FIELDS = [
  "source_files_successfully_pinned",
  "source_files_unavailable_or_failed",
  "source_temporary_absence_count",
  "source_expected_historical_absence_count",
  "source_acquisition_failure_count",
  "source_parsing_failure_count",
  "temporary_source_gap_count",
  "skipped_uncovered_scope_count",
  "uncovered_selected_hour_count",
  "invalid_selected_hour_count",
  "blank_source_cell_count",
  "missing_selected_source_date_count",
  "latest_day_uncovered_series_count",
  "latest_day_lagging_series_count",
  "source_http_304_count",
  "source_cache_reuse_count",
  "source_cache_reused_byte_size",
  "source_transferred_byte_size",
  "source_decoded_byte_size",
  "non_empty_replacement_scope_count",
  "explicit_removal_scope_count",
  "unchanged_no_op_scope_count",
  "failed_blocked_scope_count",
];
const FAILURE_STAGES = [
  "source_acquisition", "source_parsing", "protected_r2_phase",
  "global_lock_or_protected_r2_phase",
];
const JOB_STEP_STAGES = {
  Checkout: "checkout",
  "Setup Node.js": "runner_setup",
  "Install dependencies": "dependency_install",
  "Validate target environment configuration": "configuration",
  "Reconcile UK-AIR Black Carbon observations": "reconciliation",
  "Upload immutable source evidence and reconciliation report": "evidence_upload",
};

function digits(value, pattern) {
  const text = String(value ?? "").trim();
  return pattern.test(text) ? text : undefined;
}

function csvValues(raw) {
  return (raw ?? "").split(",").map(value => value.trim());
}

function stationSelection(values) {
  const refs = [...new Set(values.map(value => String(value).toUpperCase())
    .filter(value => /^UKA\d{5}$/.test(value)))].sort();
  return { station_refs: refs.slice(0, 64), station_count: refs.length };
}

function requestedSelection(env) {
  const properties = csvValues(env.INPUT_PROPERTIES?.toLowerCase());
  return {
    mode: MODES.includes(env.INPUT_MODE) ? env.INPUT_MODE : undefined,
    execution: env.INPUT_APPLY === "true" ? "apply" : "dry_run",
    requested: {
      from_day: digits(env.INPUT_FROM_DAY, /^\d{4}-\d{2}-\d{2}$/),
      to_day: digits(env.INPUT_TO_DAY, /^\d{4}-\d{2}-\d{2}$/),
      year: digits(env.INPUT_YEAR, /^\d{4}$/),
      source: ["csv", "xml"].includes(env.INPUT_SOURCE) ? env.INPUT_SOURCE : undefined,
      horizon_days: env.INPUT_MODE === "daily" ? digits(env.INPUT_HORIZON_DAYS, /^\d{1,9}$/) : undefined,
      ...stationSelection(csvValues(env.INPUT_STATIONS)),
      properties: PROPERTIES.filter(property => properties.includes(property)),
    },
  };
}

function readReport(directory, runId, kind) {
  try {
    const report = JSON.parse(readFileSync(join(directory, "report.json"), "utf8"));
    if (report?.run_id === runId && report.kind === kind) return report;
  } catch (error) {
    if (error.code === "ENOENT") return null;
  }
  console.warn("Black Carbon reconciliation summary could not read its local report");
  return null;
}

function publicationOutcome(report) {
  if (report.execution === "dry_run") return "not_attempted_dry_run";
  if (report.writer?.status) return report.writer.status;
  if (["failed_protected_r2_phase", "failed_global_lock_or_protected_r2_phase"]
    .includes(report.final_status)) return "protected_phase_failed";
  if (report.final_status === "failed_no_conclusive_scope") return "no_conclusive_scope";
  return "outcome_unavailable";
}

function publicationState(report) {
  const state = report.last_publication_state;
  if (!Number.isSafeInteger(state?.revision)) return undefined;
  return { state: state.state, epoch_id: state.epoch_id, revision: state.revision };
}

function compactReport(directory, runId, selection) {
  const backfill = selection.mode === "backfill";
  const report = readReport(directory, runId, backfill ? BACKFILL_KIND : REPORT_KIND);
  if (!report) return null;

  // A backfill already writes separate evidence for each attempted year.
  const years = backfill ? (report.years_attempted ?? []).filter(year => /^\d{4}$/.test(year)) : [];
  const reports = backfill
    ? years.map(year => readReport(join(directory, "years", `year-${year}`), `year-${year}`, REPORT_KIND))
      .filter(Boolean)
    : [report];
  const counts = {};
  for (const key of COUNT_FIELDS) {
    const values = reports.map(entry => entry[key]).filter(Number.isSafeInteger);
    if (values.length) counts[key] = values.reduce((total, value) => total + value, 0);
  }

  const latestGlobalStatuses = [...new Set(reports.flatMap(entry =>
    (entry.writer?.latest_global_statuses ?? []).filter(Boolean)))];
  const publicationOutcomes = reports.map(publicationOutcome);
  const lastState = reports.findLast(entry => publicationState(entry));
  const failureStages = FAILURE_STAGES.filter(stage =>
    reports.some(entry => entry.failures?.some(failure => failure.stage === stage)));
  const coverageStatus = ["blocked", "stale", "incomplete", "covered"].find(status =>
    reports.some(entry => entry.source_coverage_status === status)) ?? "unavailable";
  const warnings = [];
  if (coverageStatus === "stale" || coverageStatus === "incomplete") {
    warnings.push({
      code: "ukair_bc_source_coverage",
      reason: `UK-AIR Black Carbon source coverage ${coverageStatus}; see source coverage and freshness counts`,
    });
  }
  return {
    selected_utc_date_range: report.selected_utc_date_range,
    selected_properties: PROPERTIES.filter(property => report.selected_properties?.includes(property)),
    selected_stations: stationSelection([
      ...(report.selected_stations ?? []),
      ...reports.flatMap(entry => entry.selected_stations ?? []),
    ]),
    report_status: report.final_status,
    source_format: report.source_format,
    source_coverage_status: coverageStatus,
    warnings,
    ...(backfill ? {
      years_attempted: years.length,
      years_with_reports: reports.length,
      years_completed: report.years_completed?.length,
      failed_year: report.years_failed?.[0],
    } : {}),
    scope_counts_basis: backfill ? "available_year_reports" :
      report.writer ? "protected_phase" : "source_plan",
    ...counts,
    report_failure_stages: failureStages.length ? failureStages : undefined,
    r2_publication: {
      outcome: backfill ? "reported_by_year" : publicationOutcomes[0],
      by_year_outcome_counts: backfill ? Object.fromEntries(
        [...new Set(publicationOutcomes)].map(outcome =>
          [outcome, publicationOutcomes.filter(value => value === outcome).length]),
      ) : undefined,
      latest_global_statuses: latestGlobalStatuses,
      last_observed_state: lastState && publicationState(lastState),
    },
  };
}

function readCompactOutput(raw, attempt) {
  if (!raw) return null;
  try {
    const output = JSON.parse(raw);
    if (output.attempt === attempt) return output.report;
  } catch {
    // Bad/missing diagnostics must not prevent a factual terminal report.
  }
  console.warn("Black Carbon reconciliation summary was unavailable for this attempt");
  return null;
}

async function readReconciliationJob(run) {
  const result = await run.readAttemptJobs();
  const jobs = result.jobs.filter(job =>
    job.name === JOB_NAME && String(job.run_id) === run.runId
    && (job.run_attempt === undefined || String(job.run_attempt) === run.attempt));
  if (jobs.length !== 1 || jobs[0].status !== "completed" || !jobs[0].conclusion) {
    throw new Error("GitHub did not provide a unique terminal reconciliation job for this attempt");
  }
  return jobs[0];
}

const stage = process.argv[2];
const selection = requestedSelection(process.env);
if (stage === "summarize") {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, GITHUB_OUTPUT: output } = process.env;
  if (!/^\d+$/.test(runId ?? "") || !/^\d+$/.test(attempt ?? "")) {
    throw new Error("GitHub run ID and attempt are required for the reconciliation report path");
  }
  const evidenceId = `ukair-bc-gha-${runId}-${attempt}`;
  const directory = join("tmp", "ukair_bc_observation_reconciler", evidenceId);
  const report = compactReport(directory, evidenceId, selection);
  if (report) appendFileSync(output, `summary=${JSON.stringify({ attempt, report })}\n`);
} else if (stage === "started" || stage === "final") {
  const run = await readGitHubTaskHealthRun();
  const reconciliation = { ...selection };
  let jobStatus, terminalAt;
  let warnings = [];
  if (stage === "final") {
    const job = await readReconciliationJob(run);
    jobStatus = job.conclusion;
    const completed = githubTimestamp(job.completed_at, "reconciliation job completion timestamp");
    if (completed < run.started) {
      throw new Error("GitHub reconciliation job completion precedes the attempt start");
    }
    terminalAt = completed.toISOString();
    const report = readCompactOutput(process.env.RECONCILIATION_SUMMARY, run.attempt);
    const { warnings: sourceWarnings = [], ...details } = report ?? {};
    warnings = sourceWarnings;
    reconciliation.source_coverage_status = "unavailable";
    Object.assign(reconciliation, details);
    if (jobStatus === "success" && (!report || details.source_coverage_status === "unavailable")) {
      warnings.push({ code: "ukair_bc_source_coverage_unavailable", reason: "Black Carbon source coverage summary unavailable" });
    }
    reconciliation.outcome = jobStatus;
    if (jobStatus !== "success") {
      const failedStep = job.steps?.find(step => JOB_STEP_STAGES[step.name] &&
        ["failure", "cancelled", "timed_out"].includes(step.conclusion));
      reconciliation.failure = { stage: JOB_STEP_STAGES[failedStep?.name] ?? "reconciliation_job" };
    }
  }

  await reportGitHubTaskHealth({
    run, taskKey: TASK_KEY, summary: { reconciliation, ...(warnings.length ? { warnings } : {}) },
    jobStatus, terminalAt, recompute: false,
  });
} else {
  throw new Error("Usage: report_reconciliation_health.mjs started|summarize|final");
}

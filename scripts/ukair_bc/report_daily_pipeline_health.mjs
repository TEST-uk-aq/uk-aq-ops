import { readGitHubTaskHealthRun, reportGitHubTaskHealth } from "./github_task_health.mjs";

const stage = process.argv[2];
if (!["started", "final"].includes(stage)) {
  throw new Error("Usage: report_daily_pipeline_health.mjs started|final");
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const run = await readGitHubTaskHealthRun();
const summary = {};
let jobStatus;
if (stage === "final") {
  const reconciliation = required("RECONCILIATION_RESULT");
  const publication = required("PUBLICATION_RESULT");
  summary.reconciliation = { outcome: reconciliation, source_coverage_status: "unavailable" };
  try {
    const output = JSON.parse(process.env.RECONCILIATION_SUMMARY || "null");
    if (output?.attempt === run.attempt && output.report) {
      const { warnings, ...details } = output.report;
      Object.assign(summary.reconciliation, details);
      if (Array.isArray(warnings) && warnings.length) summary.warnings = warnings;
    }
  } catch {
    console.warn("Black Carbon reconciliation summary was unavailable for this attempt");
  }
  if (reconciliation === "success" && summary.reconciliation.source_coverage_status === "unavailable") {
    summary.warnings = [{ code: "ukair_bc_source_coverage_unavailable", reason: "Black Carbon source coverage summary unavailable" }];
  }
  summary.publication = { outcome: publication };
  const raw = process.env.PUBLICATION_SUMMARY?.trim();
  if (raw) {
    const details = JSON.parse(raw);
    // Bounded producer output only: no product, canonical rows or large logs.
    for (const key of ["mode", "rebuild_reason", "months_rebuilt", "months_reused",
      "canonical_days", "published", "result", "source_through_day"]) {
      if (Object.hasOwn(details, key)) summary.publication[key] = details[key];
    }
  }
  jobStatus = reconciliation === "success" && publication === "success" ? "success" : "failure";
}

await reportGitHubTaskHealth({
  run, taskKey: "ops.ukair_bc_daily", summary, jobStatus,
});

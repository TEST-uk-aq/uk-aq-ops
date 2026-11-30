import { mkdir, writeFile } from "node:fs/promises";
import { createClient } from "@supabase/supabase-js";
import {
  buildObservsConfig,
  executeObservsPartitionMaintenance,
  reportObservsPartitionMaintenanceError,
} from "./server.mjs";

const REPORT_PATH = "tmp/uk_aq_observs_partition_maintenance_report.json";

function boundedValue(value, depth = 0) {
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return value.length <= 4_000 ? value : `${value.slice(0, 3_997)}...`;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (depth >= 8) {
    return "[MaxDepth]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((entry) => boundedValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).slice(0, 100).map(([key, entry]) => [key, boundedValue(entry, depth + 1)]),
    );
  }
  return String(value);
}

async function writeReport(payload) {
  await mkdir("tmp", { recursive: true });
  await writeFile(REPORT_PATH, `${JSON.stringify(boundedValue(payload), null, 2)}\n`, "utf8");
}

async function admitScheduledSlot(dueAt) {
  const runId = process.env.GITHUB_RUN_ID;
  const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(dueAt)
      || !Number.isFinite(Date.parse(dueAt)) || new Date(dueAt).toISOString() !== dueAt
      || !/^[1-9]\d{0,19}$/.test(runId ?? "")
      || !Number.isInteger(attempt) || attempt < 1 || attempt > 2_147_483_647) {
    throw new Error("Invalid scheduled maintenance identity");
  }

  const client = createClient(process.env.OBS_AQIDB_SUPABASE_URL, process.env.OBS_AQIDB_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "uk_aq_public" },
  });
  const { data, error } = await client.rpc("uk_aq_rpc_observs_claim_partition_maintenance", {
    p_due_at: dueAt,
    p_github_run_id: runId,
    p_github_run_attempt: attempt,
  }).abortSignal(AbortSignal.timeout(10_000));
  if (error || typeof data !== "boolean") throw new Error("Scheduled maintenance admission unconfirmed");
  return data;
}

async function main() {
  const url = new URL("http://localhost/");
  if (process.env.INPUT_DROP_DRY_RUN === "true") {
    url.searchParams.set("dropDryRun", "true");
  }

  const dueAt = process.env.INPUT_SCHEDULER_DUE_AT ?? "";
  if (dueAt !== "") {
    let disposition;
    try {
      disposition = await admitScheduledSlot(dueAt) ? "admitted" : "duplicate_suppressed";
    } catch {
      disposition = "admission_unconfirmed";
      process.exitCode = 1;
    }
    console.log(JSON.stringify({
      event: "observs_partition_maintenance_admission",
      disposition,
      ...(disposition !== "admission_unconfirmed" && { scheduler_due_at: dueAt }),
    }));
    if (disposition !== "admitted") {
      await writeReport({ disposition });
      return;
    }
  }

  try {
    const config = buildObservsConfig(url);
    const summary = await executeObservsPartitionMaintenance(config);
    await writeReport({ ok: true, summary });
  } catch (error) {
    const errorReport = await reportObservsPartitionMaintenanceError(error, {
      execution_mode: "github_actions",
    });
    await writeReport({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...errorReport,
    });
    process.exitCode = 1;
  }
}

await main();

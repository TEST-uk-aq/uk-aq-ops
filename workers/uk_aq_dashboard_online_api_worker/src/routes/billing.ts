import { authorizeAccountsRequest, type AccountsAccessContext } from "../lib/accounts_auth";
import type { HostedBillingBucket, WorkerEnv } from "../lib/upstream";

const ROOT = "/api/billing/hosted";
const MANIFEST_LIMIT = 64 * 1024;
const SNAPSHOT_LIMIT = 16 * 1024 * 1024;
const PROVENANCE = {
  usage_date_basis: "America/Los_Angeles",
  billing_generation: "pacific-v2-micros-csv-gzip",
};
const HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin"};
const USABLE_VERSION = /^[a-f0-9]{32}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE_KINDS = ["standard", "detailed"] as const;
type Source = typeof SOURCE_KINDS[number];
type Fields = Record<string, unknown>;

export function isBillingPath(path: string): boolean {
  return path === "/api/billing" || path.startsWith("/api/billing/");
}

function json(payload: Fields, status = 200): Response {
  return Response.json(payload, {status, headers: HEADERS});
}

function error(code: string, message: string, status: number): Response {
  return json({code, error: message}, status);
}

function fields(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid manifest");
  return value as Fields;
}

function text(value: unknown, pattern: RegExp): string | null {
  return typeof value === "string" && pattern.test(value) ? value : null;
}

function positive(value: unknown, limit: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= limit ? value : null;
}

const timestamps = [
  "cutoff", "last_attempt_at", "last_success_at", "last_incremental_success_at",
  "watermark_at", "newest_export_time", "backfill_cutoff", "reconciled_at",
];
const dates = ["backfill_next_date", "backfill_last_date", "first_day", "last_day"];
const runTimes = ["started_at", "finished_at", "prior_watermark", "resulting_watermark"];
const counters = ["affected_days", "query_jobs", "query_cache_hits", "query_cache_missing",
  "query_processed_missing", "query_billed_missing"];
const decimals = ["rows_written", "files_written", "query_bytes_reserved", "query_bytes_processed", "query_bytes_billed"];
const SAFE_ERRORS = /^(?:COLLECTION_ERROR|COLLECTION_TIME_LIMIT|QUERY_BUDGET_EXCEEDED|QUERY_ESTIMATE_UNAVAILABLE|CUTOFF_REGRESSION|BACKFILL_REQUIRED|BACKFILL_ALREADY_COMPLETE|SOURCE_HISTORY_MISMATCH|SOURCE_ACCOUNT_MISMATCH|VIEW_TYPE_MISMATCH|VIEW_LOCATION|VIEW_COLUMNS_MISMATCH|VIEW_DEFINITION_MISMATCH|REFRESH_BOUNDARY|REVIEW_VERSION_MISMATCH|INCREMENTAL_REQUIRED|STATE_SOURCE_MISMATCH|STATE_HASH|STATE_DAY_HASH|STATE_VERSION|FACT_BOUNDARY|MONEY_INVARIANT|MONEY_OVERFLOW|DIMENSION_HASH_COLLISION|REPORT_DIMENSION_INVALID|EMPTY_HISTORY|OBJECT_LIMIT|OBJECT_LENGTH|MANIFEST_LIMIT)$/;

function publicHistory(history: unknown) {
  if (!Array.isArray(history) || history.length > 20) throw new Error("History limit");
  return history.map(raw => {
    const run = fields(raw);
    return {
      mode: text(run.mode, /^(?:backfill|incremental|refresh|reconcile|republish)$/),
      status: text(run.status, /^(?:success|failed)$/),
      error_code: text(run.error_code, SAFE_ERRORS),
      ...Object.fromEntries(runTimes.map(name => [name, text(run[name], UTC)])),
      ...Object.fromEntries(counters.map(name => [name, positive(run[name], 1_000_000)])),
      ...Object.fromEntries(decimals.map(name => [name, text(run[name], /^\d{1,24}$/)])),
    };
  });
}

function publicCoverage(raw: unknown) {
  if (!raw) return null;
  const data = fields(raw);
  const start = text(data.start, DAY);
  const end = text(data.end, DAY);
  const observed = positive(data.observed, 100_000);
  const requested = positive(data.requested, 100_000);
  const gaps = data.missing;
  if (!start || !end || !observed || !requested || observed > requested ||
      !Array.isArray(gaps) || gaps.length > 512) throw new Error("Coverage limit");
  const missing = gaps.map(gap => {
    if (!Array.isArray(gap) || gap.length !== 2 || !text(gap[0], DAY) || !text(gap[1], DAY)) {
      throw new Error("Invalid coverage");
    }
    return gap;
  });
  return {start, end, first_observed: start, last_observed: end, observed, requested, missing,
    missing_detail_in_reports: data.missing_detail_in_reports === true};
}

async function current(bucket: HostedBillingBucket, source: Source, env: WorkerEnv, now: number, includeStatus: boolean) {
  const object = await bucket.get(`v1/current/${source}.json`);
  if (!object) return null;
  if (object.size > MANIFEST_LIMIT) {
    await object.body.cancel();
    throw new Error("Manifest limit");
  }
  const head = fields(await object.json());
  if (head.schema !== 1 || head.source !== source || head.environment !== env.UK_AQ_ENV_NAME ||
      head.billing_generation !== PROVENANCE.billing_generation ||
      head.usage_date_basis !== PROVENANCE.usage_date_basis) throw new Error("Generation mismatch");
  if (head.version && head.policy !== env.HOSTED_BILLING_POLICY_SHA256) return null;

  const state = fields(head.state);
  const safe = {
    ...Object.fromEntries(timestamps.map(name => [name, text(state[name], UTC)])),
    ...Object.fromEntries(dates.map(name => [name, text(state[name], DAY)])),
  };
  const version = text(head.version, USABLE_VERSION);
  const sha = text(head.sha256, SHA256);
  const bytes = positive(head.bytes, SNAPSHOT_LIMIT);
  const rowCount = positive(head.row_count, 1_000_000);
  const freshness = positive(state.freshness_hours, 168);
  const lastError = text(state.last_error_code, SAFE_ERRORS);
  const ready = Boolean(version && sha && bytes && rowCount && safe.cutoff && safe.watermark_at &&
    safe.first_day && safe.last_day && safe.reconciled_at && safe.last_incremental_success_at);
  const threshold = now - (freshness ?? 48) * 3_600_000;
  const fresh = Date.parse(safe.watermark_at ?? "") >= threshold &&
    Date.parse(safe.last_incremental_success_at ?? "") >= threshold;
  const status = lastError ? "Last attempt failed" : ready && fresh ? "Current"
    : ready ? "Stale or awaiting incremental collection"
    : !safe.backfill_next_date ? "Awaiting backfill"
    : safe.backfill_next_date <= (safe.backfill_last_date ?? "") ? "Backfill in progress" : "Awaiting reconciliation";
  return {version, sha, bytes, ready, status, publicState: {
    ...safe, status, freshness_hours: freshness, last_error_code: lastError,
    runs: includeStatus ? publicHistory(head.runs) : [],
    history: includeStatus ? publicCoverage(head.coverage) : null,
  }};
}

export async function handleBillingRoute(request: Request, env: WorkerEnv, ctx: AccountsAccessContext) {
  const url = new URL(request.url);
  if (!ctx.access) return error("UNAUTHORIZED", "A verified personal Access session is required.", 401);
  if (env.HOSTED_BILLING_ENABLED !== "true" || !env.HOSTED_BILLING_SERVING ||
      !/^(TEST|LIVE)$/.test(env.UK_AQ_ENV_NAME ?? "") ||
      !SHA256.test(env.HOSTED_BILLING_POLICY_SHA256 ?? "") ||
      !SHA256.test(env.HOSTED_BILLING_ACCESS_AUD ?? "") ||
      !env.HOSTED_BILLING_ACCESS_HOST || !env.HOSTED_BILLING_ACCESS_EMAIL) {
    return error("BILLING_UNAVAILABLE", "Hosted Billing is unavailable.", 503);
  }
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (ctx.access.aud !== env.HOSTED_BILLING_ACCESS_AUD || url.hostname !== env.HOSTED_BILLING_ACCESS_HOST ||
      url.protocol !== "https:" || (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") ||
      (request.headers.has("Origin") && request.headers.get("Origin") !== url.origin)) {
    return error("UNAUTHORIZED", "Billing access is denied.", 403);
  }
  try {
    const identity = await authorizeAccountsRequest(ctx);
    if (identity.email?.trim().toLowerCase() !== env.HOSTED_BILLING_ACCESS_EMAIL.trim().toLowerCase()) {
      return error("UNAUTHORIZED", "Billing access is denied.", 403);
    }
  } catch {
    return error("UNAUTHORIZED", "Billing access is denied.", 403);
  }
  if (request.method !== "GET") return error("BILLING_READ_ONLY", "Billing supports GET requests.", 405);
  const manifest = url.pathname === `${ROOT}/manifest`;
  const source = SOURCE_KINDS.find(kind => url.pathname === `${ROOT}/${kind}`);
  if (url.search || (!manifest && !source)) return error("BILLING_ROUTE_UNKNOWN", "Billing route unavailable.", 404);

  try {
    const bucket = env.HOSTED_BILLING_SERVING;
    const now = Date.now();
    const [standard, detailed] = await Promise.all(SOURCE_KINDS.map(kind => current(bucket, kind, env, now, manifest)));
    const ready = Boolean(standard?.ready && detailed?.ready);
    if (manifest) {
      return json({schema: 1, ...PROVENANCE, as_of: new Date(now).toISOString(), ready,
        sources: {
          standard: {...(standard?.publicState ?? {status: "Unavailable", runs: []}), version: ready ? standard?.version : null},
          detailed: {...(detailed?.publicState ?? {status: "Unavailable", runs: []}), version: ready ? detailed?.version : null},
        },
      });
    }
    const entry = source === "standard" ? standard : detailed;
    if (!ready || !entry?.version) return error("BILLING_NOT_READY", "Hosted Billing snapshots are unavailable.", 503);
    // Equality against the current version is a precondition. It never selects an object.
    if (request.headers.get("X-Billing-Version") !== entry.version) {
      return error("BILLING_CHANGED", "Billing publication changed. Reload the report.", 409);
    }
    const object = await bucket.get(`v1/${source}/snapshots/${entry.version}.json.gz`);
    if (!object || object.size !== entry.bytes || object.customMetadata?.sha256 !== entry.sha) {
      if (object) await object.body.cancel();
      return error("BILLING_UNAVAILABLE", "The committed Billing snapshot is unavailable.", 503);
    }
    const init: ResponseInit & {encodeBody: "manual"} = {encodeBody: "manual", headers: {
      ...HEADERS, "Content-Type": "application/json", "Content-Encoding": "gzip",
      "Content-Length": String(object.size),
    }};
    return new Response(object.body, init);
  } catch {
    return error("BILLING_UNAVAILABLE", "The committed Billing publication is unavailable.", 503);
  }
}

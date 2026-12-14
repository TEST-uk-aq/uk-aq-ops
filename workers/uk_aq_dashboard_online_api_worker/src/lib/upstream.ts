import type { HistoryResolution } from "./history_generation";
import type { CoverageRequestBudget } from "./coverage_request_budget";
import { errorEnvelope, withCorsAndCacheControl, withCorsAndNoStore } from "./http";

// Billing uses only the R2 binding's read surface.
export type HostedBillingBucket = {
  get(key: string): Promise<{
    size: number;
    body: ReadableStream<Uint8Array>;
    customMetadata?: Record<string, string>;
    json(): Promise<unknown>;
  } | null>;
};

export type WorkerEnv = {
  UK_AQ_MEDIA_CLOUDFLARE_ACCOUNT_ID?: string;
  UK_AQ_MEDIA_CFLARE_D1DB_ID?: string;
  UK_AQ_MEDIA_D1_ANALYTICS_TOKEN?: string;
  UK_AQ_MEDIA_D1_DAILY_READ_LIMIT?: string;
  UK_AQ_MEDIA_D1_DAILY_WRITE_LIMIT?: string;
  UK_AQ_MEDIA_D1_WARNING_PERCENT?: string;
  UK_AQ_MEDIA_D1_CRITICAL_PERCENT?: string;
  historyResolution?: HistoryResolution;
  // Internal request state, never an environment setting or shared isolate cache.
  coverageRequestBudget?: CoverageRequestBudget;
  DASHBOARD_UPSTREAM_BASE_URL?: string;
  DASHBOARD_UPSTREAM_BEARER_TOKEN?: string;
  UKAQ_PROXY_ROUTE_PREFIX?: string;
  SUPABASE_URL?: string;
  SB_SECRET_KEY?: string;
  OBS_AQIDB_SUPABASE_URL?: string;
  OBS_AQIDB_SECRET_KEY?: string;
  UK_AQ_ENV_NAME?: string;
  HOSTED_BILLING_SERVING?: HostedBillingBucket;
  HOSTED_BILLING_ENABLED?: string;
  HOSTED_BILLING_POLICY_SHA256?: string;
  HOSTED_BILLING_ACCESS_AUD?: string;
  HOSTED_BILLING_ACCESS_EMAIL?: string;
  HOSTED_BILLING_ACCESS_HOST?: string;
  UK_AQ_SERVICE_EGRESS_METRICS_ENABLED?: string;
  UK_AQ_CORE_SCHEMA?: string;
  UK_AQ_PUBLIC_SCHEMA?: string;
  UK_AQ_OPS_SCHEMA?: string;
  UK_AQ_DB_SIZE_API_URL?: string;
  UK_AQ_DB_SIZE_API_TOKEN?: string;
  UK_AQ_DB_SIZE_LOOKBACK_DAYS?: string;
  UK_AQ_R2_HISTORY_DAYS_API_URL?: string;
  UK_AQ_R2_HISTORY_DAYS_API_TOKEN?: string;
  UK_AQ_R2_HISTORY_DAYS_API_MAX_DAYS?: string;
  UK_AQ_R2_HISTORY_COUNTS_API_URL?: string;
  UK_AQ_R2_HISTORY_COUNTS_API_TOKEN?: string;
  UK_AQ_OBSERVS_HISTORY_R2_API_URL?: string;
  UK_AQ_OBSERVS_HISTORY_R2_API_TOKEN?: string;
  STATION_HISTORY?: { fetch(request: Request): Promise<Response> };
  UK_AQ_AQI_HISTORY_R2_API_URL?: string;
  UK_AQ_AQI_HISTORY_R2_API_TOKEN?: string;
  UK_AQ_R2_HISTORY_WINDOW_RPC?: string;
  UK_AQ_R2_CLOUDFLARE_ACCOUNT_ID?: string;
  UK_AQ_R2_CLOUDFLARE_API_TOKEN?: string;
  UK_AQ_R2_BILLING_SUBSCRIPTION_ID?: string;
  UK_AQ_R2_BILLING_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CFLARE_API_READ_TOKEN?: string;
  DROPBOX_APP_KEY?: string;
  DROPBOX_APP_SECRET?: string;
  DROPBOX_REFRESH_TOKEN?: string;
  UK_AQ_DROPBOX_ROOT?: string;
  UK_AQ_R2_HISTORY_DROPBOX_DIR?: string;
  UK_AQ_R2_HISTORY_HIERARCHICAL_STATE_PREFIX?: string;
  CLEANAIRSURB_ST_ID?: string;
  UK_AQ_MEDIA_ADMIN_URL?: string;
  UK_AQ_MEDIA_ADMIN_TOKEN?: string;
};

export type ProxyCacheOptions = {
  cacheTtlSeconds?: number;
  staleWhileRevalidateSeconds?: number;
  bypassCache?: boolean;
  ignoredCacheSearchParams?: string[];
  validateCachedResponse?: (response: Response) => Promise<boolean>;
  responseCacheSeconds?: (response: Response) => Promise<number>;
};

export class UpstreamError extends Error {
  status: number;
  code: string;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function defaultEdgeCache(): Cache {
  return (caches as unknown as { default: Cache }).default;
}

function resolveBaseUrl(env: WorkerEnv): string {
  const base = String(env.DASHBOARD_UPSTREAM_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!base) {
    throw new UpstreamError(
      "UPSTREAM_NOT_CONFIGURED",
      "DASHBOARD_UPSTREAM_BASE_URL is required for API proxy routes",
      500,
    );
  }
  return base;
}

export function shouldUseUpstream(request: Request, env: WorkerEnv): boolean {
  const base = String(env.DASHBOARD_UPSTREAM_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!base) {
    return false;
  }
  try {
    const upstreamHost = new URL(base).host.toLowerCase();
    const requestHost = new URL(request.url).host.toLowerCase();
    // Guard against self-proxy loops when the upstream URL points at the same route hostname.
    if (upstreamHost === requestHost) {
      return false;
    }
    return true;
  } catch (_err) {
    return false;
  }
}

function normalizePath(pathname: string): string {
  if (!pathname.startsWith("/")) {
    return `/${pathname}`;
  }
  return pathname;
}

export function buildUpstreamUrl(env: WorkerEnv, pathname: string, search = ""): string {
  const base = resolveBaseUrl(env);
  const path = normalizePath(pathname);
  return `${base}${path}${search || ""}`;
}

export async function proxyToUpstream(
  request: Request,
  env: WorkerEnv,
  upstreamPathname: string,
  cacheOptions?: ProxyCacheOptions,
): Promise<Response> {
  const incomingUrl = new URL(request.url);
  let upstreamUrl = buildUpstreamUrl(env, upstreamPathname, incomingUrl.search);
  const method = request.method.toUpperCase();
  const headers = new Headers();
  const incomingContentType = request.headers.get("content-type");
  if (incomingContentType) {
    headers.set("content-type", incomingContentType);
  }

  const token = String(env.DASHBOARD_UPSTREAM_BEARER_TOKEN || "").trim();
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }

  let body: ArrayBuffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    body = await request.arrayBuffer();
  }

  const cacheTtlSeconds = Math.max(0, Number(cacheOptions?.cacheTtlSeconds || 0));
  const staleWhileRevalidateSeconds = Math.max(
    0,
    Number(cacheOptions?.staleWhileRevalidateSeconds || 0),
  );
  const useEdgeCache = method === "GET" && cacheTtlSeconds > 0;
  const bypassCache = Boolean(cacheOptions?.bypassCache);
  const cacheControl = useEdgeCache && !bypassCache
    ? `public, max-age=${cacheTtlSeconds}, s-maxage=${cacheTtlSeconds}, stale-while-revalidate=${staleWhileRevalidateSeconds}`
    : "no-store";
  const cacheKeyUrl = new URL(incomingUrl.toString());
  for (const key of cacheOptions?.ignoredCacheSearchParams || []) {
    cacheKeyUrl.searchParams.delete(key);
  }
  const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

  if (useEdgeCache && !bypassCache) {
    const cached = env.coverageRequestBudget
      ? await env.coverageRequestBudget.match(defaultEdgeCache(), cacheKey) : await defaultEdgeCache().match(cacheKey);
    if (cached && (!cacheOptions?.validateCachedResponse || await cacheOptions.validateCachedResponse(cached.clone()))) {
      const hit = withCorsAndCacheControl(cached, cacheControl);
      hit.headers.set("X-UKAQ-Worker-Cache", "HIT");
      return hit;
    }
    if (cached && cacheOptions?.validateCachedResponse) {
      const freshUrl = new URL(upstreamUrl);
      freshUrl.searchParams.set("force", "1");
      upstreamUrl = freshUrl.toString();
    }
  }

  let upstreamResp: Response;
  try {
    const init: RequestInit = { method, headers, body };
    upstreamResp = env.coverageRequestBudget
      ? await env.coverageRequestBudget.fetch(upstreamUrl, init) : await fetch(upstreamUrl, init);
  } catch (err) {
    const detail = env.coverageRequestBudget
      ? (err instanceof Error && /subrequest.*budget/i.test(err.message) ? "subrequest budget exhausted" : "source unavailable")
      : err instanceof Error ? err.message : String(err);
    return errorEnvelope("UPSTREAM_UNREACHABLE", `Failed to reach upstream API: ${detail}`, 502);
  }

  if (!useEdgeCache) {
    return withCorsAndNoStore(upstreamResp);
  }

  const responseTtl = cacheOptions?.responseCacheSeconds && upstreamResp.ok
    ? Math.max(0, Math.min(cacheTtlSeconds, await cacheOptions.responseCacheSeconds(upstreamResp.clone())))
    : cacheTtlSeconds;
  const responseCacheControl = !bypassCache && responseTtl > 0
    ? `public, max-age=${responseTtl}, s-maxage=${responseTtl}, stale-while-revalidate=${cacheOptions?.responseCacheSeconds ? 0 : staleWhileRevalidateSeconds}`
    : "no-store";
  const missResponse = withCorsAndCacheControl(upstreamResp, responseCacheControl);
  missResponse.headers.set("X-UKAQ-Worker-Cache", bypassCache ? "BYPASS" : "MISS");

  if (!bypassCache && upstreamResp.ok && responseTtl > 0) {
    if (env.coverageRequestBudget) await env.coverageRequestBudget.put(defaultEdgeCache(), cacheKey, missResponse.clone());
    else await defaultEdgeCache().put(cacheKey, missResponse.clone());
  }
  return missResponse;
}

export async function fetchUpstreamJson(
  env: WorkerEnv,
  pathname: string,
  searchParams?: URLSearchParams,
): Promise<unknown> {
  const query = searchParams && searchParams.toString() ? `?${searchParams.toString()}` : "";
  const targetUrl = buildUpstreamUrl(env, pathname, query);
  const headers = new Headers();

  const token = String(env.DASHBOARD_UPSTREAM_BEARER_TOKEN || "").trim();
  if (token) {
    headers.set("authorization", `Bearer ${token}`);
  }

  let resp: Response;
  try {
    resp = await fetch(targetUrl, {
      method: "GET",
      headers,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new UpstreamError("UPSTREAM_UNREACHABLE", `Failed to reach upstream API: ${detail}`, 502);
  }

  const text = await resp.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch (_err) {
    parsed = null;
  }

  if (!resp.ok) {
    const message =
      parsed && typeof parsed === "object" && parsed !== null
        ? String((parsed as { error?: string; message?: string }).error || (parsed as { message?: string }).message || text || "Request failed")
        : text || `Upstream request failed (${resp.status})`;
    throw new UpstreamError("UPSTREAM_HTTP_ERROR", message, 502);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UpstreamError("UPSTREAM_INVALID_JSON", "Upstream JSON payload is missing or invalid", 502);
  }

  return parsed;
}

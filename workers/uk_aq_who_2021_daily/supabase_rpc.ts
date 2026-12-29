type RpcError = {
  message: string;
  code: string | null;
  status: number | null;
};

export type RpcResult<T> = {
  data: T | null;
  error: RpcError | null;
};

function normalizeUrl(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/$/, "")}/rest/v1`;
}

function errorMessage(payload: unknown, status: number): string {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    for (const key of ["message", "error_description", "error"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  if (typeof payload === "string" && payload.trim()) return payload;
  return `HTTP ${status}`;
}

function errorCode(payload: unknown): string | null {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const code = (payload as Record<string, unknown>).code;
    if (typeof code === "string" && code.trim()) return code;
  }
  return null;
}

function isRetryable(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export class SupabaseRpcClient {
  constructor(
    private readonly baseUrl: string,
    private readonly privilegedKey: string,
    private readonly schema: string,
    private readonly retries: number,
  ) {}

  async post<T>(
    rpcName: string,
    args: Record<string, unknown>,
  ): Promise<RpcResult<T>> {
    return await this.send<T>(
      `rpc/${rpcName}`,
      { method: "POST", body: JSON.stringify(args) },
      { "Content-Type": "application/json", "Content-Profile": this.schema },
      this.schema,
    );
  }

  async selectRows<T>(
    table: string,
    query: Record<string, string>,
    schema: string,
  ): Promise<RpcResult<T>> {
    return await this.send<T>(
      `${table}?${new URLSearchParams(query)}`,
      { method: "GET" },
      {},
      schema,
    );
  }

  private async send<T>(
    path: string,
    request: { method: string; body?: string },
    requestHeaders: Record<string, string>,
    schema: string,
  ): Promise<RpcResult<T>> {
    const url = `${normalizeUrl(this.baseUrl)}/${path}`;
    const headers: Record<string, string> = {
      apikey: this.privilegedKey,
      Authorization: `Bearer ${this.privilegedKey}`,
      Accept: "application/json",
      "Accept-Profile": schema,
      "x-ukaq-egress-caller": "uk_aq_who_2021_daily_github_actions",
      ...requestHeaders,
    };

    for (let attempt = 1; attempt <= this.retries; attempt += 1) {
      try {
        const response = await fetch(url, { ...request, headers });
        const contentType = (response.headers.get("content-type") || "")
          .toLowerCase();
        let unreadableJson = false;
        const payload = contentType.includes("application/json")
          ? await response.json().catch(() => {
            unreadableJson = true;
            return null;
          })
          : await response.text().catch(() => null);

        if (response.ok) {
          // Not retried: the run-log call is not repeatable.
          if (unreadableJson) {
            return {
              data: null,
              error: {
                message: "unreadable JSON response body",
                code: null,
                status: response.status,
              },
            };
          }
          return { data: payload as T, error: null };
        }
        if (attempt < this.retries && isRetryable(response.status)) {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(5000, attempt * 1000))
          );
          continue;
        }
        return {
          data: null,
          error: {
            message: errorMessage(payload, response.status),
            code: errorCode(payload),
            status: response.status,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt < this.retries) {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(5000, attempt * 1000))
          );
          continue;
        }
        return { data: null, error: { message, code: null, status: null } };
      }
    }
    return {
      data: null,
      error: { message: "unknown_rpc_error", code: null, status: null },
    };
  }
}

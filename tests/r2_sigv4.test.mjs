import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchWithTimeout,
  R2_CHECKSUM_PUT_HEAD_WORST_CASE_DURATION_MS,
  R2_PUBLICATION_SAFETY_MARGIN_MS,
  R2_REQUEST_RETRY_DELAYS_MS,
  R2_REQUEST_TIMEOUT_MS,
  R2_REQUEST_WORST_CASE_DURATION_MS,
  r2GetObject,
  r2PutObject,
} from "../workers/shared/r2_sigv4.mjs";

const TEST_R2_CONFIG = {
  endpoint: "https://example.invalid",
  bucket: "uk-aq-history-test",
  region: "auto",
  access_key_id: "test-access-key",
  secret_access_key: "test-secret-key",
};

function installImmediateSleep() {
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (Number(delay) <= 5000) {
      callback(...args);
      return 0;
    }
    return originalSetTimeout(callback, delay, ...args);
  };
  return () => {
    globalThis.setTimeout = originalSetTimeout;
  };
}

test("R2 checksum publication bound includes both requests, retries and safety margin", () => {
  const oneRequest = (4 * R2_REQUEST_TIMEOUT_MS) +
    R2_REQUEST_RETRY_DELAYS_MS.reduce((sum, delayMs) => sum + delayMs, 0);
  assert.equal(R2_REQUEST_WORST_CASE_DURATION_MS, oneRequest);
  assert.equal(
    R2_CHECKSUM_PUT_HEAD_WORST_CASE_DURATION_MS,
    (2 * oneRequest) + R2_PUBLICATION_SAFETY_MARGIN_MS,
  );
});

test("fetchWithTimeout aborts a hung request with an actionable error", async () => {
  let observedAbort = false;
  const hangingFetch = async (_url, init) => {
    return await new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        observedAbort = true;
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    });
  };

  await assert.rejects(
    () => fetchWithTimeout(
      "https://example.invalid/hung",
      { method: "POST" },
      5,
      hangingFetch,
    ),
    /POST request to https:\/\/example\.invalid\/hung timed out after 5ms/,
  );
  assert.equal(observedAbort, true);
});

test("fetchWithTimeout keeps the timeout active while consuming a response body", async () => {
  let observedBodyAbort = false;
  const headersOnlyFetch = async (_url, init) => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => await new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        observedBodyAbort = true;
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    }),
  });

  await assert.rejects(
    () => fetchWithTimeout(
      "https://example.invalid/slow-body",
      { method: "GET" },
      5,
      headersOnlyFetch,
      async (response) => await response.arrayBuffer(),
    ),
    /GET request to https:\/\/example\.invalid\/slow-body timed out after 5ms/,
  );
  assert.equal(observedBodyAbort, true);
});

test('fetchWithTimeout propagates caller cancellation through response consumption', async () => {
  const controller = new AbortController(); const reason = new Error('optional capture cancelled');
  let bodyAborted = false;
  const fetch = async (_url, init) => ({ arrayBuffer: () => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { bodyAborted = true; reject(init.signal.reason); }, { once: true });
    queueMicrotask(() => controller.abort(reason));
  }) });
  await assert.rejects(fetchWithTimeout('https://example.invalid/optional-metadata', { signal: controller.signal },
    1000, fetch, response => response.arrayBuffer()), error => error === reason);
  assert.equal(bodyAborted, true);
});

test("r2GetObject retries a retryable response-body transport failure", async () => {
  const restoreSleep = installImmediateSleep();
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("body socket reset"), {
              code: "ECONNRESET",
            }),
          });
        },
      };
    }
    return new Response("complete-body", { status: 200 });
  };

  try {
    const result = await r2GetObject({
      r2: TEST_R2_CONFIG,
      key: "history/v2/test/retry-body.json",
    });
    assert.equal(attempts, 2);
    assert.equal(result.body.toString("utf8"), "complete-body");
  } finally {
    globalThis.fetch = originalFetch;
    restoreSleep();
  }
});

test("r2PutObject retries a transient connection reset and succeeds", async () => {
  const restoreSleep = installImmediateSleep();
  const originalFetch = globalThis.fetch;
  let attempts = 0;

  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error(
        "client error (SendRequest): connection error: Connection reset by peer (os error 54)",
      );
    }
    return new Response("", {
      status: 200,
      headers: { etag: '"retry-ok"' },
    });
  };

  try {
    const result = await r2PutObject({
      r2: TEST_R2_CONFIG,
      key: "history/v1/observations/day_utc=2025-07-27/connector_id=3/part-00000.parquet",
      body: "payload",
    });

    assert.equal(attempts, 2);
    assert.equal(result.key.includes("part-00000.parquet"), true);
    assert.equal(result.bytes, 7);
    assert.equal(result.etag, '"retry-ok"');
  } finally {
    globalThis.fetch = originalFetch;
    restoreSleep();
  }
});

test("r2PutObject retries nested Node fetch and Undici transport failures", async (t) => {
  const cases = [
    {
      name: "fetch failed with ECONNRESET cause",
      error: new TypeError("fetch failed", {
        cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
      }),
    },
    {
      name: "nested Undici connect timeout",
      error: new Error("request failed", {
        cause: Object.assign(new Error("connect timeout"), {
          code: "UND_ERR_CONNECT_TIMEOUT",
        }),
      }),
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const restoreSleep = installImmediateSleep();
      const originalFetch = globalThis.fetch;
      let attempts = 0;
      let firstBody = null;
      globalThis.fetch = async (_url, init) => {
        attempts += 1;
        if (attempts === 1) {
          firstBody = init.body;
          throw testCase.error;
        }
        assert.equal(init.body, firstBody);
        return new Response("", { status: 200 });
      };

      try {
        await r2PutObject({
          r2: TEST_R2_CONFIG,
          key: `history/v2/test/${testCase.name}.json`,
          body: Buffer.from("deterministic-body"),
        });
        assert.equal(attempts, 2);
      } finally {
        globalThis.fetch = originalFetch;
        restoreSleep();
      }
    });
  }
});

test("r2PutObject stops after four retryable fetch failures", async () => {
  const restoreSleep = installImmediateSleep();
  const originalFetch = globalThis.fetch;
  const fetchFailure = new TypeError("fetch failed");
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    throw fetchFailure;
  };

  try {
    await assert.rejects(
      () => r2PutObject({
        r2: TEST_R2_CONFIG,
        key: "history/v2/test/max-attempts.json",
        body: "payload",
      }),
      (error) => error === fetchFailure,
    );
    assert.equal(attempts, 4);
  } finally {
    globalThis.fetch = originalFetch;
    restoreSleep();
  }
});

test("r2PutObject does not retry an unrelated cyclic programming error", async () => {
  const restoreSleep = installImmediateSleep();
  const originalFetch = globalThis.fetch;
  const programmingError = new TypeError("invalid local request state");
  programmingError.cause = programmingError;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    throw programmingError;
  };

  try {
    await assert.rejects(
      () => r2PutObject({
        r2: TEST_R2_CONFIG,
        key: "history/v2/test/programming-error.json",
        body: "payload",
      }),
      (error) => error === programmingError,
    );
    assert.equal(attempts, 1);
  } finally {
    globalThis.fetch = originalFetch;
    restoreSleep();
  }
});

test("r2PutObject retries retryable HTTP failures and then succeeds", async () => {
  const restoreSleep = installImmediateSleep();
  const originalFetch = globalThis.fetch;
  let attempts = 0;

  globalThis.fetch = async () => {
    attempts += 1;
    if (attempts === 1) {
      return new Response("temporary upstream issue", { status: 503 });
    }
    return new Response("", {
      status: 200,
      headers: { etag: '"status-retry-ok"' },
    });
  };

  try {
    const result = await r2PutObject({
      r2: TEST_R2_CONFIG,
      key: "history/v1/aqilevels/hourly/day_utc=2025-07-27/connector_id=3/part-00000.parquet",
      body: "payload",
    });

    assert.equal(attempts, 2);
    assert.equal(result.etag, '"status-retry-ok"');
  } finally {
    globalThis.fetch = originalFetch;
    restoreSleep();
  }
});

test("r2PutObject does not retry ordinary non-retryable client failures", async () => {
  const restoreSleep = installImmediateSleep();
  const originalFetch = globalThis.fetch;

  try {
    for (const status of [400, 401, 403, 404]) {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts += 1;
        return new Response("client failure", { status });
      };
      await assert.rejects(
        () => r2PutObject({
          r2: TEST_R2_CONFIG,
          key: `history/v2/test/http-${status}.json`,
          body: "payload",
        }),
        new RegExp(`R2 PUT failed \\(${status}\\)`),
      );
      assert.equal(attempts, 1);
    }
  } finally {
    globalThis.fetch = originalFetch;
    restoreSleep();
  }
});

test("Prune ordinary PUT and GET retry only the DNS 1001 response and replay exact PUT intent", async (t) => {
  const { r2HeadObject, r2ListObjectsV2, r2PutObjectConditional, sha256Hex } =
    await import("../workers/shared/r2_sigv4.mjs");
  const dns = () => new Response("<h1><span>Error</span> <span class='code'> 1001 </span></h1><p>DNS\n resolution error</p>", {
    status: 409, headers: { "content-type": "text/html; charset=utf-8" },
  });
  const body = Buffer.from("original exact JSON bytes");
  const sha256 = sha256Hex(body);
  const wire = [];
  const diagnostics = [];
  let calls = 0;
  let respond;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls++;
    wire.push({ url, body: init.body && Buffer.from(init.body), checksum: init.headers["x-amz-checksum-sha256"],
      type: init.headers["content-type"] });
    return respond();
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  async function advance(ms) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(ms);
  }
  const r2 = { ...TEST_R2_CONFIG, prune_retry: {
    admit: () => true, assertOwned: async () => {}, log: event => diagnostics.push(event),
  } };
  const key = "history/index/manifest.json";
  const put = () => r2PutObject({ r2, key, body, sha256, content_type: "application/json" });
  respond = () => calls < 5 ? dns() : new Response("", { headers: { etag: '"ok"' } });
  const writing = put();
  for (const delay of [5000, 15000, 30000, 60000]) await advance(delay);
  await writing;
  assert.equal(calls, 5);
  assert.deepEqual(diagnostics.filter(event => event.outcome === "retrying").map(event => event.delay_ms),
    [5000, 15000, 30000, 60000]);
  for (const attempt of wire) assert.deepEqual(attempt, wire[0]);
  assert.equal(diagnostics[0].reason, "cloudflare_dns_1001");
  assert.equal(diagnostics.at(-1).outcome, "succeeded");

  calls = 0;
  respond = () => calls === 1 ? dns() : new Response("data");
  const reading = r2GetObject({ r2, key });
  await advance(5000);
  assert.equal((await reading).body.toString(), "data");
  assert.equal(calls, 2);

  for (const response of [
    () => new Response("<Code>OperationAborted</Code>", { status: 409, headers: { "content-type": "application/xml" } }),
    () => new Response("<p>Error in a job with code <span>1001</span></p><p>DNS resolution error</p>",
      { status: 409, headers: { "content-type": "text/html" } }),
  ]) {
    calls = 0;
    respond = response;
    await assert.rejects(put, /PUT failed \(409\)/);
    assert.equal(calls, 1);
  }

  calls = 0;
  respond = () => calls === 1 ? new Response("", { status: 503 }) : new Response("<ListBucketResult/>");
  const listing = r2ListObjectsV2({ r2, prefix: "history/index/" });
  await advance(5000);
  assert.deepEqual((await listing).entries, []);
  assert.equal(calls, 2);

  calls = 0;
  respond = dns;
  await assert.rejects(() => r2HeadObject({ r2, key }), { status: 409 });
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(() => r2PutObjectConditional({ r2, key, body, if_none_match: "*" }),
    { code: "R2_WRITE_AMBIGUOUS", status: 409 });
  assert.equal(calls, 1);
});

test("Prune retries require time and the same original operation after the wait", async (t) => {
  const { r2PutObjectIfChanged } = await import("../workers/shared/uk_aq_r2_history_index.mjs");
  const { PRUNE_R2_REQUEST_WORST_CASE_DURATION_MS } = await import("../workers/shared/r2_sigv4.mjs");
  assert.equal(PRUNE_R2_REQUEST_WORST_CASE_DURATION_MS, 260_000);
  let calls = 0;
  let now = 0;
  let lost = false;
  let sleepOverrun = 0;
  let remaining = 285_001;
  const lockLoss = new Error("original operation lost");
  const admission = [];
  const diagnostics = [];
  const r2 = { ...TEST_R2_CONFIG, prune_retry: {
    admit: ({ allowanceMs, lockChecks }) => {
      admission.push(allowanceMs);
      return now + allowanceMs + lockChecks * 5000 < remaining;
    },
    assertOwned: async () => { if (lost) throw lockLoss; },
    log: event => diagnostics.push(event),
  } };
  const setTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay === 5000) { now += delay + sleepOverrun; callback(...args); return 0; }
    return setTimeout(callback, delay, ...args);
  });
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    remaining = 120_000;
    return new Response("", { status: 503 });
  });
  const key = "history/index/manifest.json";
  const put = () => r2PutObject({ r2, key, body: Buffer.from("data") });
  await assert.rejects(put, /PUT failed \(503\)/);
  assert.equal(admission[0], 260_000);
  assert.equal(calls, 1);
  assert.equal(now, 0);
  assert.equal(diagnostics.at(-1).outcome, "retry_not_admitted");

  remaining = 285_001;
  calls = 0;
  sleepOverrun = 60_000;
  globalThis.fetch = async () => { calls++; return new Response("", { status: 503 }); };
  await assert.rejects(put, /PUT failed \(503\)/);
  assert.equal(now, 65_000);
  assert.equal(calls, 1);
  assert.equal(diagnostics.at(-1).outcome, "retry_not_admitted");

  remaining = 285_001;
  calls = 0;
  now = 0;
  sleepOverrun = 0;
  globalThis.fetch = async () => { calls++; lost = true; return new Response("", { status: 503 }); };
  await assert.rejects(put, error => error === lockLoss);
  assert.equal(now, 5000);
  assert.equal(calls, 1);
  assert.equal(diagnostics.at(-1).outcome, "authority_lost");

  calls = 0;
  now = 0;
  await assert.rejects(() => r2PutObjectIfChanged({ r2, key, body: Buffer.from("data") }), error => error === lockLoss);
  assert.equal(calls, 0);
});

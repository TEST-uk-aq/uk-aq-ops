import assert from "node:assert/strict";
import test from "node:test";

import { uploadBytesToDropboxForTest } from "../workers/uk_aq_prune_daily/phase_b_history_r2.mjs";

const RATE_LIMITED = JSON.stringify({
  error_summary: "too_many_write_operations/.",
  error: { reason: { ".tag": "too_many_write_operations" }, retry_after: 1 },
});

function mockUpload(t, respond) {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => respond(fetchMock.mock.callCount() + 1));
  const delays = [];
  const events = [];
  return {
    fetchMock,
    delays,
    events,
    args: {
      accessToken: "test-token",
      path: "/test/part-00000.parquet",
      body: Buffer.from("x"),
      runtime: { logStructured: (severity, event, fields) => events.push({ severity, event, fields }) },
      sleep: async (ms) => { delays.push(ms); },
    },
  };
}

test("Dropbox upload retries 429 and then succeeds, waiting at least as long as asked", async (t) => {
  const upload = mockUpload(t, (call) => {
    if (call === 1) return new Response(RATE_LIMITED, { status: 429 });
    if (call === 2) return new Response("{}", { status: 429, headers: { "Retry-After": "90" } });
    return new Response("{}", { status: 200 });
  });

  await uploadBytesToDropboxForTest(upload.args);

  assert.equal(upload.fetchMock.mock.callCount(), 3);
  assert.deepEqual(upload.delays, [5_000, 90_000]);
  assert.deepEqual(upload.events.map((entry) => [entry.fields.attempt, entry.fields.delay_ms]), [[1, 5_000], [2, 90_000]]);
  assert.equal(JSON.stringify(upload.events).includes("test-token"), false);
});

test("Dropbox upload gives up after 7 attempts with the usual error", async (t) => {
  const upload = mockUpload(t, () => new Response(RATE_LIMITED, { status: 429 }));

  await assert.rejects(uploadBytesToDropboxForTest(upload.args), {
    message: `Dropbox upload failed (429) path=/test/part-00000.parquet: ${RATE_LIMITED}`,
  });

  assert.equal(upload.fetchMock.mock.callCount(), 7);
  assert.deepEqual(upload.delays, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
});

test("Dropbox upload does not retry other failures", async (t) => {
  const upload = mockUpload(t, () => new Response("nope", { status: 500 }));

  await assert.rejects(uploadBytesToDropboxForTest(upload.args), /Dropbox upload failed \(500\)/);

  assert.equal(upload.fetchMock.mock.callCount(), 1);
  assert.deepEqual(upload.delays, []);
});

test("Dropbox upload stops waiting when the abort signal fires", async (t) => {
  const upload = mockUpload(t, () => new Response(RATE_LIMITED, { status: 429 }));
  const controller = new AbortController();
  const reason = new Error("budget reached");
  delete upload.args.sleep; // Use the real wait so the signal has to interrupt it.
  upload.args.runtime = { logStructured: () => setImmediate(() => controller.abort(reason)) };

  await assert.rejects(
    uploadBytesToDropboxForTest({ ...upload.args, signal: controller.signal }),
    (error) => error === reason,
  );

  assert.equal(upload.fetchMock.mock.callCount(), 1);
});

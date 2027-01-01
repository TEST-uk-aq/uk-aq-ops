import { SnapshotError } from "./config.mjs";
import { decoder, MiB, readBytes } from "./io.mjs";
import { asRecord, normalizeTimestamp } from "./model.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const encoder = new TextEncoder();
const MAX_PULLS = 12;
const MAX_PULL_MESSAGES = 1000;
const MAX_PULL_RESPONSE = 3 * MiB;
const MAX_RUN_PULL_BYTES = 12 * MiB;
const MAX_GOOGLE_REQUESTS = 40;
const MAX_ACK_BODY = 450_000;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function readServiceAccount(secret) {
  let value;
  try {
    value = JSON.parse(secret);
  } catch {
    throw new SnapshotError("invalid_google_service_account_secret");
  }
  if (value?.type !== "service_account" ||
    !/^[a-z0-9][a-z0-9-]*@[a-z0-9][a-z0-9-]*\.iam\.gserviceaccount\.com$/.test(value.client_email ?? "") ||
    !/^[a-f0-9]{40}$/.test(value.private_key_id ?? "") ||
    typeof value.private_key !== "string" || value.private_key.length > 16_384 ||
    !/^-----BEGIN PRIVATE KEY-----\s+[\sA-Za-z0-9+/=]+-----END PRIVATE KEY-----\s*$/.test(value.private_key)) {
    throw new SnapshotError("invalid_google_service_account_secret");
  }
  return value;
}

async function createAssertion(identity) {
  const pem = identity.private_key.replace(/-----[^-]+-----|\s/g, "");
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey(
    "pkcs8", Uint8Array.from(atob(pem), (character) => character.charCodeAt(0)), algorithm, false, ["sign"],
  );
  const issued = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: identity.private_key_id };
  const claims = {
    iss: identity.client_email,
    scope: "https://www.googleapis.com/auth/pubsub",
    aud: TOKEN_URL,
    iat: issued,
    exp: issued + 300,
  };
  const unsigned = [header, claims].map((value) => base64Url(encoder.encode(JSON.stringify(value)))).join(".");
  const signature = await crypto.subtle.sign(algorithm, key, encoder.encode(unsigned));
  return unsigned + "." + base64Url(new Uint8Array(signature));
}

function decodeMessage(envelope) {
  const ackId = typeof envelope?.ackId === "string" && envelope.ackId.trim() ? envelope.ackId : null;
  const data = envelope?.message?.data;
  if (!ackId || typeof data !== "string" || !data.trim()) return { ackId, row: null, bytes: 0 };
  let bytes = 0;
  try {
    const decoded = atob(data);
    bytes = decoded.length;
    // Cloud Run parses the base64-decoded binary string directly. Preserve
    // that interpretation here, including for existing status values.
    const record = asRecord(JSON.parse(decoded));
    const connectorId = Number(record?.connector_id);
    const timeseriesId = Number(record?.timeseries_id);
    const observedAt = normalizeTimestamp(record?.observed_at);
    const value = record?.value == null ? null : Number(record.value);
    if (!Number.isInteger(connectorId) || connectorId <= 0 || !Number.isInteger(timeseriesId) ||
      timeseriesId <= 0 || !observedAt || (value !== null && !Number.isFinite(value))) {
      return { ackId, row: null, bytes };
    }
    return {
      ackId,
      bytes,
      row: {
        connector_id: connectorId,
        timeseries_id: timeseriesId,
        observed_at: observedAt,
        value,
        value_float8_hex: record.value_float8_hex == null ? null : String(record.value_float8_hex),
        status: record.status == null ? null : String(record.status),
      },
    };
  } catch {
    return { ackId, row: null, bytes };
  }
}

export function pubsubClient(config, identity, session, summary, remainingMs) {
  const stats = summary.pubsub;
  const url = "https://pubsub.googleapis.com/v1/" + config.subscription;

  async function post(kind, endpoint, body, contentType, maxBytes, token) {
    const remaining = remainingMs(kind);
    if (remaining < 250) throw new SnapshotError("invocation_time_budget");
    if (stats.pull_requests + stats.ack_requests + stats.token_requests >= MAX_GOOGLE_REQUESTS) {
      throw new SnapshotError("google_request_budget");
    }
    stats[kind + "_requests"]++;
    const responseStats = stats[kind + "_body_bytes"];
    responseStats.sent += encoder.encode(body).byteLength;
    let response;
    let bytes;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(4000, remaining)),
        headers: {
          "Content-Type": contentType,
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
        body,
      });
      const contentLength = response.headers.get("Content-Length");
      if (contentLength !== null && /^\d+$/.test(contentLength)) {
        responseStats.content_length += Number(contentLength);
        responseStats.content_length_count++;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { status: response.status, payload: null };
      }
      bytes = await readBytes(response.body, maxBytes, (size) => { responseStats.received += size; });
    } catch (error) {
      if (error instanceof SnapshotError) throw error;
      throw new SnapshotError(kind + "_transport");
    }
    let payload;
    try {
      payload = bytes.byteLength ? asRecord(JSON.parse(decoder.decode(bytes))) : {};
    } catch {
      throw new SnapshotError(kind + "_invalid_json");
    }
    if (!payload) throw new SnapshotError(kind + "_invalid_response");
    return { status: response.status, payload };
  }

  async function accessToken() {
    const now = Date.now();
    if (session.token && session.reuseUntil > now) {
      stats.token_cache_hits++;
      return session.token;
    }
    session.token = null;
    let assertion;
    try {
      assertion = await createAssertion(identity);
    } catch {
      throw new SnapshotError("google_assertion_failed");
    }
    const request = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    });
    const { payload, status } = await post(
      "token", TOKEN_URL, request.toString(), "application/x-www-form-urlencoded", 64 * 1024,
    );
    if (!payload) throw new SnapshotError("google_token_http_" + status);
    if (typeof payload.access_token !== "string" || !/^[A-Za-z0-9._~+\/=-]+$/.test(payload.access_token) ||
      !Number.isSafeInteger(payload.expires_in) || payload.expires_in < 60 ||
      typeof payload.token_type !== "string" || payload.token_type.toLowerCase() !== "bearer") {
      throw new SnapshotError("invalid_google_token_response");
    }
    session.token = payload.access_token;
    session.reuseUntil = now + (Math.min(3600, payload.expires_in) - 30) * 1000;
    return session.token;
  }

  async function request(kind, body, maxBytes) {
    const method = kind === "pull" ? "pull" : "acknowledge";
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await accessToken();
      let failure;
      try {
        const result = await post(kind, url + ":" + method, body, "application/json", maxBytes, token);
        if (result.payload) return result.payload;
        if (result.status === 401) session.token = null;
        failure = new SnapshotError(kind + "_http_" + result.status);
        if (result.status !== 401 && !RETRYABLE_STATUS.has(result.status)) throw failure;
      } catch (error) {
        if (!(error instanceof SnapshotError) || error.message !== kind + "_transport") throw error;
        failure = error;
      }
      if (attempt !== 0 || remainingMs(kind) < 1500) throw failure;
      stats.retries++;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  return {
    async pull(pullRemainingMs) {
      const rows = [];
      const ackIds = new Set();
      stats.pull_stop = "batch_limit";
      for (let batch = 0; batch < MAX_PULLS; batch++) {
        if (pullRemainingMs() < 750) {
          stats.pull_stop = "time_budget";
          break;
        }
        if (stats.pull_body_bytes.received + MAX_PULL_RESPONSE > MAX_RUN_PULL_BYTES) {
          stats.pull_stop = "response_byte_budget";
          break;
        }
        const maxMessages = session.pullSize ?? MAX_PULL_MESSAGES;
        let payload;
        try {
          payload = await request("pull", JSON.stringify({ maxMessages, returnImmediately: true }), MAX_PULL_RESPONSE);
        } catch (error) {
          if (!(error instanceof SnapshotError)) throw error;
          stats.pull_stop = error.message;
          if (error.message === "body_limit") {
            stats.oversize_pull_responses++;
            session.pullSize = Math.max(1, Math.floor(maxMessages / 2));
            stats.pull_stop = "oversize_response_redelivery";
            if (maxMessages > 1) continue;
            stats.pull_error = "single_message_response_too_large";
          } else if (error.message !== "invocation_time_budget") {
            stats.pull_error = error.message;
          }
          break;
        }
        const messages = payload.receivedMessages ?? [];
        if (!Array.isArray(messages) || messages.length > maxMessages) {
          throw new SnapshotError("invalid_pull_envelope");
        }
        if (!messages.length) {
          stats.pull_stop = "empty";
          break;
        }
        stats.received_messages += messages.length;
        for (const envelope of messages) {
          const time = Date.parse(envelope?.message?.publishTime);
          if (Number.isFinite(time)) stats.oldest_publish_age_ms = Math.max(stats.oldest_publish_age_ms ?? 0, Date.now() - time);
          const { ackId, row, bytes } = decodeMessage(envelope);
          stats.decoded_payload_bytes += bytes;
          if (ackId) ackIds.add(ackId);
          if (row) {
            rows.push(row);
            stats.decoded_observations++;
          }
          else stats.malformed_messages++;
        }
      }
      stats.handled_ack_ids = ackIds.size;
      return { rows, ackIds };
    },

    async acknowledge(ackIds) {
      const prefix = '{"ackIds":[';
      let values = [];
      let bytes = prefix.length + 2;
      async function flush() {
        if (!values.length) return;
        await request("ack", prefix + values.join(",") + "]}", 64 * 1024);
        stats.acked_messages += values.length;
        values = [];
        bytes = prefix.length + 2;
      }
      for (const id of ackIds) {
        const value = JSON.stringify(id);
        const size = encoder.encode(value).byteLength;
        if (size + prefix.length + 2 > MAX_ACK_BODY) {
          stats.unacknowledgeable_ids++;
          continue;
        }
        if (values.length === 1000 || bytes + size + 1 > MAX_ACK_BODY) await flush();
        if (values.length) bytes++;
        values.push(value);
        bytes += size;
      }
      await flush();
    },
  };
}

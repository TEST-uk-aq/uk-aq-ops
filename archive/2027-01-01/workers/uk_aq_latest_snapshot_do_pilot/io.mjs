import { JSON_CONTENT_TYPE, PilotError } from "./config.mjs";
import { toStableJson } from "./model.ts";

export const MiB = 1024 * 1024;
const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export function jsonBytes(value) {
  return encoder.encode(toStableJson(value) + "\n");
}

export function hex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256(bytes) {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

export function isSha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export async function readBytes(stream, limit, onBytes = () => {}) {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      onBytes(value.byteLength);
      if (length > limit) {
        await reader.cancel().catch(() => {});
        throw new PilotError("body_limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export function sameObject(a, b) {
  return Boolean(a?.version && a.etag && a.version === b?.version && a.etag === b?.etag);
}

function cacheIdentity({ version, etag, customMetadata }) {
  return { version, etag, customMetadata };
}

export function r2Access(env, config, cache, summary, checkBudget) {
  const stats = summary.r2;
  const keys = new Set([config.stateKey, config.metadataKey, config.manifestKey, ...Object.values(config.products)]);
  const isReportKey = (key) => key.startsWith(config.runsPrefix + "/") &&
    /^\d{8}T\d{6}Z\.json$/.test(key.slice(config.runsPrefix.length + 1));

  async function head(bucket, key) {
    checkBudget();
    stats.head_requests++;
    return await bucket.head(key);
  }

  async function get(bucket, key, maxBytes) {
    checkBudget();
    stats.get_requests++;
    const object = await bucket.get(key);
    if (!object) return null;
    if (object.size > maxBytes) {
      await object.body.cancel().catch(() => {});
      throw new PilotError("r2_object_size_limit");
    }
    const bytes = await readBytes(object.body, maxBytes, (size) => { stats.get_body_bytes += size; });
    if (object.size !== bytes.byteLength) throw new PilotError("r2_body_size_mismatch");
    return { object, bytes };
  }

  async function load(key, maxBytes, parse) {
    const previous = cache.get(key);
    if (previous) {
      const identity = await head(env.PILOT_OUTPUT, key);
      if (sameObject(previous.object, identity)) {
        summary.cache.hits++;
        return previous;
      }
      summary.cache.invalidations++;
      cache.delete(key);
      if (!identity) return null;
    }

    summary.cache.misses++;
    const found = await get(env.PILOT_OUTPUT, key, maxBytes);
    if (!found) return null;
    if (!found.object.version || !found.object.etag) throw new PilotError("r2_object_identity_missing");
    let value;
    try {
      value = parse(JSON.parse(decoder.decode(found.bytes)), found.object);
    } catch (error) {
      if (error instanceof PilotError) throw error;
      value = null;
    }
    if (value === null) summary.cache.invalid_documents++;
    const entry = { object: cacheIdentity(found.object), value, hash: await sha256(found.bytes) };
    if (value !== null) cache.set(key, entry);
    return entry;
  }

  return {
    outputHead: (key) => head(env.PILOT_OUTPUT, key),
    coreHead: (key) => head(env.CORE_METADATA, key),
    coreGet: (key, maxBytes) => get(env.CORE_METADATA, key, maxBytes),
    load,
    async put(key, bytes, { previous, hash, customMetadata, value } = {}) {
      if (!keys.has(key) && !isReportKey(key)) throw new PilotError("r2_write_outside_pilot");
      checkBudget();
      // On any failed or ambiguous write the next invocation re-reads R2.
      cache.delete(key);
      stats.put_requests++;
      stats.put_attempt_body_bytes += bytes.byteLength;
      const onlyIf = previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" };
      const object = await env.PILOT_OUTPUT.put(key, bytes, {
        onlyIf,
        sha256: hash,
        httpMetadata: { contentType: JSON_CONTENT_TYPE },
        customMetadata,
      });
      if (!object?.version || !object.etag) throw new PilotError("r2_write_conflict_or_unknown");
      stats.put_success_body_bytes += bytes.byteLength;
      const entry = { object: cacheIdentity(object), value, hash };
      if (value !== undefined) cache.set(key, entry);
      return entry;
    },
  };
}

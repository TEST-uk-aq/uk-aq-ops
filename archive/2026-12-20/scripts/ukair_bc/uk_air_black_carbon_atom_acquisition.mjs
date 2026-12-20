import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { get } from "node:https";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";

import { sha256Hex } from "./uk_air_black_carbon_source.mjs";
import {
  buildUkAirBlackCarbonAtomUrl,
  MAX_ATOM_XML_BYTES,
  parseUkAirBlackCarbonAtom,
} from "./uk_air_black_carbon_atom.mjs";

const decompress = promisify(gunzip);
const MAX_CACHE_HEADER_BYTES = 4096;
const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED"]);

function validator(value) {
  return typeof value === "string" && /^[\x20-\x7e]{1,512}$/.test(value) ? value : null;
}

async function readAtomResponse(url, { headers, signal }) {
  const response = await new Promise((resolve, reject) => {
    get(url, { headers, signal }, resolve).on("error", reject);
  });
  // Native HTTPS does not follow redirects or transparently decode the body.
  try {
    const status = response.statusCode;
    const etag = validator(response.headers.etag);
    const lastModified = validator(response.headers["last-modified"]);
    if (status === 304) return { status, etag, lastModified, transferBytes: 0 };
    if (status !== 200) {
      const error = new Error(`UK-AIR ATOM HTTP ${status}`);
      error.retryable = status === 429 || status >= 500;
      throw error;
    }
    if (!/^(application|text)\/xml(?:\s*;|$)/i.test(response.headers["content-type"] || "")) {
      throw new Error("UK-AIR ATOM response is not XML");
    }
    const encoding = response.headers["content-encoding"] || "identity";
    if (!["gzip", "identity"].includes(encoding)) throw new Error("Unsupported UK-AIR ATOM content encoding");
    if (Number(response.headers["content-length"]) > MAX_ATOM_XML_BYTES) {
      throw new Error("UK-AIR ATOM transfer exceeds size limit");
    }
    const chunks = [];
    let transferBytes = 0;
    for await (const chunk of response) {
      transferBytes += chunk.length;
      if (transferBytes > MAX_ATOM_XML_BYTES) throw new Error("UK-AIR ATOM transfer exceeds size limit");
      chunks.push(chunk);
    }
    if (!response.complete || transferBytes === 0) throw new Error("Incomplete UK-AIR ATOM response");
    const body = Buffer.concat(chunks, transferBytes);
    const bytes = encoding === "gzip"
      ? await decompress(body, { maxOutputLength: MAX_ATOM_XML_BYTES })
      : body;
    return { status, bytes, etag, lastModified, transferBytes, encoding };
  } finally {
    response.destroy();
  }
}

async function download(request, options, conditions = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await readAtomResponse(request.source_url, {
        headers: {
          accept: "application/xml,text/xml;q=0.9",
          "accept-encoding": "gzip",
          "user-agent": `UK-AQ-${options.environment}-ukair-bc-observation-reconciler/2`,
          ...conditions,
        },
        signal: AbortSignal.timeout(options.downloadTimeoutMs),
      });
      return { ...result, attempt };
    } catch (error) {
      if (attempt >= options.downloadRetries ||
          !(error.name === "AbortError" || error.retryable || RETRYABLE_CODES.has(error.code))) {
        throw error;
      }
      await wait(Math.min(5_000, 250 * 2 ** (attempt - 1)));
    }
  }
}

async function readCache(file, identity) {
  try {
    const cacheStat = await fs.stat(file);
    if (!cacheStat.isFile() || cacheStat.size > MAX_ATOM_XML_BYTES + MAX_CACHE_HEADER_BYTES) return null;
    const body = await fs.readFile(file);
    const separator = body.indexOf(10);
    if (separator < 1 || separator >= MAX_CACHE_HEADER_BYTES) return null;
    const meta = JSON.parse(body.subarray(0, separator).toString("utf8"));
    if (Object.entries(identity).some(([key, value]) => meta[key] !== value)) return null;
    const bytes = body.subarray(separator + 1);
    if (bytes.length === 0 || bytes.length > MAX_ATOM_XML_BYTES ||
        meta.downloaded_byte_size !== bytes.length || sha256Hex(bytes) !== meta.sha256) return null;
    return {
      ...meta,
      bytes,
      http_etag: validator(meta.http_etag),
      http_last_modified: validator(meta.http_last_modified),
    };
  } catch {
    // A missing, interrupted or corrupt cache cannot supply validators or source authority.
    return null;
  }
}

async function writeCache(file, meta, bytes) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    const header = Buffer.from(`${JSON.stringify(meta)}\n`);
    await fs.writeFile(temporary, Buffer.concat([header, bytes]), { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function pinSource(runDir, request, bytes, sha256) {
  const directory = path.join(runDir, "source", request.uk_air_ref, String(request.source_year));
  await fs.mkdir(directory, { recursive: true });
  const pinnedPath = path.join(directory, `${sha256}.xml`);
  await fs.writeFile(pinnedPath, bytes, { flag: "wx", mode: 0o600 });
  return pinnedPath;
}

export async function acquireBlackCarbonAtom(request, { args, runDir, cacheRoot }) {
  const identity = {
    environment: args.environment,
    source_url: buildUkAirBlackCarbonAtomUrl({
      siteRef: request.site_ref,
      sourceYear: request.source_year,
    }),
    uk_air_ref: request.uk_air_ref,
    site_ref: request.site_ref,
    eu_site_id: request.eu_site_id,
    source_year: request.source_year,
  };
  if (request.source_url !== identity.source_url) throw new Error("Unexpected UK-AIR ATOM destination");
  const cacheFile = path.join(cacheRoot, request.uk_air_ref, `${request.source_year}.atom`);
  const cached = await readCache(cacheFile, identity);
  const conditions = cached?.http_etag
    ? { "if-none-match": cached.http_etag }
    : cached?.http_last_modified ? { "if-modified-since": cached.http_last_modified } : {};
  const response = await download(request, args, conditions);
  let fresh = response;
  let parsed;
  if (response.status === 304) {
    const cachedValidatorMatches = cached?.http_etag
      ? !response.etag || response.etag === cached.http_etag
      : cached?.http_last_modified && (!response.lastModified || response.lastModified === cached.http_last_modified);
    if (cachedValidatorMatches) {
      try {
        parsed = parseUkAirBlackCarbonAtom(cached.bytes, request);
      } catch {
        // Refetch once without validators if the pinned bytes do not validate for this selection.
      }
    }
    if (!parsed) fresh = await download(request, args);
    if (fresh !== response && fresh.status !== 200) throw new Error("Unconditional UK-AIR ATOM request must return HTTP 200");
  }
  const reused = response.status === 304 && fresh === response;
  const bytes = reused ? cached.bytes : fresh.bytes;
  const meta = {
    ...identity,
    downloaded_byte_size: bytes.length,
    sha256: reused ? cached.sha256 : sha256Hex(bytes),
    http_etag: reused ? cached.http_etag : fresh.etag,
    http_last_modified: reused ? cached.http_last_modified : fresh.lastModified,
    content_encoding: reused ? cached.content_encoding : fresh.encoding,
    acquired_at_utc: reused ? cached.acquired_at_utc : new Date().toISOString(),
  };
  const pinnedPath = await pinSource(runDir, request, bytes, meta.sha256);
  let parseError = null;
  if (!parsed) {
    try {
      parsed = parseUkAirBlackCarbonAtom(bytes, request);
    } catch (error) {
      parseError = error.message;
    }
  }
  let cacheWarning = null;
  if (parsed && !reused) {
    try {
      await writeCache(cacheFile, meta, bytes);
    } catch (error) {
      cacheWarning = `Source cache save failed: ${error.code || error.name}`;
    }
  }
  return {
    ...request,
    ...meta,
    status: "pinned",
    http_status: fresh.status,
    conditional_not_modified: response.status === 304,
    reused_pinned_bytes: reused,
    transferred_byte_size: fresh.transferBytes,
    attempt_count: response.attempt + (fresh === response ? 0 : fresh.attempt),
    pinned_path: pinnedPath,
    parse_status: parsed ? "parsed" : "failed",
    parse_error: parseError,
    cache_warning: cacheWarning,
    parsed,
  };
}

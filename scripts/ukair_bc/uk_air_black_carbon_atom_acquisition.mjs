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

import {
  buildUkAirBlackCarbonAnnualUrl,
  parseUkAirBlackCarbonAnnualCsv,
} from "./uk_air_black_carbon_csv.mjs";

const MAX_CSV_BYTES = 8 * 1024 * 1024;
const decompress = promisify(gunzip);
const MAX_CACHE_HEADER_BYTES = 4096;
const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED"]);

function validator(value) {
  return typeof value === "string" && /^[\x20-\x7e]{1,512}$/.test(value) ? value : null;
}

async function readSourceResponse(url, { headers, signal, format, maxBytes }) {
  const response = await new Promise((resolve, reject) => {
    get(url, { headers, signal }, resolve).on("error", reject);
  });
  // Native HTTPS does not follow redirects or transparently decode the body.
  let transferBytes = 0;
  try {
    const status = response.statusCode;
    const etag = validator(response.headers.etag);
    const lastModified = validator(response.headers["last-modified"]);
    if (status === 304) return { status, etag, lastModified, transferBytes: 0 };
    if (status !== 200) {
      const error = new Error(`UK-AIR ${format.toUpperCase()} HTTP ${status}`);
      error.httpStatus = status;
      error.retryable = status === 429 || status >= 500;
      throw error;
    }
    const contentType = response.headers["content-type"] || "";
    // The CSV table declarations and pollutant header establish the file format;
    // download servers may use a generic attachment media type.
    const incompatibleType = format === "csv"
      ? /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(contentType)
      : !/^(application|text)\/xml(?:\s*;|$)/i.test(contentType);
    if (incompatibleType) throw new Error(`UK-AIR response is not ${format.toUpperCase()}`);
    const encoding = response.headers["content-encoding"] || "identity";
    if (!["gzip", "identity"].includes(encoding)) throw new Error("Unsupported UK-AIR source content encoding");
    if (Number(response.headers["content-length"]) > maxBytes) {
      throw new Error("UK-AIR source transfer exceeds size limit");
    }
    const chunks = [];
    for await (const chunk of response) {
      transferBytes += chunk.length;
      if (transferBytes > maxBytes) throw new Error("UK-AIR source transfer exceeds size limit");
      chunks.push(chunk);
    }
    if (!response.complete || transferBytes === 0) throw new Error("Incomplete UK-AIR source response");
    const body = Buffer.concat(chunks, transferBytes);
    const bytes = encoding === "gzip"
      ? await decompress(body, { maxOutputLength: maxBytes })
      : body;
    return { status, bytes, etag, lastModified, transferBytes, encoding };
  } catch (error) {
    error.transferBytes = transferBytes;
    throw error;
  } finally {
    response.destroy();
  }
}

async function download(request, options, format, maxBytes, conditions = {}) {
  let transferredBytes = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await readSourceResponse(request.source_url, {
        format,
        maxBytes,
        headers: {
          accept: format === "csv" ? "text/csv,text/plain;q=0.9,*/*;q=0.1" : "application/xml,text/xml;q=0.9",
          "accept-encoding": "gzip",
          "user-agent": `UK-AQ-${options.environment}-ukair-bc-observation-reconciler/2`,
          ...conditions,
        },
        signal: AbortSignal.timeout(options.downloadTimeoutMs),
      });
      return { ...result, attempt, transferBytes: transferredBytes + result.transferBytes };
    } catch (error) {
      transferredBytes += error.transferBytes || 0;
      if (attempt >= options.downloadRetries ||
          !(error.name === "AbortError" || error.retryable || RETRYABLE_CODES.has(error.code))) {
        error.transferBytes = transferredBytes;
        error.attemptCount = attempt;
        throw error;
      }
      await wait(Math.min(5_000, 250 * 2 ** (attempt - 1)));
    }
  }
}

async function readCache(file, identity, maxBytes) {
  try {
    const cacheStat = await fs.stat(file);
    if (!cacheStat.isFile() || cacheStat.size > maxBytes + MAX_CACHE_HEADER_BYTES) return null;
    const body = await fs.readFile(file);
    const separator = body.indexOf(10);
    if (separator < 1 || separator >= MAX_CACHE_HEADER_BYTES) return null;
    const meta = JSON.parse(body.subarray(0, separator).toString("utf8"));
    if (Object.entries(identity).some(([key, value]) => meta[key] !== value)) return null;
    const bytes = body.subarray(separator + 1);
    if (bytes.length === 0 || bytes.length > maxBytes ||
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

async function pinSource(runDir, request, bytes, sha256, format) {
  const directory = path.join(runDir, "source", request.uk_air_ref,
    ...(format === "csv" ? [request.source_property] : []), String(request.source_year));
  await fs.mkdir(directory, { recursive: true });
  const pinnedPath = path.join(directory, `${sha256}.${format === "csv" ? "csv" : "xml"}`);
  await fs.writeFile(pinnedPath, bytes, { flag: "wx", mode: 0o600 });
  return pinnedPath;
}

export async function acquireBlackCarbonSource(request, { args, runDir, cacheRoot }) {
  const format = request.source_format || "xml";
  if (!["csv", "xml"].includes(format)) throw new Error("Unsupported Black Carbon source format");
  const csv = format === "csv";
  const maxBytes = csv ? MAX_CSV_BYTES : MAX_ATOM_XML_BYTES;
  const sourceUrl = csv ? buildUkAirBlackCarbonAnnualUrl({
    siteRef: request.site_ref, sourceProperty: request.source_property, sourceYear: request.source_year,
  }) : buildUkAirBlackCarbonAtomUrl({ siteRef: request.site_ref, sourceYear: request.source_year });
  const identity = {
    environment: args.environment,
    source_url: sourceUrl,
    uk_air_ref: request.uk_air_ref,
    site_ref: request.site_ref,
    ...(csv ? { source_format: "csv", source_property: request.source_property } : { eu_site_id: request.eu_site_id }),
    source_year: request.source_year,
  };
  const parse = (bytes) => csv
    ? new Map([[request.source_property, parseUkAirBlackCarbonAnnualCsv({
      bytes, sourceProperty: request.source_property, sourceYear: request.source_year,
      ukAirRef: request.uk_air_ref, siteRef: request.site_ref,
    })]])
    : parseUkAirBlackCarbonAtom(bytes, request);
  if (request.source_url !== identity.source_url) throw new Error("Unexpected UK-AIR source destination");
  const cacheFile = path.join(cacheRoot, request.uk_air_ref,
    ...(csv ? [request.source_property] : []), `${request.source_year}.${csv ? "csv" : "atom"}`);
  const cached = await readCache(cacheFile, identity, maxBytes);
  const conditions = cached?.http_etag
    ? { "if-none-match": cached.http_etag }
    : cached?.http_last_modified ? { "if-modified-since": cached.http_last_modified } : {};
  const response = await download(request, args, format, maxBytes, conditions);
  let fresh = response;
  let parsed;
  if (response.status === 304) {
    const cachedValidatorMatches = cached?.http_etag
      ? !response.etag || response.etag === cached.http_etag
      : cached?.http_last_modified && (!response.lastModified || response.lastModified === cached.http_last_modified);
    if (cachedValidatorMatches) {
      try {
        parsed = parse(cached.bytes);
      } catch {
        // Refetch once without validators if the pinned bytes do not validate for this selection.
      }
    }
    if (!parsed) {
      try {
        fresh = await download(request, args, format, maxBytes);
      } catch (error) {
        error.transferBytes = response.transferBytes + (error.transferBytes || 0);
        error.attemptCount = response.attempt + (error.attemptCount || 0);
        // A failed unconditional re-fetch following 304 is inconsistent source evidence.
        error.httpStatus = null;
        throw error;
      }
      if (fresh.status !== 200) throw new Error("Unconditional UK-AIR source request must return HTTP 200");
    }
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
  const pinnedPath = await pinSource(runDir, request, bytes, meta.sha256, format);
  let parseError = null;
  if (!parsed) {
    try {
      parsed = parse(bytes);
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
    transferred_byte_size: fresh.transferBytes + (fresh === response ? 0 : response.transferBytes),
    attempt_count: response.attempt + (fresh === response ? 0 : fresh.attempt),
    pinned_path: pinnedPath,
    parse_status: parsed ? "parsed" : "failed",
    parse_error: parseError,
    cache_warning: cacheWarning,
    parsed,
  };
}

// Preserve the existing explicit XML acquisition entry point.
export async function acquireBlackCarbonAtom(request, options) {
  return acquireBlackCarbonSource({ ...request, source_format: "xml" }, options);
}

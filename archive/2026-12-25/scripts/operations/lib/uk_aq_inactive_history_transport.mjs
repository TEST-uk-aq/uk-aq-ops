import { createHash } from "node:crypto";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";

import {
  isStrongR2Etag, r2DeleteObjects, r2GetObjectBounded, r2HeadObject, r2ListObjectsV2,
} from "../../../workers/shared/r2_sigv4.mjs";
import { assertSelectedBackupState, validateHierarchicalStateRoot } from "../../backup_r2/lib/hierarchical_backup_v2.mjs";
import { normalizeTimeseriesBindingPackRootState } from "../../backup_r2/lib/hierarchical_timeseries_binding_pack_sync_v1.mjs";
import { observationPruneAuditMonthShardKey } from "../../backup_r2/lib/observation_prune_audit.mjs";
import { timeseriesBindingBackupPackRootKey, validateTimeseriesBindingBackupPackRootV1 } from "../../backup_r2/lib/timeseries_binding_backup_pack_v1.mjs";
import { active, inactive, hashBytes, packParent, protectedPackPath, requireThat, safeKey, shaPattern } from "./uk_aq_inactive_history_scope.mjs";

export const batchLimits = { r2: 1000, dropbox: 1000 };
const bodyLimit = 64 * 1024 * 1024;
const rootKey = active.observations_root_key;
const latestKey = active.observations_timeseries_latest_key;
const activePack = timeseriesBindingBackupPackRootKey(active.timeseries_binding_pack_prefix);
const activeCheckpoint = active.backup_state_prefix + "/root.json";
const legacyPack = timeseriesBindingBackupPackRootKey(packParent);

export function r2Transport(r2, lock, progress) {
  const head = async (key, required = false) => {
    lock.assertHeld();
    progress.r2_requests++;
    const value = await r2HeadObject({ r2, key, accept_encoding_identity: true, assertHeld: lock.assertHeld });
    lock.assertHeld();
    if (value.exists === false && !required) return null;
    requireThat(value.exists === true && Number.isSafeInteger(value.bytes) && value.bytes >= 0 && isStrongR2Etag(value.etag) &&
      Number.isFinite(Date.parse(value.last_modified)), `Missing or invalid exact R2 object identity: ${key}`);
    return { key, size: value.bytes, etag: value.etag, modified: value.last_modified };
  };
  return {
    async *list(scope) {
      // LIST covers the slash-delimited namespace without scanning similarly
      // named siblings. The exact bare key is outside that LIST prefix.
      await lock.assertOwned();
      const marker = await head(scope.base);
      if (marker) yield marker;
      const prefix = scope.base + "/";
      const tokens = new Set();
      let previous = null;
      let token = null;
      do {
        await lock.assertOwned();
        const page = await r2ListObjectsV2({ r2, prefix, continuation_token: token, require_valid_listing: true,
          on_attempt() { lock.assertHeld(); progress.r2_requests++; } });
        lock.assertHeld();
        requireThat(!page.next_token || !tokens.has(page.next_token), `Repeated R2 continuation token: ${prefix}`);
        for (const { key, size, etag, last_modified } of page.entries) {
          const ordered = Buffer.from(key);
          requireThat(!previous || Buffer.compare(previous, ordered) < 0, `Duplicate or out-of-order R2 key: ${key}`);
          previous = ordered;
          if (!protectedPackPath(key)) yield { key, size, etag: `"${etag}"`, modified: last_modified };
        }
        token = page.next_token;
        if (token) tokens.add(token);
      } while (token);
    },
    head,
    async read(key, listing, max = bodyLimit) {
      lock.assertHeld();
      progress.r2_requests++;
      const obj = await r2GetObjectBounded({ r2, key, max_bytes: max, signal: lock.signal, accept_encoding_identity: true });
      lock.assertHeld();
      requireThat(obj.bytes === listing.size && obj.etag === listing.etag, `R2 object changed during evidence read: ${key}`);
      return obj.body;
    },
    async remove(rows) {
      progress.r2_requests++;
      const result = await r2DeleteObjects({ r2, keys: rows.map(row => row.key), assertHeld: lock.assertHeld, max_attempts: 1 });
      const outcomes = new Map();
      const expected = new Set(rows.map(row => row.key));
      const put = (key, status) => {
        requireThat(expected.has(key) && !outcomes.has(key), "R2 batch returned an unexpected or duplicate key");
        outcomes.set(key, status);
      };
      for (const key of result.deleted_keys) put(key, { status: "deleted" });
      for (const error of result.errors) put(error.key, { status: "failed", code: error.code });
      requireThat(outcomes.size === rows.length && result.deleted_count === result.deleted_keys.length,
        "R2 batch did not account for every key");
      return rows.map(row => outcomes.get(row.key));
    },
  };
}

function dropboxHash(body) {
  const result = createHash("sha256");
  const block = 4 * 1024 * 1024;
  for (let offset = 0; offset < body.length; offset += block) {
    result.update(createHash("sha256").update(body.subarray(offset, offset + block)).digest());
  }
  return result.digest("hex");
}

export function validateDropboxDeleteBatchOutcomes(value, rows, identity) {
  requireThat(value?.[".tag"] === "complete" && Array.isArray(value.entries) &&
    value.entries.length === rows.length, "Dropbox batch job did not account for all scheduled files");
  return value.entries.map((entry, index) => {
    const row = rows[index];
    if (entry?.[".tag"] === "failure") {
      requireThat(typeof entry.failure?.[".tag"] === "string", "Dropbox returned malformed failure evidence");
      return { status: "failed", code: entry.failure[".tag"] };
    }
    requireThat(entry?.[".tag"] === "success", "Dropbox returned an unknown deletion result");
    // Dropbox returns batch outcomes in request order; success metadata also
    // carries the exact path and provider identity for an independent check.
    const removed = identity(entry.metadata, row.key);
    requireThat(removed.key === row.key && removed.id === row.id && removed.rev === row.rev && removed.size === row.size &&
      removed.hash === row.hash, `Dropbox deletion acknowledgement changed identity: ${row.key}`);
    return { status: "deleted" };
  });
}

async function responseBody(response, limit) {
  requireThat(response.body, "Dropbox response body is missing");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, size);
      size += chunk.value.length;
      requireThat(size <= limit, "Dropbox response exceeds the byte limit");
      chunks.push(chunk.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

export function dropboxTransport(destination, env, lock, progress) {
  // These are the same account credentials and default namespace used by the
  // history backup workflow's configured rclone remote.
  const [app, secret, refresh] = ["DROPBOX_APP_KEY", "DROPBOX_APP_SECRET", "DROPBOX_REFRESH_TOKEN"].map(name => {
    requireThat(env[name]?.trim(), `Missing required Dropbox configuration: ${name}`);
    return env[name].trim();
  });
  const root = "/" + destination.slice(destination.indexOf(":") + 1);
  const prefix = root.toLowerCase() + "/";
  let token, expiresAt;
  const request = async (url, options, consume, dispatch = false, operationSignal = lock.signal) => {
    if (lock.requireLiveOwnership) await lock.assertOwned();
    lock.assertHeld();
    progress.dropbox_requests++;
    const signal = AbortSignal.any([operationSignal, AbortSignal.timeout(45_000)]);
    const response = await fetch(url, { method: "POST", redirect: "error", signal, ...options });
    const result = await consume(response);
    if (!dispatch) lock.assertHeld();
    return result;
  };
  const json = async (response, limit = 16 * 1024 * 1024) =>
    JSON.parse((await responseBody(response, limit)).toString("utf8"));
  const access = async (operationSignal = lock.signal) => {
    if (token && Date.now() < expiresAt) return token;
    const value = await request("https://api.dropbox.com/oauth2/token", {
      headers: { authorization: "Basic " + Buffer.from(app + ":" + secret).toString("base64") },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
    }, async response => {
      if (response.ok) return json(response, 64 * 1024);
      await response.body?.cancel();
      throw new Error(`Dropbox OAuth failed (HTTP ${response.status})`);
    }, false, operationSignal);
    requireThat(typeof value.access_token === "string" && value.access_token && Number.isFinite(value.expires_in) &&
      value.expires_in > 0, "Dropbox returned an invalid access token response");
    token = value.access_token;
    expiresAt = Date.now() + Math.max(1000, (value.expires_in - 60) * 1000);
    return token;
  };
  const rpc = async (route, params, { allowMissing = false, dispatch = false, signal = lock.signal } = {}) => {
    for (let attempt = 1; ; attempt++) {
      const bearer = await access(signal);
      const result = await request("https://api.dropboxapi.com/2/" + route, {
        headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
        body: JSON.stringify(params),
      }, async response => {
        const status = response.status;
        if (response.ok || (status === 409 && (allowMissing || route === "files/delete_batch/check"))) return { status, value: await json(response) };
        const retryAfter = Number(response.headers.get("retry-after"));
        await response.body?.cancel();
        return { status, retryAfter };
      }, dispatch, signal);
      if (result.status === 200) {
        requireThat(result.value && typeof result.value === "object" && !Array.isArray(result.value),
          `Dropbox ${route} returned a non-object response`);
        return result.value;
      }
      const error = result.value?.error;
      if (allowMissing && error?.[".tag"] === "path" && error.path?.[".tag"] === "not_found") return null;
      if (route === "files/delete_batch/check" && result.status === 409 && error?.[".tag"] === "invalid_async_job_id") {
        throw Object.assign(new Error("Dropbox no longer recognises the recorded delete job ID"), { code: "DROPBOX_JOB_UNAVAILABLE" });
      }
      if (!dispatch && attempt <= 3 && [401, 429, 500, 502, 503, 504].includes(result.status)) {
        if (result.status === 401) token = null;
        await pause(Math.min(30, Math.max(1, result.retryAfter || attempt)) * 1000, undefined, { signal });
        continue;
      }
      throw new Error(`Dropbox ${route} failed (HTTP ${result.status})`);
    }
  };
  const identity = (file, expected = null) => {
    const key = file?.path_lower?.slice(prefix.length);
    requireThat(file?.[".tag"] === "file" && typeof file.path_lower === "string" && file.path_lower.startsWith(prefix) &&
      safeKey(key) && key === key.toLowerCase() && (!expected || key === expected.toLowerCase()) &&
      typeof file.id === "string" && file.id.startsWith("id:") && /^[a-f0-9]{9,}$/.test(file.rev) &&
      Number.isSafeInteger(file.size) && file.size >= 0 && shaPattern.test(file.content_hash),
    `Dropbox returned an invalid file identity: ${expected ?? key}`);
    return { key, size: file.size, id: file.id, rev: file.rev, hash: file.content_hash };
  };
  const folderIdentity = (folder, expected = null) => {
    const key = folder?.path_lower?.slice(prefix.length);
    requireThat(folder?.[".tag"] === "folder" && folder.path_lower?.startsWith(prefix) &&
      safeKey(key) && key === key.toLowerCase() && (!expected || key === expected) &&
      typeof folder.id === "string" && folder.id.startsWith("id:"),
    `Dropbox returned an invalid directory identity: ${expected ?? key}`);
    return { key, size: 0, id: folder.id, type: "directory" };
  };
  const read = async (key, pin) => {
    const bearer = await access();
    const arg = JSON.stringify({ path: root + "/" + key }).replace(/[^\x20-\x7e]/g, c =>
      "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    return request("https://content.dropboxapi.com/2/files/download", {
      headers: { authorization: "Bearer " + bearer, "dropbox-api-arg": arg },
    }, async response => {
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Dropbox evidence read failed (HTTP ${response.status}): ${key}`);
      }
      const metadata = JSON.parse(response.headers.get("dropbox-api-result"));
      // Download returns concrete FileMetadata, without the Metadata union tag.
      const returned = identity({ ".tag": "file", ...metadata }, key);
      requireThat(returned.id === pin.id && returned.rev === pin.rev && returned.size === pin.size &&
        returned.hash === pin.hash && pin.size <= bodyLimit, `Dropbox changed during evidence read: ${key}`);
      const body = await responseBody(response, bodyLimit);
      requireThat(body.length === pin.size && dropboxHash(body) === pin.hash, `Dropbox evidence bytes failed verification: ${key}`);
      return body;
    });
  };

  const listAt = async function* (base, recursiveFolderId = null, includeProtected = false) {
    const recursive = recursiveFolderId !== null;
    const folderPath = prefix + base;
    const expectedPrefix = folderPath + "/";
    const tokens = new Set();
    const rejectEntry = (entry, key, reason) => {
      const stringOrNull = value => typeof value === "string" ? value : null;
      throw new Error(`Dropbox listing rejected entry (${reason}): ${JSON.stringify({
        tag: stringOrNull(entry?.[".tag"]), path_lower: stringOrNull(entry?.path_lower),
        path_display: stringOrNull(entry?.path_display), expected_prefix: expectedPrefix, relative_key: key,
      })}`);
    };
    await lock.assertOwned();
    let page = await rpc("files/list_folder", { path: root + "/" + base, recursive, include_deleted: false,
      include_mounted_folders: true, limit: 2000 }, { allowMissing: !recursive });
    if (page === null) return;
    for (;;) {
      const cursor = page?.cursor;
      requireThat(Array.isArray(page?.entries) && typeof page.has_more === "boolean" &&
        typeof cursor === "string" && cursor.length && !tokens.has(cursor), `Incomplete or repeated Dropbox listing page: ${base}`);
      tokens.add(cursor);
      for (const entry of page.entries) {
        const pathLower = entry?.path_lower;
        const key = typeof pathLower === "string" && pathLower.startsWith(prefix) ? pathLower.slice(prefix.length) : null;
        // A recursive listing can include the folder already inventoried by the caller.
        if (recursive && pathLower === folderPath) {
          if (entry[".tag"] !== "folder") rejectEntry(entry, key, "listed root is not a folder");
          if (entry.id !== recursiveFolderId) rejectEntry(entry, key, "listed root folder ID differs from its pinned ID");
          continue;
        }
        if (typeof pathLower !== "string") rejectEntry(entry, key, "path_lower is missing or not a string");
        if (!pathLower.startsWith(expectedPrefix)) rejectEntry(entry, key, "path_lower is outside the requested prefix");
        if (!safeKey(key)) rejectEntry(entry, key, "relative key fails safeKey");
        if (!recursive && pathLower.slice(expectedPrefix.length).includes("/")) {
          rejectEntry(entry, key, "path is not a direct child of the requested folder");
        }
        if (!includeProtected && protectedPackPath(key)) continue;
        if (entry[".tag"] === "file") yield identity(entry);
        else if (entry[".tag"] === "folder") yield folderIdentity(entry);
        else rejectEntry(entry, key, "entry tag is neither file nor folder");
      }
      if (!page.has_more) return;
      await lock.assertOwned();
      page = await rpc("files/list_folder/continue", { cursor });
    }
  };
  const deleteOutcomes = (value, rows) => validateDropboxDeleteBatchOutcomes(value, rows, identity);
  return {
    async rootIdentity() {
      const folder = await rpc("files/get_metadata", { path: root });
      requireThat(folder?.[".tag"] === "folder" && folder.path_lower === root.toLowerCase() &&
        typeof folder.id === "string" && folder.id.startsWith("id:"), "Invalid configured Dropbox mirror folder");
      return { root: destination, folder_id: folder.id };
    },
    async lookupFolder(key) {
      requireThat(safeKey(key) && key === key.toLowerCase(), "Invalid Dropbox folder key");
      await lock.assertOwned();
      const folder = await rpc("files/get_metadata", { path: root + "/" + key }, { allowMissing: true });
      return folder === null ? null : folderIdentity(folder, key);
    },
    async inventoryFolder(key, expectedFolderId = null) {
      const folder = await this.lookupFolder(key);
      if (!folder) return null;
      if (expectedFolderId !== null) requireThat(folder.id === expectedFolderId, `Dropbox folder identity changed: ${key}`);
      const entries = [];
      for await (const entry of listAt(key, folder.id, true)) entries.push(entry);
      return { root: folder, entries };
    },
    // Direct child folders only, to record and re-check retained siblings.
    async listChildFolders(key) {
      if (!await this.lookupFolder(key)) return null;
      const folders = [];
      for await (const entry of listAt(key)) if (entry.type === "directory") folders.push(entry);
      return folders;
    },
    async deleteFolder(reviewed) {
      requireThat(reviewed && safeKey(reviewed.key) && reviewed.key === reviewed.key.toLowerCase() &&
        typeof reviewed.id === "string" && reviewed.id.startsWith("id:"), "Invalid reviewed Dropbox folder identity");
      await lock.assertOwned();
      const current = await this.lookupFolder(reviewed.key);
      requireThat(current && current.id === reviewed.id, `Dropbox folder changed or disappeared before deletion: ${reviewed.key}`);
      const removed = await rpc("files/delete_v2", { path: reviewed.id }, { dispatch: true });
      lock.assertHeld();
      const deleted = folderIdentity(removed.metadata, reviewed.key);
      requireThat(deleted.id === reviewed.id, `Dropbox folder deletion acknowledgement changed identity: ${reviewed.key}`);
      return deleted;
    },
    async *list(scope) {
      const shared = scope.name === "binding_packs";
      let folderId = null;
      if (!shared) {
        await lock.assertOwned();
        const folder = await rpc("files/get_metadata", { path: root + "/" + scope.base }, { allowMissing: true });
        if (!folder) return;
        const directory = folderIdentity(folder, scope.base);
        folderId = directory.id;
        yield directory;
      }
      for await (const entry of listAt(scope.base, folderId)) {
        yield entry;
        if (shared && entry.type === "directory") yield* listAt(entry.key, entry.id);
      }
    },
    async head(key, required = false) {
      const file = await rpc("files/get_metadata", { path: root + "/" + key }, { allowMissing: true });
      if (!file && !required) return null;
      return identity(file, key);
    },
    read,
    async poll(job, rows) {
      const deadline = performance.now() + 15 * 60_000;
      const jobSignal = AbortSignal.any([lock.signal, AbortSignal.timeout(15 * 60_000)]);
      do {
        await lock.assertOwned();
        let value;
        try { value = await rpc("files/delete_batch/check", { async_job_id: job }, { signal: jobSignal }); }
        catch (error) {
          if (jobSignal.aborted && !lock.signal.aborted) {
            throw Object.assign(new Error("Dropbox delete batch polling reached its 15-minute bound; recover through the recorded job ID"),
              { code: "DROPBOX_JOB_PENDING_TIMEOUT", cause: error });
          }
          throw error;
        }
        if (performance.now() > deadline) throw Object.assign(
          new Error("Dropbox delete batch polling reached its 15-minute bound; recover through the recorded job ID"),
          { code: "DROPBOX_JOB_PENDING_TIMEOUT" });
        if (value?.[".tag"] === "in_progress") {
          const remaining = deadline - performance.now();
          if (remaining <= 0) throw Object.assign(new Error("Dropbox delete batch is still pending; recover through the recorded job ID"),
            { code: "DROPBOX_JOB_PENDING_TIMEOUT" });
          try { await pause(Math.min(5000, remaining), undefined, { signal: jobSignal }); }
          catch (error) {
            if (jobSignal.aborted && !lock.signal.aborted) {
              throw Object.assign(new Error("Dropbox delete batch polling reached its 15-minute bound; recover through the recorded job ID"),
                { code: "DROPBOX_JOB_PENDING_TIMEOUT", cause: error });
            }
            throw error;
          }
          continue;
        }
        if (value?.[".tag"] === "failed") {
          throw Object.assign(new Error("Dropbox reported a terminal batch failure"), { code: "DROPBOX_JOB_UNAVAILABLE" });
        }
        return deleteOutcomes(value, rows);
      } while (performance.now() < deadline);
      throw new Error("Dropbox delete batch is still pending; use recovery to check its recorded job ID");
    },
    async remove(rows, onJob) {
      const value = await rpc("files/delete_batch", {
        entries: rows.map(row => ({ path: root + "/" + row.key, parent_rev: row.rev })),
      }, { dispatch: true });
      if (value?.[".tag"] === "complete") return deleteOutcomes(value, rows);
      const job = value?.async_job_id;
      requireThat(value?.[".tag"] === "async_job_id" && typeof job === "string" && job.length > 0 && job.length <= 4096,
        "Dropbox batch launch returned no usable job ID");
      await onJob(job);
      lock.assertHeld();
      return this.poll(job, rows);
    },
  };
}

const r2Pins = [[rootKey, true], [latestKey, true], [active.observations_publication_state_key, false],
  [active.backup_inventory_prefix + "/root.json", false],
  [active.timeseries_binding_index_prefix + "/_manifests/root.json", false], [activePack, false]];
const dropboxPins = [[activeCheckpoint, true], [rootKey, true], [latestKey, true], [activePack, false]];

export async function activePins(transport) {
  const gather = async (store, keys) => {
    const values = [];
    // Small fixed number of scoped requests. Dropbox token refresh stays serial.
    for (const [key, required] of keys) values.push(await transport[store].head(key, required));
    return values;
  };
  return { r2: await gather("r2", r2Pins), dropbox: await gather("dropbox", dropboxPins) };
}

export async function validateRetainedBackup({ dropbox, r2 }, pins, selection) {
  const [checkpointPin, rootPin, latestPin, packPin] = pins.dropbox;
  const backup = validateHierarchicalStateRoot(JSON.parse(await dropbox.read(activeCheckpoint, checkpointPin)),
    active.backup_state_prefix, active);
  assertSelectedBackupState(active, backup);
  const root = JSON.parse(await dropbox.read(rootKey, rootPin));
  const latest = backup.global_units.observations_timeseries_latest;
  requireThat(shaPattern.test(root.content_hash) && root.content_hash === backup.observations.processed_source_root_hash &&
    latest?.verified === true && latest.source_relative_path === latestKey && latest.byte_size === latestPin.size &&
    latest.processed_source_sha256 === hashBytes(await dropbox.read(latestKey, latestPin)),
  "Dropbox checkpoint does not authenticate its own completed v3 observations root and latest");
  const binding = normalizeTimeseriesBindingPackRootState(backup);
  if (binding.verified) {
    requireThat(packPin && binding.pack_root_relative_path === activePack && binding.pack_root_size === packPin.size,
      "The v3 checkpoint's verified pack root is missing or changed");
    const bytes = await dropbox.read(activePack, packPin);
    const pack = validateTimeseriesBindingBackupPackRootV1(JSON.parse(bytes), { packPrefix: active.timeseries_binding_pack_prefix });
    requireThat(binding.processed_pack_root_sha256 === hashBytes(bytes) && pack.source_root_hash === binding.processed_source_root_hash &&
      pack.source_prefix === active.timeseries_binding_index_prefix, "The v3 Dropbox pack root contradicts its checkpoint");
  } else if (packPin && selection.binding_packs) {
    const pack = validateTimeseriesBindingBackupPackRootV1(JSON.parse(await dropbox.read(activePack, packPin)),
      { packPrefix: active.timeseries_binding_pack_prefix });
    requireThat(pack.source_prefix === active.timeseries_binding_index_prefix, "Retained Dropbox pack root has unexpected generation ownership");
  }
  const r2Pack = pins.r2.at(-1);
  if (r2Pack && selection.binding_packs) {
    const pack = validateTimeseriesBindingBackupPackRootV1(JSON.parse(await r2.read(activePack, r2Pack)),
      { packPrefix: active.timeseries_binding_pack_prefix });
    requireThat(pack.source_prefix === active.timeseries_binding_index_prefix, "Retained R2 pack root has unexpected generation ownership");
  }
  return { backed_up_observations_root: root.content_hash, checkpoint: checkpointPin,
    shared_prune_audit_prefix: path.posix.dirname(path.posix.dirname(observationPruneAuditMonthShardKey("2000", "01"))) };
}

export async function legacyPackOwnership(transport, root) {
  if (!root) return null;
  const bytes = await transport.read(legacyPack, root);
  const pack = validateTimeseriesBindingBackupPackRootV1(JSON.parse(bytes), { packPrefix: packParent });
  requireThat(pack.source_prefix === inactive.timeseries_binding_index_prefix, "Legacy binding pack root has ambiguous generation ownership");
  return { root_sha256: hashBytes(bytes), children: new Map(pack.ranges.map(range => [range.pack_relative_path, range])) };
}

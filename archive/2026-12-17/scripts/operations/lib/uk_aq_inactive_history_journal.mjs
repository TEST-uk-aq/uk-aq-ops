import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { setImmediate as yieldToEvents } from "node:timers/promises";

import { classify, digest, requireThat, selectedScopes } from "./uk_aq_inactive_history_scope.mjs";
import { batchLimits, legacyPackOwnership } from "./uk_aq_inactive_history_transport.mjs";

const spoolBatch = 1000;
const entries = `CREATE TABLE %table% (
  store TEXT NOT NULL, key TEXT NOT NULL, namespace TEXT NOT NULL, kind TEXT NOT NULL,
  size INTEGER NOT NULL, identity TEXT NOT NULL, rule TEXT, ownership TEXT,
  state TEXT NOT NULL DEFAULT 'unattempted',
  PRIMARY KEY(store, key)
) WITHOUT ROWID`;

export async function createSpool(filename) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(filename);
  // Scratch only. The schedules and append-only journal own recovery.
  db.exec("PRAGMA cache_size=-16384; PRAGMA synchronous=OFF; PRAGMA temp_store=FILE");
  for (const table of ["approved", "observed", "directories"]) db.exec(entries.replace("%table%", table));
  return db;
}

function insertRows(db, table, rows) {
  const insert = db.prepare(`INSERT INTO ${table}
    (store,key,namespace,kind,size,identity,rule,ownership) VALUES(?,?,?,?,?,?,?,?)`);
  db.exec("BEGIN");
  try {
    for (const row of rows) insert.run(row.store, row.key, row.namespace, row.kind, row.identity.size,
      JSON.stringify(row.identity), row.rule, row.ownership);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function inventory({ db, store, transport, selection, evidence, progress, freshPlan }) {
  db.prepare("DELETE FROM observed WHERE store=?").run(store);
  if (store === "dropbox") db.exec("DELETE FROM directories");
  for (const scope of selectedScopes(selection)) {
    const batches = { observed: [], directories: [] };
    for await (const identity of transport[store].list(scope)) {
      const { key, size } = identity;
      const directory = store === "dropbox" && identity.type === "directory";
      const kind = directory ? "directory" : classify(scope, key, store);
      if (kind === "protected") continue;
      const rule = freshPlan && !directory ? evidence.ruleFor(store, scope.name, kind, key) : null;
      const ownership = rule?.key === key && rule.ownership_reference && rule.identity_sha256 === digest(identity)
        ? `reviewed:${rule.id}` : null;
      const table = directory ? "directories" : "observed";
      const rows = batches[table];
      rows.push({ store, key, namespace: scope.name, kind, identity, rule: rule?.id ?? null, ownership });
      if (directory) progress.inventoried_directories++;
      else {
        progress.inventoried_objects++;
        progress.inventoried_bytes += size;
      }
      if (rows.length === spoolBatch) {
        insertRows(db, table, rows);
        rows.length = 0;
        await yieldToEvents();
      }
    }
    for (const [table, rows] of Object.entries(batches)) {
      if (rows.length) insertRows(db, table, rows);
    }
  }
}

export async function authenticateLegacyPacks(db, transport) {
  const update = db.prepare("UPDATE observed SET ownership=? WHERE store=? AND key=?");
  const roots = {};
  for (const store of ["r2", "dropbox"]) {
    const row = db.prepare(`SELECT identity FROM observed WHERE store=? AND namespace='binding_packs' AND key LIKE '%/root.json'
      AND kind='legacy_pack'`).get(store);
    roots[store] = await legacyPackOwnership(transport[store], row && JSON.parse(row.identity));
  }
  // A root authenticates children on its own target. Preserve an unreferenced
  // child unless the operator supplies independent reviewed exact ownership.
  for (const store of ["r2", "dropbox"]) {
    const root = roots[store];
    if (!root) continue;
    const candidates = db.prepare(`SELECT key,size FROM observed WHERE store=? AND namespace='binding_packs' AND kind='legacy_pack'`);
    for (const { key, size } of candidates.iterate(store)) {
      if (key.endsWith("/root.json") || root.children.get(key)?.pack_size === size) {
        update.run(`legacy-root:${root.root_sha256}`, store, key);
      }
    }
  }
}

export function inventorySummary(db, store) {
  const classes = db.prepare(`SELECT namespace,kind,rule,count(*) AS objects,sum(size) AS bytes,
    sum(CASE WHEN rule IS NULL OR (namespace='binding_packs' AND ownership IS NULL) THEN 1 ELSE 0 END) AS blocked
    FROM observed WHERE store=? GROUP BY namespace,kind,rule ORDER BY namespace,kind,rule`).all(store);
  const totals = db.prepare(`SELECT count(*) AS objects,coalesce(sum(size),0) AS bytes,
    coalesce(sum(CASE WHEN rule IS NULL OR (namespace='binding_packs' AND ownership IS NULL) THEN 1 ELSE 0 END),0) AS blocked
    FROM observed WHERE store=?`).get(store);
  const blockers = db.prepare(`SELECT key,kind,rule,ownership FROM observed WHERE store=? AND
    (rule IS NULL OR (namespace='binding_packs' AND ownership IS NULL)) ORDER BY key LIMIT 20`).all(store);
  return { ...totals, classes, blocker_examples: blockers };
}

function scheduleRow(row) {
  return { store: row.store, key: row.key, namespace: row.namespace, kind: row.kind,
    identity: JSON.parse(row.identity), rule: row.rule, ownership: row.ownership };
}

export async function writeSchedule(db, store, filename, recovery = false) {
  const query = recovery
    ? `SELECT a.* FROM approved a JOIN observed o USING(store,key) WHERE a.store=? ORDER BY a.key`
    : "SELECT * FROM observed WHERE store=? ORDER BY key";
  const { sha256, count, bytes } = await writeRows(filename, db.prepare(query).iterate(store));
  return { sha256, objects: count, bytes };
}

export async function writeRetainedDirectories(db, filename) {
  const rows = db.prepare("SELECT * FROM directories ORDER BY key").iterate();
  const { sha256, count } = await writeRows(filename, rows);
  return { mutation_authorised: false, reason: "no_atomic_empty_directory_delete", sha256, directories: count };
}

async function writeRows(filename, rows) {
  const hash = createHash("sha256");
  const file = await open(filename, "wx", 0o600);
  let count = 0, bytes = 0, pending = [];
  const flush = async () => {
    const text = pending.join("");
    await file.writeFile(text);
    hash.update(text);
    pending = [];
  };
  try {
    for (const row of rows) {
      pending.push(JSON.stringify(scheduleRow(row)) + "\n");
      bytes += row.size;
      count++;
      if (pending.length === spoolBatch) await flush();
    }
    if (pending.length) await flush();
    await file.sync();
  } finally { await file.close(); }
  return { sha256: hash.digest("hex"), count, bytes };
}

// Only complete newline-terminated records have authority. On an interrupted
// journal the exact torn suffix is preserved before it is trimmed on recovery.
async function scanLines(filename, consume, { tornAllowed = false } = {}) {
  const before = await lstat(filename);
  requireThat(before.isFile(), `Expected regular file: ${filename}`);
  const input = createReadStream(filename);
  const hash = createHash("sha256");
  let size = 0, last, previous, completeBytes = 0;
  input.on("data", chunk => { size += chunk.length; hash.update(chunk); last = chunk.at(-1); });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const processLine = line => {
    requireThat(Buffer.byteLength(line) <= 8 * 1024 * 1024, `Oversized record in ${filename}`);
    completeBytes += Buffer.byteLength(line) + 1;
    consume(JSON.parse(line));
  };
  try {
    for await (const line of lines) {
      if (previous !== undefined) processLine(previous);
      previous = line;
    }
    if (last === 10 && previous !== undefined) processLine(previous);
  } finally { input.destroy(); }
  const after = await lstat(filename);
  const torn = size - completeBytes;
  requireThat(size === before.size && ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every(key => after[key] === before[key]) &&
    (torn === 0 || (tornAllowed && last !== 10 && torn > 0 && torn <= 8 * 1024 * 1024)),
  `Incomplete, invalid or changing evidence file: ${filename}`);
  return { sha256: hash.digest("hex"), size, completeBytes, torn };
}

export async function loadSchedule(db, store, filename, expected, selection, evidence) {
  let count = 0, bytes = 0, rows = [];
  const scopes = new Map(selectedScopes(selection).map(scope => [scope.name, scope]));
  const file = await scanLines(filename, row => {
    const scope = scopes.get(row.namespace);
    requireThat(row.store === store && scope && row.identity?.key === row.key && Number.isSafeInteger(row.identity.size) &&
      row.identity.size >= 0 && row.kind === classify(scope, row.key, store) && row.kind !== "protected" &&
      row.rule && row.rule === evidence.ruleFor(store, row.namespace, row.kind, row.key)?.id &&
      (row.namespace !== "binding_packs" || row.ownership),
    `Invalid approved schedule row: ${row.key}`);
    rows.push(row);
    count++;
    bytes += row.identity.size;
    if (rows.length === spoolBatch) {
      insertRows(db, "approved", rows);
      rows = [];
    }
  });
  if (rows.length) insertRows(db, "approved", rows);
  requireThat(file.sha256 === expected.sha256 && count === expected.objects && bytes === expected.bytes,
    `Approved ${store} schedule content does not match the reviewed digest`);
}

function assertNoDirectoryReplacement(db, store) {
  if (store !== "dropbox") return;
  const replacement = db.prepare("SELECT d.key FROM directories d JOIN approved a USING(store,key) LIMIT 1").get();
  requireThat(!replacement, `Selected Dropbox file was replaced by a directory: ${replacement?.key}`);
}

export function reconcile(db, store, recovering) {
  assertNoDirectoryReplacement(db, store);
  const drift = db.prepare(`SELECT o.key, CASE WHEN a.key IS NULL THEN 'new' WHEN a.state='deleted'
    THEN 'confirmed_deleted_but_present' ELSE 'changed' END AS issue
    FROM observed o LEFT JOIN approved a USING(store,key) WHERE o.store=?
    AND (a.key IS NULL OR a.identity != o.identity OR a.state='deleted') ORDER BY o.key LIMIT 20`).all(store);
  requireThat(!drift.length, `Selected inventory drift requires review: ${JSON.stringify(drift)}`);
  const counts = db.prepare(`SELECT
    count(o.key) AS remaining,
    coalesce(sum(CASE WHEN a.state='deleted' THEN 1 ELSE 0 END),0) AS deleted,
    coalesce(sum(CASE WHEN o.key IS NULL AND a.state!='deleted' THEN 1 ELSE 0 END),0) AS already_absent
    FROM approved a LEFT JOIN observed o USING(store,key) WHERE a.store=?`).get(store);
  requireThat(recovering || !counts.already_absent, `Approved ${store} keys disappeared; use reviewed recovery or re-plan`);
  return counts;
}

export function assertAbsent(db, store) {
  assertNoDirectoryReplacement(db, store);
  const rows = db.prepare("SELECT key FROM observed WHERE store=? ORDER BY key LIMIT 20").all(store);
  requireThat(!rows.length, `Selected ${store} storage is still present: ${rows.map(row => row.key).join(", ")}`);
}

export function* remainingBatches(db, store) {
  const query = db.prepare(`SELECT a.identity FROM approved a JOIN observed o USING(store,key)
    WHERE a.store=? AND a.key>? ORDER BY a.key LIMIT ?`);
  let after = "";
  for (;;) {
    const rows = query.all(store, after, batchLimits[store]).map(row => JSON.parse(row.identity));
    if (!rows.length) return;
    yield rows;
    after = rows.at(-1).key;
  }
}

export function recordOutcomes(db, store, keys, outcomes) {
  requireThat(outcomes.length === keys.length && outcomes.every(item =>
    item?.status === "deleted" || (item?.status === "failed" && typeof item.code === "string")),
  "Incomplete or invalid per-key journal outcome");
  const update = db.prepare("UPDATE approved SET state=? WHERE store=? AND key=? AND state!='deleted'");
  db.exec("BEGIN");
  try {
    for (let i = 0; i < keys.length; i++) {
      requireThat(update.run(outcomes[i].status, store, keys[i]).changes === 1, `Journal contains an unknown or already deleted key: ${keys[i]}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function readJournal(db, filename, header, optional = false) {
  let pending, sequence = 0, chain = null, completed = false, opened = false;
  let scan;
  try {
    scan = await scanLines(filename, ({ hash, record }) => {
      requireThat(record.previous === chain && digest(record) === hash && !completed,
        "Retirement journal chain is invalid or has records after completion");
      chain = hash;
      if (!opened) {
        requireThat(record.event === "approved" && digest(record.header) === digest(header), "Journal approval or stage mismatch");
        opened = true;
        return;
      }
      switch (record.event) {
        case "attempt": {
          requireThat(!pending && record.sequence === sequence + 1 && Array.isArray(record.keys) &&
            record.keys.length > 0 && record.keys.length <= batchLimits[header.store] &&
            new Set(record.keys).size === record.keys.length, "Invalid journal batch attempt");
          const lookup = db.prepare("SELECT identity,state FROM approved WHERE store=? AND key=?");
          const rows = record.keys.map(key => {
            const row = lookup.get(header.store, key);
            requireThat(row && row.state !== "deleted", `Invalid journal attempt key: ${key}`);
            return JSON.parse(row.identity);
          });
          sequence++;
          pending = { rows, keys: record.keys };
          break;
        }
        case "job":
          requireThat(header.store === "dropbox" && pending && !pending.job && record.sequence === sequence &&
            typeof record.job === "string" && record.job.length, "Invalid Dropbox journal job");
          pending.job = record.job;
          break;
        case "outcome":
          requireThat(pending && record.sequence === sequence, "Journal outcome has no matching attempt");
          recordOutcomes(db, header.store, pending.keys, record.outcomes);
          pending = null;
          break;
        case "settled":
          requireThat(pending && record.sequence === sequence && record.evidence?.sha256,
            "Journal settlement has no matching unresolved request");
          pending = null;
          break;
        case "execution":
        case "interrupted":
          break;
        case "completed":
          requireThat(!pending && record.sequence === sequence, "Journal completed with an outstanding attempt");
          completed = true;
          break;
        default: throw new Error("Unexpected retirement journal record");
      }
    }, { tornAllowed: true });
  } catch (error) {
    if (optional && error.code === "ENOENT" && !opened) return null;
    throw error;
  }
  requireThat(opened, "Journal contains no complete approval header; preserve it and review any interrupted initial creation");
  return { ...scan, pending, sequence, chain, completed };
}

export async function openJournal(filename, header, previous, runDirectory) {
  const file = await open(filename, previous ? "a+" : "ax", 0o600);
  let chain = previous?.chain ?? null;
  let writable = true;
  const append = async (event, fields = {}) => {
    const record = { previous: chain, at: new Date().toISOString(), event, ...fields };
    const hash = digest(record);
    requireThat(writable, "Journal append previously failed; preserve the torn suffix for recovery");
    writable = false;
    await file.writeFile(JSON.stringify({ hash, record }) + "\n");
    await file.sync();
    chain = hash;
    writable = true;
  };
  try {
    if (!previous) {
      await append("approved", { header });
      await syncDir(path.dirname(filename));
    } else if (previous.torn) {
      const tail = Buffer.alloc(previous.torn);
      requireThat((await file.read(tail, 0, tail.length, previous.completeBytes)).bytesRead === tail.length,
        "Could not preserve interrupted journal suffix");
      const saved = await open(path.join(runDirectory, "journal-torn-suffix.bin"), "wx", 0o600);
      try { await saved.writeFile(tail); await saved.sync(); } finally { await saved.close(); }
      await syncDir(runDirectory);
      await file.truncate(previous.completeBytes);
      await file.sync();
    }
    return { append, close: () => file.close() };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function syncDir(dirname) {
  const directory = await open(dirname, "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

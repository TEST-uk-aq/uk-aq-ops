#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { hasRequiredR2Config, r2GetObjectBounded, r2ListObjectsV2 } from "../../workers/shared/r2_sigv4.mjs";
import { resolveObservationHistoryGeneration } from "../../workers/shared/uk_aq_observation_history_generation.mjs";
import { publicationTrackingEnabled } from "../../workers/shared/uk_aq_observation_history_publication_state_v3.mjs";
import { resolveR2HistoryIndexConfig } from "../../workers/shared/uk_aq_r2_history_index.mjs";
import { withHistoryWriterClient, withObservationsGlobalOperationLock } from "../../workers/shared/uk_aq_r2_history_writer.mjs";
import {
  APPLY_AUTHORITY_BLOCK, authenticateRetirementPlan, buildRetirementPlan, generation, normalizeSelection, verifyRetirement,
} from "./lib/uk_aq_connector_history_retirement.mjs";

const HELP = `Usage (TEST v3)
  [plan] --environment TEST --connector-id ID
      (--all-dates | --start-day YYYY-MM-DD --end-day YYYY-MM-DD)
      (--all-pollutants | --pollutants CODE[,CODE...])
      --archive-root PATH --output-dir PATH --reason TEXT
  apply --environment TEST --plan PATH --approved-sha256 DIGEST
  verify --environment TEST --plan PATH --approved-sha256 DIGEST --output-dir PATH

APPLY authenticates the local approval and fails closed pending contract approval.
PLAN and VERIFY use the selected TEST profile and the original global observation lock.
`;

export function parseRetirementArgs(argv) {
  const { values, positionals, tokens } = parseArgs({ args: argv, tokens: true, allowPositionals: true, options: {
    help: { type: "boolean" }, environment: { type: "string" }, "connector-id": { type: "string" },
    "all-dates": { type: "boolean" }, "start-day": { type: "string" }, "end-day": { type: "string" },
    "all-pollutants": { type: "boolean" }, pollutants: { type: "string" }, "archive-root": { type: "string" },
    "output-dir": { type: "string" }, plan: { type: "string" }, "approved-sha256": { type: "string" },
    reason: { type: "string" },
  } });
  if (values.help) return { help: true };
  const seen = new Set();
  for (const token of tokens.filter(token => token.kind === "option")) {
    if (seen.has(token.name) || token.value === "") throw new Error(`Repeat or empty option: --${token.name}`);
    seen.add(token.name);
  }
  const [mode = "plan"] = positionals;
  if (positionals.length > 1 || !["plan", "apply", "verify"].includes(mode) || values.environment !== "TEST") {
    throw new Error("Use --help. Select the TEST environment explicitly.");
  }
  const common = ["environment", "output-dir"];
  const allowed = mode === "plan" ? [...common, "connector-id", "all-dates", "start-day", "end-day",
    "all-pollutants", "pollutants", "archive-root", "reason"] : ["environment", "plan", "approved-sha256", ...(mode === "verify" ? ["output-dir"] : [])];
  for (const key of seen) if (!allowed.includes(key)) throw new Error(`--${key} does not belong to ${mode}`);
  if (mode !== "apply" && !values["output-dir"]) throw new Error("--output-dir is required");
  const output = values["output-dir"] && path.resolve(values["output-dir"]);
  if (mode !== "plan") {
    const approvedSha256 = values["approved-sha256"];
    if (!values.plan || !/^[a-f0-9]{64}$/.test(approvedSha256 ?? "")) throw new Error("A plan and SHA-256 approval are required");
    return { mode, planPath: path.resolve(values.plan), approvedSha256, output };
  }
  if (!values["archive-root"] || !values.reason?.trim()) throw new Error("An archive root and retirement reason are required");
  return { mode, output, archiveRoot: path.resolve(values["archive-root"]), reason: values.reason.trim(),
    selection: normalizeSelection({ connector_id: values["connector-id"], all_dates: values["all-dates"],
      start_day: values["start-day"], end_day: values["end-day"], all_pollutants: values["all-pollutants"],
      pollutants: values.pollutants?.split(","),
    }) };
}

async function safeOutput(output, archiveRoot) {
  let existing = output;
  for (;;) {
    try { await lstat(existing); break; } catch (error) {
      if (error.code !== "ENOENT") throw error;
      existing = path.dirname(existing);
    }
  }
  const destination = path.resolve(await realpath(existing), path.relative(existing, output));
  const relative = path.relative(archiveRoot, destination);
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Use an output directory outside the preservation archive");
  }
  await mkdir(destination, { recursive: true, mode: 0o700 });
  if (await realpath(destination) !== destination) throw new Error("Output directory changed while opening");
  return destination;
}

async function saveJson(directory, name, value) {
  const output = path.join(directory, name);
  const temporary = path.join(directory, `.${name}.${randomUUID()}.pending`);
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + "\n");
      await file.sync();
    } finally { await file.close(); }
    await link(temporary, output);
  } finally { await unlink(temporary); }
  return output;
}

async function readPlan(filename) {
  const info = await lstat(filename);
  if (!info.isFile() || info.size > 512 * 1024 * 1024) throw new Error("Invalid plan file or plan exceeds byte budget");
  return JSON.parse(await readFile(filename, "utf8"));
}

function readOnlyOrigin(r2, tracking, target, lock) {
  const get = async key => {
    lock.assertHeld();
    const result = await r2GetObjectBounded({
      r2, key, max_bytes: 64 * 1024 * 1024, signal: lock.signal, accept_encoding_identity: true,
    });
    lock.assertHeld();
    return result;
  };
  return {
    get, target, tracking, assertOwned: () => lock.assertOwned(),
    async getOptional(key) {
      try { return await get(key); } catch (error) {
        if (error.status === 404) return null;
        throw error;
      }
    },
    async *list(prefix) {
      let token = null;
      const visited = new Set();
      do {
        await lock.assertOwned();
        const page = await r2ListObjectsV2({ r2, prefix, continuation_token: token, require_valid_listing: true });
        lock.assertHeld();
        if (page.entries.length > 1000 || Boolean(page.next_token) !== page.is_truncated ||
            (page.is_truncated && !page.entries.length) || visited.has(page.next_token) || visited.size >= 30_000) {
          throw new Error(`Invalid R2 listing pagination: ${prefix}`);
        }
        yield* page.entries;
        token = page.next_token;
        if (token) visited.add(token);
      } while (token);
    },
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseRetirementArgs(argv);
  if (args.help) { console.log(HELP); return; }
  const envelope = args.planPath && await readPlan(args.planPath);
  const approved = envelope && authenticateRetirementPlan(envelope, args.approvedSha256);
  if (args.mode === "apply") throw new Error(APPLY_AUTHORITY_BLOCK);
  if (String(env.UK_AQ_ENV_NAME ?? "").trim().toUpperCase() !== "TEST" ||
      resolveObservationHistoryGeneration(env) !== generation) {
    throw new Error("The selected environment profile must be TEST v3");
  }
  const { r2 } = resolveR2HistoryIndexConfig(env);
  if (!hasRequiredR2Config(r2)) throw new Error("The selected TEST R2 profile lacks credentials");
  const endpoint = new URL(r2.endpoint);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search ||
    endpoint.hash || endpoint.pathname !== "/") throw new Error("Invalid selected R2 endpoint");
  const target = { environment: "TEST", endpoint: endpoint.origin, bucket: r2.bucket };
  if (approved && !isDeepStrictEqual(target, approved.target)) throw new Error("Reviewed plan targets a different R2 profile");

  const archiveRoot = approved ? await realpath(approved.archive.root).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return approved.archive.root;
  }) : await realpath(args.archiveRoot);
  const output = await safeOutput(args.output, archiveRoot);
  const owner = "observation_history_retirement_inspection";
  const runId = randomUUID();
  const result = await withHistoryWriterClient(env.SUPABASE_DB_URL || env.DATABASE_URL, client =>
    withObservationsGlobalOperationLock({ client, owner, runId, diagnosticEnvironment: "TEST" }, async (_identity, lock) => {
      await lock.assertOwned();
      const origin = readOnlyOrigin(r2, publicationTrackingEnabled(env), target, lock);
      if (args.mode === "verify") return verifyRetirement({ origin, envelope, approvedSha256: args.approvedSha256 });
      const writerSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL("../..", import.meta.url), encoding: "utf8" }).trim();
      const { report, approvedSha256 } = await buildRetirementPlan({ ...args, origin, writerSha });
      return { report, approvedSha256 };
    }), { applicationName: owner }).catch(async error => {
      const evidence = await saveJson(output, `${args.mode}-failure-${runId}.json`, {
        ok: false, mode: args.mode, target, finding: error.message,
      });
      throw new Error(`${error.message} (evidence: ${evidence})`, { cause: error });
    });
  const filename = args.mode === "verify" ? `verify-${runId}.json` : "plan.json";
  const evidencePath = await saveJson(output, filename, result);
  console.log(JSON.stringify({ evidence_path: evidencePath, approved_sha256: result.approvedSha256 ?? result.approved_sha256,
    ...(args.mode === "verify" ? { ok: result.ok, logical_absence: result.logical_absence,
      physical_absence: result.physical_absence, failures: result.failures } : {
      totals: result.report.totals, blockers: result.report.blockers, apply_authority: APPLY_AUTHORITY_BLOCK,
    }) }, null, 2));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(result => { if (result?.ok === false) process.exitCode = 1; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

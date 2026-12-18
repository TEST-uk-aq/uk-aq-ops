import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import {
  observationMonthStateShardKey, setStateRootProcessedHash, stateMonthEntry,
  validateObservationMonthInventoryShard, validateObservationMonthState,
} from "./hierarchical_backup_v2.mjs";
import {
  observationPruneAuditMonthShardKey, validateObservationPruneAuditMonthState,
} from "./observation_prune_audit.mjs";
import { validateR2HistoryV2ObservationsAggregateManifest } from "../../../workers/shared/uk_aq_r2_observations_manifest_hierarchy.mjs";

const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const yearMap = root => new Map((root?.observations?.years ?? []).map(year => [year.year, year]));
const monthMap = year => new Map((year?.months ?? []).map(month => [month.month, month]));

function successorManifestHashes(plan) {
  const days = new Map(), months = new Map(), years = new Map();
  for (const entry of plan.successor_manifests ?? []) {
    let match = /day_utc=(\d{4}-\d{2}-\d{2})\/manifest\.json$/.exec(entry.key);
    if (match) { days.set(match[1], entry.sha256); continue; }
    match = /year=(\d{4})\/month=(\d{2})\/manifest\.json$/.exec(entry.key);
    if (match) { months.set(`${match[1]}-${match[2]}`, entry.sha256); continue; }
    match = /year=(\d{4})\/manifest\.json$/.exec(entry.key);
    if (match) years.set(match[1], entry.sha256);
  }
  return { days, months, years };
}

export async function validateExplainedRetirementCheckpointProgress({ plan, stateRoot, stateRootPrefix,
  loadCheckpointMonth, inventory = null, loadInventoryMonth = null, loadSourceMonthManifest = null,
  observationsPrefix = null }) {
  const predecessor = JSON.parse(plan.prior_checkpoint);
  const { observations: _observations, global_units: { observations_timeseries_latest: _latest, ...globals }, ...domains } = stateRoot;
  requireThat(digest({ ...domains, global_units: globals }) === plan.protected_checkpoint_sha256,
    "Unexplained non-observation checkpoint progress during retirement continuation");
  const previousHash = predecessor.observations.processed_source_root_hash;
  requireThat([null, previousHash].includes(stateRoot.observations.processed_source_root_hash),
    "Partial checkpoint root progress must remain at the predecessor or uncommitted");
  const previousLatest = predecessor.global_units.observations_timeseries_latest;
  const currentLatest = stateRoot.global_units.observations_timeseries_latest;
  requireThat(currentLatest?.verified === true && currentLatest.source_relative_path === plan.source.latest_global.key &&
    [[previousLatest.processed_source_sha256, previousLatest.byte_size],
      [plan.source.latest_global.sha256, plan.source.latest_global.byte_size]].some(([sha256, byteSize]) =>
      currentLatest.processed_source_sha256 === sha256 && currentLatest.byte_size === byteSize),
  "Checkpoint latest-timeseries progress is outside the approved predecessor and retirement source");

  const priorRoot = yearMap(predecessor), currentRoot = yearMap(stateRoot);
  const sourceYears = new Map((inventory?.observations?.years ?? []).map(year => [year.year, year]));
  const sourceMonths = new Map((inventory?.observations?.years ?? []).flatMap(year =>
    year.months.map(month => [`${year.year}-${month.month}`, month])));
  const units = plan.units ?? { days: [], months: [], years: [] };
  const retiredDays = new Set(units.days ?? []), retiredMonths = new Set(units.months ?? []), retiredYears = new Set(units.years ?? []);
  const affectedPeriods = new Set(Object.keys(plan.prior_checkpoint_shards ?? {}));
  for (const day of units.days ?? []) affectedPeriods.add(day.slice(0, 7));
  for (const base of Object.keys(plan.affected_listings ?? {})) {
    const match = /day_utc=(\d{4}-\d{2}-\d{2})/.exec(base);
    if (match) affectedPeriods.add(match[1].slice(0, 7));
  }
  const successor = successorManifestHashes(plan);
  for (const day of successor.days.keys()) affectedPeriods.add(day.slice(0, 7));
  for (const period of successor.months.keys()) affectedPeriods.add(period);
  const sourceMonthStates = new Map();
  if (inventory && loadInventoryMonth) {
    requireThat(typeof loadSourceMonthManifest === "function" && typeof observationsPrefix === "string" && observationsPrefix,
      "Canonical R2 month manifest reader is required for partial checkpoint admission");
    for (const period of affectedPeriods) {
      const month = sourceMonths.get(period);
      if (!month) continue;
      const shard = validateObservationMonthInventoryShard(await loadInventoryMonth(month));
      requireThat(shard.source_month_hash === month.content_hash, `Source month inventory changed during checkpoint admission: ${period}`);
      const canonical = validateR2HistoryV2ObservationsAggregateManifest(await loadSourceMonthManifest(month), {
        basePrefix: observationsPrefix,
      });
      requireThat(canonical.kind === "uk_aq_observations_month_manifest" &&
        String(canonical.year) === period.slice(0, 4) && String(canonical.month).padStart(2, "0") === period.slice(5, 7) &&
        canonical.content_hash === month.content_hash && shard.source_month_manifest_key === month.manifest_key &&
        equal(shard.days.map(({ day_utc, manifest_key, manifest_hash }) => ({ day_utc, manifest_key, manifest_hash })),
          canonical.children),
      `Source month inventory is not authenticated by its canonical R2 manifest: ${period}`);
      sourceMonthStates.set(period, { month, shard, days: new Map(shard.days.map(day => [day.day_utc, day])) });
    }
  }

  const allYears = new Set([...priorRoot.keys(), ...currentRoot.keys(), ...sourceYears.keys(), ...retiredYears]);
  for (const year of allYears) {
    const priorYear = priorRoot.get(year) ?? null, currentYear = currentRoot.get(year) ?? null;
    const periods = [...affectedPeriods].filter(period => period.startsWith(`${year}-`));
    const scoped = periods.length > 0 || retiredYears.has(year) || retiredMonths.size > 0 &&
      [...retiredMonths].some(period => period.startsWith(`${year}-`));
    if (!scoped) {
      requireThat(equal(currentYear, priorYear), `Unaffected checkpoint year changed: ${year}`);
      continue;
    }
    requireThat(Boolean(currentYear) === Boolean(priorYear) ||
      (currentYear && sourceYears.has(year)),
      `Checkpoint year membership changed outside the approved source scope: ${year}`);
    if (!currentYear) continue;
    const sourceYearHash = sourceYears.get(year)?.content_hash ?? null;
    requireThat([priorYear?.processed_source_year_hash ?? null, sourceYearHash, null].includes(currentYear.processed_source_year_hash),
      `Checkpoint year progress is unexplained: ${year}`);
    const priorMonths = monthMap(priorYear), currentMonths = monthMap(currentYear);
    for (const [month, priorSummary] of priorMonths) requireThat(currentMonths.has(month),
      `Checkpoint month disappeared before retirement finalisation: ${year}-${month}`);
    for (const [month, currentSummary] of currentMonths) {
      const period = `${year}-${month}`;
      const priorSummary = priorMonths.get(month) ?? null;
      const sourceMonth = sourceMonths.get(period) ?? null;
      const periodScoped = affectedPeriods.has(period) || retiredMonths.has(period) || retiredYears.has(year);
      if (!periodScoped) {
        requireThat(equal(currentSummary, priorSummary), `Unaffected checkpoint month changed: ${period}`);
        continue;
      }
      requireThat(priorSummary || sourceMonth || retiredMonths.has(period) || retiredYears.has(year),
        `Checkpoint month appeared outside the approved source scope: ${period}`);
      const canonicalShardKey = observationMonthStateShardKey(stateRootPrefix, year, month);
      requireThat(currentSummary.state_shard_key === canonicalShardKey &&
        /^[a-f0-9]{64}$/.test(currentSummary.state_shard_hash ?? ""),
      `Checkpoint month shard pointer is invalid: ${period}`);
      if (priorSummary) requireThat(priorSummary.state_shard_key === canonicalShardKey,
        `Predecessor checkpoint month shard pointer is invalid: ${period}`);
      requireThat(typeof loadCheckpointMonth === "function", `Checkpoint shard reader is required for ${period}`);
      const loaded = await loadCheckpointMonth(currentSummary.state_shard_key);
      const text = typeof loaded === "string" ? loaded : loaded?.text;
      const raw = typeof loaded === "string" ? JSON.parse(loaded) : loaded?.parsed ?? JSON.parse(text);
      requireThat(typeof text === "string" && createHash("sha256").update(text).digest("hex") === currentSummary.state_shard_hash,
        `Checkpoint month shard hash differs from its root pointer: ${period}`);
      const currentState = validateObservationMonthState(raw, year, month);
      requireThat(currentState.processed_source_month_hash === currentSummary.processed_source_month_hash,
        `Checkpoint month state and root pointer disagree: ${period}`);
      const priorShard = plan.prior_checkpoint_shards?.[period]?.state ?? null;
      if (priorSummary) requireThat(priorShard, `Approved predecessor lacks affected checkpoint shard evidence: ${period}`);
      const previousState = priorShard ? validateObservationMonthState(priorShard, year, month) :
        validateObservationMonthState(null, year, month);
      const previousDays = new Map(previousState.days.map(day => [day.day_utc, day]));
      requireThat([...previousDays.keys()].every(day => currentState.days.some(item => item.day_utc === day)),
        `Predecessor checkpoint day disappeared before retirement finalisation: ${period}`);
      const sourceInfo = sourceMonthStates.get(period);
      const sourceDays = sourceInfo?.days ?? new Map();
      const sourceMonthHash = sourceInfo?.month.content_hash ?? null;
      requireThat([previousState.processed_source_month_hash, sourceMonthHash, null].includes(currentState.processed_source_month_hash),
        `Checkpoint month progress is unexplained: ${period}`);
      for (const day of currentState.days) {
        const previousDay = previousDays.get(day.day_utc);
        const inventoryDay = sourceDays.get(day.day_utc);
        const allowedHashes = [previousDay?.manifest_hash, inventoryDay?.manifest_hash].filter(Boolean);
        requireThat(allowedHashes.includes(day.manifest_hash), `Checkpoint day identity is outside approved scope: ${day.day_utc}`);
        if (previousDay && day.manifest_hash === previousDay.manifest_hash) {
          requireThat(day.copied_at === previousDay.copied_at, `Unaffected checkpoint day changed: ${day.day_utc}`);
        }
        if (day.manifest_hash !== previousDay?.manifest_hash) requireThat(Boolean(day.copied_at),
          `Changed checkpoint day lacks copied-at evidence: ${day.day_utc}`);
        if (inventory && !inventoryDay) requireThat(retiredDays.has(day.day_utc) || retiredMonths.has(period) || retiredYears.has(year),
          `Checkpoint contains a day absent from source inventory and retirement scope: ${day.day_utc}`);
      }
      if (sourceInfo && currentState.processed_source_month_hash === sourceInfo.month.content_hash) {
        requireThat(sourceInfo.shard.days.every(day => currentState.days.some(item =>
          item.day_utc === day.day_utc && item.manifest_hash === day.manifest_hash)),
        `Completed checkpoint month omits or mismatches a source day: ${period}`);
      }
    }
    if (currentYear.processed_source_year_hash === sourceYearHash && sourceYearHash !== null) {
      const sourceYear = sourceYears.get(year);
      requireThat(sourceYear && sourceYear.months.every(sourceMonth => {
        const currentSummary = currentMonths.get(sourceMonth.month);
        return currentSummary?.processed_source_month_hash === sourceMonth.content_hash;
      }) && [...currentMonths.keys()].every(month => sourceYear.months.some(item => item.month === month) ||
        retiredMonths.has(`${year}-${month}`) || retiredYears.has(year)),
      `Completed checkpoint year lacks complete source month evidence: ${year}`);
    }
  }
  return true;
}

export async function validateRetiredCheckpointAdmission({ plan, inventory, stateRoot, checkpointSha256, loadMonth,
  loadCheckpointMonth, loadSourceMonthManifest, continuation = null, stateRootPrefix, observationsPrefix }) {
  const { units, source, predecessor } = plan;
  const currentHash = stateRoot.observations.processed_source_root_hash;
  requireThat(inventory.observations.source_root_hash === source.root_content_hash &&
    inventory.global_units.observations_timeseries_latest.sha256 === source.latest_global.sha256,
  "Retirement receipt does not match current backup inventory authority");
  const explainedContinuationProgress = continuation?.plan?.original_mirror?.approved_sha256 === digest(plan) &&
    digest(continuation.plan.r2_retirement_evidence) === digest({ input: plan.input, chain: plan.chain }) &&
    continuation.plan.checkpoint?.sha256 === checkpointSha256 &&
    continuation.plan.checkpoint.processed_source_root_hash === currentHash &&
    continuation.plan.checkpoint.processed_latest_sha256 === stateRoot.global_units.observations_timeseries_latest?.processed_source_sha256;
  const explainedPartialProgress = checkpointSha256 !== predecessor.checkpoint_sha256 && !explainedContinuationProgress &&
    await validateExplainedRetirementCheckpointProgress({ plan, stateRoot, stateRootPrefix, loadCheckpointMonth,
      inventory, loadInventoryMonth: loadMonth, loadSourceMonthManifest, observationsPrefix });
  requireThat(checkpointSha256 && (checkpointSha256 === predecessor.checkpoint_sha256 ||
    explainedContinuationProgress || explainedPartialProgress),
  "Dropbox checkpoint drifted from the approved retirement predecessor or linked continuation progress");
  const months = new Map(inventory.observations.years.flatMap(year => year.months.map(month => [`${year.year}-${month.month}`, month])));
  const years = new Set(inventory.observations.years.map(item => item.year));
  for (const year of units.years) requireThat(!years.has(year), `Retired year remains in inventory: ${year}`);
  for (const period of units.months) requireThat(!months.has(period), `Retired month remains in inventory: ${period}`);
  const daysByMonth = Map.groupBy(units.days, day => day.slice(0, 7));
  for (const [period, days] of daysByMonth) {
    const month = months.get(period);
    if (month) {
      const shard = loadMonth(month);
      requireThat(shard.source_month_hash === month.content_hash && days.every(day => !shard.days.some(item => item.day_utc === day)),
        `Retired day remains in inventory or shard authority differs: ${period}`);
    } else requireThat(units.months.includes(period), `Unreviewed retired month: ${period}`);
  }
  for (const year of stateRoot.observations.years) {
    if (!years.has(year.year)) requireThat(units.years.includes(year.year), `Unexplained checkpoint year: ${year.year}`);
    for (const month of year.months) {
      const period = `${year.year}-${month.month}`;
      if (!months.has(period)) requireThat(units.months.includes(period), `Unexplained checkpoint month: ${period}`);
    }
  }
  return { units, daysByMonth };
}

// Called only after the ordinary owner has verified the retained copy and all
// current parents. Persist child records first; the caller commits the root.
export function reconcileRetiredCheckpoint({ retirement, stateRoot, stateRootPrefix, read, write }) {
  const { units, daysByMonth } = retirement;
  for (const [period, retired] of daysByMonth) {
    const [year, month] = period.split("-");
    const removed = new Set(retired);
    const summary = stateMonthEntry(stateRoot, year, month);
    const active = !units.months.includes(period);
    const key = observationMonthStateShardKey(stateRootPrefix, year, month);
    if (summary) requireThat(summary.state_shard_key === key, `Unexpected Dropbox month checkpoint key: ${period}`);
    if (active) requireThat(summary?.processed_source_month_hash, `Retained month is incomplete: ${period}`);
    const existing = read(key);
    if (existing) {
      const state = validateObservationMonthState(existing, year, month);
      if (active) requireThat(state.processed_source_month_hash === summary.processed_source_month_hash,
        `Retained month checkpoint differs: ${period}`);
      if (!active) requireThat(state.days.every(entry => removed.has(entry.day_utc)), `Unreviewed day in removed month: ${period}`);
      const days = state.days.filter(entry => !removed.has(entry.day_utc));
      const processed = active ? state.processed_source_month_hash : null;
      if (days.length !== state.days.length || processed !== state.processed_source_month_hash) {
        const result = write(key, { ...state, days, processed_source_month_hash: processed });
        if (active) summary.state_shard_hash = result.hash;
      }
    } else requireThat(!active, `Retained month checkpoint is missing: ${period}`);
    const auditKey = observationPruneAuditMonthShardKey(year, month);
    const audit = read(auditKey);
    if (audit) {
      const state = validateObservationPruneAuditMonthState(audit, year, month);
      if (!active) requireThat(state.days.every(entry => removed.has(entry.day_utc)), `Unreviewed prune-audit day in removed month: ${period}`);
      const days = state.days.filter(entry => !removed.has(entry.day_utc));
      if (days.length !== state.days.length) write(auditKey, { ...state, days });
    }
  }
  const years = new Set(units.years), months = new Set(units.months);
  stateRoot.observations.years = stateRoot.observations.years.filter(year => !years.has(year.year));
  for (const year of stateRoot.observations.years) {
    year.months = year.months.filter(month => !months.has(`${year.year}-${month.month}`));
  }
}

export function finishRetiredCheckpoint({ retirement, stateRoot, stateRootPrefix, sourceHash, read, write, copyRoot, writeRoot }) {
  reconcileRetiredCheckpoint({ retirement, stateRoot, stateRootPrefix, read, write });
  copyRoot();
  setStateRootProcessedHash(stateRoot, sourceHash);
  writeRoot(stateRoot);
}

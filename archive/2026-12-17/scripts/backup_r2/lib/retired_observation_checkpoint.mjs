import {
  observationMonthStateShardKey, setStateRootProcessedHash, stateMonthEntry, validateObservationMonthState,
} from "./hierarchical_backup_v2.mjs";
import {
  observationPruneAuditMonthShardKey, validateObservationPruneAuditMonthState,
} from "./observation_prune_audit.mjs";

const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

export function validateRetiredCheckpointAdmission({ plan, inventory, stateRoot, checkpointSha256, loadMonth }) {
  const { units, source, predecessor } = plan;
  const currentHash = stateRoot.observations.processed_source_root_hash;
  requireThat(inventory.observations.source_root_hash === source.root_content_hash &&
    inventory.global_units.observations_timeseries_latest.sha256 === source.latest_global.sha256,
  "Retirement receipt does not match current backup inventory authority");
  requireThat(checkpointSha256 && (checkpointSha256 === predecessor.checkpoint_sha256 ||
    currentHash === null || currentHash === source.root_content_hash), "Dropbox checkpoint drifted from the approved retirement predecessor");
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

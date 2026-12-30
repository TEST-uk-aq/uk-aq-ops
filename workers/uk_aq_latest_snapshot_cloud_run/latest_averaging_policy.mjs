// Shared by the Cloud Run and Durable Object Latest Snapshot builders.
// Contract: system_docs/ingest/openaq_averaging_period_eligibility_contract.md
// A series whose values cover more than one hour is left out of the published
// snapshot. Its latest-state entry is kept, so it reappears if it returns to
// hourly. An absent or unreadable period stays visible.

// Same readable form as uk_aq_core.openaq_policy_catalogue_v1 in Schema.
const OBSERVED_INTERVAL = /^([0-9]{1,6}):([0-5][0-9]):([0-5][0-9](?:\.[0-9]{1,6})?)$/;

/** The stored period from a core timeseries.metadata value, if there is one. */
export function storedObservedInterval(metadata) {
  const interval = metadata?.openaq_averaging?.observed_interval;
  return typeof interval === "string" ? interval : undefined;
}

export function coversMoreThanOneHour(observedInterval) {
  const match = typeof observedInterval === "string" ? OBSERVED_INTERVAL.exec(observedInterval) : null;
  if (!match) return false;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) > 3600;
}

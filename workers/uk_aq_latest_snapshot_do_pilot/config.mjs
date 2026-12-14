export const POLLUTANTS = Object.freeze(["pm25", "pm10", "no2"]);
export const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

export class PilotError extends Error {}

export function readKeepaliveMode(env) {
  const mode = env.UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE;
  if (mode === undefined) return "off";
  if (mode === "off" || mode === "timer" || mode === "alarm") return mode;
  throw new PilotError("invalid_keepalive_mode");
}

export function readTargets(env) {
  const keepaliveMode = readKeepaliveMode(env);
  const root = env.UK_AQ_LATEST_SNAPSHOT_PILOT_R2_PREFIX;
  const subscription = env.UK_AQ_LATEST_SNAPSHOT_PILOT_PUBSUB_SUBSCRIPTION;
  const core = env.UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX;
  if (!/^pilots\/latest-snapshot\/[a-z0-9][a-z0-9-]{0,62}$/.test(root ?? "")) {
    throw new PilotError("invalid_pilot_r2_prefix");
  }
  // The pilot owns a reserved subscription name class. Active consumer names
  // cannot qualify even if the operator accidentally pastes one here.
  if (!/^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/subscriptions\/uk-aq-latest-snapshot-pilot-[a-z0-9][a-z0-9-]{0,61}$/
    .test(subscription ?? "")) {
    throw new PilotError("invalid_pilot_subscription");
  }
  if (!/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(core ?? "") || core.length > 160 ||
    root === core || root.startsWith(core + "/") || core.startsWith(root + "/")) {
    throw new PilotError("invalid_or_overlapping_core_prefix");
  }
  const rawTtl = env.UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS ?? "86400";
  const ttlSeconds = Number(rawTtl);
  if (!/^\d+$/.test(rawTtl) || !Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 ||
    ttlSeconds > Math.floor(Number.MAX_SAFE_INTEGER / 1000)) {
    throw new PilotError("invalid_metadata_refresh_seconds");
  }
  const explicitMode = env.UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE?.trim().toLowerCase();
  const legacy = env.UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_ENABLED?.trim().toLowerCase();
  let reportMode = explicitMode || "failures";
  if (!explicitMode && legacy) {
    if (["1", "true", "yes", "y", "on"].includes(legacy)) reportMode = "all";
    else if (["0", "false", "no", "n", "off"].includes(legacy)) reportMode = "off";
    else throw new PilotError("invalid_legacy_run_reports_setting");
  }
  if (!["all", "failures", "off"].includes(reportMode)) throw new PilotError("invalid_run_reports_mode");

  const statePrefix = root + "/latest_snapshots_state/v1";
  const productPrefix = root + "/latest_snapshots/v2";
  return {
    subscription,
    core,
    ttlMs: ttlSeconds * 1000,
    reportMode,
    keepaliveMode,
    seedKey: statePrefix + "/pilot_seed.json",
    stateKey: statePrefix + "/latest_state.json",
    metadataKey: statePrefix + "/core_metadata_cache_v2.json",
    manifestKey: productPrefix + "/manifest.json",
    runsPrefix: productPrefix + "/_runs",
    products: Object.fromEntries(POLLUTANTS.map((pollutant) => [
      pollutant,
      productPrefix + `/network_group=all/pollutant=${pollutant}/window=all.json`,
    ])),
  };
}

export function readConfig(env) {
  if (typeof env.CORE_METADATA?.head !== "function" || typeof env.CORE_METADATA?.get !== "function" ||
    typeof env.PILOT_OUTPUT?.head !== "function" || typeof env.PILOT_OUTPUT?.get !== "function" ||
    typeof env.PILOT_OUTPUT?.put !== "function" || env.CORE_METADATA === env.PILOT_OUTPUT) {
    throw new PilotError("invalid_r2_bindings");
  }
  return readTargets(env);
}

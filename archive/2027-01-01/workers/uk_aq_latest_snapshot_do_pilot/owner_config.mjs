import { PilotError, POLLUTANTS } from "./config.mjs";

const PREFIX = "latest_snapshots/v2";
const STATE = "latest_snapshots_state/v1";

export function readOwnerConfig(env) {
  if (env.UK_AQ_LATEST_SNAPSHOT_OWNER !== "do") throw new PilotError("owner_not_active");
  if (typeof env.CORE_METADATA?.head !== "function" ||
    typeof env.CORE_METADATA?.get !== "function" ||
    typeof env.PILOT_OUTPUT?.head !== "function" ||
    typeof env.PILOT_OUTPUT?.get !== "function" ||
    typeof env.PILOT_OUTPUT?.put !== "function") throw new PilotError("invalid_r2_bindings");
  if (env.UK_AQ_LATEST_SNAPSHOT_R2_PREFIX !== PREFIX ||
    env.UK_AQ_LATEST_SNAPSHOT_STATE_PREFIX !== STATE ||
    env.UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY !== PREFIX + "/manifest.json" ||
    env.UK_AQ_LATEST_SNAPSHOT_RUNS_PREFIX !== PREFIX + "/_runs" ||
    env.UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION !== "v2" ||
    env.UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP !== "all" ||
    env.UK_AQ_LATEST_SNAPSHOT_POLLUTANTS !== "pm25,pm10,no2") {
    throw new PilotError("incompatible_authoritative_layout");
  }
  const subscription = env.UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION;
  if (!/^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/subscriptions\/uk-aq-latest-snapshot-(?!pilot-)[a-z0-9-]+$/.test(subscription ?? "") ||
    subscription === env.OBSERVS_PUBSUB_SUBSCRIPTION ||
    subscription === env.UK_AQ_LATEST_SNAPSHOT_PILOT_PUBSUB_SUBSCRIPTION) {
    throw new PilotError("invalid_owner_subscription");
  }
  const core = env.UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX;
  if (!/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(core ?? "") || core.length > 160) {
    throw new PilotError("invalid_core_prefix");
  }
  const ttl = Number(env.UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS ?? "86400");
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400 * 30) throw new PilotError("invalid_metadata_ttl");
  let reportMode = env.UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE;
  if (reportMode === undefined) {
    const legacy = env.UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_ENABLED?.trim().toLowerCase();
    if (["1", "true", "yes", "y", "on"].includes(legacy)) reportMode = "all";
    else if (["0", "false", "no", "n", "off"].includes(legacy)) reportMode = "off";
    else if (legacy) throw new PilotError("invalid_legacy_run_reports_setting");
    else reportMode = "failures";
  }
  if (!["all", "failures", "off"].includes(reportMode)) throw new PilotError("invalid_run_reports_mode");
  return {
    subscription,
    core,
    ttlMs: ttl * 1000,
    reportMode,
    keepaliveMode: "alarm",
    seedKey: null,
    stateKey: STATE + "/latest_state.json",
    metadataKey: STATE + "/core_metadata_cache_v2.json",
    manifestKey: PREFIX + "/manifest.json",
    runsPrefix: PREFIX + "/_runs",
    products: Object.fromEntries(POLLUTANTS.map((pollutant) => [
      pollutant, `${PREFIX}/network_group=all/pollutant=${pollutant}/window=all.json`,
    ])),
  };
}

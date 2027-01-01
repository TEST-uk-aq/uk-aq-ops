// Render only nonsecret local configuration. No provider access.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readOwnerConfig } from "./owner_config.mjs";

const active = process.argv.length === 3 && process.argv[2] === "--enable-cron";
if (process.argv.length > 3 || (process.argv.length === 3 && !active)) {
  throw new Error("Usage: node render-owner-config.mjs [--enable-cron]");
}
const env = process.env;
const bucket = env.CFLARE_R2_BUCKET;
const workerName = env.UK_AQ_LATEST_SNAPSHOT_DO_WORKER_NAME;
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? "")) {
  throw new Error("Missing valid environment-local R2 bucket name");
}
if (!/^[a-z][a-z0-9-]{2,62}$/.test(workerName ?? "") || workerName === "uk-aq-latest-snapshot-do-pilot") {
  throw new Error("Missing valid environment-local owner Worker name");
}
const stub = { head() {}, get() {}, put() {} };
const targets = readOwnerConfig({
  ...env,
  UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE: env.UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE || undefined,
  UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS: env.UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS || undefined,
  CORE_METADATA: stub,
  SNAPSHOT_OUTPUT: stub,
  UK_AQ_LATEST_SNAPSHOT_OWNER: "do",
  UK_AQ_LATEST_SNAPSHOT_R2_PREFIX: "latest_snapshots/v2",
  UK_AQ_LATEST_SNAPSHOT_STATE_PREFIX: "latest_snapshots_state/v1",
  UK_AQ_LATEST_SNAPSHOT_MANIFEST_KEY: "latest_snapshots/v2/manifest.json",
  UK_AQ_LATEST_SNAPSHOT_RUNS_PREFIX: "latest_snapshots/v2/_runs",
  UK_AQ_LATEST_SNAPSHOT_CONTRACT_VERSION: "v2",
  UK_AQ_LATEST_SNAPSHOT_NETWORK_GROUP: "all",
  UK_AQ_LATEST_SNAPSHOT_POLLUTANTS: "pm25,pm10,no2",
});
let rendered = readFileSync(new URL("./owner.wrangler.toml", import.meta.url), "utf8");
const replacements = {
  "owner_worker.mjs": fileURLToPath(new URL("./owner_worker.mjs", import.meta.url)),
  "__OWNER_WORKER_NAME__": workerName,
  "__CFLARE_R2_BUCKET__": bucket,
  "__OWNER_SUBSCRIPTION__": env.UK_AQ_LATEST_SNAPSHOT_PUBSUB_SUBSCRIPTION,
  "__CORE_PREFIX__": env.UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX,
};
for (const [name, value] of Object.entries(replacements)) {
  rendered = rendered.replaceAll(JSON.stringify(name), JSON.stringify(value));
}
rendered = rendered.replace('UK_AQ_LATEST_SNAPSHOT_OWNER = "off"',
  `UK_AQ_LATEST_SNAPSHOT_OWNER = ${JSON.stringify(active ? "do" : "off")}`);
if (active) rendered = rendered.replace("crons = []", 'crons = ["* * * * *"]');
rendered = rendered.replace('UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS = "86400"',
  `UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS = ${JSON.stringify(String(targets.ttlMs / 1000))}`);
rendered = rendered.replace('UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE = "failures"',
  `UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE = ${JSON.stringify(targets.reportMode)}`);
process.stdout.write(rendered);

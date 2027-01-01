// Renders a local configuration to stdout. It does not access provider APIs.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readTargets } from "./config.mjs";

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--enable-cron")) {
  throw new Error("Usage: node render-config.mjs [--enable-cron]");
}
const env = process.env;
const targets = readTargets(env);
const coreBucket = env.CFLARE_R2_BUCKET;
const pilotBucket = env.UK_AQ_LATEST_SNAPSHOT_PILOT_R2_BUCKET;
const bucket = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
if (!bucket.test(coreBucket ?? "") || !bucket.test(pilotBucket ?? "") || coreBucket === pilotBucket) {
  throw new Error("Supply separate existing core and pilot R2 bucket names.");
}

const entrypoint = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const template = readFileSync(new URL("./wrangler.toml", import.meta.url), "utf8");
const replacements = {
  "worker.mjs": entrypoint,
  "__CFLARE_R2_BUCKET__": coreBucket,
  "__UK_AQ_LATEST_SNAPSHOT_PILOT_R2_BUCKET__": pilotBucket,
  "__PILOT_PREFIX__": env.UK_AQ_LATEST_SNAPSHOT_PILOT_R2_PREFIX,
  "__PILOT_SUBSCRIPTION__": targets.subscription,
  "__TEST_CORE_PREFIX__": targets.core,
};
const mode = JSON.stringify(targets.reportMode);
const seconds = JSON.stringify(String(targets.ttlMs / 1000));
const keepaliveMode = JSON.stringify(args.length ? targets.keepaliveMode : "off");
let rendered = template;
for (const [placeholder, value] of Object.entries(replacements)) {
  rendered = rendered.replace(JSON.stringify(placeholder), () => JSON.stringify(value));
}
rendered = rendered.replace("[vars]\n", `[vars]\nUK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE = ${mode}\n` +
  `UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS = ${seconds}\n` +
  `UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE = ${keepaliveMode}\n`);
if (!args.length) rendered = rendered.replace('crons = ["* * * * *"]', "crons = []");
process.stdout.write(rendered);

# Latest Snapshot Durable Object pilot

This is the isolated TEST feasibility pilot. The memory-retention comparison follows System Docs revision `f9cac6645b9f33a7606a771d73026999ad9830b7`. The one-minute Worker calls one private SQLite-backed Durable Object. The object serializes invocations, reads the newest authoritative TEST Core metadata and pulls a dedicated Google Pub/Sub subscription. R2 holds the materialized state and publication. SQLite is used only for incidental alarm scheduling and cancellation. The pilot has no HTTP handler, routes, preview URLs or Integrity endpoint.

- `worker.mjs` owns scheduling, overlap protection and run summaries. `retention.mjs` manages the optional in-memory lease. `pubsub.mjs` owns OAuth, bounded direct pulls and batched acknowledgement.
- `state.mjs` owns seed validation, Cloud Run-compatible state application, Core freshness and checkpoint persistence. `io.mjs` verifies R2 version and ETag for memory cache hits and conditionally writes only pilot keys.
- `publication.mjs` writes three v2 `window=all` products and a fresh manifest. Native R2 body checksums protect hash gating and fast-path reuse against missing products, external edits and interrupted publication. Partial publications keep applicable prior entries and record errors. Optional reports use the existing shape and `all`, `failures` or `off` policy.
- `model.ts` ports the metadata resolution, canonical station projection, v2 sorting, cursor and stable JSON logic embedded in the active Cloud Run entry point at TEST Ops `c1d369d2`. The pilot imports the existing pollutant value policy, state comparator, key and serializer directly. The instrumented transition loop and platform-facing code are pilot-local. Consolidation with Cloud Run can follow separately once both owners can move together.

A run checks the seed, the state and the freshest Core metadata before pulling. It applies the same `observed_at`, then `ingested_at` ordering, including equal-content replacements at the same observation time when the incoming ingestion time wins. It completes any required checkpoint write and rechecks the durable state identity before submitting any ack. Malformed messages with an ack ID are acknowledged in that batch. Missing IDs and unprocessed responses remain unacknowledged. A later scheduled invocation can regenerate products and the manifest from R2 after redelivery, eviction or an interrupted publication. A current Core-manifest change or any incomplete fingerprint evidence forces a full build.

## Operator setup after separate authorization

Use the main TEST Cloudflare account and verify its Workers Free plan, available Cron Trigger slot and account headroom before provisioning or deploying. Choose the existing private TEST R2 bucket as `CORE_METADATA` and a separate private **Standard** R2 output bucket as `PILOT_OUTPUT`. Keep public access disabled on the pilot bucket, including its r2.dev URL and any custom domains. Native R2 bindings expose the bucket API, so read-only Core access is enforced by the pilot code and binding placement. Only the output binding enters the R2 write path, and it accepts only the derived pilot keys. The local renderer rejects equal bucket names. Verify the actual TEST account and bucket bindings in the deployment plan.

Create an **unfiltered pull** subscription on the already approved TEST observation topic using a distinct name such as `uk-aq-latest-snapshot-pilot-cf`. Use ordinary at-least-once delivery, an ack deadline of 90 seconds and retention long enough to cover seeding, catch-up and a paused comparison. Acknowledge only through this pilot. Confirm topic, filter, deadline, retention and subscription IAM, and record the subscription creation time from the provisioning record. Verify the intended TEST source workload and keep Sensor.Community disabled. An operator with read access can inspect the setup using the following commands.

```sh
gcloud pubsub subscriptions describe "$UK_AQ_LATEST_SNAPSHOT_PILOT_PUBSUB_SUBSCRIPTION" --project "$GCP_PROJECT_ID"
gcloud pubsub subscriptions get-iam-policy "$UK_AQ_LATEST_SNAPSHOT_PILOT_PUBSUB_SUBSCRIPTION" --project "$GCP_PROJECT_ID"
```

The dedicated service account needs only `pubsub.subscriptions.consume` on this one subscription. A subscription-level `roles/pubsub.subscriber` grant supplies it. The runtime uses a five-minute signed JWT assertion to obtain a Google OAuth access token scoped to Pub/Sub from Google's fixed token endpoint. It reuses tokens in memory until 30 seconds before expiry. Initial setup and rotation use an explicitly approved, dedicated service-account credential stored in a Cloudflare secret. The pure Worker has no configured trusted workload identity issuer for Google WIF. A future keyless deployment needs an approved issuer capable of furnishing fresh workload assertions to this runtime and a narrowly bound WIF principal. The pilot needs no publisher, topic administrator, project-level subscriber or Google metadata-server permission. [Google Workload Identity Federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation) · [Google service-account credentials](https://docs.cloud.google.com/docs/authentication/service-account-creds) · [Google Pub/Sub Pull API](https://docs.cloud.google.com/pubsub/docs/reference/rest/v1/projects.subscriptions/pull)

| Input | Required value |
| --- | --- |
| `CFLARE_R2_BUCKET` | Existing private TEST Core source bucket |
| `UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX` | Effective TEST Core source prefix, for example `history/v2/core` |
| `UK_AQ_LATEST_SNAPSHOT_PILOT_R2_BUCKET` | Separate private TEST Standard output bucket |
| `UK_AQ_LATEST_SNAPSHOT_PILOT_R2_PREFIX` | A new root such as `pilots/latest-snapshot/cf` |
| `UK_AQ_LATEST_SNAPSHOT_PILOT_PUBSUB_SUBSCRIPTION` | Full `projects/<project-id>/subscriptions/uk-aq-latest-snapshot-pilot-<name>` path |
| `UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE` | Optional, local-only. Exact values `off`, `timer`, `alarm`. Default `off`. Paused rendering always uses `off` |
| `UK_AQ_LATEST_SNAPSHOT_PILOT_GCP_SERVICE_ACCOUNT_JSON` | Cloudflare secret containing the approved service-account JSON. The renderer never reads it |
| `UK_AQ_LATEST_SNAPSHOT_METADATA_REFRESH_SECONDS` | Optional existing maximum cache age, default `86400`. Exact newest Core-manifest identity is checked separately |
| `UK_AQ_LATEST_SNAPSHOT_RUN_REPORTS_MODE` | Optional existing policy, default `failures`. The existing legacy Boolean is recognized when mode is absent |

Export nonsecret values in the shell from the operator's TEST configuration. The target map keeps all pilot-specific values out of GitHub environment sync. Cloudflare uses the bindings in the rendered config and the secret staged for this Worker. All output keys remain below the configured pilot root, including `latest_snapshots_state/v1`, `latest_snapshots/v2` and `latest_snapshots/v2/_runs`.

## Seed a coherent TEST baseline

Use these steps only for original setup of an empty pilot. Mode changes use the existing subscription, seed and checkpoint.

1. Establish the pilot subscription before capturing state. Leave its consumer off so it retains the overlap. Confirm the active TEST snapshot consumer has handled its pre-creation backlog and the active manifest is fresh. Record that evidence, the timestamp of subscription creation, the source state/manifest/Core cache keys and the comparison window. If this watermark cannot be established, resolve it before treating a seed as a comparison baseline.
2. Confirm the destination is an empty dedicated output bucket or an unused pilot root. From this directory, render a paused config for the R2 commands and use the effective TEST Cloud Run keys below. Fetch the active manifest on both sides of state/cache capture, verify a successful v2 manifest with three products, and check its two exact-byte fingerprints. Repeat the capture later if the manifest or input bytes changed. Keep the source objects, hash record and timestamp in protected operator storage for comparison. Use UTC ISO timestamps for `SUBSCRIPTION_CREATED_AT` and `captured_at`.

```sh
set -eu
umask 077
scratch=$(mktemp -d)
UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE=off node render-config.mjs > "$scratch/paused.toml"
active_manifest_key=latest_snapshots/v2/manifest.json
active_state_key=latest_snapshots_state/v1/latest_state.json
active_cache_key=latest_snapshots_state/v1/core_metadata_cache_v2.json
wrangler r2 object get "$CFLARE_R2_BUCKET/$active_manifest_key" --config "$scratch/paused.toml" --remote --file "$scratch/manifest.before.json"
wrangler r2 object get "$CFLARE_R2_BUCKET/$active_state_key" --config "$scratch/paused.toml" --remote --file "$scratch/state.json"
wrangler r2 object get "$CFLARE_R2_BUCKET/$active_cache_key" --config "$scratch/paused.toml" --remote --file "$scratch/core-cache.json"
wrangler r2 object get "$CFLARE_R2_BUCKET/$active_manifest_key" --config "$scratch/paused.toml" --remote --file "$scratch/manifest.after.json"
captured_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
cmp "$scratch/manifest.before.json" "$scratch/manifest.after.json"
state_sha=$(shasum -a 256 "$scratch/state.json" | cut -d ' ' -f 1)
cache_sha=$(shasum -a 256 "$scratch/core-cache.json" | cut -d ' ' -f 1)
manifest_sha=$(shasum -a 256 "$scratch/manifest.after.json" | cut -d ' ' -f 1)
test "$(wc -c < "$scratch/state.json")" -le 8388608
jq -e '.schema_version == 1 and (.updated_at | type == "string") and
  (.entries | type == "array" and length > 0 and length <= 50000)' "$scratch/state.json" >/dev/null
jq -e --arg state "$state_sha" --arg cache "$cache_sha" --arg core "$UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX" '
  .schema_version == 1 and .version == "v2" and .build.ok == true and .build.failure_count == 0 and
  (.snapshots | length == 3 and all(.window == "all" and .error == null)) and
  .source.state_sha256 == $state and .source.core_metadata_cache_sha256 == $cache and
  .source.core_metadata_prefix == $core' "$scratch/manifest.after.json" >/dev/null
jq -n --arg sub "$UK_AQ_LATEST_SNAPSHOT_PILOT_PUBSUB_SUBSCRIPTION" --arg created "$SUBSCRIPTION_CREATED_AT" \
  --arg captured "$captured_at" --arg core "$UK_AQ_LATEST_SNAPSHOT_CORE_METADATA_PREFIX" \
  --arg state "$state_sha" --arg manifest "$manifest_sha" --arg metadata "$cache_sha" \
  '{schema_version:1,subscription:$sub,subscription_created_at:$created,captured_at:$captured,
    core_metadata_prefix:$core,state_sha256:$state,source_manifest_sha256:$manifest,
    source_metadata_cache_sha256:$metadata}' > "$scratch/pilot_seed.json"
```

3. Use the same paused config. Upload the exact state bytes to the confirmed empty pilot target. Read them back and compare before uploading the marker last. The first run generates its own metadata cache, physical products and manifest from authoritative inputs. The marker binds the checkpoint to the configured subscription and Core prefix. Keep the marker immutable during this comparison.

```sh
pilot_state="$UK_AQ_LATEST_SNAPSHOT_PILOT_R2_BUCKET/$UK_AQ_LATEST_SNAPSHOT_PILOT_R2_PREFIX/latest_snapshots_state/v1"
wrangler r2 object put "$pilot_state/latest_state.json" --config "$scratch/paused.toml" --remote --file "$scratch/state.json" --content-type application/json
wrangler r2 object get "$pilot_state/latest_state.json" --config "$scratch/paused.toml" --remote --file "$scratch/seed-readback.json"
cmp "$scratch/state.json" "$scratch/seed-readback.json"
wrangler r2 object put "$pilot_state/pilot_seed.json" --config "$scratch/paused.toml" --remote --file "$scratch/pilot_seed.json" --content-type application/json
wrangler r2 object get "$pilot_state/pilot_seed.json" --config "$scratch/paused.toml" --remote --file "$scratch/marker-readback.json"
cmp "$scratch/pilot_seed.json" "$scratch/marker-readback.json"
```

4. After activation, replay the entire retained interval through the pilot by letting the isolated subscription drain normally. Compare both owners at equivalent observation and Core metadata watermarks and explain every same-time correction or Integrity-driven divergence before accepting the baseline. Ingestion times are assigned by each consumer and can differ. Pub/Sub redelivery and batch boundaries may select different same-time values under the unchanged tie-break. Reconcile observed differences from verified source evidence as a comparison exercise. If overlap expired or a material difference remains unexplained, establish a fresh isolated baseline.

## Change modes or pause the existing pilot

After separate TEST deployment authorization, run these commands from `workers/uk_aq_latest_snapshot_do_pilot` with the existing TEST deployment values exported and Wrangler targeting the existing pilot account. Keep the existing Cloudflare secret and R2 bindings. Create a scratch directory in the same shell, then run only the render/deploy pair for the selected change.

```sh
umask 077
scratch=$(mktemp -d)
```

**Active timer**

```sh
UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE=timer node render-config.mjs --enable-cron > "$scratch/timer.toml" &&
  wrangler deploy --config "$scratch/timer.toml"
```

**Active alarm**

```sh
UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE=alarm node render-config.mjs --enable-cron > "$scratch/alarm.toml" &&
  wrangler deploy --config "$scratch/alarm.toml"
```

**Active off and retention rollback**

```sh
UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE=off node render-config.mjs --enable-cron > "$scratch/off.toml" &&
  wrangler deploy --config "$scratch/off.toml"
```

**Pause the pilot**

```sh
UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE=off node render-config.mjs > "$scratch/paused.toml" &&
  wrangler deploy --config "$scratch/paused.toml"
```

Each active render has one `* * * * *` trigger. Expect the existing private Worker, namespace, singleton and two distinct R2 bindings. `off` relies on opportunistic reuse. `timer` replaces one 75-second timeout after each eligible successful run and returns without waiting for it to fire. `alarm` renews its in-memory lease on the same schedule, with at most one pending alarm nominally five seconds out and capped at lease expiry. Eviction can still clear the instance. If an alarm arrives cold it ends the chain, and a successful cron run can start it again. [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) · [Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)

For pause, verify `crons = []` and mode `off` in the rendered file. Confirm trigger removal and allow propagation and final in-flight processing to settle. Allow up to 75 seconds after the final eligible run's processing completion for its lease to expire. A provider-delivered late or retried alarm may still appear. Check that alarm scheduling stops and requests and SQLite writes return to idle. Resume or roll back retention by deploying active `off` above. If a code rollback is also needed, confirm the bounded stop before redeploying the previous reviewed code. Keep the existing seed, subscription, R2 checkpoint and Pub/Sub ack position throughout. [Cron removal and propagation](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

For an urgent stop, revoke the dedicated identity's subscription grant only after separate authorization. If a separate recovery requires restoring R2 state, verify checkpoint lineage and replay coverage first. Replacing current state with an earlier seed while retaining a later acknowledgement position can lose already acknowledged changes.

### Stage a credential for initial setup or rotation

For separately authorized setup or rotation, supply the **path** to the approved credential JSON as `PILOT_SERVICE_ACCOUNT_FILE`. A protected temporary secret mapping lets Wrangler upload the secret with the paused version. Keep shell tracing off and ensure the scratch directory is outside source control.

```sh
UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE=off node render-config.mjs --enable-cron > "$scratch/active.toml"
UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE=off node render-config.mjs > "$scratch/paused.toml"
wrangler deploy --config "$scratch/active.toml" --dry-run --outdir "$scratch/bundle"
jq -n --rawfile key "$PILOT_SERVICE_ACCOUNT_FILE" \
  '{UK_AQ_LATEST_SNAPSHOT_PILOT_GCP_SERVICE_ACCOUNT_JSON:$key}' > "$scratch/worker-secrets.json"
wrangler deploy --config "$scratch/paused.toml" --secrets-file "$scratch/worker-secrets.json"
rm -f "$scratch/worker-secrets.json"
wrangler deploy --config "$scratch/active.toml"
```

The dry run must show two distinct R2 bindings and no HTTP routes. The first successful summary should show a verified checkpoint, Core refresh if required and a fresh three-entry manifest. During rotation, reapply the selected active mode after staging the new approved credential and revoke the superseded credential once validated. Keep the secret mapping out of tool output and GitHub. [Wrangler deployment commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/)

## Measure the pilot

Compare sequential windows on the same TEST pilot. Record `off` as the baseline, try `timer` first, then try `alarm` while the shared account has Free headroom. Match observation volume and busy/idle windows, include catch-up and restart, and record UTC boundaries and deployed versions. Check normal publishing after each change and confirm bounded stop and restart with the paused and active `off` configs. Revert to active `off` if a mode jeopardizes processing or Free headroom or offers no material improvement.

- Track `instance_start` and `instance_id` independently of `cache.empty_at_start`. The first delivered event on an instance is cold even if it is a stale alarm, and a later cron can start warm with an empty cache. Compare cache hits, misses and invalidations, `pubsub.token_requests`, `pubsub.token_cache_hits`, R2 HEAD/GET/PUT counts and body bytes, and processing time by phase and build path.
- Aggregate `retention` from `latest_snapshot_job_summary` and `latest_snapshot_retention_summary`. The counters cover activity since the previous emitted retention summary from that instance. Use them for renewals, expiries, controlled maintenance failures and alarm executions, retries, scheduling and cancellation. Normal alarm callbacks accumulate counts without a separate application log per heartbeat. Use provider metrics to capture usage when an instance disappears before flushing its counts and to account for platform invocation logs.
- Compare actual accounted DO GB-s, requests, SQLite writes and memory against the shared account baseline. At 128 MB allocation, continuous residency projects about 11,059 GB-s/day against 13,000 Free GB-s/day. A five-second cadence projects about 17,280 alarm requests and scheduling writes/day before lease-boundary operations and retries. Each `setAlarm()` counts as a SQLite row write. Hibernation, eviction and delivery latency can change actual usage. Use the account meter and namespace metrics to judge headroom. [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

The design envelope is approximately 450,000 observations and 90,000 recorded transitions per day, averaging about 313 and 63 per minute. Historical peaks of 7,742 observations and 2,201 transitions per invocation inform the design. A run allows up to 12 batches of up to 1,000 messages, 40 total Google HTTP attempts, one outstanding request at a time and one bounded retry for eligible Pub/Sub errors. Pull response and aggregate admission budgets are 3 MiB and 12 MiB respectively. Acknowledgements use up to 1,000 IDs and 450,000 request-body bytes per call. The pull phase stops admitting new work at about 26 seconds, with a 50-second overall budget for starting further operations. HTTP deadlines are up to four seconds. Native R2 operations already in progress can run longer, and the overlap guard stays held while they settle. Excess work is left for the next minute or Pub/Sub redelivery. A response above the per-pull byte cap triggers smaller pulls while budget remains. A single oversized message is surfaced for operator diagnosis and left unacknowledged.

- Before deployment, record account usage for Free limits of five Cron Triggers, 100,000 Worker/DO requests per day, 13,000 DO GB-s/day, 50 external subrequests per invocation and the separate internal-service limit. Expect about 1,440 scheduled invocations and 1,440 calls to the object per day. The cron does only dispatch under its 10 ms CPU allowance. Compare DO CPU separately against the DO runtime limit. At 128 MB allocated, 1,440 invocations at 50 seconds would consume roughly 9,216 GB-s before accounting for other objects and any long I/O or non-hibernatable time. Measure actual usage. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) · [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- In **Workers & Pages**, select the pilot Worker and capture cron CPU, wall time, outcomes and invocation count. In **Durable Objects**, select the pilot namespace, then **Metrics** and the pilot instance. Export request counts, CPU and wall-time percentiles, errors and the V8 isolate memory chart. Join the same UTC windows to `latest_snapshot_job_summary` logs and distinguish cold runs, full builds and unchanged runs. Cloudflare can discard idle object memory between minutes. A warm hit is opportunistic. Memory samples can miss transient peaks, so also record resource-exceeded outcomes and the worst sampled isolate bytes. [Workers metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/) · [DO metrics and GraphQL exports](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/) · [DO lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)
- In Cloudflare **Billing > Billable Usage**, capture daily accounted DO duration in GB-s and total account usage before and during the run. Prefer the namespace duration metric where available and reconcile it with billing. When only namespace request wall time is exposed, use active seconds × 0.128 GB as a labeled estimate and retain the account-level billed meter separately. Export R2 Class A and B operations and retained bytes, SQLite row/storage usage, and Observability ingestion. A fresh manifest adds roughly 43,200 puts per 30 days. Even one state and all three product writes every minute would bring that to about 216,000 puts before cache and reports. R2 Standard free allowances and Observability allowances are shared account-wide. Export summaries within log retention. [Cloudflare billing usage](https://developers.cloudflare.com/billing/understand/usage-based-billing/) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [Observability allowances](https://developers.cloudflare.com/observability/pricing/)
- In GCP **Pub/Sub > Subscriptions**, select the pilot and record oldest unacked age, backlog count, expired ack deadlines, ack latency, delivery volume and quota/errors. Compare the existing TEST subscriber independently over the same UTC interval. Reconcile the billing export for Pub/Sub delivery throughput and outbound data transfer. Worker summaries distinguish decoded payload bytes, application request and response bodies and reported HTTP Content-Length totals. These are separate measures and cannot infer on-wire overhead or billable Google bytes. [Pub/Sub monitoring](https://docs.cloud.google.com/pubsub/docs/monitoring) · [Pub/Sub pricing](https://cloud.google.com/pubsub/pricing)
- Review multiple days of representative TEST traffic, including busy periods, backlog catch-up, cold restarts and recovery from an isolated incomplete publication. Collect publication freshness, ack and redelivery evidence and compare source state plus three v2 objects at matched watermarks. Check counts, order, timestamps, cursor, canonical fields and content hashes. Use an offline comparison for representative finite v2 derivation from the pilot physical files. The existing TEST API and website continue on the active owner. Report any resource that prevents sustained catch-up or leaves inadequate Free headroom, keeping the feasibility result on Workers Free.

The compact summary reports connector-level decoded and eligible rows, transitions and unique changed timeseries. `identical_same_timestamp_accepted` records ordering wins with identical canonical content. `genuine_measurement_changes` includes first measurements and accepted changes in observation time, value, float representation or status. The summary also records policy skips, ordering skips, R2 requests and payload bytes, phase wall times and publication recovery. Platform metrics supply provider CPU, memory and duration. Connector buckets cap cardinality, with additional IDs grouped in `other`. The 50,000 state-entry, 8 MiB state/cache body, 12 MiB physical body and Core table bounds are feasibility safeguards. Confirm actual memory and cold-read capacity against representative TEST usage before raising any bound.

Final migration requires authenticated Integrity reconciliation through the owner, equivalent bounded manual rebuild and recovery interfaces, verified replay/cutover and rollback procedures, and separately authorized changes to delivery and routing. The pilot cannot receive corrections made solely through the existing Integrity owner. A migration decision needs evidence on this divergence and sustained Free-plan capacity.

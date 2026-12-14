# TEST inactive v2 operational closure

## Observed before cutover

On 14 December 2026 the authenticated checks supplied by the operator confirmed that the deployed metrics Worker and standalone AQI Worker could still access legacy v2 storage. Read-only Cloudflare deployment metadata confirmed that the standalone AQI Worker had an R2 binding and both a production workers.dev hostname and an enabled version preview. Its checked-in HTTP handlers serve both `/` and `/v1/aqi-history`. Cloudflare reported no incoming service bindings or cron triggers in the TEST R2 account for this Worker. HTTP callers using the configured URL are separate from Cloudflare service bindings.

The hosted `/api/station-snapshot-v2/rows` diagnostic was the remaining unconditional HTTP caller found in the TEST Ops source. The local standalone snapshot and local dashboard snapshot route use IngestDB and available ObsAQIDB diagnostics. Local R2 dashboard coverage obtains its generation from the stable observations service. The private station-history and public cache proxy retain v2 compatibility routes, with a 410 boundary in their v3 routes. The public TEST Hex Map and Sensors adapters default to calculated history. Their optional browser compatibility mode can still request the public proxy when explicitly selected with `station_history_loader=false`. The selected-v3 proxy rejects the stored-AQI request. The protected cache-proxy version comparison has TEST stage3/stage4 version pins configured. Their deployed version contents were unavailable through the TEST R2 account. Verify the pins in the TEST chart account as part of the cutover.

GitHub TEST variables currently select v3, enable calculated station-history and show the relocated WHO output root. The dashboard and station-history deploy account settings agree. The legacy deploy workflow is active and its URL is still configured. Installed Mac LaunchAgent definitions inspected for this task point at the normal dashboard, dashboard cache and observation backup. No dedicated AQI or WHO LaunchAgent was found. GitHub's scheduled WHO JSON publication is configured on and routine Parquet publication is off.

## Operator deployment sequence

Run these steps only for the approved TEST revision. A normal push to `main` can trigger the metrics, Station History and observations/dashboard deploy workflows in parallel. Land the reviewed in-scope changes without push-triggered deployment using `[skip ci]`, then dispatch explicitly from TEST `main`. Record the actual run SHA, Worker versions and relevant route settings for acceptance and application rollback. Keep deployment credentials in the existing secret stores.

1. In TEST GitHub Actions confirm the target repository selects v3, calculated Station History is enabled and the dashboard and Station History use the same deployment account. If the current Station History provider must be brought up to the approved v3 baseline first, dispatch the existing Station History workflow and wait for it to succeed.

   ```bash
   gh workflow run uk_aq_station_history_deploy.yml -R TEST-uk-aq/uk-aq-ops --ref main
   ```
2. Deploy the metrics Worker first. Watch the dispatched run through its final deploy and take the normal and explicit-generation metrics acceptance measurements below.

   ```bash
   gh workflow run uk_aq_db_r2_metrics_api_worker_deploy.yml -R TEST-uk-aq/uk-aq-ops --ref main
   ```

3. Deploy the dashboard API after metrics and the calculated Station History provider are ready. The workflow adds the private `STATION_HISTORY` binding from the existing `UK_AQ_STATION_HISTORY_WORKER_NAME` variable. There is no Pages asset change for the API diagnostic.

   ```bash
   gh workflow run uk_aq_ops_dashboard_api_worker_deploy.yml -R TEST-uk-aq/uk-aq-ops --ref main
   ```

   Read back the deployed settings for the TEST dashboard, station-history, metrics, stable observations and cache proxy using the existing read-only Cloudflare views. Confirm the dashboard's private binding targets the v3 calculated provider, the metrics and stable observations services select v3, and the active cache proxy routes to v3. Review the actual pinned stage3/stage4 versions for the protected comparison. If a pin cannot be established as v3 and free of legacy access, disable that TEST comparison through its existing configuration and redeploy the cache proxy with its existing service and compressed-history settings. Retain functioning v3 comparison pins.

   Run the hosted and local snapshot and dashboard checks. The local standalone server is started using `local/scripts/run_station_snapshot_local.sh` and is normally available on port 8046. Use the existing TEST Ops dashboard on port 8000 or start `local/scripts/run_dashboard.sh` if the TEST dashboard is down. Reload any separately installed TEST checkout or launcher still pinned to pre-change legacy utilities before testing their guards.

4. When the supported consumers pass, disable the standalone legacy deploy workflow in TEST and ensure it has no queued or running deploy job. Remove `UK_AQ_AQI_HISTORY_R2_API_URL` from TEST GitHub configuration and the corresponding private configuration source used to sync it. Inspect the legacy URL binding on the dashboard, station-history and cache-proxy deployments and remove any stale copies. Also remove the dashboard's dedicated `UK_AQ_AQI_HISTORY_R2_API_TOKEN` binding if present. Preserve the shared upstream authentication secret. On the Mac, exclude obsolete installed copies, wrappers and jobs that can invoke historic seed, AQI index/manifest rebuild, Dropbox restore or direct v2 diagnostics. The updated tools enforce generation checks when invoked directly.

   ```bash
   gh workflow disable uk_aq_aqi_history_r2_api_worker_deploy.yml -R TEST-uk-aq/uk-aq-ops
   gh variable delete UK_AQ_AQI_HISTORY_R2_API_URL -R TEST-uk-aq/uk-aq-ops
   ```

5. In Cloudflare **Workers & Pages → uk-aq-aqi-history-r2-api → Settings → Domains & Routes** for the TEST R2 account, disable the production workers.dev hostname and Preview URLs, and remove any newly discovered custom route/domain for this Worker. Confirm no incoming service bindings, triggers or alternate version ingress can invoke it. Remove the standalone Worker's `UK_AQ_HISTORY_BUCKET` binding from the active deployment and confirm no traffic split still selects a bound version. Verify both the former production hostname and the recorded version-preview URL. If separately authorised, deleting the exact Worker service is an alternative to retaining a disabled service. Verify service absence after deletion. A failed GitHub deploy or a change to production DNS alone leaves other ingress possible. [Cloudflare Workers routing](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) and [Preview URLs](https://developers.cloudflare.com/workers/previews/).
6. Confirm the deployed private WHO reader resolves the relocated key by comparing its upstream R2 version or ETag and body with an authenticated GET/HEAD on the relocated exact key. The repository variable already specifies `who_2021/`. If the deployed private reader does not match, deploy only the observations-history side of the orchestrator and recheck before any publisher run.

   ```bash
   gh workflow run uk_aq_observs_history_dashboard_workers_deploy.yml -R TEST-uk-aq/uk-aq-ops --ref main \
     -f deploy_observations_history=true -f deploy_dashboard_api=false
   ```

   Under separate WHO run authorisation, use one ordinary TEST publication. Keep the configured Parquet mode when checking ordinary operation. One-off Parquet or correction-day verification, when authorised, uses the existing WHO dispatch inputs without changing the scheduler.

   ```bash
   gh workflow run uk_aq_who_2021_daily.yml -R TEST-uk-aq/uk-aq-ops --ref main \
     -f run_mode=daily -f trigger_mode=manual -f publish_json=true -f write_parquet=configured
   ```

   For an authorised direct Mac run instead, run from the TEST Ops root. Clear the inherited prefix so the corrected ignored `.env` supplies the value. Verify `Deno.env` sees the relocated value before starting the daily publisher.

   ```bash
   env -u UK_AQ_WHO_2021_R2_PREFIX deno eval --env-file=.env \
     'if (Deno.env.get("UK_AQ_WHO_2021_R2_PREFIX") !== "who_2021/") Deno.exit(1)' &&
   env -u UK_AQ_WHO_2021_R2_PREFIX UK_AQ_WHO_2021_RUN_MODE=daily \
     UK_AQ_WHO_2021_R2_PUBLISH_ENABLED=true deno run --env-file=.env \
     --allow-env --allow-net --allow-read --allow-write workers/uk_aq_who_2021_daily/main.ts
   ```

## Real TEST acceptance

Use the existing authenticated clients. Keep credentials out of command arguments, recorded headers and transcripts. Record the UTC time, deployed version, endpoint, response status and the named non-secret fields below. Complete the checks before and after disabling legacy ingress where directed.

- **Hosted station snapshot.** From the Access-authenticated admin host call `GET /api/station-snapshot-v2/search-stations?q=1581` or search by the name of a station with recent observations. Use the returned station and its canonical PM10, PM2.5 or NO₂ timeseries for `GET /api/station-snapshot-v2/rows?station_id=<id>&pollutant=<code>&range=24h`. Confirm `debug.read_version=v3`, the independent observation columns/presence flags and the expected hourly `Calculated from observations` and `ObsAQIDB` source labels. A response with both at one hour carries the available ObsAQIDB values in `obsaqidb_aqi`. Repeat with a historical range such as `range=31d`. The R2 comparison uses the existing exact reader with a recent seven-day limit and its page/row budgets. Calculated AQI uses the provider's bounded head. Both report partial coverage where applicable. Check timestamps outside the returned head and genuine gaps for ObsAQIDB values where available or null/missing fields. Repeat after disabling the legacy ingress. Also load the normal hosted `/station_snapshot/` page and change station, pollutant or window.
- **Local station snapshot.** Open `http://127.0.0.1:8046/`, select the same site or a known good local diagnostic station and load a 24-hour comparison using the normal local `GET /api/snapshot` request. Compare IngestDB and available ObsAQIDB observation/AQI rows and source metadata. Exercise the local TEST dashboard snapshot too if it is in use. Confirm the local route operates after legacy exclusion.
- **Direct R2 metrics.** Using the configured TEST metrics URLs and their normal bearer authentication, request `GET /v1/r2-history-days?max_days=120` and `GET /v1/r2-history-counts?from_day=2026-11-04&to_day=2026-11-17&grain=day`. For both endpoints repeat with explicit `read_version=v3`, then with `read_version=v2` and with `read_version=v1`. Also test the unversioned `/r2-history-days` and `/r2-history-counts` aliases with explicit v2. The allowed calls should report v3 and the v3 observation latest index. Retired requests must return HTTP 410, `error=history_generation_retired`, with no history payload. Repeating with `strict_manifests=true` on days must still reject. The deployed revision's guard runs before even resolving R2 connection configuration and the enrichment wrapper skips non-2xx responses. Use request-level R2 spans if available to corroborate absence of subrequests; account-wide R2 counters cannot prove it.
- **Dashboard coverage and Black Carbon Only.** On both hosted and local dashboards open the November 2026 storage calendar. Capture `/api/storage_coverage` and unfiltered `/api/r2_connector_counts?from_day=2026-11-04&to_day=2026-11-17&grain=day`. Check generation, expected calendar days and verified per-connector counts. For every Black Carbon Only badge, require connector 8 positive, all other connectors zero, and `connector_evidence_complete=true`. Compare with the accepted 4–17 November sample, allowing for genuine later data corrections.
- **Legacy routes and writers.** With the original authorised client, repeat the old direct queries against both former hostnames and both `/` and `/v1/aqi-history`, using the existing known legacy timeseries/range. Expect route absence on both disabled hostnames, and service absence if the Worker was removed. An unauthenticated 401/403 alone does not establish exclusion. Confirm the private station-history `/v1/aqi-history` and public `/api/aq/aqi-history` return the explicit v3 410 using the respective authenticated boundaries. Include any retained alternate TEST proxy base, such as the compatibility adapter's cic-test hostname, in the probe or verify that its route is gone. Check GitHub for no legacy deployment or writer run and confirm the TEST workflow is disabled. Run the local denial commands below from the updated TEST checkout. Each must identify the generation exclusion and fail before requesting database or storage data.
- **WHO.** Use the authenticated private `GET /v1/who-summary?as_of=<UTC-day>` and the public `GET /api/aq/who-summary?as_of=<UTC-day>`. Compare returned body and `X-UK-AQ-WHO-R2-ETag` or version with the current `who_2021/latest_who_2021.json` in TEST. After the normal publication check the dated JSON and latest object at that root, their ETags and reported publication day, health outcome and conditional cache validation. Use a bounded listing of only the old WHO prefix before and after the publication and compare names and identities with the retained evidence. For any approved Parquet acceptance check the actual destination keys under the same relocated root.
- **Public calculated chart AQI.** In the TEST site's normal station chart, exercise 24-hour and historical calculated ranges, including the accepted PM10 station 1581/timeseries 43 where practical and a recent site with complete current data. Switch UK DAQI and European AQI. Check that the calculated chart path uses the normal `/api/aq/station-series` and calculated history extensions, shows bands where observations and required context exist, and represents gaps honestly. Repeat after closing legacy ingress. Exercise the explicit `station_history_loader=false` compatibility selection and confirm the old stored-AQI route receives the v3 retirement response, then return to the normal calculated selection. Where pins remain enabled, exercise each authorised version comparison. Retain a browser network capture limited to route names/statuses and confirm no request to the legacy host. The isolated compressed JSON pilot is an independent path.


### Local legacy entry point denial commands

Run in a subshell from TEST Ops. The dry-run writer invocations are scoped to the named entry points and should exit at the generation guard.

```bash
(
  set +e
  export UK_AQ_R2_HISTORY_VERSION=v3
  node scripts/backup_r2/uk_aq_aqi_history_r2_test_seed.mjs --dry-run
  node scripts/backup_r2/uk_aq_build_r2_history_index.mjs \
    --domain aqilevels --history-version v2 --dry-run
  node scripts/backup_r2/uk_aq_rebuild_r2_day_manifest_from_connectors.mjs \
    --domain aqilevels --history-version v2 --day-utc 2026-08-12 --dry-run
  node scripts/backup_r2/restore_history_from_dropbox.mjs \
    --source-root uk_aq_dropbox:TEST/R2_history_backup \
    --dest-root uk_aq_r2_test:uk-aq-history-cic-test --domain aqilevels --dry-run
  scripts/r2_query/query_r2_v2_aqilevels.sh \
    --connector-id 1 --from-day 2026-08-12 --to-day 2026-08-12 --timeseries-id 43
  scripts/r2_query/query_r2_v2_observs_aqilevels.sh \
    --connector-id 1 --from-day 2026-08-12 --to-day 2026-08-12 --timeseries-id 43
  scripts/r2_query/query_r2_v2_day_counts.sh \
    --connector-id 1 --from-day 2026-08-12 --to-day 2026-08-12
  scripts/r2_query/query_r2_v2_day_snapshot.sh --connector-id 1 --day 2026-08-12
  scripts/r2_query/query_r2_v2_observations_before_after.sh --connector-id 1 --day 2026-08-12 --before
)
```

## Pre-exclusion TEST acceptance, 14 December 2026

**Result: incomplete.** The checks below used the TEST checkout at `342bfd411a8124988e1b73b7f18360ac724de58c`. Both legacy ingress paths remained enabled throughout. The direct service and local checks were performed from 20:40 to 20:45 UTC. No deployment, publication dispatch or retirement operation was performed.

| Check | Result |
| --- | --- |
| Deployment | GitHub recorded successful deployments for [metrics](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/49386220489), [Station History](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/49386220420) and the [dashboard API](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/49386220428). The observations deployment job was skipped by that orchestrator run. Independent control-plane readback supplied by ChatGPT confirmed 100% metrics traffic on the new deployment, v3 on the existing observations reader, and the relocated WHO reader. The authenticated observations descriptor returned HTTP 200 and the v3 observation latest key. |
| Direct metrics | Default and explicit v3 days and counts returned HTTP 200 with the v3 observations index and no AQI index. Days returned 118 observation days out of the 120-day lookback. Counts for 4–17 November returned 14 buckets and complete unfiltered connector evidence with zero warnings. All seven explicit v1/v2 rejection cases, including both aliases and strict-manifest v2, returned HTTP 410 `history_generation_retired` with no history payload. Representative v2 Ray IDs were `a6a005ca58f20034-LHR` for days and `a6a005cd8a5a0034-LHR` for counts. Per-request R2 spans were not available for this check. |
| Local TEST dashboard | Storage coverage returned HTTP 200, v3, 2,540 days and complete coverage. Connector counts returned HTTP 200 with verified v3 evidence. In an additional unfiltered 1–30 November check, connector 8 and several other connectors were positive every day. The Black Carbon Only rule yielded no November dates with the observed data. The historical 4–17 November badge sample did not reproduce. |
| Local station snapshots | Station 1581, PM10 timeseries 43, 24 hours. The dashboard snapshot returned HTTP 200 with 20 IngestDB observations and 19 ObsAQIDB observations. Its AQI diagnostic returned no rows and reported missing AQI views (`PGRST205`). The standalone snapshot returned HTTP 200 with 20 IngestDB observations and an ObsAQIDB diagnostic error citing the observation RPC and daily AQI view. Standalone comparison and local AQI diagnostics remain unaccepted. |
| Hosted snapshot and dashboard | The hosted admin browser action was denied at the origin permission gate. Hosted search, 24-hour and 31-day comparisons, dashboard coverage, the hosted binding readback and normal snapshot UI remain unverified. |
| Public chart and compatibility routes | The main and alternate TEST proxy origins returned Cloudflare Access HTTP 302 before the application for the normal station-series, historical continuation, stored-AQI and public WHO requests. The selected public calculated AQI, UK DAQI/EAQI rendering, normal public legacy-route rejection and protected stage3/stage4 versions were not accepted. The private Station History Worker has no direct ingress in its deployment configuration. Its internal retirement route was not exercised separately. |
| Local legacy tools | All nine runbook commands exited 1 at their v3 generation guards. The four Node utilities rejected v3 for legacy AQI operations and the five direct shell diagnostics required v2. These checks ran with the generation selected and no service credentials. |
| Legacy Worker exclusion | Authenticated pre-exclusion probes returned HTTP 200 with `read_version=v2` and legacy index diagnostics on both production and version-preview hosts, for both `/` and `/v1/aqi-history`. Both ingress paths remain operational. The legacy deploy workflow remains active. Its run for this revision was skipped. Post-exclusion verification is pending. |
| WHO | The private reader returned HTTP 200 and `HIT_VALIDATED`. Its body and R2 ETag matched `who_2021/latest_who_2021.json` exactly. It served 4 December data, marked `behind` on 14 December. The 4 December dated object exists and the 13 December dated object did not exist at the time of the check. The [latest ordinary daily run](https://github.com/TEST-uk-aq/uk-aq-ops/actions/runs/49254918844) reported no publication day and zero R2 objects updated. Fresh publication, old-prefix before/after comparison and the public summary remain unaccepted. |

Keep the legacy Worker enabled until the required authenticated hosted and chart checks are complete and the local diagnostic and WHO outcomes are resolved or explicitly dispositioned. After an authorised exclusion, repeat the intended post-exclusion probes in this runbook.

## Rollback and System Docs handover

If a supported consumer fails before legacy exclusion, halt at that step. Revert or roll back only the affected TEST application to a known reviewed revision and recheck the generation and route boundary. After shutting down legacy ingress, keep it excluded and use a v3-compatible revision or fix forward. A raw rollback of the old dashboard or old metrics Worker would restore a v2 access path. For a WHO rollback follow the existing WHO cutover runbook and reconcile newer output before changing either reader or publisher configuration.

Chat-mode documentation maintenance should amend the station snapshot contract for the bounded, physical-series calculated AQI diagnostic and its retained ObsAQIDB comparison, and the AQI/inactive-generation contracts for the metrics 410 gate and the actual shutdown of legacy ingress and manual routes. Record TEST WHO relocation in the relocation and reader contracts once the supplied relocation evidence and agreed real verification are recorded, including local configuration and the unchanged six-argument publisher interface. Add deployment versions, acceptance evidence and any unexercised paths. Keep historical rollout records and object ownership/disposal evidence separate. There is no schema change.

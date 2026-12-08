# First TEST Breathe London Communities trial

This profile uses the existing TEST Cloud Run service, its scheduled dispatch and the controller's Git, operation journal, recovery and stop controls. The first trial observes normal due runs. The catalogue permits two candidate deployments, three validations, two restorations and three inspections. Calibrate the sample floors against actual TEST traffic before authorising the proposal. The example starts at five stations, ten series and one observation, with a 30-minute lookback and up to 25 minutes of observation.

## 1. Publish the reviewed entry points

Review the Ingest changes and the controller changes separately. An authorised operator first integrates them into their TEST main branches. The Communities runner telemetry changes trigger an ordinary main rollout when its push filter matches. Schedule and authorise that rollout explicitly, since the existing workflow also reconciles its normal secrets, IAM and scheduler configuration. Confirm a full scheduled run on the reviewed baseline. Record the exact deployed Git SHA, ready Cloud Run revision name and resolved immutable image. Use provider build/deployment records to establish the SHA. For a fresh overnight branch, the protected workflow commit should be the exact main starting point for this trial. Re-review and re-pin the tag and capability if main moves and introduces another path into the candidate delta.

Use one dedicated tag. Create it at the reviewed TEST Ingest commit through the operator or release identity. Restrict creation, update and deletion of the exact tag through GitHub rulesets. Restrict its short name as a branch as well. Protect TEST main and disallow merge or ruleset bypass for the overnight identity. The workflow requires a protected tag and first attempt. The adapter pins the resolved tag commit and exact workflow bytes, and rejects a tag shadowed by a branch. GitHub requires the dispatchable workflow to be registered on the default branch. [GitHub dispatch](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event), [rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)

Use these distinct GitHub identities.

| Identity | Required access |
| --- | --- |
| Overnight Git broker | TEST Ingest only for this profile, with Metadata read, Contents read/write and Pull requests read/write. No Actions write, Workflows write, Administration or bypass. The controller writes only the authorised overnight branch and opens a draft PR against main. |
| Workflow adapter | Separate fine-grained token for TEST Ingest only, with Metadata read, Contents read and Actions read/write. The credential stays in the operator-owned adapter directory. GitHub grants Actions write per repository, so protect every privileged workflow entry point and keep this credential outside candidate access. |
| Workflow jobs | GitHub-hosted runners. Contents read for checkout. Only the publish and control jobs get OIDC. No persisted checkout credentials. |

Create environments `communities-candidate-publish` and `communities-candidate-control`. In both, select **only the exact protected tag**, with no branch matches or administrator bypass for the two automated identities. Enforce these boundaries even if the first hosted trial has a human environment reviewer. Remove approval waits only when the operator is ready to authorise an unattended run. Review same-repository PR workflows, reusable/called workflows, environment secrets, runners and the token defaults. The scheduler sync PR job receives neither Cloudflare secret and only validates locally. Main is required for its remote jobs and the scheduler deploy, and for the regular Communities Cloud Run deploy or the Supabase Edge deploy of Communities. The initial candidate allowlist excludes workflow definitions, scheduler code, shared modules, lockfiles, Git attributes, Docker instructions and the Cloud Run runners. CodeQL PR analysis remains separate from deployments. [GitHub deployment environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

## 2. Scope Google Cloud and runtime access

Use a dedicated candidate Artifact Registry Docker repository in the same TEST project and region as the service for the first trial. Enable immutable tags and retain images and historical revisions through the rollback period. Set repository variable `UK_AQ_COMMUNITIES_CANDIDATE_BASE_IMAGE` to the independently reviewed `denoland/deno@sha256:…` digest corresponding to the existing runtime recipe. A fresh runner prepares dependencies from reviewed sources, and the candidate build then has no network during build instructions. The candidate build does not get cloud credentials. Dependency preparation still uses the reviewed URLs and package versions in the trusted recipe. Review those dependency sources when approving the tag.

Enable and verify Cloud Run, Artifact Registry, Cloud Logging, IAM Credentials and Security Token Service in the applicable TEST projects. Create separate workload identity bindings and service accounts. Map GitHub's immutable `repository_owner_id` and `repository_id`, and bind the applicable numeric IDs, exact `ref`, exact `workflow_ref`, reviewed `workflow_sha`, `event_name == 'workflow_dispatch'` and the exact environment claim. Enforce the audience selected for that WIF provider. Use two providers or separate principal conditions that prevent a publish OIDC token from impersonating the control identity. Bind `roles/iam.workloadIdentityUser` on each corresponding account only. Put `GCP_BLONDON_COMMUNITIES_CANDIDATE_WIF_PROVIDER` and `GCP_BLONDON_COMMUNITIES_CANDIDATE_IDENTITY` in the corresponding protected environment. No service-account key is needed. [Google GitHub Actions WIF configuration](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)

| Identity | Required Google Cloud permissions |
| --- | --- |
| Publisher | `roles/artifactregistry.writer` on the candidate image repository only. The job validates the artifact before registry login, and the job-level OIDC permission is constrained to this writer. |
| Control | `run.services.get` and `run.services.update` scoped to the existing Communities service. `run.revisions.get` for its revisions and `run.operations.get` for its regional operations. Bind `iam.serviceAccounts.actAs` using `roles/iam.serviceAccountUser` on the existing Communities runtime account only. Use `roles/artifactregistry.reader` on the candidate and baseline image repositories. Scope the regional operation read permission at TEST project level where a narrower binding is unsupported. |
| Cloud Logging reader, using the control identity | `logging.logEntries.list` on the isolated TEST project for the current project-scoped query. This is broader than the script's revision filter. Verify the project contains only TEST logs appropriate for this identity. |
| Cloud Run service agent | Keep its existing Cloud Run service-agent permissions. Ensure it can pull both image repositories. A cross-project registry, if later approved, needs Artifact Registry Reader for the Cloud Run service agent on that repository. |

Control needs no Secret Manager accessor, Scheduler or Pub/Sub administration, logging write, Supabase management token, or Dropbox access. Confirm actual policy bindings and effective access with those identities before granting run authority. Verify that the serving service is single-container latest traffic at 100%, without a tagged revision or split. The runtime service account and image-pull service agent are separate from the publisher and control identities. [Cloud Run IAM](https://docs.cloud.google.com/run/docs/reference/iam/roles), [Artifact Registry access](https://docs.cloud.google.com/artifact-registry/docs/access-control)

Review the actual runtime bindings by resource name and IAM, without exporting credential values. Confirm all of the following before executing candidate code.

- IngestDB, ObsAQIDB, egress reporting and the database pooler target only their TEST projects. The pooler uses the existing least-privilege runtime identity and writer RPC. Verify the permissions of Supabase secret keys and database access independently.
- Pub/Sub publishing and the consumer destination are TEST only. Limit the runtime publisher to the named topic and verify the consumer's database target. Check the runtime account's inherited grants, metadata token, service-account impersonation and secret access. Keep control/publish credentials away from that account.
- Scope Breathe London source access to the permitted Communities work and agree its quota and scheduling window. Audit the existing service dispatch secret and every authorised caller for TEST scope. If an upstream credential, Dropbox app/refresh credential or destination is shared with LIVE or personal data, disable that path through existing approved TEST configuration or provision a dedicated TEST identity before the trial. Apply any needed egress restriction outside candidate code with the approved networking controls. Keep the trial disabled if the operator cannot demonstrate effective isolation, including unrestricted outbound access where the runtime can use project or upstream credentials.
- Coordinate other deployers, schedulers, operators and recovery owners. The ordinary Ingest workflow and candidate workflow share the existing concurrency group. Cloud Run etags and the domain claim cover concurrent state changes and ingestion admission. They do not coordinate outside administrators or control the external source quota.

## 3. Pin the configuration and install the private catalogue

Create a private operator directory outside Dropbox and the run-owned and candidate trees. Copy the examples there and fill in their placeholders. The publish environment takes the completed `publish.example.json` as `UK_AQ_COMMUNITIES_CANDIDATE_CONFIG`. The control environment takes the completed `control.example.json` as the same variable. Both identify the same candidate image repository. Keep protected keys marked local in the repository sync map. The control config includes the exact provider-approved baseline, runtime configuration digest and an RFC3339 mutation window allowing enough time for restoration. Set its scheduled trigger mode to match the active D1 dispatch configuration and confirm a matching run. The checked-in scheduler job omits a trigger mode and the service defaults to manual. A previously seeded job can send safety explicitly. Coordinate other direct invocations while sampling. The run deadline still applies.

From the reviewed local checkouts, use the following read-only commands as an authorised operator. Set `ingest`, `project`, `region`, `service`, `reviewed_commit` and `settings` in your shell first. The service fingerprint is just the digest of the configuration; keep the service response out of shared files and logs.

```bash
candidate_tool="$ingest/scripts/overnight/uk_aq_communities_candidate.py"
set -o pipefail
{ printf 'Authorization: Bearer '; gcloud auth print-access-token; } |
  curl --fail --silent --show-error -H @- \
    "https://run.googleapis.com/v2/projects/$project/locations/$region/services/$service" |
  python3 "$candidate_tool" fingerprint

python3 "$candidate_tool" config-fingerprint < "$settings/publish.json"
python3 "$candidate_tool" config-fingerprint < "$settings/control.json"
git -C "$ingest" show "$reviewed_commit:.github/workflows/uk_aq_blondon_communities_candidate.yml" |
  shasum -a 256
```

Install four private executable copies of the reviewed Ops `github_workflow_adapter.py` named `inspect.py`, `deploy.py`, `validate.py` and `rollback.py`, each with its own same-named `.json` sidecar, mode `0600`. Use the adapter example and the matching operation class. Use an absolute private token-file path with mode `0600`; pin its raw file digest in `token_sha256`. Pin the actual artifact redirect hosts during a controlled provider verification. The adapter strips its config hash from the GitHub payload. Record each raw sidecar digest in `scope.adapter_config_sha256`. Put the two canonical provider config hashes and the approved base digest in catalogue scope. Use numeric `max_seconds` at least 30 seconds below the corresponding catalogue timeout and allow for GitHub queue or approval delays. A timed-out dispatch requires reconciliation.

Merge the example Deno profile into the existing private `tool_profiles` object. Use the installed Deno and only its actual non-system libraries. Include the dyld aliases and intermediate symlink paths when the installed libraries require them. The example paths reflect one macOS layout. Proposal preparation pins the executable and library SHA-256s. Its parser-only check reads the three exact candidate sources offline. It does not run the app or load dependencies. Pin the reviewed Ingest instructions commit and the current authoritative System Docs checkout revision. Use a fresh exclusive overnight branch if a previous trial left one with unrelated changes.

## 4. Verify a hosted trial and authorise the proposal

First verify the exact protected workflow and permissions in the provider. Inspect a baseline with the new trusted runner telemetry. Confirm that the candidate workflow rejects an off-tag dispatch, a candidate SHA mismatch and an out-of-scope tree without invoking Cloud Run. Check the controller's scoped configuration and an authorised image-only rollout against the baseline. Verify the existing service address, settings fingerprint, traffic, revision annotation and image digest. Exercise exact restoration within the approved window before relying on it unattended. Record API and workflow run evidence for each test.

The validate operation confirms a complete run at the exact serving revision. In observe mode it reads the existing scheduled trigger. Review matching station/species mix, time window, checkpoint and database measurements, source calls and observation totals rather than comparing arbitrary successful runs. The trusted runner reports after the existing IngestDB run row insert succeeds. Source counters come from the ingest process. For hosted correctness acceptance, independently match the row by its timestamps and verify corresponding observation rows, checkpoints and, where enabled, TEST Pub/Sub/ObsAQIDB delivery using the existing read-only operator tooling. The receipt's wall time runs through the child response and excludes subsequent run bookkeeping and shutdown. CPU and memory values are configured allocation estimates based on that duration. They do not measure utilisation or billed cost.

Leave `allow_invoke` false for the first run. An explicitly approved manual operation can use scope `mode: "invoke"` and the optional protected `UK_AQ_COMMUNITIES_CANDIDATE_DISPATCH_SECRET` if the existing HTTPS endpoint accepts its established dispatch header. The adapter passes one bounded operation ID and verifies correlated terminal evidence. The trusted runner still applies existing eligibility, in-flight and database claim rules. Do not schedule an extra run or retry a manual POST on a lost response. For IAM-only or private ingress, use observe mode with the existing scheduler.

Run the existing controller CLI with your installed settings and state paths.

```bash
python3 "$od/overnight.py" --root "$state" propose \
  --config "$settings/config.json" --catalogue "$settings/catalogue.json" \
  --request "$settings/request.json"
python3 "$od/overnight.py" --root "$state" proposal "$proposal"
python3 "$od/overnight.py" --root "$state" authorise "$proposal" \
  --sha256 "$proposal_sha256" --capability-evidence "$settings/capabilities.json"
python3 "$od/overnight.py" --root "$state" start "$run" --background --caffeinate
```

Use the proposal's `capabilities_sha256` and the existing authority record format. Attach evidence for the local Codex boundary and included-use account, TEST Git permissions and main protection, read-only System Docs, branch and workflow controls, protected dispatch and adapter permissions, candidate build and deployed runtime isolation, TEST coordination and proven restoration. Refresh capability evidence when a reviewed config, credential, executable or provider control changes. Review London deadline and reserves before approving the proposal fingerprint.

## Recovery

A pre-Cloud Run rejection records evidence and permits a different experiment. A terminal candidate failure opens a rollback incident. A rejected or comparatively worse candidate can also use the explicitly enabled experiment-restore capability for the current experiment's confirmed deployment. Cloud Run restoration applies the previous verified image to a fresh revision with the same approved configuration and verifies the result. Do not delete the candidate, previous image or revisions before recovery is complete.

For an uncertain provider outcome, inspect the serving revision, traffic, source and image plus the GitHub run and Cloud Run operation. Use the existing `overnight.py reconcile` procedure with the journalled operation ID and independent evidence. If the workflow is still running, wait for a terminal provider result before reconciling or admitting another mutation. Use the established operator recovery procedure when the overnight run is stopped or the approved mutation window has closed. Retain the controller journal and provenance records. There are no schema migrations for this profile.

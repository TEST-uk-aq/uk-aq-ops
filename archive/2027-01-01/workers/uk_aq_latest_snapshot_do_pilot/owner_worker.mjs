import { DurableObject } from "cloudflare:workers";
import { PilotError } from "./config.mjs";
import { readOwnerConfig } from "./owner_config.mjs";
import { r2Access, sameObject } from "./io.mjs";
import { pubsubClient, readServiceAccount } from "./pubsub.mjs";
import { publish } from "./publication.mjs";
import { RetentionLease } from "./retention.mjs";
import { applyAndPersist, loadCheckpoint, loadMetadata } from "./state.mjs";

const RUN_BUDGET_MS = 50_000;
const PULL_BUDGET_MS = 26_000;
const INSTANCE = "latest-snapshot-owner";

function transferCounters() {
  return { sent: 0, received: 0, content_length: 0, content_length_count: 0 };
}

export class LatestSnapshotOwner extends DurableObject {
  #running = false;
  #cache = new Map();
  #google = {};
  #instanceId = crypto.randomUUID();
  #hasHandledEvent = false;
  #latestScheduledTime = -Infinity;
  #retention = new RetentionLease({
    UK_AQ_LATEST_SNAPSHOT_PILOT_KEEPALIVE_MODE:
      this.env.UK_AQ_LATEST_SNAPSHOT_OWNER === "do" ? "alarm" : "off",
  }, this.ctx.storage, (retention) => {
    console.log(JSON.stringify({
      event: "latest_snapshot_retention_summary",
      trigger_mode: "timer_expiry",
      instance_id: this.#instanceId,
      retention,
    }));
  });

  #instanceStart() {
    const instanceStart = this.#hasHandledEvent ? "warm" : "cold";
    this.#hasHandledEvent = true;
    return { instance_id: this.#instanceId, instance_start: instanceStart };
  }

  async alarm(alarmInfo) {
    const instance = this.#instanceStart();
    const retention = await this.#retention.onAlarm(alarmInfo, instance.instance_start === "cold");
    if (retention) {
      console.log(JSON.stringify({
        event: "latest_snapshot_retention_summary",
        trigger_mode: "alarm",
        ...instance,
        retention,
      }));
    }
  }

  async run(scheduledTime, triggerMode = "scheduler") {
    if (this.env.UK_AQ_LATEST_SNAPSHOT_OWNER !== "do") throw new PilotError("owner_not_active");
    if (triggerMode !== "scheduler" && triggerMode !== "manual") throw new PilotError("invalid_trigger_mode");
    const startedAt = new Date();
    const context = {
      event: "latest_snapshot_job_summary",
      trigger_mode: triggerMode,
      invocation_id: crypto.randomUUID(),
      scheduled_at_ms: scheduledTime,
      ...this.#instanceStart(),
    };
    const fresh = Number.isSafeInteger(scheduledTime) && startedAt.getTime() - scheduledTime < 60_000;
    // A repeat delivery of a slot seen by this instance may still process
    // observations as before, but cannot extend retention for that slot.
    const mayRenew = triggerMode === "scheduler" && fresh && scheduledTime <= startedAt.getTime() && scheduledTime > this.#latestScheduledTime;
    if (mayRenew) this.#latestScheduledTime = scheduledTime;
    if (this.#running || !fresh) {
      const outcome = this.#running ? "overlap_skipped" : "stale_schedule_skipped";
      console.log(JSON.stringify({
        ...context,
        outcome,
        retention: { mode: this.#retention.configuredMode() },
      }));
      return outcome;
    }

    // RPC handlers can interleave during network I/O. Acquire before the first
    // await, and keep the lock until every issued operation has settled.
    this.#running = true;
    const deadline = startedAt.getTime() + RUN_BUDGET_MS;
    const pullDeadline = startedAt.getTime() + PULL_BUDGET_MS;
    const summary = {
      ...context,
      outcome: "failed",
      phase_ms: {},
      cache: { empty_at_start: this.#cache.size === 0, hits: 0, misses: 0, invalidations: 0, invalid_documents: 0 },
      r2: { head_requests: 0, get_requests: 0, put_requests: 0, get_body_bytes: 0, put_attempt_body_bytes: 0, put_success_body_bytes: 0 },
      metadata: null,
      connectors: {},
      pubsub: {
        received_messages: 0,
        decoded_observations: 0,
        malformed_messages: 0,
        decoded_payload_bytes: 0,
        handled_ack_ids: 0,
        acked_messages: 0,
        unacknowledgeable_ids: 0,
        oversize_pull_responses: 0,
        oldest_publish_age_ms: null,
        pull_requests: 0,
        ack_requests: 0,
        token_requests: 0,
        token_cache_hits: 0,
        retries: 0,
        pull_body_bytes: transferCounters(),
        ack_body_bytes: transferCounters(),
        token_body_bytes: transferCounters(),
      },
      state: {
        applied_new: 0,
        applied_newer: 0,
        skipped_older: 0,
        skipped_duplicate: 0,
        identical_same_timestamp_accepted: 0,
        genuine_measurement_changes: 0,
        unique_changed_timeseries: 0,
        transitions: 0,
        written: false,
      },
      publication: {
        products_out_of_sync: 0,
        success_count: 0,
        failure_count: 0,
        changed_count: 0,
        skipped_unchanged_count: 0,
        manifest_published: false,
        recovery_needed: false,
        recovered: false,
        run_report_written: false,
      },
    };
    let phase = "configuration";
    const checkBudget = () => {
      if (Date.now() >= deadline) throw new PilotError("invocation_time_budget");
    };
    async function timed(name, action) {
      phase = name;
      const start = Date.now();
      try {
        return await action();
      } finally {
        summary.phase_ms[name] = Date.now() - start;
      }
    }

    try {
      const config = readOwnerConfig(this.env);
      const identity = readServiceAccount(this.env.UK_AQ_LATEST_SNAPSHOT_PILOT_GCP_SERVICE_ACCOUNT_JSON);
      const r2 = r2Access(this.env, config, this.#cache, summary, checkBudget);
      const gcp = pubsubClient(config, identity, this.#google, summary, (kind) =>
        (kind === "pull" ? pullDeadline : deadline) - Date.now());
      const checkpoint = await timed("checkpoint", () => loadCheckpoint(r2, config));
      const metadata = await timed("metadata", () => loadMetadata(r2, config, summary));
      const ingestedAt = new Date().toISOString();
      const pulled = await timed("pull", () => gcp.pull(() => pullDeadline - Date.now()));
      const saved = await timed("state", () =>
        applyAndPersist(r2, config, checkpoint, pulled.rows, metadata, ingestedAt, summary));
      if (pulled.ackIds.size) {
        await timed("acknowledgement", async () => {
          if (!sameObject(saved.object, await r2.outputHead(config.stateKey))) {
            throw new PilotError("durable_state_changed_before_ack");
          }
          await gcp.acknowledge(pulled.ackIds);
        });
      }
      await timed("publication", () => publish(r2, config, saved, metadata, summary, startedAt, checkBudget, triggerMode));
      if (summary.pubsub.pull_error || summary.pubsub.unacknowledgeable_ids) {
        phase = "pubsub";
        throw new PilotError(summary.pubsub.pull_error ?? "unacknowledgeable_ids");
      }
      summary.outcome = "completed";
    } catch (error) {
      summary.failure_phase = phase;
      summary.failure_reason = error instanceof PilotError ? error.message : "operation_failed";
      this.#cache.clear();
      // Only controlled error codes go to provider invocation logs.
      throw new Error("latest_snapshot_owner:" + summary.failure_phase + ":" + summary.failure_reason);
    } finally {
      const finishedAt = Date.now();
      summary.duration_ms = finishedAt - startedAt.getTime();
      try {
        summary.retention = await this.#retention.afterRun(
          summary.outcome === "completed" && mayRenew ? finishedAt : null,
        );
      } finally {
        this.#running = false;
        console.log(JSON.stringify(summary));
      }
    }
    return "completed";
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/internal/rebuild" ||
      ![null, "0"].includes(request.headers.get("content-length")) ||
      env.UK_AQ_LATEST_SNAPSHOT_OWNER !== "do") {
      return new Response(null, { status: 404 });
    }
    // A remote Service binding can deliver a zero-length body as a stream.
    // Require an actually empty payload, rather than a null body object.
    if (request.body !== null) {
      try {
        for await (const chunk of request.body) {
          if (chunk.byteLength !== 0) return new Response(null, { status: 404 });
        }
      } catch {
        return new Response(null, { status: 404 });
      }
    }
    try {
      const outcome = await env.LATEST_SNAPSHOT_OWNER.getByName(INSTANCE).run(Date.now(), "manual");
      if (outcome === "completed") return Response.json({ ok: true });
      if (outcome === "overlap_skipped") return Response.json({ ok: false, error: "busy" }, { status: 409 });
      if (outcome === "stale_schedule_skipped") {
        return Response.json({ ok: false, error: "stale_invocation" }, { status: 409 });
      }
    } catch {
      // The DO already logs the controlled reason for failed work.
    }
    return Response.json({ ok: false }, { status: 503 });
  },
  async scheduled(controller, env) {
    if (env.UK_AQ_LATEST_SNAPSHOT_OWNER !== "do") return;
    await env.LATEST_SNAPSHOT_OWNER.getByName(INSTANCE).run(controller.scheduledTime);
  },
};

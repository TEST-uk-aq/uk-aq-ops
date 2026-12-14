import { readKeepaliveMode } from "./config.mjs";

const LEASE_MS = 75_000;
const ALARM_INTERVAL_MS = 5_000;

function counters() {
  return {
    lease_renewals: 0,
    lease_expirations: 0,
    maintenance_failures: 0,
    alarm_executions: 0,
    alarm_retries: 0,
    alarms_scheduled: 0,
    alarms_cancelled: 0,
  };
}

export class RetentionLease {
  #env;
  #storage;
  #reportExpiry;
  #queue = Promise.resolve();
  #mode;
  #expiresAt = null;
  #timer = null;
  #counts = counters();

  constructor(env, storage, reportExpiry) {
    this.#env = env;
    this.#storage = storage;
    this.#reportExpiry = reportExpiry;
  }

  configuredMode() {
    try {
      return readKeepaliveMode(this.#env);
    } catch {
      return "invalid";
    }
  }

  afterRun(completedAt) {
    return this.#serialize(async () => {
      await this.#maintain(completedAt, false);
      return this.#takeSummary();
    });
  }

  onAlarm(alarmInfo, coldStart) {
    return this.#serialize(async () => {
      const retry = alarmInfo?.isRetry === true || alarmInfo?.retryCount > 0;
      this.#counts.alarm_executions++;
      if (retry) this.#counts.alarm_retries++;
      await this.#maintain(null, !retry);
      if (coldStart || this.#mode !== "alarm" || this.#expiresAt === null || this.#counts.maintenance_failures) {
        return this.#takeSummary();
      }
    });
  }

  #serialize(action) {
    // Decide which lease is current only after preceding storage operations
    // settle. An alarm and a scheduled RPC can interleave across awaits.
    const result = this.#queue.then(action);
    this.#queue = result.catch(() => {});
    return result;
  }

  #takeSummary() {
    const summary = { mode: this.#mode, lease_expires_at_ms: this.#expiresAt, ...this.#counts };
    this.#counts = counters();
    return summary;
  }

  #clearLease() {
    this.#expiresAt = null;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  #expireLease() {
    this.#clearLease();
    this.#counts.lease_expirations++;
  }

  #recordFailure(reason) {
    this.#counts.maintenance_failures++;
    this.#counts.last_maintenance_failure = reason;
  }

  async #deleteAlarm() {
    await this.#storage.deleteAlarm({ allowUnconfirmed: true });
    this.#counts.alarms_cancelled++;
  }

  async #maintain(completedAt, mayRearm) {
    const mode = this.configuredMode();
    let operation = "cancel_alarm";
    try {
      if (this.#expiresAt !== null && Date.now() >= this.#expiresAt) this.#expireLease();
      if (mode === "invalid") this.#recordFailure("invalid_keepalive_mode");
      if (mode !== this.#mode) {
        this.#clearLease();
        this.#mode = mode;
        // Check once on entering a non-alarm mode for a pending alarm from a
        // prior version. An already-delivered alarm can just finish.
        if (mode !== "alarm" && await this.#storage.getAlarm() !== null) await this.#deleteAlarm();
      }
      if (mode === "off" || mode === "invalid" || (completedAt === null && !mayRearm)) return;

      const expiresAt = completedAt === null ? this.#expiresAt : completedAt + LEASE_MS;
      const now = Date.now();
      if (expiresAt === null || expiresAt <= now) return;
      if (mode === "timer") {
        if (completedAt === null) return;
        operation = "schedule_timer";
        this.#clearLease();
        const timer = setTimeout(() => {
          if (this.#timer !== timer) return;
          this.#timer = null;
          this.#expireLease();
          this.#reportExpiry(this.#takeSummary());
        }, expiresAt - now);
        this.#timer = timer;
        this.#expiresAt = expiresAt;
        this.#counts.lease_renewals++;
        return;
      }

      operation = "read_alarm";
      const pending = await this.#storage.getAlarm();
      // Time can advance while storage is awaited. Preserve an eligible
      // pending alarm, including one installed while a duplicate was queued.
      const afterRead = Date.now();
      if (this.configuredMode() !== "alarm") {
        this.#clearLease();
        return;
      }
      if (afterRead >= expiresAt) {
        if (this.#expiresAt !== null) this.#expireLease();
        return;
      }
      if (pending === null || pending > expiresAt) {
        operation = "schedule_alarm";
        // Retention writes are disposable. Keep them out of the output gate
        // for the scheduled RPC and any concurrent application requests.
        await this.#storage.setAlarm(Math.min(afterRead + ALARM_INTERVAL_MS, expiresAt), { allowUnconfirmed: true });
        this.#counts.alarms_scheduled++;
      }
      if (completedAt !== null) {
        this.#expiresAt = expiresAt;
        this.#counts.lease_renewals++;
      }
      if (Date.now() >= expiresAt) this.#expireLease();
    } catch {
      this.#recordFailure(operation);
      this.#clearLease();
      if (operation === "read_alarm" || operation === "schedule_alarm") {
        // One best-effort delete for an uncertain alarm operation. A later
        // delivery sees no lease and cannot keep the old chain alive.
        try {
          await this.#deleteAlarm();
        } catch {
          this.#recordFailure("cancel_alarm");
        }
      }
    }
  }
}

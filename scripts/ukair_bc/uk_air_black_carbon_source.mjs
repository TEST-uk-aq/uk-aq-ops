import { createHash } from "node:crypto";

import {
  requiredUkAirAnnualSourceYears,
} from "../../workers/uk_aq_backfill_local/uk_air_timestamp.mjs";

export const UKAIR_BC_HISTORY_START_DAY = "2020-01-01";
export const UKAIR_BC_PROPERTIES = Object.freeze(["bc", "uv370"]);

function bytewiseCompare(left, right) {
  return Buffer.compare(Buffer.from(String(left)), Buffer.from(String(right)));
}

function canonicalProperty(raw, label = "source property") {
  const property = String(raw || "").trim().toLowerCase();
  if (!UKAIR_BC_PROPERTIES.includes(property)) {
    throw new Error(`${label} must be exactly bc or uv370`);
  }
  return property;
}

export function normalizeUkaRef(raw, label = "UK-AIR station ref") {
  const value = String(raw || "").trim().toUpperCase();
  if (!/^UKA\d{5}$/.test(value)) {
    throw new Error(`${label} must be a canonical UKA identifier`);
  }
  return value;
}

export function normalizeSiteRef(raw, label = "UK-AIR site_ref") {
  const value = String(raw || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{2,12}$/.test(value)) {
    throw new Error(`${label} is missing or invalid`);
  }
  return value;
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function requiredBlackCarbonAnnualSourceYears(days) {
  return requiredUkAirAnnualSourceYears(days);
}

function scopeIdentity(scope) {
  return `${scope.day_utc}\u0000${scope.connector_id}\u0000${scope.pollutant_code}`;
}

function normalizeSelectedTimeseriesAuthority(rawAuthority) {
  if (!Array.isArray(rawAuthority)) {
    throw new TypeError("selected timeseries authority must be an array");
  }
  const seenTimeseries = new Set();
  return Object.freeze([...rawAuthority].map((raw) => {
    const timeseriesId = Number(raw?.timeseries_id);
    if (!Number.isSafeInteger(timeseriesId) || timeseriesId <= 0) {
      throw new Error("selected timeseries authority requires a positive timeseries_id");
    }
    if (seenTimeseries.has(timeseriesId)) {
      throw new Error(`selected timeseries authority duplicates ${timeseriesId}`);
    }
    seenTimeseries.add(timeseriesId);
    const hours = [...new Set(
      (Array.isArray(raw?.authoritative_hours_utc) ? raw.authoritative_hours_utc : [])
        .map(Number),
    )].sort((left, right) => left - right);
    if (
      hours.length === 0 ||
      hours.some((hour) => !Number.isInteger(hour) || hour < 0 || hour > 23)
    ) {
      throw new Error(
        `selected timeseries authority for ${timeseriesId} requires UTC hours from 0 through 23`,
      );
    }
    return Object.freeze({
      timeseries_id: timeseriesId,
      authoritative_hours_utc: Object.freeze(hours),
    });
  }));
}

export function routeBlackCarbonSelectedScopes(scopes) {
  if (!Array.isArray(scopes)) throw new TypeError("selected scopes must be an array");
  const partitions = [];
  const removedScopes = [];
  const blockedScopes = [];
  const skippedUncoveredScopes = [];
  const temporarySourceGaps = [];
  const seen = new Set();
  for (const raw of [...scopes].sort((left, right) =>
    bytewiseCompare(left.day_utc, right.day_utc) ||
    Number(left.connector_id) - Number(right.connector_id) ||
    bytewiseCompare(left.pollutant_code, right.pollutant_code)
  )) {
    const scope = Object.freeze({
      day_utc: String(raw.day_utc || ""),
      connector_id: Number(raw.connector_id),
      pollutant_code: canonicalProperty(raw.pollutant_code, "scope pollutant_code"),
    });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(scope.day_utc)) {
      throw new Error("selected scope day_utc must be YYYY-MM-DD");
    }
    if (!Number.isSafeInteger(scope.connector_id) || scope.connector_id <= 0) {
      throw new Error("selected scope connector_id must be a positive integer");
    }
    const identity = scopeIdentity(scope);
    if (seen.has(identity)) throw new Error(`duplicate selected scope: ${identity}`);
    seen.add(identity);
    const rows = Array.isArray(raw.rows) ? raw.rows : [];
    const selectedTimeseriesAuthority = normalizeSelectedTimeseriesAuthority(
      raw.selected_timeseries_authority || [],
    );
    const scopeGaps = (Array.isArray(raw.temporary_source_gaps)
      ? raw.temporary_source_gaps
      : []).map((gap) => Object.freeze({ ...gap }));
    temporarySourceGaps.push(...scopeGaps);
    if (raw.blocked_reason) {
      blockedScopes.push(Object.freeze({ ...scope, blocked_reason: String(raw.blocked_reason) }));
    } else if (selectedTimeseriesAuthority.length > 0 && rows.length > 0) {
      partitions.push(Object.freeze({
        scope,
        rows: Object.freeze([...rows]),
        selected_timeseries_authority: selectedTimeseriesAuthority,
      }));
    } else if (selectedTimeseriesAuthority.length > 0 && raw.conclusive === true) {
      removedScopes.push(Object.freeze({
        scope,
        selected_timeseries_authority: selectedTimeseriesAuthority,
      }));
    } else if (
      selectedTimeseriesAuthority.length === 0 &&
      raw.conclusive === true &&
      scopeGaps.length > 0
    ) {
      skippedUncoveredScopes.push(Object.freeze({
        ...scope,
        reason: "all_selected_timeseries_temporarily_uncovered",
        temporarily_uncovered_timeseries_count: scopeGaps.length,
      }));
    } else {
      blockedScopes.push(Object.freeze({
        ...scope,
        blocked_reason: "source scope was not conclusively established",
      }));
    }
  }
  return Object.freeze({
    partitions: Object.freeze(partitions),
    removedScopes: Object.freeze(removedScopes),
    blockedScopes: Object.freeze(blockedScopes),
    skippedUncoveredScopes: Object.freeze(skippedUncoveredScopes),
    temporarySourceGaps: Object.freeze(temporarySourceGaps),
  });
}

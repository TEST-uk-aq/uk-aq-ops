import { SaxesParser } from "saxes";

import { parseUkAirObservedAtUtc } from "../../workers/uk_aq_backfill_local/uk_air_timestamp.mjs";
import { normalizeSiteRef } from "./uk_air_black_carbon_source.mjs";

const GML = "http://www.opengis.net/gml/3.2";
const OM = "http://www.opengis.net/om/2.0";
const SWE = "http://www.opengis.net/swe/2.0";
const XLINK = "http://www.w3.org/1999/xlink";
const AQ_VOCAB = "dd.eionet.europa.eu/vocabulary/aq/";
const STATION_BASE = "environment.data.gov.uk/air-quality/so/GB_Station_";
const HOUR_MS = 3_600_000;
const MAX_SERIES_RECORDS = 24 * 367;

export const MAX_ATOM_XML_BYTES = 64 * 1024 * 1024;

export function buildUkAirBlackCarbonAtomUrl({ siteRef, sourceYear }) {
  const site = normalizeSiteRef(siteRef);
  if (!Number.isInteger(sourceYear) || sourceYear < 1900 || sourceYear > 9999) {
    throw new Error("source year must be a four-digit year");
  }
  return `https://uk-air.defra.gov.uk/data/atom-dls/observations/auto/GB_FixedObservations_${sourceYear}_${site}.xml`;
}

function isTag(tag, uri, local) {
  return tag?.uri === uri && tag.local === local;
}

function attribute(tag, local, uri = "") {
  return Object.values(tag.attributes).find((attr) => attr.local === local && attr.uri === uri)?.value;
}

function children(node, uri, local) {
  return node.children.filter((child) => isTag(child.tag, uri, local));
}

function child(node, uri, local, required = true) {
  const matches = children(node, uri, local);
  if (matches.length > 1 || (required && matches.length === 0)) {
    throw new Error(`Unexpected ATOM ${local} element count: ${matches.length}`);
  }
  return matches[0];
}

function leafText(node) {
  if (node.children.length) throw new Error(`Unexpected nested ATOM ${node.tag.local} content`);
  return node.text.join("").trim();
}

function href(node) {
  return attribute(node.tag, "href", XLINK);
}

function officialLink(value, path) {
  return value === `http://${path}` || value === `https://${path}`;
}

function hourUtc(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):00:00(?:\.0+)?(?:Z|\+00:00)$/.exec(value);
  if (!match) throw new Error("ATOM interval is not on a UTC hour");
  return parseUkAirObservedAtUtc(match[1], `${match[2]}:00`);
}

function resultTime(observation) {
  const result = child(observation, OM, "resultTime", false);
  if (!result) return null;
  const value = leafText(child(child(result, GML, "TimeInstant"), GML, "timePosition"));
  const timestamp = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(value) ||
      !Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new Error("Invalid ATOM result time");
  }
  return new Date(timestamp).toISOString();
}

function readSeries(observation, observedProperty, property, request) {
  const array = child(child(observation, OM, "result"), SWE, "DataArray");
  const elementType = child(array, SWE, "elementType");
  const fields = children(child(elementType, SWE, "DataRecord"), SWE, "field");
  const byName = new Map(fields.map((field, index) => [attribute(field.tag, "name"), index]));
  const required = ["StartTime", "EndTime", "Verification", "Validity", "Value"];
  if (byName.size !== fields.length || byName.has(undefined) || required.some((field) => !byName.has(field))) {
    throw new Error("Missing or ambiguous ATOM field declarations");
  }
  const quantity = child(fields[byName.get("Value")], SWE, "Quantity");
  if (!officialLink(attribute(quantity.tag, "definition"), `${AQ_VOCAB}primaryObservation/hour`) ||
      !officialLink(href(child(quantity, SWE, "uom")), "dd.eionet.europa.eu/vocabulary/uom/concentration/ug.m-3")) {
    throw new Error("Unexpected ATOM concentration unit or averaging period");
  }
  const encoding = child(child(array, SWE, "encoding"), SWE, "TextEncoding").tag;
  const tokenSeparator = attribute(encoding, "tokenSeparator");
  const blockSeparator = attribute(encoding, "blockSeparator");
  const decimalSeparator = attribute(encoding, "decimalSeparator");
  if (!tokenSeparator || !blockSeparator || ![".", ","].includes(decimalSeparator) ||
      tokenSeparator.includes(decimalSeparator) || blockSeparator.includes(decimalSeparator) ||
      tokenSeparator.includes(blockSeparator) || blockSeparator.includes(tokenSeparator)) {
    throw new Error("Unsupported ATOM text encoding");
  }
  const countText = leafText(child(child(child(array, SWE, "elementCount"), SWE, "Count"), SWE, "value"));
  const expectedCount = Number(countText);
  if (!/^\d+$/.test(countText) || expectedCount > MAX_SERIES_RECORDS) {
    throw new Error("Invalid ATOM hourly series count");
  }
  const values = leafText(child(array, SWE, "values"));
  const records = values ? values.split(blockSeparator, expectedCount + 2) : [];
  if (records.at(-1)?.trim() === "") records.pop();
  if (expectedCount !== records.length) {
    throw new Error("ATOM declared row count does not match its DataArray");
  }

  const [startIndex, endIndex, verificationIndex, validityIndex, valueIndex] =
    required.map((field) => byName.get(field));
  const seen = new Map();
  const days = new Map();
  const perDayCounts = new Map();
  let provisional = 0;
  let ratified = 0;
  let invalid = 0;
  let zero = 0;
  let first = null;
  let last = null;

  for (const record of records) {
    const cells = record.split(tokenSeparator).map((cell) => cell.trim());
    if (cells.length !== fields.length) throw new Error("Malformed ATOM DataArray record");
    const observedAt = hourUtc(cells[endIndex]);
    const startedAt = hourUtc(cells[startIndex]);
    const startYear = Number(startedAt.slice(0, 4));
    const endYear = Number(observedAt.slice(0, 4));
    if (Date.parse(observedAt) - Date.parse(startedAt) !== HOUR_MS ||
        (startYear !== request.source_year && endYear !== request.source_year)) {
      throw new Error("ATOM record does not span one hour in or across its source year");
    }
    const verification = cells[verificationIndex];
    const validity = cells[validityIndex];
    const valid = ["1", "2", "3"].includes(validity);
    if (!["1", "2", "3"].includes(verification) || (!valid && !["-1", "-99"].includes(validity))) {
      throw new Error("Unrecognised ATOM verification or validity flag");
    }
    const numeric = cells[valueIndex].replace(decimalSeparator, ".");
    const value = numeric === "" ? null : Number(numeric);
    if ((numeric !== "" &&
        (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(numeric) || !Number.isFinite(value))) ||
        (valid && (value === null || value === -99))) {
      throw new Error("Invalid or contradictory ATOM concentration");
    }
    const signature = `${verification}/${validity}/${value}`;
    if (seen.has(observedAt)) {
      if (seen.get(observedAt) !== signature) throw new Error("Conflicting duplicate ATOM hourly record");
      continue;
    }
    seen.set(observedAt, signature);

    const day = observedAt.slice(0, 10);
    const status = verification === "1" ? "R" : "P";
    if (valid) {
      if (status === "R") ratified++;
      else provisional++;
      if (value === 0) zero++;
      if (first === null || observedAt < first) first = observedAt;
      if (last === null || observedAt > last) last = observedAt;
    } else invalid++;
    const coverage = perDayCounts.get(day) || { valid: 0, invalid: 0 };
    coverage[valid ? "valid" : "invalid"]++;
    perDayCounts.set(day, coverage);

    if (day >= request.from_day && day <= request.to_day) {
      const intervals = days.get(day) || new Map();
      intervals.set(Number(observedAt.slice(11, 13)), valid
        ? { observed_at_utc: observedAt, value: value === 0 ? 0 : value, verification_status: status }
        : null);
      days.set(day, intervals);
    }
  }

  return {
    source_property: property,
    observation_id: attribute(observation.tag, "id", GML),
    observed_property_href: href(observedProperty) || null,
    observed_property_title: attribute(observedProperty.tag, "title", XLINK) || null,
    unit: "ug.m-3",
    source_supplied_date: resultTime(observation),
    source_rows: records.length,
    valid_observation_count: provisional + ratified,
    invalid_hour_count: invalid,
    provisional_count: provisional,
    ratified_count: ratified,
    zero_count: zero,
    first_observed_at_utc: first,
    last_observed_at_utc: last,
    per_partition_day_counts: Object.fromEntries([...perDayCounts].sort(([a], [b]) => a.localeCompare(b))),
    days,
  };
}

function readObservation(observation, request, series) {
  const station = children(observation, OM, "parameter")
    .flatMap((parameter) => children(parameter, OM, "NamedValue"))
    .filter((namedValue) => officialLink(href(child(namedValue, OM, "name")), `${AQ_VOCAB}processparameter/Station`));
  if (station.length !== 1 ||
      !officialLink(href(child(station[0], OM, "value")), `${STATION_BASE}${request.eu_site_id}`)) {
    throw new Error(`Missing or contradictory ATOM Station for ${request.uk_air_ref}/${request.site_ref}`);
  }
  const observedProperty = child(observation, OM, "observedProperty");
  const bc = officialLink(href(observedProperty), `${AQ_VOCAB}pollutant/391`);
  const uv = attribute(observedProperty.tag, "title", XLINK) === "U_Violet";
  if (bc && uv) throw new Error("Contradictory ATOM observedProperty identifies both channels");
  const property = bc ? "bc" : uv ? "uv370" : null;
  if (!request.source_properties.includes(property)) return;
  if (series.has(property)) throw new Error(`Ambiguous ATOM ${property} series`);
  if (!attribute(observation.tag, "id", GML)) throw new Error("Missing ATOM observation identity");
  series.set(property, readSeries(observation, observedProperty, property, request));
}

export function parseUkAirBlackCarbonAtom(bytes, request) {
  if (bytes.length === 0 || bytes.length > MAX_ATOM_XML_BYTES) throw new Error("Invalid ATOM XML size");
  const parser = new SaxesParser({ xmlns: true });
  const tags = [];
  const series = new Map();
  let node = null;
  let observationCount = 0;

  parser.on("doctype", () => { throw new Error("ATOM XML must not contain a document type"); });
  parser.on("opentag", (tag) => {
    if (!tags.length && !isTag(tag, GML, "FeatureCollection")) {
      throw new Error("Expected an ATOM GML FeatureCollection");
    }
    if (tags.length >= 80) throw new Error("ATOM XML nesting limit exceeded");
    if (node || isTag(tag, OM, "OM_Observation")) {
      if (!node && (tags.length !== 2 || !isTag(tags[1], GML, "featureMember"))) {
        throw new Error("Unexpected location of ATOM OM_Observation");
      }
      const next = { tag, parent: node, children: [], text: [] };
      if (node) node.children.push(next);
      node = next;
    }
    tags.push(tag);
  });
  const addText = (text) => { if (node) node.text.push(text); };
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.on("closetag", () => {
    tags.pop();
    if (!node) return;
    if (node.parent) {
      node = node.parent;
    } else {
      readObservation(node, request, series);
      observationCount++;
      node = null;
    }
  });
  parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
  if (!observationCount) throw new Error("ATOM XML contains no station observations");
  return series;
}

import { parseUkAirObservedAtUtc } from "../../workers/uk_aq_backfill_local/uk_air_timestamp.mjs";
import {
  UKAIR_BC_PROPERTIES,
  normalizeSiteRef,
  normalizeUkaRef,
} from "./uk_air_black_carbon_source.mjs";

const PROPERTY_CONFIG = Object.freeze({
  bc: Object.freeze({
    filename_token: "BC",
    source_series: "Black Carbon (880 nm)",
  }),
  uv370: Object.freeze({
    filename_token: "U_Violet",
    source_series: "UV Particulate Matter (370 nm)",
  }),
});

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

export function buildUkAirBlackCarbonAnnualUrl({ siteRef, sourceProperty, sourceYear }) {
  const site = normalizeSiteRef(siteRef);
  const property = canonicalProperty(sourceProperty);
  const year = Number(sourceYear);
  if (!Number.isInteger(year) || year < 1900 || year > 9999) {
    throw new Error("source year must be a four-digit year");
  }
  return `https://uk-air.defra.gov.uk/datastore/data_files/site_pol_data/${site}_${PROPERTY_CONFIG[property].filename_token}_${year}.csv`;
}

function parseCsvRecords(text) {
  const records = [];
  let cells = [];
  let cell = "";
  let raw = "";
  let fieldState = "start";
  let recordStartLine = 1;
  let line = 1;
  const finishField = () => {
    cells.push(cell);
    cell = "";
    fieldState = "start";
  };
  const finishRecord = () => {
    finishField();
    if (cells.some((value) => String(value).trim() !== "")) {
      records.push(Object.freeze({
        cells: Object.freeze(cells),
        raw,
        line_number: recordStartLine,
      }));
    }
    cells = [];
    raw = "";
    recordStartLine = line;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (fieldState === "quoted") {
      raw += char;
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          raw += text[++index];
        } else {
          fieldState = "closed";
        }
      } else {
        cell += char;
        if (char === "\n" || (char === "\r" && text[index + 1] !== "\n")) line += 1;
      }
      continue;
    }
    if (char === ",") {
      raw += char;
      finishField();
      continue;
    }
    if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      line += 1;
      finishRecord();
      continue;
    }
    if (fieldState === "closed") {
      // Only explicitly non-semantic horizontal whitespace may follow a closing quote.
      if (char !== " " && char !== "\t") {
        throw new Error(`UK-AIR CSV contains trailing content after a quoted field at line ${line}`);
      }
      raw += char;
      continue;
    }
    if (char === '"') {
      if (fieldState !== "start") {
        throw new Error(`UK-AIR CSV contains a misplaced opening quote at line ${line}`);
      }
      fieldState = "quoted";
      raw += char;
      continue;
    }
    // UK-AIR's raw ## record prefix belongs to the provisional marker, so
    // the date field may itself begin with a quote immediately after it.
    if (cells.length === 0 && fieldState === "start" && raw.trim() === "" &&
        char === "#" && text[index + 1] === "#") {
      raw += "##";
      cell += "##";
      index += 1;
      continue;
    }
    raw += char;
    cell += char;
    // Treat leading horizontal whitespace as non-semantic before a quoted field.
    if (char !== " " && char !== "\t") fieldState = "unquoted";
  }
  if (fieldState === "quoted") throw new Error("UK-AIR CSV contains an unterminated quoted field");
  if (raw || cell || cells.length) finishRecord();
  return records;
}

function normalizeHeader(value) {
  return String(value || "")
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function compactSeriesLabel(value) {
  return normalizeHeader(value)
    .replace(/[µμ]/g, "u")
    .replace(/³/g, "3")
    .replace(/[−–]/g, "-")
    .replace(/\s+/g, " ");
}

function parseSeriesDeclaration(value) {
  const label = compactSeriesLabel(value);
  const definitions = [
    ["bc", /(?:^|\s)black carbon\s*\(\s*880\s*nm\s*\)/],
    ["uv370", /(?:^|\s)uv particulate matter\s*\(\s*370\s*nm\s*\)/],
    ["uvpm", /(?:^|\s)uv particulate matter\s*\(\s*uv\s*-\s*bc\s*\)/],
  ];
  for (const [sourceProperty, pattern] of definitions) {
    const match = pattern.exec(label);
    if (!match) continue;
    return Object.freeze({
      source_property: sourceProperty,
      source_unit: label.slice(match.index + match[0].length).trim(),
    });
  }
  if (/(?:^|\s)(?:black carbon|uv particulate matter)\s*\([^)]*\)/.test(label)) {
    return Object.freeze({ source_property: "unsupported", source_unit: "" });
  }
  return null;
}

function normalizeConcentrationUnit(value) {
  const compact = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[µμ]/g, "u")
    .replace(/³/g, "3")
    .replace(/[−–]/g, "-")
    .replace(/\s+/g, "");
  if (["ug/m3", "ugm-3", "ug/m-3"].includes(compact)) return "ug/m3";
  return compact;
}

function parseFiniteObservation(raw, lineNumber) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  const parsed = Number(value);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(parsed)) {
    throw new Error(`UK-AIR observation is not finite at line ${lineNumber}`);
  }
  return parsed;
}

function rawDateYear(rawDate) {
  const value = String(rawDate || "").trim();
  const dayFirst = value.match(/^\d{1,2}[-/]\d{1,2}[-/](\d{2}|\d{4})$/);
  const iso = value.match(/^(\d{4})-\d{2}-\d{2}$/);
  if (iso) return Number(iso[1]);
  if (!dayFirst) return null;
  return dayFirst[1].length === 2 ? 2000 + Number(dayFirst[1]) : Number(dayFirst[1]);
}

function sourceSuppliedDate(records) {
  for (const record of records) {
    const match = record.cells.join(",").match(/Data supplied by UK-AIR on\s+(.+?)\s*$/i);
    if (match) return match[1].trim();
  }
  return null;
}

function assertStationAttribution(text, ukAirRef) {
  const refs = [...new Set((text.match(/UKA\d{5}/gi) || []).map((value) => value.toUpperCase()))];
  if (refs.length > 0 && (refs.length !== 1 || refs[0] !== ukAirRef)) {
    throw new Error(
      `UK-AIR file station identity contradicts requested ${ukAirRef}: ${refs.join(",")}`,
    );
  }
}

/**
 * Parse one exact pinned annual UK-AIR Black Carbon source object.
 *
 * The parser deliberately accepts only the two contractual source-series
 * identities and derives P/R solely from the documented row prefix.
 */
export function parseUkAirBlackCarbonAnnualCsv({
  bytes,
  sourceProperty,
  sourceYear,
  ukAirRef,
  siteRef,
}) {
  const property = canonicalProperty(sourceProperty);
  const year = Number(sourceYear);
  const canonicalUkaRef = normalizeUkaRef(ukAirRef);
  normalizeSiteRef(siteRef);
  if (!Number.isInteger(year) || year < 1900 || year > 9999) {
    throw new Error("source year must be a four-digit year");
  }
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (body.length === 0) throw new Error("UK-AIR annual CSV is empty");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch (error) {
    throw new Error("UK-AIR annual CSV is not valid UTF-8", { cause: error });
  }
  if (text.includes("\u0000")) throw new Error("UK-AIR annual CSV contains NUL bytes");
  const records = parseCsvRecords(text);
  if (!records.length) throw new Error("UK-AIR annual CSV contains no records");
  const suppliedDate = sourceSuppliedDate(records);
  if (!suppliedDate) throw new Error("UK-AIR source-supplied date declaration is missing");
  if (!records.some((record) => /All Data GMT hour ending/i.test(record.raw))) {
    throw new Error("UK-AIR GMT hour-ending declaration is missing");
  }
  if (!records.some((record) => /Rows beginn?ing\s+##\s+are Provisional/i.test(record.raw))) {
    throw new Error("UK-AIR provisional-row declaration is missing");
  }
  assertStationAttribution(text, canonicalUkaRef);

  const seriesDeclarations = records
    .map((record) => parseSeriesDeclaration(record.cells.join(",")))
    .filter(Boolean);
  if (seriesDeclarations.length !== 1) {
    throw new Error(
      `UK-AIR annual CSV must contain exactly one source-series declaration; found ${seriesDeclarations.length}`,
    );
  }
  const [seriesDeclaration] = seriesDeclarations;
  if (seriesDeclaration.source_property !== property) {
    throw new Error(
      `UK-AIR source-property declaration mismatch for ${property}: ` +
        seriesDeclaration.source_property,
    );
  }
  const normalizedUnit = normalizeConcentrationUnit(seriesDeclaration.source_unit);
  if (normalizedUnit !== "ug/m3") {
    throw new Error(
      `UK-AIR source unit contradicts ug/m3: ${seriesDeclaration.source_unit || "missing"}`,
    );
  }

  const expectedHeader = Object.freeze([
    "date",
    ...Array.from({ length: 24 }, (_, index) => `${String(index + 1).padStart(2, "0")}:00`),
  ]);
  const headerIndexes = records.flatMap((record, index) =>
    normalizeHeader(record.cells[0]) === "date" ? [index] : []
  );
  if (headerIndexes.length !== 1) {
    throw new Error(
      `UK-AIR annual CSV must contain exactly one 24-hour data header; found ${headerIndexes.length}`,
    );
  }
  const headerIndex = headerIndexes[0];
  const actualHeader = records[headerIndex].cells.map(normalizeHeader);
  if (
    actualHeader.length !== expectedHeader.length ||
    actualHeader.some((value, index) => value !== expectedHeader[index])
  ) {
    throw new Error(
      "UK-AIR annual CSV data header must be Date followed by 01:00 through 24:00",
    );
  }

  const rows = [];
  const days = new Map();
  const seenTimestamps = new Set();
  const seenSourceDays = new Set();
  const perDayCounts = new Map();
  let sourceRows = 0;
  let missingCells = 0;
  let provisionalCount = 0;
  let ratifiedCount = 0;
  let zeroCount = 0;
  for (const record of records.slice(headerIndex + 1)) {
    const cells = record.cells.map((cell) => String(cell).trim());
    if (cells.length !== expectedHeader.length) {
      throw new Error(
        `UK-AIR annual CSV data row at line ${record.line_number} must contain 24 hourly cells`,
      );
    }
    const provisional = record.raw.trimStart().startsWith("##");
    const rawDate = cells[0].replace(/^##\s*/, "").trim();
    if (cells[0].startsWith("##") !== provisional) {
      throw new Error(`UK-AIR provisional row marker is malformed at line ${record.line_number}`);
    }
    sourceRows += 1;
    if (rawDateYear(rawDate) !== year) {
      throw new Error(`UK-AIR annual CSV contains a row outside source year ${year}`);
    }
    const sourceDay = parseUkAirObservedAtUtc(rawDate, "01:00").slice(0, 10);
    if (seenSourceDays.has(sourceDay)) {
      throw new Error(`UK-AIR annual CSV contains duplicate source date ${rawDate}`);
    }
    seenSourceDays.add(sourceDay);

    for (let hourIndex = 1; hourIndex <= 24; hourIndex += 1) {
      const observedAtUtc = parseUkAirObservedAtUtc(rawDate, expectedHeader[hourIndex]);
      if (seenTimestamps.has(observedAtUtc)) {
        throw new Error(`UK-AIR annual CSV contains duplicate timestamp ${observedAtUtc}`);
      }
      seenTimestamps.add(observedAtUtc);
      const value = parseFiniteObservation(cells[hourIndex], record.line_number);
      const dayUtc = observedAtUtc.slice(0, 10);
      const hourUtc = Number(observedAtUtc.slice(11, 13));
      if (!days.has(dayUtc)) days.set(dayUtc, new Map());
      if (value === null) {
        missingCells += 1;
        days.get(dayUtc).set(hourUtc, null);
        continue;
      }
      const verificationStatus = provisional ? "P" : "R";
      if (verificationStatus === "P") provisionalCount += 1;
      else ratifiedCount += 1;
      if (Object.is(value, 0) || Object.is(value, -0)) zeroCount += 1;
      perDayCounts.set(dayUtc, (perDayCounts.get(dayUtc) || 0) + 1);
      const row = Object.freeze({
        observed_at_utc: observedAtUtc,
        value: Object.is(value, -0) ? 0 : value,
        verification_status: verificationStatus,
      });
      days.get(dayUtc).set(hourUtc, row);
      rows.push(row);
    }
  }
  rows.sort((left, right) => bytewiseCompare(left.observed_at_utc, right.observed_at_utc));
  const sourceDateDays = [...seenSourceDays].sort(bytewiseCompare);
  return Object.freeze({
    source_property: property,
    source_series: PROPERTY_CONFIG[property].source_series,
    source_year: year,
    source_supplied_date: suppliedDate,
    source_rows: sourceRows,
    valid_observation_count: rows.length,
    missing_cell_count: missingCells,
    invalid_hour_count: missingCells,
    provisional_count: provisionalCount,
    ratified_count: ratifiedCount,
    zero_count: zeroCount,
    source_date_count: sourceDateDays.length,
    first_source_date: sourceDateDays[0] || null,
    last_source_date: sourceDateDays.at(-1) || null,
    source_date_days: Object.freeze(sourceDateDays),
    first_observed_at_utc: rows[0]?.observed_at_utc || null,
    last_observed_at_utc: rows.at(-1)?.observed_at_utc || null,
    per_partition_day_row_counts: Object.freeze(Object.fromEntries(
      [...perDayCounts.entries()].sort(([left], [right]) => bytewiseCompare(left, right)),
    )),
    days,
  });
}


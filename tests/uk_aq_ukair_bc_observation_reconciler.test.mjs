import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  requiredBlackCarbonAnnualSourceYears,
  routeBlackCarbonSelectedScopes,
} from "../scripts/ukair_bc/uk_air_black_carbon_source.mjs";
import {
  buildUkAirBlackCarbonAtomUrl,
  parseUkAirBlackCarbonAtom,
} from "../scripts/ukair_bc/uk_air_black_carbon_atom.mjs";
import {
  buildBackfillYearRanges,
  buildDesiredScopes,
  parseReconcilerArgs,
  planAnnualSourceRequests,
  resolveBlackCarbonMetadata,
  runBlackCarbonObservationReconciler,
  runLockedReconciliation,
} from "../scripts/ukair_bc/uk_aq_ukair_bc_observation_reconciler.mjs";
import {
  currentConnectorManifest,
  filterChangedWriterInputs,
  mergeSelectedTimeseriesRows,
  readCurrentPollutantState,
  writerBatches,
} from "../scripts/ukair_bc/uk_aq_ukair_bc_observation_reconciler_locked.mjs";
import {
  getObservationHistoryGeneration,
} from "../workers/shared/uk_aq_observation_history_generation.mjs";
import {
  buildObservationHistoryExactLeafIndexV3Latest,
} from "../workers/shared/uk_aq_observation_history_exact_leaf_index_v3.mjs";
import {
  OBSERVATION_HISTORY_V3_STEADY_STATE_SOURCES,
  buildObservationHistoryV3SteadyStatePartition,
} from "../workers/shared/uk_aq_observation_history_steady_state_writer_v3.mjs";
import {
  buildHistoryV2ConnectorManifest,
  buildHistoryV2ConnectorManifestKey,
  buildHistoryV2DayManifest,
  buildHistoryV2DayManifestKey,
} from "../workers/shared/uk_aq_r2_history_canonical.mjs";

const TEST_WRITER_GIT_SHA = "2".repeat(40);
const TEST_SCOPE = Object.freeze({
  day_utc: "2026-07-01",
  connector_id: 8,
  pollutant_code: "bc",
});
const ALL_UTC_HOURS = Object.freeze(Array.from({ length: 24 }, (_, hour) => hour));

function blackCarbonCanonicalFixture(rows) {
  const generation = getObservationHistoryGeneration("v3");
  const partition = buildObservationHistoryV3SteadyStatePartition({
    source: OBSERVATION_HISTORY_V3_STEADY_STATE_SOURCES.selectedScopeReconciliation,
    rows,
    scope: TEST_SCOPE,
    targetWriterGitSha: TEST_WRITER_GIT_SHA,
    observationsPrefix: generation.observations_prefix,
    indexRoot: generation.observations_timeseries_index_prefix,
  });
  const connectorKey = buildHistoryV2ConnectorManifestKey(
    generation.observations_prefix,
    TEST_SCOPE.day_utc,
    TEST_SCOPE.connector_id,
  );
  const connector = buildHistoryV2ConnectorManifest({
    domain: "observations",
    dayUtc: TEST_SCOPE.day_utc,
    connectorId: TEST_SCOPE.connector_id,
    manifestKey: connectorKey,
    pollutantManifests: [partition.canonical_pollutant_manifest.payload],
    writerGitSha: TEST_WRITER_GIT_SHA,
    backedUpAtUtc: null,
  });
  const dayKey = buildHistoryV2DayManifestKey(
    generation.observations_prefix,
    TEST_SCOPE.day_utc,
  );
  const day = buildHistoryV2DayManifest({
    domain: "observations",
    dayUtc: TEST_SCOPE.day_utc,
    manifestKey: dayKey,
    connectorManifests: [connector],
    writerGitSha: TEST_WRITER_GIT_SHA,
    backedUpAtUtc: null,
  });
  return { generation, partition, connectorKey, connector, dayKey, day };
}

function manifestBody(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8");
}

function canonicalFixtureObjects(fixture, { day = fixture.day, connector = fixture.connector } = {}) {
  return new Map([
    [fixture.dayKey, manifestBody(day)],
    [fixture.connectorKey, manifestBody(connector)],
    [fixture.partition.canonical_pollutant_manifest.key,
      fixture.partition.canonical_pollutant_manifest.body],
    ...fixture.partition.file_intents.map((intent) => [intent.key, intent.body]),
  ]);
}

function publishedCanonicalAndExactFixtureObjects(fixture) {
  const objects = canonicalFixtureObjects(fixture);
  for (const artifact of fixture.partition.v3_hierarchy.publication_objects) {
    objects.set(artifact.key, Buffer.from(artifact.body));
  }
  const latest = buildObservationHistoryExactLeafIndexV3Latest({
    scopedHierarchies: [fixture.partition.v3_hierarchy],
    indexRoot: fixture.generation.observations_timeseries_index_prefix,
    latestKey: fixture.generation.observations_timeseries_latest_key,
  });
  objects.set(latest.key, Buffer.from(latest.body));
  return objects;
}

function memoryR2(objects) {
  const calls = [];
  const r2 = {
    adapter: {
      headObject: async ({ key }) => {
        calls.push({ operation: "head", key });
        const body = objects.get(key);
        return body === undefined
          ? { exists: false, key }
          : { exists: true, key, bytes: body.byteLength };
      },
      getObject: async ({ key }) => {
        calls.push({ operation: "get", key });
        const body = objects.get(key);
        if (body === undefined) throw new Error(`Unexpected missing test object: ${key}`);
        return { exists: true, key, bytes: body.byteLength, body };
      },
    },
  };
  return { r2, calls };
}

function currentStateArgs(r2, generation) {
  return {
    r2,
    generation,
    scope: TEST_SCOPE,
    dayCache: new Map(),
    connectorCache: new Map(),
    pollutantCache: new Map(),
  };
}

function selectedScopePlan(rows) {
  return {
    target_writer_git_sha: TEST_WRITER_GIT_SHA,
    partitions: [{
      scope: TEST_SCOPE,
      rows,
      selected_timeseries_authority: [{
        timeseries_id: 201,
        authoritative_hours_utc: ALL_UTC_HOURS,
      }],
    }],
    removed_scopes: [],
  };
}

test("Black Carbon ATOM routing is exact and year-boundary selection reuses the shared helper", () => {
  assert.equal(
    buildUkAirBlackCarbonAtomUrl({ siteRef: "SHUN", sourceYear: 2026 }),
    "https://uk-air.defra.gov.uk/data/atom-dls/observations/auto/GB_FixedObservations_2026_SHUN.xml",
  );
  assert.deepEqual(requiredBlackCarbonAnnualSourceYears(["2020-01-01"]).years, [2019, 2020]);
});

test("metadata resolution uses ukair_bc identities and the authoritative site_ref bridge", async () => {
  const calls = [];
  const responses = [
    { rows: [{ id: 8, connector_code: "ukair_bc" }] },
    { rows: [{
      station_id: "101",
      uk_air_ref: "UKA01055",
      service_ref: "ukair_bc",
      bridge_uk_air_ref: "UKA01055",
      site_ref: "SHUN",
      raw_payload: {
        catalogue_row: { "UK-AIR ID": "UKA01055", "EU Site ID": "GB1497A" },
        supporting_files: {},
      },
    }] },
    { rows: [{
      timeseries_id: 201,
      station_id: "101",
      connector_id: 8,
      service_ref: "ukair_bc",
      timeseries_ref: "UKA01055:bc",
      uom: "ug/m3",
      pollutant_code: "bc",
    }, {
      timeseries_id: 202,
      station_id: "101",
      connector_id: 8,
      service_ref: "ukair_bc",
      timeseries_ref: "UKA01055:uv370",
      uom: "ug/m3",
      pollutant_code: "uv370",
    }] },
  ];
  const metadata = await resolveBlackCarbonMetadata({
    query: async (sql, params) => {
      calls.push({ sql, params });
      return responses.shift();
    },
  }, {
    stationRefs: ["UKA01055"],
    properties: ["bc", "uv370"],
  });

  assert.deepEqual(calls[0].params, ["ukair_bc"]);
  assert.match(calls[1].sql, /uk_aq_raw\.ukair_bc_station_refs/);
  assert.equal(metadata.connector_id, 8);
  const acquisition = planAnnualSourceRequests({
    metadata,
    properties: ["bc", "uv370"],
    requiredYears: [2026],
    fromDay: TEST_SCOPE.day_utc,
    toDay: TEST_SCOPE.day_utc,
    sourceFormat: "xml",
  });
  assert.equal(acquisition.requests.length, 1);
  assert.deepEqual(acquisition.requests[0].source_properties, ["bc", "uv370"]);
  assert.equal(acquisition.requests[0].eu_site_id, "GB1497A");
  assert.equal(
    acquisition.requests[0].source_url,
    "https://uk-air.defra.gov.uk/data/atom-dls/observations/auto/GB_FixedObservations_2026_SHUN.xml",
  );
});

test("selected scope routing sends rows to replacement, conclusive empty to removal, and blocks failures", () => {
  const canonicalRow = {
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 0,
    verification_status: "R",
  };
  const routed = routeBlackCarbonSelectedScopes([{
    day_utc: "2026-07-01",
    connector_id: 8,
    pollutant_code: "bc",
    rows: [canonicalRow],
    selected_timeseries_authority: [{
      timeseries_id: 201,
      authoritative_hours_utc: ALL_UTC_HOURS,
    }],
    conclusive: true,
  }, {
    day_utc: "2026-07-01",
    connector_id: 8,
    pollutant_code: "uv370",
    rows: [],
    selected_timeseries_authority: [{
      timeseries_id: 202,
      authoritative_hours_utc: ALL_UTC_HOURS,
    }],
    conclusive: true,
  }, {
    day_utc: "2026-07-02",
    connector_id: 8,
    pollutant_code: "bc",
    rows: [],
    blocked_reason: "source unavailable",
  }]);

  assert.deepEqual(routed.partitions, [{
    scope: { day_utc: "2026-07-01", connector_id: 8, pollutant_code: "bc" },
    rows: [canonicalRow],
    selected_timeseries_authority: [{
      timeseries_id: 201,
      authoritative_hours_utc: ALL_UTC_HOURS,
    }],
  }]);
  assert.deepEqual(routed.removedScopes, [
    {
      scope: { day_utc: "2026-07-01", connector_id: 8, pollutant_code: "uv370" },
      selected_timeseries_authority: [{
        timeseries_id: 202,
        authoritative_hours_utc: ALL_UTC_HOURS,
      }],
    },
  ]);
  assert.deepEqual(routed.blockedScopes, [{
    day_utc: "2026-07-02",
    connector_id: 8,
    pollutant_code: "bc",
    blocked_reason: "source unavailable",
  }]);
});

test("station-narrowed reconciliation preserves unselected canonical peer rows", () => {
  const common = {
    connector_id: 8,
    station_id: 101,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    verification_status: "R",
  };
  const finalRows = mergeSelectedTimeseriesRows({
    currentRows: [{ ...common, timeseries_id: 201, value: 1 }, {
      ...common,
      station_id: 102,
      timeseries_id: 202,
      value: 2,
    }],
    desiredRows: [],
    selectedTimeseriesAuthority: [{
      timeseries_id: 201,
      authoritative_hours_utc: ALL_UTC_HOURS,
    }],
  });

  assert.deepEqual(finalRows, [{
    ...common,
    station_id: 102,
    timeseries_id: 202,
    value: 2,
  }]);
});

test("day authority omission ignores an orphan connector and its unselected station rows", async () => {
  const stationA = {
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 1,
    verification_status: "R",
  };
  const stationB = {
    ...stationA,
    station_id: 102,
    timeseries_id: 202,
    value: 2,
  };
  const fixture = blackCarbonCanonicalFixture([stationA, stationB]);
  const emptyDay = buildHistoryV2DayManifest({
    domain: "observations",
    dayUtc: TEST_SCOPE.day_utc,
    manifestKey: fixture.dayKey,
    connectorManifests: [],
    writerGitSha: TEST_WRITER_GIT_SHA,
    backedUpAtUtc: null,
  });
  const { r2, calls } = memoryR2(canonicalFixtureObjects(fixture, { day: emptyDay }));

  const current = await readCurrentPollutantState(
    currentStateArgs(r2, fixture.generation),
  );
  assert.equal(current.connector, null);
  assert.deepEqual(current.rows, []);
  assert.equal(calls.some((call) => call.key === fixture.connectorKey), false);

  const desiredA = { ...stationA, value: 3 };
  assert.deepEqual(mergeSelectedTimeseriesRows({
    currentRows: current.rows,
    desiredRows: [desiredA],
    selectedTimeseriesAuthority: [{
      timeseries_id: stationA.timeseries_id,
      authoritative_hours_utc: ALL_UTC_HOURS,
    }],
  }), [desiredA]);
});

test("day-selected connector identity mismatch fails closed", async () => {
  const selected = blackCarbonCanonicalFixture([{
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 1,
    verification_status: "R",
  }]);
  const staleBody = blackCarbonCanonicalFixture([{
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 9,
    verification_status: "R",
  }]);
  assert.notEqual(selected.connector.manifest_hash, staleBody.connector.manifest_hash);
  const { r2 } = memoryR2(canonicalFixtureObjects(selected, {
    connector: staleBody.connector,
  }));

  await assert.rejects(
    () => currentConnectorManifest({
      r2,
      generation: selected.generation,
      scope: TEST_SCOPE,
      cache: new Map(),
      dayCache: new Map(),
    }),
    /Canonical day connector identity is stale/,
  );
});

test("valid day-selected connector preserves an unselected station peer", async () => {
  const stationA = {
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 1,
    verification_status: "R",
  };
  const stationB = {
    ...stationA,
    station_id: 102,
    timeseries_id: 202,
    value: 2,
  };
  const fixture = blackCarbonCanonicalFixture([stationA, stationB]);
  const { r2 } = memoryR2(canonicalFixtureObjects(fixture));

  const current = await readCurrentPollutantState(
    currentStateArgs(r2, fixture.generation),
  );
  assert.equal(current.connector.manifest_hash, fixture.connector.manifest_hash);
  assert.deepEqual(mergeSelectedTimeseriesRows({
    currentRows: current.rows,
    desiredRows: [{ ...stationA, value: 3 }],
    selectedTimeseriesAuthority: [{
      timeseries_id: stationA.timeseries_id,
      authoritative_hours_utc: ALL_UTC_HOURS,
    }],
  }), [{ ...stationA, value: 3 }, stationB]);
});

test("ATOM omitted intervals and series cannot delete canonical observations", async () => {
  const day = TEST_SCOPE.day_utc;
  const station = {
    station_id: 101,
    uk_air_ref: "UKA01055",
    site_ref: "SHUN",
    raw_payload: { catalogue_row: { "UK-AIR ID": "UKA01055", "EU Site ID": "GB1497A" } },
    timeseries: new Map([
      ["bc", { timeseries_id: 201 }],
      ["uv370", { timeseries_id: 202 }],
    ]),
  };
  const metadata = { connector_id: TEST_SCOPE.connector_id, selected_stations: [station] };
  const properties = ["bc", "uv370"];
  const acquisitionPlan = planAnnualSourceRequests({
    metadata, properties, requiredYears: [2026], fromDay: day, toDay: day,
    sourceFormat: "xml",
  });
  const request = acquisitionPlan.requests[0];
  const bytes = Buffer.from(`
<g:FeatureCollection xmlns:g="http://www.opengis.net/gml/3.2" xmlns:o="http://www.opengis.net/om/2.0"
    xmlns:s="http://www.opengis.net/swe/2.0" xmlns:x="http://www.w3.org/1999/xlink">
  <g:featureMember><o:OM_Observation g:id="bc">
    <o:parameter><o:NamedValue>
      <o:name x:href="http://dd.eionet.europa.eu/vocabulary/aq/processparameter/Station"/>
      <o:value x:href="http://environment.data.gov.uk/air-quality/so/GB_Station_GB1497A"/>
    </o:NamedValue></o:parameter>
    <o:observedProperty x:href="http://dd.eionet.europa.eu/vocabulary/aq/pollutant/391"/>
    <o:result><s:DataArray>
      <s:elementCount><s:Count><s:value>1</s:value></s:Count></s:elementCount>
      <s:elementType><s:DataRecord>
        <s:field name="EndTime"/><s:field name="Value">
          <s:Quantity definition="http://dd.eionet.europa.eu/vocabulary/aq/primaryObservation/hour">
            <s:uom x:href="http://dd.eionet.europa.eu/vocabulary/uom/concentration/ug.m-3"/>
          </s:Quantity>
        </s:field><s:field name="StartTime"/><s:field name="Verification"/><s:field name="Validity"/>
      </s:DataRecord></s:elementType>
      <s:encoding><s:TextEncoding decimalSeparator="." tokenSeparator="," blockSeparator="@@"/></s:encoding>
      <s:values>${day}T02:00:00Z,-99,${day}T01:00:00Z,2,-1</s:values>
    </s:DataArray></o:result>
  </o:OM_Observation></g:featureMember>
</g:FeatureCollection>`);
  const parsed = parseUkAirBlackCarbonAtom(bytes, request);
  const routed = buildDesiredScopes({
    days: [day],
    properties,
    metadata,
    requiredYearsByDay: new Map([[day, [2026]]]),
    acquisitionPlan,
    acquiredSources: [{ ...request, status: "pinned", parse_status: "parsed", parsed }],
  });
  assert.deepEqual(routed.partitions, []);
  assert.deepEqual(routed.blockedScopes, []);
  assert.deepEqual(routed.removedScopes, [{
    scope: TEST_SCOPE,
    selected_timeseries_authority: [{ timeseries_id: 201, authoritative_hours_utc: [2] }],
  }]);
  assert.deepEqual(routed.skippedUncoveredScopes.map((scope) => scope.pollutant_code), ["uv370"]);
  assert.equal(routed.invalidSelectedHourCount, 1);

  const existing = [0, 2, 3].map((hour) => ({
    connector_id: TEST_SCOPE.connector_id,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: `${day}T0${hour}:00:00.000Z`,
    value: hour,
    verification_status: "R",
  }));
  const fixture = blackCarbonCanonicalFixture(existing);
  const { r2 } = memoryR2(publishedCanonicalAndExactFixtureObjects(fixture));
  const filtered = await filterChangedWriterInputs({
    plan: {
      target_writer_git_sha: TEST_WRITER_GIT_SHA,
      partitions: routed.partitions,
      removed_scopes: routed.removedScopes,
    },
    r2,
    generation: fixture.generation,
  });
  assert.deepEqual(filtered.removedScopes, []);
  assert.deepEqual(filtered.partitions[0].rows, [existing[0], existing[2]]);
});

test("explicitly selected absence removes an empty scope through the protected writer", async () => {
  const currentRow = {
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 4,
    verification_status: "R",
  };
  const fixture = blackCarbonCanonicalFixture([currentRow]);
  const { r2 } = memoryR2(publishedCanonicalAndExactFixtureObjects(fixture));
  const filtered = await filterChangedWriterInputs({
    plan: {
      target_writer_git_sha: TEST_WRITER_GIT_SHA,
      partitions: [],
      removed_scopes: [{
        scope: TEST_SCOPE,
        selected_timeseries_authority: [{
          timeseries_id: 201,
          authoritative_hours_utc: ALL_UTC_HOURS,
        }],
      }],
    },
    r2,
    generation: fixture.generation,
  });

  assert.deepEqual(filtered.partitions, []);
  assert.deepEqual(filtered.removedScopes, [TEST_SCOPE]);
  assert.deepEqual(filtered.unchangedScopes, []);
});

test("an identical selected-scope lifecycle is a no-op when canonical and exact-v3 bodies match", async () => {
  const selectedRow = {
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 1,
    verification_status: "R",
  };
  const peerRow = {
    ...selectedRow,
    station_id: 102,
    timeseries_id: 202,
    value: 2,
  };
  const fixture = blackCarbonCanonicalFixture([selectedRow, peerRow]);
  const { r2 } = memoryR2(publishedCanonicalAndExactFixtureObjects(fixture));

  const filtered = await filterChangedWriterInputs({
    plan: selectedScopePlan([selectedRow]),
    r2,
    generation: fixture.generation,
  });

  assert.deepEqual(filtered.partitions, []);
  assert.deepEqual(filtered.removedScopes, []);
  assert.deepEqual(filtered.unchangedScopes, [{ ...TEST_SCOPE, status: "unchanged" }]);
  assert.deepEqual(filtered.scopeComparisonDiagnostics, [{
    ...TEST_SCOPE,
    category: "unchanged",
    comparison_stage: "complete",
  }]);
  assert.deepEqual(writerBatches(filtered), []);
});

test("changed selected canonical rows remain eligible for reconciliation", async () => {
  const currentRow = {
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 1,
    verification_status: "R",
  };
  const fixture = blackCarbonCanonicalFixture([currentRow]);
  const { r2 } = memoryR2(publishedCanonicalAndExactFixtureObjects(fixture));

  const filtered = await filterChangedWriterInputs({
    plan: selectedScopePlan([{ ...currentRow, value: 3 }]),
    r2,
    generation: fixture.generation,
  });

  assert.equal(filtered.partitions.length, 1);
  assert.deepEqual(filtered.unchangedScopes, []);
  assert.equal(filtered.scopeComparisonDiagnostics[0].category, "canonical_physical_mismatch");
  assert.equal(filtered.scopeComparisonDiagnostics[0].comparison_stage, "canonical_physical");
  assert.ok(writerBatches(filtered).length > 0);
});

test("correct canonical rows with a corrupt exact-v3 publication object remain eligible for reconciliation", async () => {
  const currentRow = {
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 1,
    verification_status: "R",
  };
  const fixture = blackCarbonCanonicalFixture([currentRow]);
  const objects = publishedCanonicalAndExactFixtureObjects(fixture);
  const corruptLeaf = fixture.partition.v3_hierarchy.publication_objects.find(
    (artifact) => artifact.kind === "observation_history_index_v3_exact_leaf",
  );
  assert.ok(corruptLeaf);
  const corruptBody = Buffer.from(objects.get(corruptLeaf.key));
  corruptBody[0] = corruptBody[0] === 0x7b ? 0x5b : 0x7b;
  objects.set(corruptLeaf.key, corruptBody);
  const { r2 } = memoryR2(objects);

  const filtered = await filterChangedWriterInputs({
    plan: selectedScopePlan([currentRow]),
    r2,
    generation: fixture.generation,
  });

  assert.equal(filtered.partitions.length, 1);
  assert.deepEqual(filtered.unchangedScopes, []);
  assert.deepEqual(filtered.scopeComparisonDiagnostics, [{
    ...TEST_SCOPE,
    category: "exact_publication_object_mismatch",
    comparison_stage: "exact_publication_object",
    key: corruptLeaf.key,
    expected: {
      key: corruptLeaf.key,
      byte_size: corruptLeaf.byte_size,
      sha256: corruptLeaf.sha256,
    },
    actual: {
      key: corruptLeaf.key,
      byte_size: corruptBody.byteLength,
      sha256: createHash("sha256").update(corruptBody).digest("hex"),
    },
  }]);
  assert.ok(writerBatches(filtered).length > 0);
});

test("missing day authority treats the connector as absent without probing its stale object", async () => {
  const fixture = blackCarbonCanonicalFixture([{
    connector_id: 8,
    station_id: 101,
    timeseries_id: 201,
    pollutant_code: "bc",
    observed_at_utc: "2026-07-01T01:00:00.000Z",
    value: 1,
    verification_status: "R",
  }]);
  const objects = canonicalFixtureObjects(fixture);
  objects.delete(fixture.dayKey);
  const { r2, calls } = memoryR2(objects);

  const current = await readCurrentPollutantState(
    currentStateArgs(r2, fixture.generation),
  );
  assert.equal(current.connector, null);
  assert.deepEqual(current.rows, []);
  assert.equal(calls.some((call) => call.key === fixture.connectorKey), false);
  assert.deepEqual(calls, [{ operation: "head", key: fixture.dayKey }]);
});

test("the shared selected-scope target writer accepts canonical bc and uv370 rows", () => {
  for (const [index, pollutantCode] of ["bc", "uv370"].entries()) {
    const built = buildObservationHistoryV3SteadyStatePartition({
      source: OBSERVATION_HISTORY_V3_STEADY_STATE_SOURCES.selectedScopeReconciliation,
      rows: [{
        connector_id: 8,
        station_id: 101,
        timeseries_id: 201 + index,
        pollutant_code: pollutantCode,
        observed_at_utc: `2026-07-01T0${index + 1}:00:00.000Z`,
        value: index,
        verification_status: index === 0 ? "R" : "P",
      }],
      scope: {
        day_utc: "2026-07-01",
        connector_id: 8,
        pollutant_code: pollutantCode,
      },
      targetWriterGitSha: "2".repeat(40),
    });
    assert.equal(built.scope.pollutant_code, pollutantCode);
    assert.equal(built.target_metadata.row_count, 1);
    assert.deepEqual(built.target_metadata.observation_content_hash_columns, [
      "connector_id",
      "station_id",
      "timeseries_id",
      "pollutant_code",
      "observed_at_utc",
      "value",
      "verification_status",
    ]);
  }
});

test("apply wiring enters the existing global-lock coordinator and protected child", async () => {
  let invocation = null;
  const code = await runLockedReconciliation({
    planPath: "/tmp/ukair-bc-plan.json",
    planSha256: "a".repeat(64),
    runId: "ukair-bc-test-run",
    env: { UK_AQ_ENV_NAME: "TEST" },
    spawnImpl: async (command, args, options) => {
      invocation = { command, args, options };
      return 0;
    },
  });

  assert.equal(code, 0);
  assert.equal(invocation.command, process.execPath);
  assert.match(invocation.args[0], /uk_aq_with_observations_global_operation_lock\.mjs$/);
  assert.deepEqual(invocation.args.slice(1, 6), [
    "--owner",
    "ukair_bc_observation_reconciler",
    "--run-id",
    "ukair-bc-test-run",
    "--",
  ]);
  assert.match(invocation.args[7], /uk_aq_ukair_bc_observation_reconciler_locked\.mjs$/);
  assert.equal(invocation.options.env.UK_AQ_ENV_NAME, "TEST");
});

test("daily CLI derives a configurable recent horizon without selecting the full backfill", () => {
  const args = parseReconcilerArgs([
    "--mode", "daily",
    "--environment", "TEST",
    "--horizon-days", "3",
    "--property", "bc,uv370",
  ], { now: new Date("2026-12-20T12:00:00.000Z") });
  assert.equal(args.fromDay, "2026-12-17");
  assert.equal(args.toDay, "2026-12-19");
  assert.deepEqual(args.properties, ["bc", "uv370"]);
  assert.equal(args.apply, false);
  assert.equal(args.environment, "TEST");
  assert.throws(() => parseReconcilerArgs(["--mode", "daily"]),
    /--environment must explicitly be TEST or LIVE/);
});

test("backfill year selection starts at 2020 and bounds a partial final year", () => {
  assert.deepEqual(buildBackfillYearRanges("2022-12-31"), [
    { year: 2020, from_day: "2020-01-01", to_day: "2020-12-31" },
    { year: 2021, from_day: "2021-01-01", to_day: "2021-12-31" },
    { year: 2022, from_day: "2022-01-01", to_day: "2022-12-31" },
  ]);
  assert.deepEqual(buildBackfillYearRanges("2026-09-23").at(-1), {
    year: 2026,
    from_day: "2026-01-01",
    to_day: "2026-09-23",
  });
  assert.ok(buildBackfillYearRanges("2026-09-23").every(
    (range) => range.from_day >= "2020-01-01",
  ));
});

function successfulBackfillChildReport(reportPath, overrides = {}) {
  return {
    ok: true,
    environment: "TEST",
    report_path: reportPath,
    selected_stations: ["UKA00001"],
    source_files_successfully_pinned: 2,
    failed_blocked_scope_count: 0,
    non_empty_replacement_scope_count: 1,
    explicit_removal_scope_count: 0,
    unchanged_no_op_scope_count: 1,
    r2_changed_scope_count: 0,
    final_status: "dry_run_completed",
    ...overrides,
  };
}

const TEST_RECONCILER_ENV = Object.freeze({
  UK_AQ_ENV_NAME: "TEST",
  SUPABASE_URL: "https://testproject.supabase.co",
  SUPABASE_DB_URL: "postgresql://postgres.testproject:unused@aws-1-eu-west-1.pooler.supabase.com:5432/postgres",
});

test("backfill dry-run processes bounded years sequentially with identical narrowing", async (t) => {
  const evidenceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "uk-aq-bc-backfill-dry-"));
  t.after(async () => await fs.rm(evidenceRoot, { recursive: true, force: true }));
  const calls = [];
  let active = 0;
  let maximumActive = 0;
  const result = await runBlackCarbonObservationReconciler({
    argv: [
      "--mode", "backfill",
      "--source", "xml",
      "--environment", "TEST",
      "--to", "2022-06-30",
      "--station", "UKA00001",
      "--property", "uv370,bc",
      "--dry-run",
      "--download-concurrency", "3",
      "--download-timeout-ms", "45000",
      "--download-retries", "2",
      "--run-id", "backfill-dry-test",
      "--evidence-root", evidenceRoot,
    ],
    env: TEST_RECONCILER_ENV,
    now: new Date("2022-07-01T12:00:00.000Z"),
    clock: () => new Date("2022-07-01T12:01:00.000Z"),
    runBackfillYear: async (input) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      calls.push(input);
      await Promise.resolve();
      active -= 1;
      return {
        code: 0,
        report: successfulBackfillChildReport(input.reportPath),
        report_read_error: null,
      };
    },
  });

  assert.equal(maximumActive, 1);
  assert.deepEqual(calls.map((call) => call.range), [
    { year: 2020, from_day: "2020-01-01", to_day: "2020-12-31" },
    { year: 2021, from_day: "2021-01-01", to_day: "2021-12-31" },
    { year: 2022, from_day: "2022-01-01", to_day: "2022-06-30" },
  ]);
  for (const call of calls) {
    assert.deepEqual(call.childArgv.slice(0, 8), [
      "--mode", "range", "--source", "xml",
      "--from", call.range.from_day, "--to", call.range.to_day,
    ]);
    assert.equal(call.childArgv[call.childArgv.indexOf("--environment") + 1], "TEST");
    assert.ok(call.childArgv.includes("--dry-run"));
    assert.equal(call.childArgv[call.childArgv.indexOf("--station") + 1], "UKA00001");
    assert.equal(call.childArgv[call.childArgv.indexOf("--property") + 1], "bc,uv370");
    assert.equal(call.childArgv[call.childArgv.indexOf("--download-concurrency") + 1], "3");
    assert.equal(call.childArgv[call.childArgv.indexOf("--download-timeout-ms") + 1], "45000");
    assert.equal(call.childArgv[call.childArgv.indexOf("--download-retries") + 1], "2");
  }
  assert.equal(result.report.ok, true);
  assert.deepEqual(result.report.years_completed, [2020, 2021, 2022]);
  assert.deepEqual(result.report.years_failed, []);
  assert.deepEqual(result.report.years_not_attempted, []);
  assert.equal(result.report.current_or_failed_year, null);
});

test("backfill apply starts one independently protected range child per year", async (t) => {
  const evidenceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "uk-aq-bc-backfill-apply-"));
  t.after(async () => await fs.rm(evidenceRoot, { recursive: true, force: true }));
  const calls = [];
  const result = await runBlackCarbonObservationReconciler({
    argv: [
      "--mode", "backfill",
      "--source", "xml",
      "--environment", "TEST",
      "--to", "2021-12-31",
      "--apply",
      "--run-id", "backfill-apply-test",
      "--evidence-root", evidenceRoot,
    ],
    env: TEST_RECONCILER_ENV,
    now: new Date("2022-01-01T12:00:00.000Z"),
    runBackfillYear: async (input) => {
      calls.push(input);
      return {
        code: 0,
        report: successfulBackfillChildReport(input.reportPath, {
          final_status: "protected_r2_phase_completed",
        }),
        report_read_error: null,
      };
    },
  });

  assert.equal(result.report.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.childArgv.includes("--apply")));
  assert.ok(calls.every((call) => call.childArgv[1] === "range"));
  assert.notEqual(calls[0].reportPath, calls[1].reportPath);
  assert.match(calls[0].reportPath, /years\/year-2020\/report\.json$/);
  assert.match(calls[1].reportPath, /years\/year-2021\/report\.json$/);
});

test("backfill failure stops later years and records completed, failed and unattempted state", async (t) => {
  const evidenceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "uk-aq-bc-backfill-fail-"));
  t.after(async () => await fs.rm(evidenceRoot, { recursive: true, force: true }));
  const attempted = [];
  const result = await runBlackCarbonObservationReconciler({
    argv: [
      "--mode", "backfill",
      "--source", "xml",
      "--environment", "TEST",
      "--to", "2022-12-31",
      "--dry-run",
      "--run-id", "backfill-failure-test",
      "--evidence-root", evidenceRoot,
    ],
    env: TEST_RECONCILER_ENV,
    now: new Date("2023-01-01T12:00:00.000Z"),
    runBackfillYear: async (input) => {
      attempted.push(input.year);
      if (input.year === 2021) {
        return {
          code: 1,
          report: successfulBackfillChildReport(input.reportPath, {
            ok: false,
            failed_blocked_scope_count: 1,
            final_status: "dry_run_completed_with_blocked_scopes",
          }),
          report_read_error: null,
        };
      }
      return {
        code: 0,
        report: successfulBackfillChildReport(input.reportPath),
        report_read_error: null,
      };
    },
  });

  assert.deepEqual(attempted, [2020, 2021]);
  assert.equal(result.report.ok, false);
  assert.equal(result.report.final_status, "failed_year_reconciliation");
  assert.deepEqual(result.report.years_completed, [2020]);
  assert.deepEqual(result.report.years_failed, [2021]);
  assert.deepEqual(result.report.years_not_attempted, [2022]);
  assert.equal(result.report.current_or_failed_year, 2021);
  assert.deepEqual(result.report.per_year_results.map((entry) => entry.status), [
    "completed", "failed", "not_attempted",
  ]);
  assert.equal(result.report.per_year_results[0].unchanged_no_op_scope_count, 1);
  assert.equal(result.report.per_year_results[0].r2_changed_scope_count, 0);
  const persisted = JSON.parse(await fs.readFile(result.report.report_path, "utf8"));
  assert.deepEqual(persisted.years_not_attempted, [2022]);
});

test("a new backfill run still attempts an already canonical year and preserves child no-op results", async (t) => {
  const evidenceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "uk-aq-bc-backfill-rerun-"));
  t.after(async () => await fs.rm(evidenceRoot, { recursive: true, force: true }));
  const attempted = [];
  for (const runId of ["backfill-first-run", "backfill-second-run"]) {
    const result = await runBlackCarbonObservationReconciler({
      argv: [
        "--mode", "backfill",
        "--source", "xml",
        "--environment", "TEST",
        "--to", "2020-12-31",
        "--apply",
        "--run-id", runId,
        "--evidence-root", evidenceRoot,
      ],
      env: TEST_RECONCILER_ENV,
      now: new Date("2021-01-01T12:00:00.000Z"),
      runBackfillYear: async (input) => {
        attempted.push({ runId, year: input.year });
        return {
          code: 0,
          report: successfulBackfillChildReport(input.reportPath, {
            final_status: "protected_r2_phase_completed",
          }),
          report_read_error: null,
        };
      },
    });
    assert.equal(result.report.ok, true);
    assert.equal(result.report.per_year_results[0].unchanged_no_op_scope_count, 1);
    assert.equal(result.report.per_year_results[0].r2_changed_scope_count, 0);
  }
  assert.deepEqual(attempted, [
    { runId: "backfill-first-run", year: 2020 },
    { runId: "backfill-second-run", year: 2020 },
  ]);
});

test("the Black Carbon workflow generates artifact-safe run directory names", async () => {
  const workflow = await fs.readFile(new URL(
    "../.github/workflows/uk_aq_ukair_bc_observation_reconciliation.yml",
    import.meta.url,
  ), "utf8");
  assert.ok(workflow.includes(
    "--run-id \"ukair-bc-gha-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}\"",
  ));
  assert.ok(!workflow.includes("ukair-bc-gha:${GITHUB_RUN_ID}:${GITHUB_RUN_ATTEMPT}"));
});

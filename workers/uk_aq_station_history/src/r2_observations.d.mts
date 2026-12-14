type ReadBudget = {
  pageLimit: number;
  pagesUsed: number;
  rowLimit: number;
  rowsUsed: number;
  rowExhausted: boolean;
};

export function createStationHistoryV3ReadBudget(options?: { pageLimit?: number; rowLimit?: number }): ReadBudget;

export function readR2Observations(options: {
  env: {
    UK_AQ_R2_HISTORY_VERSION: "v2" | "v3";
    UK_AQ_OBSERVS_HISTORY_R2_API_URL?: string;
    UK_AQ_EDGE_UPSTREAM_SECRET?: string;
  };
  identity: { timeseriesId: number; connectorId: number; stationId: number; pollutant: string };
  startMs: number;
  endMs: number;
  limit?: number;
  readBudget?: ReadBudget;
}): Promise<{
  rows: { observed_at: string; value: number; source: "r2" }[];
  response_complete: boolean;
}>;

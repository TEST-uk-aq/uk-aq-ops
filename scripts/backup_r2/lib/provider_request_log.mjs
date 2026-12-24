// Counts the provider requests of a combined retirement APPLY across its processes.
// One line is appended before each attempt, so the counts survive a failed or killed
// run. Nothing is recorded unless the log variable is set. Only request categories are
// written: never paths, keys, query strings, headers or credentials.
import fs from "node:fs";

export const PROVIDER_REQUEST_LOG_ENV = "UK_AQ_PROVIDER_REQUEST_LOG";

function record(channel, operation) {
  const file = process.env[PROVIDER_REQUEST_LOG_ENV];
  if (!file) return;
  // Counting must never change the outcome of the operation being counted.
  try { fs.appendFileSync(file, `${channel}\t${operation}\n`); }
  catch { console.error("Provider request log append failed; request counts are incomplete"); }
}

export function recordRcloneInvocation(args) {
  const remotes = args.map(value => /^(uk_aq_r2|uk_aq_dropbox):/.exec(String(value))?.[1]).filter(Boolean);
  record("rclone_invocations", `${args[0]} ${remotes.join(">") || "local"}`);
}

function recordHttpRequest(input, init) {
  const url = new URL(input?.url ?? input);
  const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
  if (/(^|\.)(dropboxapi|dropbox)\.com$/.test(url.hostname)) return record("dropbox_http", url.pathname);
  if (/(^|\.)r2\.cloudflarestorage\.com$/.test(url.hostname)) {
    const kind = url.searchParams.has("list-type") ? " list" : url.searchParams.has("delete") ? " batch-delete" : "";
    return record("r2_http", `${method}${kind}`);
  }
  record("other_http", method);
}

let installed = false;
// Wraps global fetch once. Call from a process entry point, before its first request.
export function installProviderRequestCounting() {
  if (installed) return;
  installed = true;
  const original = globalThis.fetch;
  globalThis.fetch = function countedFetch(input, init) {
    if (process.env[PROVIDER_REQUEST_LOG_ENV]) {
      try { recordHttpRequest(input, init); }
      catch { console.error("Provider request could not be classified; request counts are incomplete"); }
    }
    return original.call(this, input, init);
  };
}

export function summariseProviderRequests(file) {
  const summary = Object.fromEntries(["r2_http", "dropbox_http", "other_http", "rclone_invocations"]
    .map(channel => [channel, { total: 0, by_operation: {} }]));
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  for (const line of text.split("\n")) {
    const [channel, operation] = line.split("\t");
    if (!summary[channel] || !operation) continue;
    summary[channel].total += 1;
    summary[channel].by_operation[operation] = (summary[channel].by_operation[operation] ?? 0) + 1;
  }
  return { ...summary,
    basis: "Attempts, including retries and failures. rclone_invocations counts rclone commands; " +
      "the provider requests made inside rclone are not visible and are not included in the HTTP totals." };
}

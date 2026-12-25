(() => {
  "use strict";

  const SOURCES = ["standard", "detailed"];
  const MONEY = ["gross_cost_micros", "credit_micros", "net_cost_micros"];
  const DIMENSIONS = ["project", "service", "sku", "resource"];
  const SPECIAL = {
    "secret-manager": "Secret Manager", bigquery: "BigQuery", "cloud-pubsub": "Cloud Pub/Sub",
    "cloud-logging": "Cloud Logging", unassigned: "Unassigned resource", withheld: "Withheld resources",
    account: "Account-level charges", "account-unassigned": "Account-level charges · unassigned resource",
    "account-withheld": "Account-level charges · withheld resource", total: "Total", other: "Other groups",
  };
  const SERVICE_CATEGORIES = ["secret-manager", "bigquery", "cloud-pubsub", "cloud-logging"];
  const ID = /^[a-f0-9]{64}$/;
  const COLUMNS = ["usage_date", "invoice_month", "currency", "cost_type", ...DIMENSIONS,
    "gross", "credit", "vat_gross", "vat_credit"];
  const GENERATION = "pacific-v2-micros-csv-gzip";
  const DATE_BASIS = "America/Los_Angeles";
  const DAY = 86400000;
  const PAGE_SIZE = 25;
  const CSV_MAX_ROWS = 10000;
  const CSV_DAILY_MAX_DAYS = 31;

  function unavailable(message) {
    return Object.assign(new Error(message), {accessDenied: true});
  }

  function dateKey(day) {
    return new Date(day).toISOString().slice(0, 10);
  }

  function parseDay(text) {
    return Date.parse(text + "T00:00:00Z");
  }

  function month(day, offset = 0) {
    const date = new Date(day);
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + offset);
    return date.getTime();
  }

  function monthKey(day) {
    return dateKey(day).slice(0, 7).replace("-", "");
  }

  function fromMonth(key) {
    return parseDay(key.slice(0, 4) + "-" + key.slice(4) + "-01");
  }

  function todayAt(instant, invoice) {
    if (invoice) return parseDay(instant.slice(0, 10));
    const parts = new Intl.DateTimeFormat("en-GB", {timeZone: DATE_BASIS,
      year: "numeric", month: "2-digit", day: "2-digit"}).formatToParts(new Date(instant));
    const {year, month: mm, day} = Object.fromEntries(parts.map(({type, value}) => [type, value]));
    return parseDay(`${year}-${mm}-${day}`);
  }

  function calendar(invoice) {
    return {
      key: invoice ? monthKey : dateKey,
      step: invoice ? month : (day, n) => day + n * DAY,
      parse: invoice ? fromMonth : parseDay,
      count: invoice ? ([start, stop]) => {
        const a = new Date(start), b = new Date(stop);
        return 12 * (b.getUTCFullYear() - a.getUTCFullYear()) + b.getUTCMonth() - a.getUTCMonth();
      } : ([start, stop]) => (stop - start) / DAY,
    };
  }

  function custom(params, prefix, invoice, today, cal) {
    const bounds = ["start", "end"].map(field => {
      const value = params[prefix + field] || "";
      const pattern = invoice ? /^\d{4}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}$/;
      const day = parseDay(invoice ? value + "-01" : value);
      if (!pattern.test(value) || !Number.isFinite(day) || !dateKey(day).startsWith(value)) {
        throw new Error("Enter valid dates for the selected billing basis.");
      }
      return day;
    });
    if (bounds[0] < Date.UTC(1900, 0, 1) || bounds[0] > bounds[1] || bounds[1] > today) {
      throw new Error("Enter an ordered historical range within the available calendar.");
    }
    return [bounds[0], cal.step(bounds[1], 1)];
  }

  function periods(params, invoice, today, observed, cal) {
    const current = month(today);
    const preset = params.preset || "current";
    const rolling = {last7: 7, last30: 30, last90: 90};
    let selected;
    if (preset === "current") selected = [current, invoice ? month(current, 1) : today + DAY];
    else if (preset === "previous") selected = [month(current, -1), current];
    else if (preset === "custom") selected = custom(params, "", invoice, today, cal);
    else if (preset === "all") selected = observed.length
      ? [cal.parse(observed[0]), cal.step(cal.parse(observed.at(-1)), 1)] : [current, current];
    else if (!invoice && rolling[preset]) selected = [today - rolling[preset] * DAY, today];
    else throw new Error("Invoice reports use whole calendar invoice months.");
    if (cal.count(selected) > (invoice ? 1200 : 50000)) {
      throw new Error("The report window is too long. Select a shorter range.");
    }
    if (!params.compare || params.compare === "none") return {selected};
    let matched = selected;
    let baseline = params.compare === "custom" ? custom(params, "baseline_", invoice, today, cal) : null;
    let note = "";
    if (!invoice) {
      matched = selected.map(day => Math.min(day, today));
      if (matched[1] !== selected[1]) note = "The partial current Pacific day is excluded from the comparison.";
    }
    const [start, stop] = matched;
    if (!baseline) {
      if (invoice) baseline = [month(start, -cal.count(matched)), start];
      else if (start === current && stop === today) {
        const prior = month(current, -1);
        const desired = prior + stop - start;
        baseline = [prior, Math.min(desired, current)];
        if (desired > current) note += " The baseline is clipped to the shorter preceding month.";
      } else if (start === month(start) && stop === month(start, 1)) {
        baseline = [month(start, -1), start];
      } else baseline = [start - (stop - start), start];
    }
    if (!invoice && baseline[1] > today) {
      baseline = baseline.map(day => Math.min(day, today));
      note = "The partial current Pacific day is excluded from both comparison windows.";
    }
    if (cal.count(baseline) > (invoice ? 1200 : 50000)) {
      throw new Error("The baseline window is too long. Select a shorter range.");
    }
    return {selected, matched, baseline, note: note.trim()};
  }

  function contains(window, day) {
    return day >= window[0] && day < window[1];
  }

  function period(window, cal, today, invoice) {
    return {start: cal.key(window[0]), end: window[0] < window[1] ? cal.key(cal.step(window[1], -1)) : null,
      requested: cal.count(window), partial_today: !invoice && contains(window, today)};
  }

  function coverage(window, dates, cal, today, invoice) {
    const observed = dates.map(cal.parse).filter(day => contains(window, day));
    const missing = [];
    let next = window[0];
    for (const day of [...observed, window[1]]) {
      if (day > next) missing.push([cal.key(next), cal.key(cal.step(day, -1))]);
      next = cal.step(day, 1);
    }
    if (missing.length > 2048) throw new Error("Too many coverage gaps. Select a shorter range.");
    return {...period(window, cal, today, invoice), observed: observed.length, missing,
      first_observed: observed.length ? cal.key(observed[0]) : null,
      last_observed: observed.length ? cal.key(observed.at(-1)) : null};
  }

  function add(left, right) {
    return left ? [left[0] + right[0], left[1] + right[1]] : right;
  }

  function accumulate(map, key, money) {
    map.set(key, add(map.get(key), money));
  }

  function amounts(value) {
    return value ? [value[0], value[1], value[0] + value[1]] : [null, null, null];
  }

  function money(value) {
    return Object.fromEntries(amounts(value).map((amount, i) => [MONEY[i], amount?.toString() ?? null]));
  }

  function monthSummary(standard, invoice, currency, calculated, window, cal, today) {
    const key = monthKey(window[0]);
    const item = standard.months.find(([basis, month, code]) =>
      basis === (invoice ? "invoice" : "usage") && month === key && code === currency);
    const values = item ? item.slice(calculated ? 5 : 3, calculated ? 7 : 5).map(BigInt) : null;
    return {period: period(window, cal, today, invoice), ...money(values)};
  }

  function bucketFunction(granularity) {
    if (granularity === "monthly") return month;
    if (granularity === "weekly") return day => day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
    return day => day;
  }

  function chartCalendar(window, invoice, request, preset) {
    const length = (window[1] - window[0]) / DAY;
    let granularity = invoice ? "monthly" : request || "auto";
    if (granularity === "auto") granularity = preset === "all" || length > 92 ? "monthly" : "daily";
    if (granularity === "daily" && length > 120) granularity = "weekly";
    if (granularity === "weekly" && length > 830) granularity = "monthly";
    const bucket = bucketFunction(granularity);
    const next = granularity === "monthly" ? day => month(day, 1)
      : day => day + DAY * (granularity === "weekly" ? 7 : 1);
    const buckets = [];
    for (let day = bucket(window[0]); window[0] < window[1] && day < window[1]; day = next(day)) {
      if (buckets.length >= 480) throw new Error("The chart exceeds 480 months. Select a shorter date range.");
      buckets.push(dateKey(day));
    }
    return {bucket, buckets, granularity};
  }

  function scalarCompare(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  function chartData(cells, label, measure) {
    const ranks = new Map();
    for (const groups of cells.values()) {
      for (const [key, value] of groups) {
        if (key !== "total" && Object.hasOwn(SPECIAL, key)) continue;
        const amount = amounts(value)[measure];
        ranks.set(key, (ranks.get(key) ?? 0n) + (amount < 0n ? -amount : amount));
      }
    }
    const top = new Set([...ranks].sort(([a, av], [b, bv]) => scalarCompare(bv, av) || scalarCompare(a, b))
      .slice(0, 8).map(([key]) => key));
    const keys = new Set();
    const nonzero = new Set();
    const output = [];
    for (const [day, groups] of [...cells].sort(([a], [b]) => scalarCompare(a, b))) {
      const collapsed = new Map();
      for (const [key, value] of groups) {
        accumulate(collapsed, top.has(key) || Object.hasOwn(SPECIAL, key) ? key : "other", value);
      }
      for (const [key, value] of collapsed) {
        keys.add(key);
        if (value.some(amount => amount !== 0n)) nonzero.add(key);
        output.push({bucket: dateKey(day), group_key: key, ...money(value)});
      }
    }
    const ordered = [...keys].filter(key => !Object.hasOwn(SPECIAL, key)).sort()
      .concat(Object.keys(SPECIAL).filter(key => keys.has(key) &&
        (!SERVICE_CATEGORIES.includes(key) || nonzero.has(key))));
    return {series: ordered.map(key => ({key, label: label(key)})), cells: output};
  }

  function choices(dataset, index, dimension, currency, selected) {
    const keys = new Set();
    for (const row of dataset.rows) {
      if (!currency || row[2] === currency) keys.add(row[index]);
    }
    const options = [...keys].filter(key => dimension !== "resource" || ID.test(key))
      .map(key => ({key, label: SPECIAL[key] || dataset.labels[dimension][key]}))
      .sort((a, b) => a.label.localeCompare(b.label) || scalarCompare(a.key, b.key));
    const items = options.slice(0, 500);
    if (selected && !items.some(item => item.key === selected)) {
      const match = options.find(item => item.key === selected);
      if (match) items.push(match);
    }
    return {items, limited: options.length > 500};
  }

  function report(datasets, manifest, params) {
    const group = params.group || "resource";
    const source = group === "resource" || params.resource ? "detailed" : "standard";
    const data = datasets[source];
    const basis = params.basis || "usage";
    const invoice = basis === "invoice";
    const cal = calendar(invoice);
    const today = todayAt(manifest.as_of, invoice);
    const currencies = [...new Set(SOURCES.flatMap(kind => Object.keys(datasets[kind].coverage)))].sort();
    const preferred = Object.keys(data.coverage).sort();
    const available = preferred.length ? preferred : currencies;
    const currency = params.currency || (available.includes("GBP") ? "GBP" : available[0]);
    if (!currencies.includes(currency)) throw new Error("The selected currency is unavailable.");
    const observed = data.coverage[currency]?.[invoice ? 1 : 0] ?? [];
    const windows = periods(params, invoice, today, observed, cal);
    const {selected, matched, baseline} = windows;
    const requested = params.vat || "include";
    const vatAvailable = !invoice && currency === "GBP" && data.uk_standard_vat;
    const calculated = vatAvailable && requested === "include";
    const vat = {requested, available: vatAvailable, rate_percent: calculated ? 20 : null,
      mode: invoice ? "invoice_export" : requested === "exclude" ? "excluded"
        : calculated ? "calculated_uk_standard" : "unavailable"};
    const plot = chartCalendar(selected, invoice, params.granularity, params.preset);
    const options = Object.fromEntries(DIMENSIONS.map((dimension, index) => {
      const ds = dimension === "resource" ? datasets.detailed : data;
      const key = params[dimension];
      if (key && !(Object.hasOwn(ds.labels[dimension], key) ||
          (key === "account" && dimension === "project"))) {
        throw new Error("A selected filter is outside the available Billing scope.");
      }
      return [dimension, choices(ds, index + 4, dimension, currency, key)];
    }));
    const filters = DIMENSIONS.map((dimension, index) => [index + 4, params[dimension]])
      .filter(([, key]) => key);
    const groupIndex = DIMENSIONS.indexOf(group) + 4;
    const label = key => SPECIAL[key] || data.labels[group]?.[key] || "Unnamed";
    const maps = [new Map(), new Map(), new Map()];
    const totals = [null, null, null];
    const types = new Map();
    const cells = new Map();
    const days = !invoice && cal.count(selected) <= CSV_DAILY_MAX_DAYS ? new Map() : null;
    for (const row of data.rows) {
      if (row[2] !== currency || filters.some(([index, key]) => row[index] !== key)) continue;
      const operational = row[3] !== "tax" && row[3] !== "rounding_error";
      if (!invoice && !operational) continue;
      const day = cal.parse(row[invoice ? 1 : 0]);
      const inReport = contains(selected, day);
      const inMatched = matched && contains(matched, day);
      const inBaseline = baseline && contains(baseline, day);
      if (!inReport && !inMatched && !inBaseline) continue;
      const key = group === "total" ? "total" : row[groupIndex];
      const value = row.slice(calculated ? 10 : 8, calculated ? 12 : 10);
      [inReport, inMatched, inBaseline].forEach((included, index) => {
        if (included) {
          accumulate(maps[index], key, value);
          totals[index] = add(totals[index], value);
        }
      });
      if (inReport) {
        accumulate(types, row[3], value);
        if (days) {
          if (!days.has(day)) days.set(day, new Map());
          accumulate(days.get(day), key, value);
        }
        if (operational) {
          const bucket = plot.bucket(day);
          if (!cells.has(bucket)) cells.set(bucket, new Map());
          accumulate(cells.get(bucket), key, value);
        }
      }
    }
    const allKeys = new Set(maps.flatMap(map => [...map.keys()]));
    const rows = [...allKeys].map(key => ({
      group_key: key, label: label(key), ...money(maps[0].get(key)),
      ...(baseline ? {matched_net_cost_micros: money(maps[1].get(key)).net_cost_micros,
        baseline_net_cost_micros: money(maps[2].get(key)).net_cost_micros} : {}),
    }));
    const sort = params.sort || "net_cost_micros";
    const dir = params.direction === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      const left = a[sort], right = b[sort];
      if (left === null || right === null) return Number(left === null) - Number(right === null) ||
        scalarCompare(a.group_key, b.group_key);
      const cmp = sort === "label" ? left.localeCompare(right) : scalarCompare(BigInt(left), BigInt(right));
      return dir * cmp || scalarCompare(a.group_key, b.group_key);
    });
    const page = Math.max(1, Math.min(Number(params.page) || 1, Math.ceil(rows.length / PAGE_SIZE)));
    const measure = params.measure || "net_cost_micros";
    const current = month(today);
    const result = {
      usage_date_basis: DATE_BASIS, billing_generation: GENERATION, as_of: manifest.sources[source].cutoff,
      basis, source, group, currency, units: "micros", measure, vat, options, currencies,
      resource_scope: params.resource ? "reviewed_resource" : "all_resources",
      collection: manifest.sources[source], totals: money(totals[0]),
      coverage: coverage(selected, observed, cal, today, invoice),
      table: {rows: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), page,
        total: rows.length, page_size: PAGE_SIZE},
      comparison: baseline ? {note: windows.note,
        selected: {coverage: coverage(matched, observed, cal, today, invoice), totals: money(totals[1])},
        baseline: {coverage: coverage(baseline, observed, cal, today, invoice), totals: money(totals[2])},
      } : null,
      cost_types: [...types].sort(([a], [b]) => scalarCompare(a, b))
        .map(([cost_type, value]) => ({cost_type, ...money(value)})),
      account_months: {
        current: monthSummary(datasets.standard, invoice, currency, calculated,
          [current, invoice ? month(current, 1) : today + DAY], cal, today),
        previous: monthSummary(datasets.standard, invoice, currency, calculated,
          [month(current, -1), current], cal, today),
      },
      chart: {granularity: plot.granularity, buckets: plot.buckets,
        ...chartData(cells, label, MONEY.indexOf(measure))},
    };
    // CSV only: every group by date, independent of chart buckets and the chart's Other aggregate.
    const daily = [...(days ?? [])].sort(([a], [b]) => a - b).flatMap(([day, groups]) =>
      [...groups].map(([key, value]) => ({usage_date: dateKey(day), group_key: key, label: label(key),
        ...money(value)}))
        .sort((a, b) => scalarCompare(a.label, b.label) || scalarCompare(a.group_key, b.group_key)));
    return {result, rows, daily};
  }

  function csv({result, rows, daily}) {
    const meta = result.coverage;
    const selected = result.comparison?.selected.coverage || {};
    const baseline = result.comparison?.baseline.coverage || {};
    const protect = value => typeof value === "string" && (/^[\t\r\n]/.test(value) ||
      /^[=+\-@＝＋－＠]/.test(value.trimStart())) ? "'" + value : value;
    const header = [
      "cost_basis", "vat_requested", "calculated_vat_rate_percent", "date_basis", "usage_date_basis",
      "billing_generation", "source", "group_by", "currency", "units", "start_inclusive", "end_inclusive",
      "snapshot_cutoff_utc", "account_periods_with_facts", "requested_periods", "partial_current_pacific_day",
      "resource_scope", "record_type", "group", ...MONEY, "comparison_start_inclusive",
      "comparison_end_inclusive", "baseline_start_inclusive", "baseline_end_inclusive",
      "comparison_net_cost_micros", "baseline_net_cost_micros", "usage_date",
    ];
    const fixed = [result.vat.mode, result.vat.requested, result.vat.rate_percent, result.basis,
      result.usage_date_basis, result.billing_generation, result.source, result.group, result.currency, result.units,
      meta.start, meta.end, result.as_of, meta.observed, meta.requested, meta.partial_today, result.resource_scope];
    const groups = [["summary", [{label: "Selected period", ...result.totals,
      matched_net_cost_micros: result.comparison?.selected.totals.net_cost_micros,
      baseline_net_cost_micros: result.comparison?.baseline.totals.net_cost_micros}]],
    ["breakdown", rows], ["cost_type", result.cost_types.map(row => ({...row, label: row.cost_type}))],
    ["daily", daily]];
    if (groups.reduce((count, [, entries]) => count + entries.length, 0) > CSV_MAX_ROWS) {
      throw new Error("The CSV exceeds 10,000 rows. Narrow the report and export again.");
    }
    const data = [header, ...groups.flatMap(([kind, entries]) => entries.map(row => [
      ...fixed, kind, protect(row.label), ...MONEY.map(key => row[key]),
      selected.start, selected.end, baseline.start, baseline.end, row.matched_net_cost_micros,
      row.baseline_net_cost_micros, row.usage_date,
    ]))].map(row => row.map(value => '"' + String(value ?? "").replaceAll('"', '""') + '"').join(",")).join("\r\n");
    const blob = new Blob([data, "\r\n"], {type: "text/csv;charset=utf-8"});
    if (blob.size > 12 * 1024 * 1024) throw new Error("The CSV exceeds 12 MiB. Narrow the report and export again.");
    return blob;
  }

  function valid(data) {
    return data.schema === 1 && data.usage_date_basis === DATE_BASIS && data.billing_generation === GENERATION;
  }

  function makeAdapter() {
    const cache = new Map();
    let activeReport = null;
    let reportVersions = null;

    async function get(path, signal, version) {
      const headers = {Accept: "application/json", "X-Requested-With": "XMLHttpRequest"};
      if (version) headers["X-Billing-Version"] = version;
      const response = await fetch("/api/billing/hosted/" + path, {
        mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "manual", headers, signal,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const signIn = response.status === 401 || response.type === "opaqueredirect";
        if (response.status === 409) throw Object.assign(new Error("The publication changed."), {changed: true});
        cache.clear();
        activeReport = null;
        throw Object.assign(unavailable(body?.error || "Hosted Billing is unavailable."), {signIn});
      }
      if (!(response.headers.get("Content-Type") || "").startsWith("application/json")) {
        throw unavailable("Hosted Billing returned an unexpected response.");
      }
      return response.json();
    }

    async function load(signal) {
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const manifest = await get("manifest", signal);
          if (!valid(manifest)) throw unavailable("Hosted Billing generation is unavailable.");
          if (!manifest.ready) {
            cache.clear();
            throw unavailable("Hosted Billing reports are awaiting both reconciled sources.");
          }
          try {
            const datasets = Object.fromEntries(await Promise.all(SOURCES.map(async source => {
              const version = manifest.sources[source].version;
              const previous = cache.get(source);
              if (previous?.version === version) return [source, previous];
              const data = await get(source, signal, version);
              if (!valid(data) || data.version !== version || data.source !== source ||
                  COLUMNS.some((column, index) => data.columns[index] !== column)) {
                throw unavailable("Hosted Billing snapshot failed validation.");
              }
              data.rows.forEach(row => {
                for (let index = 8; index < 12; index++) row[index] = BigInt(row[index]);
              });
              return [source, data];
            })));
            if (signal.aborted) throw signal.reason;
            for (const source of SOURCES) cache.set(source, datasets[source]);
            return {manifest, datasets};
          } catch (error) {
            if (!error.changed) throw error;
          }
        }
        throw unavailable("Hosted Billing publication changed. Reload the report.");
      } catch (error) {
        if (signal.aborted) throw error;
        cache.clear();
        activeReport = null;
        throw error.accessDenied ? error : unavailable("Hosted Billing snapshots could not be read.");
      }
    }

    return {
      async report(params, signal) {
        activeReport = null;
        const {manifest, datasets} = await load(signal);
        let computed;
        try {
          computed = report(datasets, manifest, params);
        } catch (error) {
          // A previous report can belong to an older disclosure policy.
          throw unavailable(error.message);
        }
        if (signal.aborted) throw signal.reason;
        activeReport = computed;
        reportVersions = SOURCES.map(source => datasets[source].version);
        return activeReport.result;
      },
      async collection(signal) {
        const manifest = await get("manifest", signal);
        if (!valid(manifest)) throw unavailable("Hosted Billing generation is unavailable.");
        const midnight = parseDay(manifest.as_of.slice(0, 10));
        const slot = midnight + 13 * 3600000;
        const next = slot <= Date.parse(manifest.as_of) ? slot + DAY : slot;
        const today = dateKey(todayAt(manifest.as_of, false));
        for (const source of SOURCES) {
          const history = manifest.sources[source].history;
          if (history) history.partial_today = history.start <= today && today <= history.end;
          if (cache.get(source)?.version !== manifest.sources[source].version) cache.delete(source);
        }
        return {...manifest, hosted: true, next_expected: new Date(next).toISOString()};
      },
      async export(signal) {
        if (!activeReport) throw new Error("Reload the Billing report before exporting.");
        let latest;
        try {
          latest = await get("manifest", signal);
        } catch (error) {
          if (signal.aborted) throw error;
          cache.clear();
          activeReport = null;
          throw error.accessDenied ? error : unavailable("Hosted Billing snapshots could not be verified.");
        }
        if (signal.aborted) throw signal.reason;
        if (!valid(latest) || !latest.ready ||
            SOURCES.some((source, index) => latest.sources[source].version !== reportVersions[index])) {
          cache.clear();
          activeReport = null;
          throw unavailable("The Billing publication changed. Reload the report before exporting.");
        }
        return csv(activeReport);
      },
    };
  }

  window.UKAQHostedBilling = {makeAdapter};
})();

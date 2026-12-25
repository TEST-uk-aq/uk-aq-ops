(() => {
  "use strict";

  const API = "/api/billing";
  const MONEY = [
    ["gross_cost_micros", "Gross"],
    ["credit_micros", "Signed credits"],
    ["net_cost_micros", "Net"],
  ];
  const DIMENSIONS = ["project", "service", "resource", "sku"];
  const GROUPS = {project: "Project", service: "Service", resource: "Resource", sku: "SKU", total: "Total"};
  const SOURCE = {standard: "Standard", detailed: "Detailed"};
  const LONDON = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short",
  });
  const chartDayFormat = new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", timeZone: "UTC",
  });
  const chartMonthFormat = new Intl.DateTimeFormat("en-GB", {
    month: "short", year: "numeric", timeZone: "UTC",
  });
  const moneyFormats = new Map();
  const SVG = "http://www.w3.org/2000/svg";
  const OTHER = {
    other: "#8a8176", unassigned: "#5f6b70", withheld: "#a06735",
    account: "#554d74", "account-unassigned": "#786a9c", "account-withheld": "#925a52",
  };
  let panel = null;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, handle) {
    const control = element("button", text);
    control.type = "button";
    control.addEventListener("click", handle);
    return control;
  }

  function card(title) {
    const section = element("section", undefined, "billing-card");
    if (title) section.append(element("h3", title));
    return section;
  }

  function money(value, currency, minimumFractionDigits = 2) {
    if (value === null || value === undefined || !currency) return "—";
    const formatKey = `${currency}:${minimumFractionDigits}`;
    if (!moneyFormats.has(formatKey)) {
      moneyFormats.set(formatKey, new Intl.NumberFormat("en-GB", {
        style: "currency", currency, minimumFractionDigits, maximumFractionDigits: minimumFractionDigits,
      }));
    }
    const amount = BigInt(value);
    const absolute = amount < 0n ? -amount : amount;
    const fraction = (absolute % 1000000n).toString().padStart(6, "0").replace(/0+$/, "").padEnd(minimumFractionDigits, "0");
    const major = absolute / 1000000n;
    const parts = moneyFormats.get(formatKey).formatToParts(major);
    return (amount < 0n ? "−" : "") + parts.map((part) => part.type === "fraction" ? fraction : part.value).join("");
  }

  function average(value, days) {
    if (value === null || value === undefined || days < 1) return null;
    const amount = BigInt(value);
    const count = BigInt(days);
    return (amount + (amount < 0n ? -(count / 2n) : count / 2n)) / count;
  }

  function changeText(selected, baseline, requested = 1, baselineRequested = 1) {
    if (selected == null || baseline == null || BigInt(baseline) === 0n || !requested || !baselineRequested) return "N/A";
    const left = BigInt(selected) * BigInt(baselineRequested);
    const right = BigInt(baseline) * BigInt(requested);
    const denominator = right < 0n ? -right : right;
    const delta = left - right;
    const scaled = ((delta < 0n ? -delta : delta) * 1000n + denominator / 2n) / denominator;
    const sign = scaled === 0n ? "" : delta < 0n ? "−" : "+";
    return `${sign}${scaled / 10n}.${scaled % 10n}%`;
  }

  function dateTime(value) {
    return value ? `${LONDON.format(new Date(value))} (London)` : "—";
  }

  function range(period) {
    if (!period?.end) return "Empty window";
    const show = (value) => value.length === 6 ? `${value.slice(0, 4)}-${value.slice(4)}` : value;
    return period.start === period.end ? show(period.start) : `${show(period.start)} to ${show(period.end)}`;
  }

  function coverageDetails(coverage, basis) {
    const unit = basis === "invoice" ? "invoice months" : "Pacific days";
    const section = element("div", undefined, "billing-status");
    if (!coverage) {
      section.append(element("p", "No account facts are available.", "billing-note"));
      return section;
    }
    section.append(element("p",
      `${range(coverage)} · ${coverage.observed}/${coverage.requested} ${unit} with account facts`
      + (coverage.partial_today ? " · current Pacific day is partial" : ""), "billing-note"));
    if (coverage.last_observed) {
      section.append(element("p", `Observed ${range({start: coverage.first_observed, end: coverage.last_observed})}`, "billing-note"));
    }
    if (coverage.missing_detail_in_reports) {
      section.append(element("p", "Open a date range in Reports for gap details.", "billing-note"));
    }
    if (coverage.missing.length) {
      const details = element("details");
      details.append(element("summary", "Dates without account facts"));
      const ranges = coverage.missing.map(([start, end]) => range({start, end}));
      details.append(element("p", ranges.join(" · "), "billing-note"));
      section.append(details);
    }
    return section;
  }

  function metrics(items) {
    const layout = element("div", undefined, "billing-metrics");
    items.forEach(([label, value]) => {
      const cell = element("div");
      cell.append(element("span", label, "billing-note"), element("strong", value));
      layout.append(cell);
    });
    return layout;
  }

  function table(headers, rows, caption) {
    const scroll = element("div", undefined, "billing-scroll");
    const grid = element("table");
    grid.setAttribute("aria-label", caption);
    const heading = grid.createTHead().insertRow();
    headers.forEach((header) => {
      const th = element("th");
      th.scope = "col";
      if (typeof header === "string") th.textContent = header;
      else {
        th.append(header.control);
        if (header.sort) th.setAttribute("aria-sort", header.sort);
      }
      heading.append(th);
    });
    const body = grid.createTBody();
    rows.forEach((cells) => {
      const row = body.insertRow();
      cells.forEach((value) => {
        const cell = row.insertCell();
        if (value instanceof Node) cell.append(value);
        else {
          cell.className = "billing-number";
          cell.textContent = value;
        }
      });
    });
    scroll.append(grid);
    return scroll;
  }

  function colour(key) {
    if (OTHER[key]) return OTHER[key];
    let hash = 0;
    for (const character of key) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
    return `hsl(${hash % 360} ${50 + (hash % 24)}% ${34 + (hash % 16)}%)`;
  }

  function marker(key) {
    const mark = element("span", undefined, "billing-dot");
    mark.style.backgroundColor = colour(key);
    mark.setAttribute("aria-hidden", "true");
    return mark;
  }

  function svgNode(tag, attributes, label) {
    const node = document.createElementNS(SVG, tag);
    Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, value));
    if (label !== undefined) node.textContent = label;
    return node;
  }

  function chartScale(negativeMin, positiveMax) {
    if (negativeMin === positiveMax) {
      return {lower: 0n, upper: 0n, step: 1n, fractionDigits: 0};
    }

    // Round up from roughly five intervals, keeping bounds and ticks in micros.
    const target = (positiveMax - negativeMin + 4n) / 5n;
    const magnitude = 10n ** BigInt(target.toString().length - 1);
    const steps = [magnitude, 2n * magnitude, 5n * magnitude / 2n, 5n * magnitude, 10n * magnitude];
    const step = steps.find((candidate) => candidate >= target);
    const lower = ((negativeMin - step + 1n) / step) * step;
    const upper = ((positiveMax + step - 1n) / step) * step;
    const fractionDigits = Math.max(0, 6 - step.toString().match(/0*$/)[0].length);
    return {lower, upper, step, fractionDigits};
  }

  function costBasis(vat) {
    if (vat.mode === "invoice_export") return "Exported invoice charges";
    if (vat.mode === "calculated_uk_standard") return `Operational costs including calculated VAT (${vat.rate_percent}%)`;
    return "Operational costs excluding VAT";
  }

  function chart(data, state) {
    const chartSection = card("Cost by " + GROUPS[data.group].toLowerCase());
    const {buckets, series, cells, granularity} = data.chart;
    const measureLabel = MONEY.find(([id]) => id === data.measure)[1];
    const chartBasis = data.basis === "invoice" ? "Operational costs by invoice month" : costBasis(data.vat);
    chartSection.append(element("p", `${measureLabel} · ${granularity} · ${data.currency || "currency unavailable"} · ${chartBasis}`, "billing-note"));
    if (!cells.length) {
      chartSection.append(element("p", "No billing facts match these filters."));
      return {section: chartSection};
    }

    const chartData = new Map(buckets.map((bucket) => [bucket, new Map()]));
    cells.forEach((cell) => chartData.get(cell.bucket).set(cell.group_key, cell));
    const labels = new Map(series.map((entry) => [entry.key, entry.label]));
    let positiveMax = 0n;
    let negativeMin = 0n;
    chartData.forEach((entries) => {
      let positive = 0n;
      let negative = 0n;
      entries.forEach((cell) => {
        const value = BigInt(cell[data.measure]);
        if (value < 0n) negative += value;
        else positive += value;
      });
      if (positive > positiveMax) positiveMax = positive;
      if (negative < negativeMin) negativeMin = negative;
    });

    const left = 106;
    const right = 28;
    const height = 280;
    const top = 18;
    const bottom = height - 34;
    const minimumWidth = left + right + buckets.length * 14;
    const {lower, upper, step, fractionDigits} = chartScale(negativeMin, positiveMax);
    const span = (upper - lower) || 1n;
    const y = (value) => bottom - Number(((value - lower) * 1000000n) / span) * (bottom - top) / 1000000;
    const scroll = element("div", undefined, "billing-scroll billing-chart-scroll");
    const svg = svgNode("svg", {
      height, role: "img",
      "aria-label": `${granularity} stacked ${measureLabel.toLowerCase()} in ${data.currency}`,
    });
    scroll.append(svg);
    chartSection.append(scroll);

    let plottedWidth;
    function draw() {
      const width = Math.max(scroll.clientWidth, minimumWidth);
      if (width === plottedWidth) return;
      plottedWidth = width;
      const plotWidth = width - left - right;
      const barStep = plotWidth / buckets.length;
      const barWidth = Math.min(24, barStep * 0.8);
      svg.setAttribute("width", width);
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      const content = document.createDocumentFragment();
      for (let value = lower; value <= upper; value += step) {
        const level = y(value);
        content.append(
          svgNode("line", {x1: left, x2: width - right, y1: level, y2: level, stroke: value === 0n ? "#776f66" : "#e4ddd5"}),
          svgNode("text", {x: left - 8, y: level + 4, "text-anchor": "end", "font-size": 11, fill: "#50493f"},
            money(value, data.currency, fractionDigits)),
        );
      }

      const labelSpacing = granularity === "monthly" ? 82 : 42;
      const labelStep = Math.max(1, Math.ceil(labelSpacing / barStep));
      const dateFormat = granularity === "monthly" ? chartMonthFormat : chartDayFormat;
      buckets.forEach((bucket, index) => {
        const entries = chartData.get(bucket);
        const x = left + index * barStep + barStep / 2;
        let positive = 0n;
        let negative = 0n;
        series.forEach(({key}) => {
          const cell = entries.get(key);
          if (!cell) return;
          const value = BigInt(cell[data.measure]);
          const start = value < 0n ? negative : positive;
          const stop = start + value;
          if (value < 0n) negative = stop;
          else positive = stop;
          const bar = svgNode("rect", {
            x: x - barWidth / 2, y: Math.min(y(start), y(stop)),
            width: barWidth, height: Math.max(1, Math.abs(y(start) - y(stop))),
            fill: colour(key), opacity: state.focus && state.focus !== key ? 0.23 : 1,
          });
          bar.append(svgNode("title", {}, [bucket, labels.get(key),
            ...MONEY.map(([field, label]) => `${label} ${money(cell[field], data.currency)}`)].join(" · ")));
          content.append(bar);
        });
        if (index % labelStep === 0) {
          content.append(svgNode("text", {
            x, y: bottom + 19, "text-anchor": "middle", "font-size": 10, fill: "#50493f",
          }, dateFormat.format(new Date(`${bucket}T00:00:00Z`))));
        }
      });
      svg.replaceChildren(content);
    }

    const legend = element("div", undefined, "billing-legend");
    series.forEach(({key, label}) => {
      const entry = button("", () => focusSeries(state, key));
      entry.setAttribute("aria-pressed", String(state.focus === key));
      entry.title = label;
      entry.append(marker(key), element("span", label));
      legend.append(entry);
    });
    if (state.focus) legend.append(button("Clear chart focus", () => focusSeries(state, state.focus)));
    chartSection.append(legend);
    if (labels.has("other")) {
      chartSection.append(element("p", "Other groups contains all remaining chart groups. Every group is available in the table.", "billing-note"));
    }
    return {section: chartSection, mount() {
      draw();
      if (typeof ResizeObserver === "function") {
        state.chartObserver = new ResizeObserver(draw);
        state.chartObserver.observe(scroll);
      }
    }};
  }

  function focusSeries(state, key) {
    state.focus = state.focus === key ? null : key;
    keepScroll(() => renderResults(state, state.report));
  }

  function comparisonCard(data) {
    const {comparison, currency, basis} = data;
    const section = card("Historical comparison");
    const measures = [];
    for (const [key, label] of [["selected", "Selected comparison window"], ["baseline", "Baseline window"]]) {
      const {coverage, totals} = comparison[key];
      section.append(element("h3", label), coverageDetails(coverage, basis),
        metrics(MONEY.map(([field, title]) => [title, money(totals[field], currency)])));
      if (basis === "usage") {
        const normalised = average(totals.net_cost_micros, coverage.requested);
        section.append(element("p", `Net per requested Pacific day ${money(normalised, currency)}`, "billing-note"));
        measures.push([totals.net_cost_micros, coverage.requested]);
      } else {
        measures.push([totals.net_cost_micros, coverage.requested ? 1 : 0]);
      }
    }
    const [[selected, days], [baseline, baselineDays]] = measures;
    section.append(element("p", `${basis === "usage" ? "Daily net change" : "Net change"} ${changeText(selected, baseline, days, baselineDays)}`));
    if (comparison.note) section.append(element("p", comparison.note, "billing-note"));
    return section;
  }

  function breakdownTable(data, state) {
    const section = card("Cost breakdown");
    const tableData = data.table;
    if (!tableData.rows.length) {
      section.append(element("p", "No breakdown rows match this report."));
      return section;
    }
    const headers = [[ "label", GROUPS[data.group]], ...MONEY].map(([key, label]) => {
      const active = (state.reportParams.sort || "net_cost_micros") === key;
      const direction = state.reportParams.direction || "desc";
      return {
        control: button(label + (active ? (direction === "asc" ? " ↑" : " ↓") : ""), () => {
          if (!canUseReport(state)) return;
          state.applied = {...state.applied, sort: key, direction: active
            ? (direction === "asc" ? "desc" : "asc")
            : (key === "label" ? "asc" : "desc"), page: "1"};
          void loadReport(state);
        }),
        sort: active ? (direction === "asc" ? "ascending" : "descending") : null,
      };
    });
    if (data.comparison) headers.push("Comparison net", "Baseline net", "Change");
    headers.push("Actions");
    const rows = tableData.rows.map((row) => {
      const key = row.group_key;
      const plot = data.chart.series.some((entry) => entry.key === key);
      const name = plot ? button("", () => focusSeries(state, key)) : element("div");
      name.classList.add("billing-group");
      name.append(marker(key), element("span", row.label));
      if (plot) name.setAttribute("aria-pressed", String(state.focus === key));
      const actions = element("div", undefined, "billing-actions");
      if (DIMENSIONS.includes(data.group) && (/^[a-f0-9]{64}$/.test(key) || (key === "account" && data.group === "project"))) {
        const drill = button(data.group === "resource" ? "View SKU costs" : "Filter report", () => {
          if (!canUseReport(state)) return;
          state.back = {...state.applied};
          const next = {...state.applied, [data.group]: key, page: "1"};
          if (data.group === "resource") next.group = "sku";
          applyReport(state, next);
        });
        drill.disabled = state.dirty;
        actions.append(drill);
      }
      const cells = [name, ...MONEY.map(([column]) => money(row[column], data.currency))];
      if (data.comparison) {
        const left = row.matched_net_cost_micros;
        const right = row.baseline_net_cost_micros;
        const usage = data.basis === "usage";
        cells.push(money(left, data.currency), money(right, data.currency), changeText(left, right,
          usage ? data.comparison.selected.coverage.requested : 1,
          usage ? data.comparison.baseline.coverage.requested : 1));
      }
      return [...cells, actions];
    });
    section.append(table(headers, rows, "Billing breakdown"));
    const nav = element("div", undefined, "billing-actions");
    const pages = Math.ceil(tableData.total / tableData.page_size);
    const previous = button("Previous page", () => {
      if (!canUseReport(state)) return;
      state.applied = {...state.applied, page: String(tableData.page - 1)};
      void loadReport(state);
    });
    previous.disabled = tableData.page < 2 || state.dirty;
    const next = button("Next page", () => {
      if (!canUseReport(state)) return;
      state.applied = {...state.applied, page: String(tableData.page + 1)};
      void loadReport(state);
    });
    next.disabled = tableData.page >= pages || state.dirty;
    nav.append(previous, element("span", `Page ${tableData.page} of ${pages} · ${tableData.total} groups`, "billing-note"), next);
    section.append(nav);
    return section;
  }

  function keepScroll(update) {
    const {scrollX, scrollY} = window;
    update();
    if (window.scrollX !== scrollX || window.scrollY !== scrollY) {
      window.scrollTo({left: scrollX, top: scrollY, behavior: "instant"});
    }
  }

  function clearReport(state) {
    state.chartObserver?.disconnect();
    state.chartObserver = null;
    state.overview.replaceChildren();
    state.summary = null;
    state.monthly = null;
    state.vatButtons.forEach((control) => { control.disabled = true; });
    state.vatNote.textContent = "";
    state.results.replaceChildren();
  }

  function renderReport(state) {
    const data = state.report;
    const {currency, coverage, totals, account_months: months} = data;
    const summary = card("Selected period");
    const scope = data.resource_scope === "reviewed_resource" ? "reviewed resource filter" : "selected filters";
    const basis = data.basis === "invoice" ? "Invoice month" : "Pacific charge date";
    const amountBasis = costBasis(data.vat);
    summary.append(element("p", `${SOURCE[data.source]} · ${scope} · ${basis} · ${currency || "no currency available"} · ${amountBasis} · provisional`),
      coverageDetails(coverage, data.basis), metrics(MONEY.map(([key, label]) => [label, money(totals[key], currency)])));
    if (data.basis === "usage") {
      summary.append(element("p", `Average net per requested day ${money(average(totals.net_cost_micros, coverage.requested), currency)}`, "billing-note"));
    }
    summary.append(element("p", `Collection ${data.collection.status.toLowerCase()} · export watermark ${dateTime(data.collection.watermark_at)} · ${state.adapter ? "snapshot cutoff" : "read"} ${dateTime(data.as_of)}`, "billing-note"));
    summary.append(element("p", "Account date coverage describes observed source facts. Costs for individual resources may be absent on observed dates.", "billing-note"));
    if (data.basis === "invoice") summary.append(element("p", "Exported invoice months remain provisional and can include later adjustments.", "billing-note"));

    if (state.summary) state.summary.replaceWith(summary);
    else state.overview.append(summary);
    state.summary = summary;

    const monthlyKey = JSON.stringify([currency, data.basis, amountBasis, months]);
    if (!state.monthly || state.monthlyKey !== monthlyKey) {
      const monthly = card("Account-wide Standard totals");
      monthly.append(metrics([
        [`Current month · ${range(months.current.period)}`, money(months.current.net_cost_micros, currency)],
        [`Previous month · ${range(months.previous.period)}`, money(months.previous.net_cost_micros, currency)],
      ]));
      monthly.append(element("p", `${basis} · net · all account projects and services · ${currency || "no currency available"} · ${amountBasis}`, "billing-note"));
      if (state.monthly) state.monthly.replaceWith(monthly);
      else state.overview.prepend(monthly);
      state.monthly = monthly;
      state.monthlyKey = monthlyKey;
    }
    state.vatButtons.forEach((control) => { control.disabled = data.basis === "invoice"; });
    if (data.vat.mode === "invoice_export") {
      state.vatNote.textContent = "Invoice totals use exported charges. The chart excludes tax and rounding.";
    } else if (data.vat.mode === "calculated_uk_standard") {
      state.vatNote.textContent = "Estimated VAT on regular GBP charges and credits.";
    } else if (data.vat.mode === "unavailable") {
      state.vatNote.textContent = "VAT estimate unavailable. Showing costs excluding VAT.";
    } else {
      state.vatNote.textContent = "Operational costs exclude tax and invoice rounding.";
    }
    renderResults(state, data);
  }

  function renderResults(state, data) {
    const {currency} = data;
    const plot = chart(data, state);
    const content = document.createDocumentFragment();
    content.append(plot.section);
    if (data.comparison) content.append(comparisonCard(data));
    content.append(breakdownTable(data, state));
    if (data.cost_types.length) {
      const types = card("Cost types");
      types.append(table(["Type", ...MONEY.map(([, label]) => label)],
        data.cost_types.map((row) => [row.cost_type, ...MONEY.map(([key]) => money(row[key], currency))]),
        "Cost types"));
      content.append(types);
    }
    state.chartObserver?.disconnect();
    state.chartObserver = null;
    state.results.replaceChildren(content);
    plot.mount?.();
  }

  function collectionView(data) {
    const content = [];
    const schedule = card("Collection schedule");
    const zone = data.hosted ? "UTC" : "Europe/London";
    schedule.append(element("p", `Daily at 13:00 ${zone} · next expected ${dateTime(data.next_expected)}`));
    schedule.append(element("p", `Schedule information only. Read ${dateTime(data.as_of)}.`, "billing-note"));
    content.push(schedule);
    for (const [source, info] of Object.entries(data.sources)) {
      const section = card(`${SOURCE[source]} collection`);
      const summary = element("dl", undefined, "billing-collection-meta");
      [
        ["Status", info.status],
        ["Last attempt", dateTime(info.last_attempt_at)],
        ["Latest run status", info.runs[0]?.status || "—"],
        ["Last success", dateTime(info.last_success_at)],
        ["Last successful incremental run", dateTime(info.last_incremental_success_at)],
        ["Export watermark", dateTime(info.watermark_at)],
        ["Newest export seen", dateTime(info.newest_export_time)],
        ["Initial backfill cutoff", dateTime(info.backfill_cutoff)],
        ["Next backfill date marker", info.backfill_next_date || "—"],
        ["Last day in backfill range", info.backfill_last_date || "—"],
        ["Last safe error code", info.last_error_code || "—"],
      ].forEach(([label, value]) => {
        const entry = element("div");
        entry.append(element("dt", label), element("dd", value));
        summary.append(entry);
      });
      section.append(summary, coverageDetails(info.history, "usage"));
      if (info.freshness_hours) {
        section.append(element("p", `Current requires a successful incremental run and an export watermark within ${info.freshness_hours} hours, with no recorded collection error.`, "billing-note"));
      }
      section.append(element("h3", "Recent runs"));
      if (info.runs.length) {
        section.append(element("p", "Up to 20 runs per source. Byte reservations are query limits, separate from billed bytes and costs.", "billing-note"));
        const actualHeaders = data.hosted
          ? ["Bytes processed", "Bytes billed", "Cache hits", "Jobs", "Missing processed / billed / cache stats"] : [];
        section.append(table(
          ["Mode", "Started", "Finished", "Status", "Affected days", "Rows", "Files",
           "Prior watermark", "Resulting watermark", "Bytes reserved", ...actualHeaders, "Error code"],
          info.runs.map((run) => [run.mode, dateTime(run.started_at), dateTime(run.finished_at), run.status,
            run.affected_days ?? "—", run.rows_written, run.files_written,
            dateTime(run.prior_watermark), dateTime(run.resulting_watermark),
            run.query_bytes_reserved, ...(data.hosted ? [
              run.query_bytes_processed, run.query_bytes_billed, run.query_cache_hits, run.query_jobs,
              [run.query_processed_missing, run.query_billed_missing, run.query_cache_missing].join(" / "),
            ] : []), run.error_code || "—"]), `${SOURCE[source]} collection runs`));
      } else {
        section.append(element("p", "No run history is available."));
      }
      content.push(section);
    }
    return content;
  }

  const FORM = `
    <form class="billing-form">
      <div class="billing-filters">
        <label>Date basis
          <select name="basis"><option value="usage">Pacific charge date</option><option value="invoice">Invoice month</option></select>
        </label>
        <label>Period
          <select name="preset">
            <option value="current">Current month</option><option value="previous">Previous month</option>
            <option value="last7" data-usage>Last 7 completed Pacific days</option>
            <option value="last30" data-usage>Last 30 completed Pacific days</option>
            <option value="last90" data-usage>Last 90 completed Pacific days</option>
            <option value="all">All available history</option><option value="custom">Custom range</option>
          </select>
        </label>
        <label data-range="custom" hidden>From <input name="start" type="date" autocomplete="off"></label>
        <label data-range="custom" hidden>Through <input name="end" type="date" autocomplete="off"></label>
        <label>Group by
          <select name="group">
            <option value="resource">Resource</option><option value="service">Service</option>
            <option value="sku">SKU</option><option value="project">Project</option><option value="total">Total</option>
          </select>
        </label>
        <label>Chart measure
          <select name="measure">
            <option value="net_cost_micros">Net</option><option value="gross_cost_micros">Gross</option>
            <option value="credit_micros">Signed credits</option>
          </select>
        </label>
        <label>Chart interval
          <select name="granularity">
            <option value="auto">Automatic</option><option value="daily">Daily</option>
            <option value="weekly">Weekly (Monday Pacific)</option><option value="monthly">Monthly</option>
          </select>
        </label>
        <label>Currency <select name="currency"><option value="">Default currency</option></select></label>
        <label>Project <select name="project"><option value="">All projects</option></select></label>
        <label>Service <select name="service"><option value="">All services</option></select></label>
        <label>Resource <select name="resource"><option value="">All resources</option></select></label>
        <label>SKU <select name="sku"><option value="">All SKUs</option></select></label>
        <label>Compare
          <select name="compare">
            <option value="none">None</option><option value="previous">Previous equivalent period</option>
            <option value="custom">Custom baseline</option>
          </select>
        </label>
        <label data-range="baseline" hidden>Baseline from <input name="baseline_start" type="date" autocomplete="off"></label>
        <label data-range="baseline" hidden>Baseline through <input name="baseline_end" type="date" autocomplete="off"></label>
      </div>
      <div class="billing-actions">
        <button type="submit">Apply filters</button>
        <button type="button" data-billing-clear>Clear filters</button>
        <button type="button" data-billing-back hidden>Back to previous report</button>
        <button type="button" data-billing-export disabled>Export CSV</button>
        <span id="billing-export-hint" class="billing-note billing-export-hint" hidden>CSV will be totals only. Select 31 days or fewer for daily values in the CSV.</span>
      </div>
      <p data-billing-form-note class="billing-note"></p>
    </form>`;

  function input(state, name) {
    return state.form.elements.namedItem(name);
  }

  function syncInputs(state) {
    const invoice = input(state, "basis").value === "invoice";
    const preset = input(state, "preset");
    const granularity = input(state, "granularity");
    preset.querySelectorAll("[data-usage]").forEach((option) => {
      option.disabled = invoice;
      option.hidden = invoice;
      if (invoice && option.selected) preset.value = "current";
    });
    granularity.disabled = invoice;
    if (invoice) granularity.value = "monthly";
    const custom = preset.value === "custom";
    const baseline = input(state, "compare").value === "custom";
    state.form.querySelectorAll("[data-range]").forEach((label) => {
      const field = label.querySelector("input");
      const show = label.dataset.range === "custom" ? custom : baseline;
      field.type = invoice ? "month" : "date";
      field.placeholder = invoice ? "YYYY-MM" : "YYYY-MM-DD";
      field.pattern = invoice ? "[0-9]{4}-[0-9]{2}" : "[0-9]{4}-[0-9]{2}-[0-9]{2}";
      field.disabled = !show;
      field.required = show;
      label.hidden = !show;
    });
    updateFormNote(state);
  }

  function updateFormNote(state, limited = []) {
    const note = input(state, "basis").value === "invoice"
      ? "Invoice reports use whole months and monthly bars."
      : "Usage reports use inclusive Pacific dates. Current-day costs are partial.";
    const text = limited.length
      ? `${note} Selectors show the first 500 choices for ${limited.join(", ")}. Use the breakdown table to filter additional groups.`
      : note;
    if (state.formNote.textContent !== text) state.formNote.textContent = text;
  }

  function setSelect(select, entries, value, emptyLabel) {
    const choices = [{key: "", label: emptyLabel}, ...entries];
    if (value && !entries.some(({key}) => key === value)) {
      choices.push({key: value, label: "Selected filter"});
    }
    if (select.options.length !== choices.length || choices.some(({key, label}, index) =>
      select.options[index].value !== key || select.options[index].text !== label)) {
      select.replaceChildren(...choices.map(({key, label}) => new Option(label, key)));
    }
    select.value = value || "";
  }

  function updateChoices(state, data) {
    setSelect(input(state, "currency"), data.currencies.map((id) => ({key: id, label: id})), data.currency, "Default currency");
    DIMENSIONS.forEach((name) => {
      const options = data.options[name];
      setSelect(input(state, name), options.items, state.applied[name],
        `All ${name === "sku" ? "SKUs" : name + "s"}`);
    });
    const limited = DIMENSIONS.filter((name) => data.options[name].limited).map((name) => GROUPS[name]);
    updateFormNote(state, limited);
  }

  function setForm(state, params) {
    state.form.reset();
    for (const [key, value] of Object.entries(params)) {
      const field = input(state, key);
      if (!field) continue;
      if (field.tagName === "SELECT" && !Array.from(field.options).some((option) => option.value === value)) {
        field.add(new Option("Selected filter", value));
      }
      field.value = value;
    }
    syncInputs(state);
    for (const key of ["start", "end", "baseline_start", "baseline_end"]) {
      input(state, key).value = params[key] || "";
    }
    state.backButton.hidden = !state.back;
  }

  function setStatus(state, message, failed = false, signIn = false) {
    state.status.textContent = message;
    state.status.classList.toggle("billing-error", failed);
    state.signIn.hidden = !signIn;
  }

  function canUseReport(state) {
    return Boolean(state.report) && !state.dirty && !state.reportLoading && !state.reportStale;
  }

  function setReportLoading(state, loading) {
    state.reportLoading = loading;
    state.applyButton.setAttribute("aria-busy", String(loading));
    state.exportButton.disabled = !canUseReport(state);
    updateExportHint(state);
  }

  // Follows the loaded report, not unapplied filters. CSS shows it on button hover or keyboard focus.
  function updateExportHint(state) {
    const data = state.report;
    const totalsOnly = data?.basis === "usage" && data.coverage.requested > 31;
    state.exportHint.hidden = !totalsOnly;
    if (totalsOnly) state.exportButton.setAttribute("aria-describedby", state.exportHint.id);
    else state.exportButton.removeAttribute("aria-describedby");
  }

  async function request(path, params, signal, expected) {
    const url = new URL(API + path, window.location.origin);
    url.search = new URLSearchParams(params);
    const response = await fetch(url, {
      credentials: "same-origin", mode: "same-origin", cache: "no-store", redirect: "manual", signal,
      headers: {"Accept": expected, "X-Requested-With": "XMLHttpRequest"},
    });
    const type = response.headers.get("Content-Type") || "";
    if (!response.ok) {
      const body = type.includes("application/json") ? await response.json().catch(() => null) : null;
      const signIn = response.status === 401 || response.type === "opaqueredirect";
      const forbidden = response.status === 403 || body?.code === "UNAUTHORIZED";
      const trustUnavailable = body?.code === "BILLING_AUTH_NOT_CONFIGURED";
      const message = signIn ? "Billing sign-in is required."
        : forbidden ? "Billing access is denied."
        : trustUnavailable ? "Local Billing Access trust is unavailable."
        : body?.error || "The local Billing request failed.";
      throw Object.assign(new Error(message), {
        accessDenied: signIn || forbidden || trustUnavailable, signIn,
      });
    }
    if (!type.startsWith(expected)) throw new Error("The local Billing response was unavailable.");
    return response;
  }

  function handleRequestFailure(state, error) {
    keepScroll(() => {
      if (error.accessDenied) {
        state.report = null;
        state.reportParams = null;
        state.reportStale = false;
        state.collectionLoaded = false;
        state.focus = null;
        clearReport(state);
        // The selector lists can include protected dimensions from the last report.
        for (const name of ["currency", ...DIMENSIONS]) {
          const select = input(state, name);
          setSelect(select, [], select.value, select.options[0]?.text || "");
        }
        updateFormNote(state);
        setReportLoading(state, false);
        setStatus(state, error.message, true, error.signIn);
        return;
      }
      state.reportStale = Boolean(state.report);
      const stale = state.reportStale || state.collectionLoaded;
      setStatus(state, stale ? `Stale data. Previous results are still displayed. ${error.message}`
        : error.message, true);
    });
  }

  function applyReport(state, params, updateForm = true) {
    state.applied = params;
    state.dirty = false;
    keepScroll(() => {
      if (updateForm) setForm(state, params);
      else state.backButton.hidden = !state.back;
    });
    void loadReport(state);
  }

  async function loadReport(state) {
    state.request?.abort();
    state.exportController?.abort();
    const requestController = new AbortController();
    const params = {...state.applied, vat: state.vatMode};
    state.request = requestController;
    const isCurrent = () => panel === state && state.request === requestController
      && !requestController.signal.aborted;
    keepScroll(() => {
      setReportLoading(state, true);
      setStatus(state, state.report
        ? "Updating report. The previous results are still displayed."
        : state.adapter ? "Reading hosted billing snapshots…" : "Reading local billing facts…");
    });
    try {
      const data = state.adapter
        ? await state.adapter.report(params, requestController.signal)
        : await (await request("/report", params, requestController.signal, "application/json")).json();
      if (!isCurrent()) return;
      if (!params.currency && data.currency) params.currency = data.currency;
      keepScroll(() => {
        state.applied = params;
        state.report = data;
        state.reportParams = params;
        state.reportStale = false;
        if (state.focus && !data.chart.series.some(({key}) => key === state.focus)) state.focus = null;
        if (!state.dirty) updateChoices(state, data);
        renderReport(state);
        setStatus(state, state.dirty ? "Apply filter changes to update this report."
          : state.adapter && data.collection.status !== "Current" ? "Stale data. The last committed snapshot is displayed." : "");
      });
    } catch (error) {
      if (!isCurrent()) return;
      handleRequestFailure(state, error);
    } finally {
      if (isCurrent()) setReportLoading(state, false);
    }
  }

  async function loadCollection(state) {
    state.request?.abort();
    const requestController = new AbortController();
    state.request = requestController;
    setStatus(state, state.adapter ? "Reading hosted collection status…"
      : state.collectionLoaded ? "Reading MySQL. The previous collection result is still displayed."
      : "Reading local collection history…");
    try {
      const data = state.adapter
        ? await state.adapter.collection(requestController.signal)
        : await (await request("/collection", {}, requestController.signal, "application/json")).json();
      if (requestController.signal.aborted || panel !== state) return;
      state.results.replaceChildren(...collectionView(data));
      state.collectionLoaded = true;
      setStatus(state, "");
    } catch (error) {
      if (requestController.signal.aborted || panel !== state) return;
      handleRequestFailure(state, error);
    }
  }

  async function exportReport(state) {
    if (!canUseReport(state)) return;
    state.exportController?.abort();
    const controller = new AbortController();
    state.exportController = controller;
    state.exportButton.disabled = true;
    try {
      const blob = state.adapter
        ? await state.adapter.export(controller.signal)
        : await (await request("/export.csv", state.reportParams, controller.signal, "text/csv")).blob();
      if (controller.signal.aborted || panel !== state) return;
      const url = URL.createObjectURL(blob);
      const link = element("a");
      link.href = url;
      link.download = "uk-aq-billing.csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (controller.signal.aborted || panel !== state) return;
      handleRequestFailure(state, error);
    } finally {
      if (!controller.signal.aborted && panel === state) state.exportButton.disabled = !canUseReport(state);
    }
  }

  function selectMiniPage(state, key) {
    if (state.active === key) return;
    state.active = key;
    state.report = null;
    state.collectionLoaded = false;
    state.exportController?.abort();
    clearReport(state);
    state.form.hidden = key !== "reports";
    state.vatControl.hidden = key !== "reports";
    if (key === "reports") state.form.append(state.status, state.signIn);
    else state.overview.before(state.status, state.signIn);
    setReportLoading(state, false);
    state.pages.forEach((entry, id) => entry.setAttribute("aria-pressed", String(id === key)));
    if (key === "reports") void loadReport(state);
    else void loadCollection(state);
  }

  function mount(container, enabled, hosted) {
    if (panel?.container === container) return;
    const root = element("div", undefined, "billing-page");
    const title = card();
    title.append(element("h2", "Billing"));
    root.append(title);
    container.replaceChildren(root);
    if (!enabled && !(hosted && window.UKAQHostedBilling)) {
      title.append(element("p", "Hosted Billing is unavailable. Billing is available on the local dashboard."));
      return;
    }

    const state = {container, applied: {}, pages: new Map(), active: null,
      adapter: !enabled && hosted ? window.UKAQHostedBilling.makeAdapter() : null};
    panel = state;
    const nav = element("nav", undefined, "billing-actions");
    nav.setAttribute("aria-label", "Google Cloud Billing");
    const pages = [{id: "reports", label: "Google Cloud Reports"}, {id: "collection", label: "Collection"}];
    pages.forEach(({id, label}) => {
      const tab = button(label, () => selectMiniPage(state, id));
      state.pages.set(id, tab);
      nav.append(tab);
    });
    const reload = button("Reload", () => {
      if (state.active === "collection") void loadCollection(state);
      else if (!state.dirty) void loadReport(state);
      else if (!state.status.classList.contains("billing-error") && !state.reportLoading) {
        setStatus(state, "Apply the pending filter changes to reload this report.");
      }
    });
    const bar = element("div", undefined, "billing-bar");
    bar.append(nav, reload);
    title.append(bar);
    const formTemplate = document.createElement("template");
    formTemplate.innerHTML = FORM;
    state.form = formTemplate.content.firstElementChild;
    state.formNote = state.form.querySelector("[data-billing-form-note]");
    state.applyButton = state.form.querySelector('[type="submit"]');
    state.exportButton = state.form.querySelector("[data-billing-export]");
    state.exportHint = state.form.querySelector("#billing-export-hint");
    state.backButton = state.form.querySelector("[data-billing-back]");
    state.signIn = element("a", "Sign in again");
    state.signIn.href = "/billing";
    state.signIn.hidden = true;
    state.status = element("p", "", "billing-note");
    state.status.setAttribute("role", "status");
    state.overview = element("div", undefined, "billing-page billing-overview");
    state.results = element("div", undefined, "billing-page");
    state.vatControl = element("div", undefined, "billing-actions billing-vat");
    const vatGroup = element("div", undefined, "billing-vat-segments");
    vatGroup.setAttribute("role", "group");
    vatGroup.setAttribute("aria-label", "VAT display");
    state.vatNote = element("p", "", "billing-note");
    state.vatNote.id = "billing-vat-note";
    vatGroup.setAttribute("aria-describedby", state.vatNote.id);
    state.vatMode = "include";
    state.vatButtons = new Map();
    for (const [mode, label] of [["include", "Including VAT"], ["exclude", "Excluding VAT"]]) {
      const control = button(label, () => {
        if (state.vatMode === mode) return;
        state.vatMode = mode;
        state.vatButtons.forEach((segment, value) => {
          segment.setAttribute("aria-pressed", String(value === mode));
        });
        void loadReport(state);
      });
      control.setAttribute("aria-pressed", String(mode === state.vatMode));
      control.disabled = true;
      state.vatButtons.set(mode, control);
      vatGroup.append(control);
    }
    state.vatControl.append(vatGroup, state.vatNote);
    root.append(state.status, state.signIn, state.overview, state.form, state.vatControl, state.results);
    state.form.addEventListener("change", () => {
      state.dirty = true;
      state.exportController?.abort();
      state.exportButton.disabled = true;
      keepScroll(() => {
        syncInputs(state);
        if (!state.reportLoading && !state.status.classList.contains("billing-error")) {
          setStatus(state, "Apply filter changes to update this report.");
        }
      });
    });
    state.form.addEventListener("submit", (event) => {
      event.preventDefault();
      const params = Object.fromEntries([...new FormData(state.form)].filter(([, value]) => value));
      state.back = null;
      applyReport(state, params, false);
    });
    state.form.querySelector("[data-billing-clear]").addEventListener("click", () => {
      state.back = null;
      applyReport(state, {});
    });
    state.backButton.addEventListener("click", () => {
      const original = state.back;
      state.back = null;
      applyReport(state, original);
    });
    state.exportButton.addEventListener("click", () => void exportReport(state));
    syncInputs(state);
    selectMiniPage(state, "reports");
  }

  function unmount() {
    if (!panel) return;
    panel.request?.abort();
    panel.exportController?.abort();
    panel.chartObserver?.disconnect();
    panel.container.replaceChildren();
    panel = null;
  }

  window.UKAQBillingDashboard = {mount, unmount};
})();

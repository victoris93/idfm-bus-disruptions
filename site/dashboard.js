// Dashboard of the disruptions on Île-de-France bus lines.
// Reads dashboard_data.json (written by build_dashboard_data.py) and draws every
// chart in plain SVG. Filters and language live in the URL hash, so a view can be shared.
// Words come from dashboard_strings.js.
"use strict";

// Reference palette, slots 1-5 in order, gray for "Other": coloured by data.types order.
const TYPE_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#a3a3a3"];
const RANKING_COLOR = "#257de0";
// Sequential blue ramp, from "none" (the surface) to "all".
const SEQUENTIAL = ["#ffffff", "#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"];
const GRID = "#e7e7e7";
const AXIS = "#c2c2c2";
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';

const MIN_BUSES_RANKED = 20;
const OPERATORS_SHOWN = 20;
const LIST_PAGE = 100;
const HEATMAP_MIN_WIDTH = 680; // narrower screens scroll the heatmap sideways
const LINES_LISTED = 6; // a network-wide message can name a hundred lines
const FULL_DAY_SNAPSHOTS = 48;
const PERIODS = ["all", "30", "7", "1"];
const BROWSER_LANGUAGE = (navigator.language || "en").toLowerCase().startsWith("fr") ? "fr" : "en";

const state = { period: "all", department: "", company: "", search: "", listShown: LIST_PAGE, allOperators: false, language: BROWSER_LANGUAGE };
let data;
let oneDecimal;
let whole;
let dayFormat;
const measure = document.createElement("canvas").getContext("2d");
const tooltip = document.getElementById("tooltip");

// ---------- small helpers ----------

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svg(tag, attributes, parent) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (parent) parent.appendChild(node);
  return node;
}

function svgText(parent, x, y, text, attributes = {}) {
  const node = svg("text", { x, y, ...attributes }, parent);
  node.textContent = text;
  return node;
}

function textWidth(text, size = 12, weight = 400) {
  measure.font = `${weight} ${size}px ${FONT}`;
  return measure.measureText(text).width;
}

function truncate(text, maxWidth) {
  if (textWidth(text) <= maxWidth) return text;
  let cut = text;
  while (cut.length > 1 && textWidth(cut + "…") > maxWidth) cut = cut.slice(0, -1);
  return cut + "…";
}

function wrap(text, maxWidth) {
  const lines = [];
  for (const word of text.split(" ")) {
    const last = lines[lines.length - 1];
    if (last !== undefined && textWidth(`${last} ${word}`) <= maxWidth) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

function niceAxis(max, count = 5) {
  if (!(max > 0)) return { top: 1, values: [0, 1], format: v => whole.format(v) };
  const raw = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find(s => s * magnitude >= raw) * magnitude;
  const top = Math.ceil(max / step) * step;
  const values = [];
  for (let v = 0; v <= top + step / 2; v += step) values.push(Number(v.toFixed(6)));
  return { top, values, format: v => (step < 1 ? oneDecimal.format(v) : whole.format(v)) };
}

function barPath(x, y, width, height, rounded) {
  const r = rounded ? Math.min(4, width, height / 2) : 0;
  if (!r) return `M${x},${y}H${x + width}V${y + height}H${x}Z`;
  return `M${x},${y}H${x + width - r}A${r},${r} 0 0 1 ${x + width},${y + r}` +
    `V${y + height - r}A${r},${r} 0 0 1 ${x + width - r},${y + height}H${x}Z`;
}

function rampColor(share) {
  const position = Math.max(0, Math.min(1, share)) * (SEQUENTIAL.length - 1);
  const i = Math.min(SEQUENTIAL.length - 2, Math.floor(position));
  const [a, b] = [SEQUENTIAL[i], SEQUENTIAL[i + 1]].map(hex => [1, 3, 5].map(k => parseInt(hex.slice(k, k + 2), 16)));
  const rgb = a.map((c, k) => Math.round(c + (b[k] - c) * (position - i)));
  const [r, g, bl] = rgb.map(c => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return { fill: `rgb(${rgb.join(",")})`, dark: 0.2126 * r + 0.7152 * g + 0.0722 * bl < 0.3 };
}

function t(key, values) {
  const text = STRINGS[state.language][key];
  return typeof text === "function" ? text(values) : text;
}

// The French of a name from the data (type, reason, "Other operators"), if it has one.
function label(name) {
  return state.language === "fr" ? LABELS_FR[name] || name : name;
}

function utcDate(isoDate, plusDays = 0) {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + plusDays));
}

function dayLabel(day) {
  return dayFormat.format(utcDate(data.first_day, day));
}

function stampLabel(stamp) {
  const [date, time] = stamp.split("T");
  return t("stamp", { day: dayFormat.format(utcDate(date)), time });
}

function rate(count, buses) {
  return buses > 0 ? (count / buses) * 100 : 0;
}

function percent(part, total) {
  return total > 0 ? Math.round((part / total) * 100) : 0;
}

// ---------- tooltip: values lead, labels follow ----------

function fillTip(tip) {
  tooltip.replaceChildren(element("div", "tip-head", tip.head));
  for (const row of tip.rows) {
    const line = element("div", "tip-row");
    if (row.color) {
      const key = element("span", "tip-key");
      key.style.background = row.color;
      line.appendChild(key);
    }
    line.append(element("b", "", row.value), element("span", "tip-label", row.label));
    tooltip.appendChild(line);
  }
  if (tip.foot) tooltip.appendChild(element("div", "tip-head", tip.foot));
  tooltip.hidden = false;
}

function placeTip(x, y) {
  const { width, height } = tooltip.getBoundingClientRect();
  const left = x + 14 + width > window.innerWidth ? x - 14 - width : x + 14;
  const top = y + 14 + height > window.innerHeight ? y - 14 - height : y + 14;
  tooltip.style.left = `${Math.max(4, left)}px`;
  tooltip.style.top = `${Math.max(4, top)}px`;
}

function showTip(event, tip) {
  fillTip(tip);
  placeTip(event.clientX, event.clientY);
}

function showTipAt(node, tip) {
  fillTip(tip);
  const box = node.getBoundingClientRect();
  placeTip(box.left + box.width / 2, box.top);
}

function hideTip() {
  tooltip.hidden = true;
}

// ---------- tables (every chart has one) ----------

function fillTable(container, columns, rows) {
  const table = element("table", "data-table");
  const head = table.createTHead().insertRow();
  for (const column of columns) {
    const th = element("th", column.number ? "number" : "", column.label);
    head.appendChild(th);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    row.forEach((value, i) => {
      const td = tr.insertCell();
      td.textContent = value;
      if (columns[i].number) td.className = "number";
    });
  }
  const scroll = element("div", "table-scroll");
  scroll.appendChild(table);
  container.replaceChildren(scroll);
}

// ---------- the data, filtered ----------

function periodRange() {
  const last = data.snapshots_per_day.length - 1;
  return state.period === "all" ? [0, last] : [Math.max(0, last - Number(state.period) + 1), last];
}

function lineMatches(line, filters) {
  return (!filters.department || line.department === filters.department) &&
    (!filters.company || line.company === filters.company);
}

function buses(company, department, operator) {
  return data.buses[`${company || "*"}|${department || "*"}|${operator || "*"}`] || 0;
}

// Distinct disruptions per group: one disruption counts once in each group its lines
// (those passing the filters) belong to.
function countGroups(disruptions, groupOf, filters) {
  const groups = new Map();
  for (const disruption of disruptions) {
    const keys = new Set();
    for (const line of disruption.lineObjects) {
      if (lineMatches(line, filters) && groupOf(line)) keys.add(groupOf(line));
    }
    for (const key of keys) {
      if (!groups.has(key)) groups.set(key, { total: 0, byType: data.types.map(() => 0), byReason: new Map() });
      const group = groups.get(key);
      group.total += 1;
      group.byType[disruption.typeIndex] += 1;
      group.byReason.set(disruption.reason, (group.byReason.get(disruption.reason) || 0) + 1);
    }
  }
  return groups;
}

// ---------- charts ----------

function emptyState(container, text) {
  container.replaceChildren(element("p", "empty", text));
}

// Horizontal bars, stacked when a row has several segments; the row is the hit target.
function barChart(container, rows, { onClick, axisTitle }) {
  if (!rows.length) return emptyState(container, t("noBuses"));
  const width = container.clientWidth;
  const rowHeight = 30;
  const barHeight = 18;
  const labelWidth = Math.min(Math.max(...rows.map(r => textWidth(r.label))) + 16, width * 0.42);
  const plotWidth = Math.max(80, width - labelWidth - 52);
  const axis = niceAxis(Math.max(...rows.map(r => r.total)));
  const x = value => labelWidth + (value / axis.top) * plotWidth;
  const plotBottom = rows.length * rowHeight;
  const root = svg("svg", { width, height: plotBottom + 44, role: "img", "aria-label": axisTitle });

  for (const tick of axis.values) {
    svg("line", {
      x1: x(tick), x2: x(tick), y1: 0, y2: plotBottom,
      stroke: tick === 0 ? AXIS : GRID, "stroke-width": 1, "shape-rendering": "crispEdges",
    }, root);
    svgText(root, x(tick), plotBottom + 16, axis.format(tick), { class: "tick", "text-anchor": "middle" });
  }
  svgText(root, labelWidth + plotWidth / 2, plotBottom + 36, axisTitle, { class: "secondary", "text-anchor": "middle" });

  rows.forEach((row, i) => {
    const group = svg("g", { class: `row${row.dimmed ? " dimmed" : ""}` }, root);
    const top = i * rowHeight;
    svg("rect", { x: 0, y: top, width, height: rowHeight, fill: "transparent" }, group);
    const label = svgText(group, labelWidth - 10, top + rowHeight / 2 + 4, truncate(row.label, labelWidth - 14), { "text-anchor": "end" });
    if (label.textContent !== row.label) svg("title", {}, label).textContent = row.label;
    const last = row.segments.findLastIndex(segment => segment.value > 0);
    let start = 0;
    row.segments.forEach((segment, s) => {
      if (segment.value <= 0) return;
      const x0 = x(start);
      start += segment.value;
      const barWidth = x(start) - x0 - (s === last ? 0 : 2);
      if (barWidth > 0.5) {
        svg("path", { d: barPath(x0, top + (rowHeight - barHeight) / 2, barWidth, barHeight, s === last), fill: segment.color, class: "mark" }, group);
      }
    });
    svgText(group, x(row.total) + 6, top + rowHeight / 2 + 4, oneDecimal.format(row.total));

    group.addEventListener("pointermove", event => showTip(event, row.tip));
    group.addEventListener("pointerleave", hideTip);
    group.setAttribute("tabindex", "0");
    group.setAttribute("aria-label", `${row.label}: ${oneDecimal.format(row.total)} ${t("per100")}`);
    group.addEventListener("focus", () => showTipAt(group, row.tip));
    group.addEventListener("blur", hideTip);
    if (onClick) {
      group.style.cursor = "pointer";
      group.setAttribute("role", "button");
      group.addEventListener("click", () => onClick(row.key));
      group.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onClick(row.key);
        }
      });
    }
  });
  container.replaceChildren(root);
}

function typeRows(groups, keys, busesOf, selected) {
  return keys
    .map(key => ({ key, buses: busesOf(key), group: groups.get(key) }))
    .filter(row => row.buses > 0)
    .map(({ key, buses: count, group }) => {
      const byType = group ? group.byType : data.types.map(() => 0);
      const total = group ? group.total : 0;
      const rowRate = rate(total, count);
      return {
        key,
        label: label(key),
        total: rowRate,
        dimmed: Boolean(selected) && key !== selected,
        segments: byType.map((n, i) => ({ value: rate(n, count), color: TYPE_COLORS[i] })),
        tip: {
          head: `${label(key)} · ${oneDecimal.format(rowRate)} ${t("per100")}`,
          rows: byType.map((n, i) => ({ value: oneDecimal.format(rate(n, count)), label: `${label(data.types[i])} (${n})`, color: TYPE_COLORS[i] })).filter((_, i) => byType[i] > 0),
          foot: t("rowFoot", { disruptions: whole.format(total), buses: whole.format(count) }),
        },
        table: [label(key), whole.format(total), whole.format(count), oneDecimal.format(rowRate), ...byType.map(n => oneDecimal.format(rate(n, count)))],
      };
    })
    .sort((a, b) => b.total - a.total);
}

function typeTableColumns(first) {
  return [
    { label: first }, { label: t("disruptions"), number: true }, { label: t("buses"), number: true },
    { label: t("totalPer100"), number: true }, ...data.types.map(type => ({ label: label(type), number: true })),
  ];
}

function renderCompanies(inRange) {
  const card = document.getElementById("card-company");
  const groups = countGroups(inRange, line => line.company, { department: state.department });
  const rows = typeRows(groups, data.companies, c => buses(c, state.department), state.company);
  barChart(card.querySelector(".chart"), rows, {
    axisTitle: t("axisRate", { where: state.department }),
    onClick: key => setFilter("company", state.company === key ? "" : key),
  });
  fillTable(card.querySelector(".table-view"), typeTableColumns(t("company")), rows.map(r => r.table));
  return rows.map(r => r.key);
}

function renderDepartments(inRange) {
  const card = document.getElementById("card-department");
  const groups = countGroups(inRange, line => line.department, { company: state.company });
  const rows = typeRows(groups, data.departments, d => buses(state.company, d), state.department);
  barChart(card.querySelector(".chart"), rows, {
    axisTitle: t("axisRate", { where: label(state.company) }),
    onClick: key => setFilter("department", state.department === key ? "" : key),
  });
  fillTable(card.querySelector(".table-view"), typeTableColumns(t("department")), rows.map(r => r.table));
}

function renderOperators(inRange) {
  const card = document.getElementById("card-operators");
  const filters = { department: state.department, company: state.company };
  const groups = countGroups(inRange, line => line.operator, filters);
  const ranked = Object.keys(data.operators)
    .filter(op => !state.company || data.operators[op] === state.company)
    .map(op => ({ op, buses: buses("", state.department, op), total: groups.get(op)?.total || 0 }))
    .filter(row => row.buses >= MIN_BUSES_RANKED)
    .map(row => ({ ...row, rate: rate(row.total, row.buses) }))
    .sort((a, b) => b.rate - a.rate || b.buses - a.buses);
  const shown = state.allOperators ? ranked : ranked.slice(0, OPERATORS_SHOWN);
  barChart(card.querySelector(".chart"), shown.map(row => ({
    key: row.op,
    label: row.op,
    total: row.rate,
    segments: [{ value: row.rate, color: RANKING_COLOR }],
    tip: {
      head: row.op,
      rows: [
        { value: oneDecimal.format(row.rate), label: t("per100") },
        { value: whole.format(row.total), label: t("disruptionsCount") },
        { value: whole.format(row.buses), label: t("busesInService") },
      ],
      foot: label(data.operators[row.op]),
    },
  })), { axisTitle: t("axisRate", {}) });
  fillTable(card.querySelector(".table-view"),
    [{ label: t("operator") }, { label: t("company") }, { label: t("disruptions"), number: true }, { label: t("buses"), number: true }, { label: t("per100"), number: true }],
    ranked.map(row => [row.op, label(data.operators[row.op]), whole.format(row.total), whole.format(row.buses), oneDecimal.format(row.rate)]));

  const where = [state.department, label(state.company)].filter(Boolean).join(", ");
  document.getElementById("operators-note").textContent = t("operatorsNote", {
    all: state.allOperators, shown: Math.min(OPERATORS_SHOWN, ranked.length), total: ranked.length, min: MIN_BUSES_RANKED, where,
  });
  const more = document.getElementById("operators-more");
  more.hidden = ranked.length <= OPERATORS_SHOWN;
  more.textContent = state.allOperators ? t("showTopOperators", { shown: OPERATORS_SHOWN }) : t("showAllOperators", { total: ranked.length });
}

function renderReasons(inRange, companyOrder) {
  const card = document.getElementById("card-reasons");
  const container = card.querySelector(".chart");
  const groups = countGroups(inRange, line => line.company, { department: state.department });
  const all = countGroups(inRange, () => "all", { department: state.department }).get("all");
  const rows = [
    { key: "", label: t("allCompaniesRow"), group: all },
    ...companyOrder.filter(c => groups.has(c)).map(c => ({ key: c, label: label(c), group: groups.get(c) })),
  ].filter(row => row.group);
  fillTable(card.querySelector(".table-view"),
    [{ label: t("company") }, { label: t("disruptions"), number: true }, ...data.reasons.map(r => ({ label: `${label(r)} (%)`, number: true }))],
    rows.map(row => [row.label, whole.format(row.group.total), ...data.reasons.map(r => whole.format(percent(row.group.byReason.get(r) || 0, row.group.total)))]));
  if (!rows.length) return emptyState(container, t("noDisruptions"));

  const width = Math.max(container.clientWidth, HEATMAP_MIN_WIDTH);
  const labelWidth = Math.min(Math.max(...rows.map(r => textWidth(`${r.label} (${r.group.total})`, 12, r.key ? 400 : 600))) + 16, width * 0.3);
  const cellWidth = (width - labelWidth) / data.reasons.length;
  const cellHeight = 30;
  const headers = data.reasons.map(r => wrap(label(r), cellWidth - 8));
  const headerHeight = Math.max(...headers.map(h => h.length)) * 15 + 8;
  const legendTop = headerHeight + rows.length * cellHeight + 14;
  const root = svg("svg", { width, height: legendTop + 30, role: "img", "aria-label": t("reasonsAria") });

  headers.forEach((lines, c) => {
    lines.forEach((line, l) => {
      svgText(root, labelWidth + (c + 0.5) * cellWidth, headerHeight - 8 - (lines.length - 1 - l) * 15, line, { class: "secondary", "text-anchor": "middle" });
    });
  });
  rows.forEach((row, r) => {
    const top = headerHeight + r * cellHeight;
    const dimmed = state.company && row.key && row.key !== state.company;
    const group = svg("g", { class: dimmed ? "dimmed" : "" }, root);
    svgText(group, labelWidth - 10, top + cellHeight / 2 + 4, `${row.label} (${row.group.total})`, { "text-anchor": "end", "font-weight": row.key ? 400 : 600 });
    data.reasons.forEach((reason, c) => {
      const count = row.group.byReason.get(reason) || 0;
      const share = percent(count, row.group.total);
      const color = rampColor(share / 100);
      const cell = svg("rect", {
        x: labelWidth + c * cellWidth + 1, y: top + 1, width: cellWidth - 2, height: cellHeight - 2,
        rx: 2, fill: color.fill, stroke: share === 0 ? GRID : "none", class: "mark", tabindex: "0",
        "aria-label": `${row.label}, ${label(reason)}: ${t("pct", share)}`,
      }, group);
      if (share >= 10) {
        svgText(group, labelWidth + (c + 0.5) * cellWidth, top + cellHeight / 2 + 4, t("pct", share), {
          "text-anchor": "middle", class: color.dark ? "on-dark" : "", "pointer-events": "none",
        });
      }
      const tip = { head: row.label, rows: [{ value: t("pct", share), label: label(reason) }], foot: t("cellFoot", { count, total: row.group.total }) };
      cell.addEventListener("pointermove", event => showTip(event, tip));
      cell.addEventListener("pointerleave", hideTip);
      cell.addEventListener("focus", () => showTipAt(cell, tip));
      cell.addEventListener("blur", hideTip);
    });
  });

  // Scale legend
  const gradient = svg("linearGradient", { id: "ramp" }, svg("defs", {}, root));
  SEQUENTIAL.forEach((hex, i) => svg("stop", { offset: `${(i / (SEQUENTIAL.length - 1)) * 100}%`, "stop-color": hex }, gradient));
  svg("rect", { x: labelWidth, y: legendTop, width: 160, height: 8, rx: 2, fill: "url(#ramp)", stroke: GRID }, root);
  svgText(root, labelWidth, legendTop + 22, t("pct", 0), { class: "tick" });
  svgText(root, labelWidth + 160, legendTop + 22, t("scaleEnd"), { class: "tick", "text-anchor": "end" });
  container.replaceChildren(root);
}

function renderTrend(slice, [first, last]) {
  const card = document.getElementById("card-trend");
  const container = card.querySelector(".chart");
  const days = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const counts = data.types.map(() => days.map(() => 0));
  for (const disruption of slice) {
    for (const [a, b] of disruption.days) {
      for (let day = Math.max(a, first); day <= Math.min(b, last); day += 1) counts[disruption.typeIndex][day - first] += 1;
    }
  }
  fillTable(card.querySelector(".table-view"),
    [{ label: t("day") }, { label: t("snapshots"), number: true }, ...data.types.map(type => ({ label: label(type), number: true }))],
    days.map((day, i) => [dayLabel(day), whole.format(data.snapshots_per_day[day]), ...counts.map(series => whole.format(series[i]))]));

  const width = container.clientWidth;
  const height = 260;
  const axis = niceAxis(Math.max(...counts.flat()));
  const left = Math.max(...axis.values.map(v => textWidth(axis.format(v)))) + 12;
  const right = 16;
  const plotBottom = height - 28;
  const plotTop = 8;
  const x = i => (days.length === 1 ? left + (width - left - right) / 2 : left + (i / (days.length - 1)) * (width - left - right));
  const y = value => plotBottom - (value / axis.top) * (plotBottom - plotTop);
  const root = svg("svg", { width, height, role: "img", "aria-label": t("trendTitle") });

  for (const tick of axis.values) {
    svg("line", { x1: left, x2: width - right, y1: y(tick), y2: y(tick), stroke: tick === 0 ? AXIS : GRID, "stroke-width": 1, "shape-rendering": "crispEdges" }, root);
    svgText(root, left - 8, y(tick) + 4, axis.format(tick), { class: "tick", "text-anchor": "end" });
  }
  const step = Math.max(1, Math.ceil(days.length / Math.max(1, Math.floor((width - left - right) / 64))));
  days.forEach((day, i) => {
    if (i % step !== 0) return;
    const anchor = days.length === 1 ? "middle" : i === 0 ? "start" : i === days.length - 1 ? "end" : "middle";
    svgText(root, x(i), plotBottom + 18, dayLabel(day), { class: "tick", "text-anchor": anchor });
  });

  counts.forEach((series, s) => {
    if (!series.some(Boolean)) return;
    svg("path", {
      d: series.map((value, i) => `${i ? "L" : "M"}${x(i)},${y(value)}`).join(""),
      fill: "none", stroke: TYPE_COLORS[s], "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round",
    }, root);
  });
  counts.forEach((series, s) => {
    if (!series.some(Boolean)) return;
    series.forEach((value, i) => {
      const partial = data.snapshots_per_day[days[i]] < FULL_DAY_SNAPSHOTS;
      svg("circle", {
        cx: x(i), cy: y(value), r: 4, fill: partial ? "#ffffff" : TYPE_COLORS[s],
        stroke: partial ? TYPE_COLORS[s] : "#ffffff", "stroke-width": 2,
      }, root);
    });
  });

  // Crosshair: snaps to the nearest day; arrow keys move it.
  const crosshair = svg("line", { y1: plotTop, y2: plotBottom, stroke: AXIS, "stroke-width": 1, visibility: "hidden" }, root);
  const overlay = svg("rect", { x: left, y: plotTop, width: width - left - right, height: plotBottom - plotTop, fill: "transparent", tabindex: "0", "aria-label": t("trendKeys") }, root);
  let focused = days.length - 1;
  const tipFor = i => ({
    head: t("trendTip", { day: dayLabel(days[i]), snapshots: data.snapshots_per_day[days[i]] }),
    rows: data.types.map((type, s) => ({ value: whole.format(counts[s][i]), label: label(type), color: TYPE_COLORS[s] })),
  });
  const moveTo = i => {
    focused = i;
    crosshair.setAttribute("x1", x(i));
    crosshair.setAttribute("x2", x(i));
    crosshair.setAttribute("visibility", "visible");
  };
  overlay.addEventListener("pointermove", event => {
    const box = root.getBoundingClientRect();
    const fraction = days.length === 1 ? 0 : (event.clientX - box.left - left) / (width - left - right);
    moveTo(Math.max(0, Math.min(days.length - 1, Math.round(fraction * (days.length - 1)))));
    showTip(event, tipFor(focused));
  });
  overlay.addEventListener("focus", () => {
    moveTo(focused);
    showTipAt(crosshair, tipFor(focused));
  });
  overlay.addEventListener("keydown", event => {
    const delta = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!delta) return;
    event.preventDefault();
    moveTo(Math.max(0, Math.min(days.length - 1, focused + delta)));
    showTipAt(crosshair, tipFor(focused));
  });
  for (const name of ["pointerleave", "blur"]) {
    overlay.addEventListener(name, () => {
      crosshair.setAttribute("visibility", "hidden");
      hideTip();
    });
  }
  container.replaceChildren(root);
}

// ---------- tiles and list ----------

function renderTiles(slice) {
  const busCount = buses(state.company, state.department);
  const byType = data.types.map(() => 0);
  const byReason = new Map();
  for (const d of slice) {
    byType[d.typeIndex] += 1;
    byReason.set(d.reason, (byReason.get(d.reason) || 0) + 1);
  }
  const topType = byType.indexOf(Math.max(...byType));
  const stated = [...byReason].filter(([reason]) => reason !== data.not_stated).sort((a, b) => b[1] - a[1]);
  const tiles = [
    [t("disruptions"), whole.format(slice.length), t("tileDisruptionsNote")],
    [t("tileRate"), oneDecimal.format(rate(slice.length, busCount)), t("tileRateNote", { buses: whole.format(busCount) })],
    [t("tileType"), slice.length ? label(data.types[topType]) : "–",
      slice.length ? t("tileTypeNote", { share: t("pct", percent(byType[topType], slice.length)) }) : ""],
    [t("tileReason"), stated.length ? label(stated[0][0]) : "–",
      stated.length ? t("tileReasonNote", {
        share: t("pct", percent(stated[0][1], slice.length)),
        none: t("pct", percent(byReason.get(data.not_stated) || 0, slice.length)),
      }) : ""],
  ];
  document.getElementById("tiles").replaceChildren(...tiles.map(([label, value, note], i) => {
    const tile = element("div", "tile");
    tile.append(element("div", "tile-label", label), element("div", `tile-value${i >= 2 ? " text" : ""}`, value), element("div", "tile-note", note));
    return tile;
  }));
}

function renderList(slice) {
  const filters = { department: state.department, company: state.company };
  const query = state.search.trim().toLowerCase();
  const rows = slice
    .map(d => {
      const lines = d.lineObjects.filter(line => lineMatches(line, filters));
      const names = [...new Set(lines.map(line => line.name))];
      const operators = [...new Set(lines.map(line => line.operator))];
      const listed = (values, more) =>
        values.length > LINES_LISTED ? `${values.slice(0, LINES_LISTED).join(", ")} ${t(more, { n: values.length - LINES_LISTED })}` : values.join(", ");
      return { d, lines: listed(names, "moreLines"), operators: listed(operators, "moreOperators"), search: `${names.join(" ")} ${operators.join(" ")}` };
    })
    .filter(row => !query || `${row.search} ${row.d.title} ${label(row.d.type)} ${label(row.d.reason)}`.toLowerCase().includes(query))
    .sort((a, b) => b.d.last_seen.localeCompare(a.d.last_seen) || b.d.first_seen.localeCompare(a.d.first_seen));
  const body = document.querySelector("#list tbody");
  body.replaceChildren(...rows.slice(0, state.listShown).map(row => {
    const tr = element("tr");
    const typeCell = element("td", "nowrap");
    const key = element("i");
    key.style.cssText = `display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;background:${TYPE_COLORS[row.d.typeIndex]}`;
    typeCell.append(key, label(row.d.type));
    const title = row.d.messages > 1 ? `${row.d.title} (${t("messages", { n: row.d.messages })})` : row.d.title;
    tr.append(element("td", "", row.lines), element("td", "", title), typeCell, element("td", "", label(row.d.reason)),
      element("td", "", row.operators), element("td", "nowrap", stampLabel(row.d.first_seen)), element("td", "nowrap", stampLabel(row.d.last_seen)));
    return tr;
  }));
  document.getElementById("list-note").textContent = t("listNote", { n: whole.format(rows.length), count: rows.length, query });
  const more = document.getElementById("list-more");
  more.hidden = rows.length <= state.listShown;
  more.textContent = t("showMore", { n: Math.min(LIST_PAGE, rows.length - state.listShown) });
}

// ---------- state and wiring ----------

function render() {
  hideTip();
  const range = periodRange();
  const inRange = data.disruptions.filter(d => d.days.some(([a, b]) => a <= range[1] && b >= range[0]));
  const filters = { department: state.department, company: state.company };
  const slice = inRange.filter(d => d.lineObjects.some(line => lineMatches(line, filters)));

  for (const button of document.querySelectorAll("#period button")) {
    button.setAttribute("aria-checked", String(button.dataset.period === state.period));
  }
  document.getElementById("department").value = state.department;
  document.getElementById("company").value = state.company;
  document.getElementById("reset").hidden = !state.department && !state.company && state.period === "all";

  renderTiles(slice);
  const companyOrder = renderCompanies(inRange);
  renderDepartments(inRange);
  renderTrend(slice, range);
  renderReasons(inRange, companyOrder);
  renderOperators(inRange);
  renderList(slice);
  writeHash();
}

function setFilter(name, value) {
  state[name] = value;
  state.listShown = LIST_PAGE;
  render();
}

function writeHash() {
  const params = new URLSearchParams();
  if (state.period !== "all") params.set("period", state.period);
  if (state.department) params.set("department", state.department);
  if (state.company) params.set("company", state.company);
  if (state.language !== BROWSER_LANGUAGE) params.set("lang", state.language);
  const hash = params.toString();
  history.replaceState(null, "", hash ? `#${hash}` : location.pathname + location.search);
}

function readHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  const period = params.get("period");
  state.period = PERIODS.includes(period) ? period : "all";
  state.language = params.get("lang") in STRINGS ? params.get("lang") : BROWSER_LANGUAGE;
  state.department = data.departments.includes(params.get("department")) ? params.get("department") : "";
  state.company = data.companies.includes(params.get("company")) ? params.get("company") : "";
}

function fillSelect(select, allLabel, values) {
  select.replaceChildren(new Option(allLabel, ""), ...values.map(value => new Option(label(value), value)));
}

function fillLegends() {
  for (const legend of document.querySelectorAll("[data-legend]")) {
    legend.replaceChildren(...data.types.map((type, i) => {
      const item = element("span");
      const swatch = element("i", legend.dataset.legend === "types-line" ? "line" : "");
      swatch.style.background = TYPE_COLORS[i];
      item.append(swatch, label(type));
      return item;
    }));
  }
}

// Puts every word that does not depend on the filters in the current language.
function applyLanguage() {
  const locale = t("locale");
  oneDecimal = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  whole = new Intl.NumberFormat(locale);
  dayFormat = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone: "UTC" });
  document.documentElement.lang = state.language;
  document.title = t("pageTitle");
  for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n);
  for (const node of document.querySelectorAll("[data-i18n-label]")) node.setAttribute("aria-label", t(node.dataset.i18nLabel));
  for (const node of document.querySelectorAll("[data-i18n-placeholder]")) node.placeholder = t(node.dataset.i18nPlaceholder);
  for (const node of document.querySelectorAll(".method-text")) node.hidden = node.lang !== state.language;
  for (const button of document.querySelectorAll("#language button")) {
    button.setAttribute("aria-checked", String(button.dataset.lang === state.language));
  }
  for (const button of document.querySelectorAll("#period button")) button.textContent = t("periods")[button.dataset.period];

  const longDay = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  for (const node of document.querySelectorAll(".reference-day")) node.textContent = longDay.format(utcDate(data.reference_day));
  const start = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(utcDate(data.first_day));
  document.getElementById("subtitle").textContent =
    t("subtitle", { start, last: stampLabel(data.updated), days: data.snapshots_per_day.length });
  fillSelect(document.getElementById("department"), t("allDepartments"), data.departments);
  fillSelect(document.getElementById("company"), t("allCompanies"), data.companies);
  fillLegends();
}

function init() {
  document.getElementById("period").replaceChildren(...PERIODS.map(value => {
    const button = element("button");
    button.type = "button";
    button.dataset.period = value;
    button.setAttribute("role", "radio");
    button.addEventListener("click", () => setFilter("period", value));
    return button;
  }));
  for (const button of document.querySelectorAll("#language button")) {
    button.addEventListener("click", () => {
      state.language = button.dataset.lang;
      applyLanguage();
      render();
    });
  }
  document.getElementById("department").addEventListener("change", event => setFilter("department", event.target.value));
  document.getElementById("company").addEventListener("change", event => setFilter("company", event.target.value));
  document.getElementById("reset").addEventListener("click", () => {
    state.period = "all";
    state.department = "";
    setFilter("company", "");
  });
  document.getElementById("search").addEventListener("input", event => {
    state.search = event.target.value;
    state.listShown = LIST_PAGE;
    render();
  });
  document.getElementById("list-more").addEventListener("click", () => {
    state.listShown += LIST_PAGE;
    render();
  });
  document.getElementById("operators-more").addEventListener("click", () => {
    state.allOperators = !state.allOperators;
    render();
  });
  for (const toggle of document.querySelectorAll(".table-toggle")) {
    toggle.addEventListener("click", () => {
      const card = toggle.closest(".card");
      const showTable = toggle.getAttribute("aria-pressed") !== "true";
      toggle.setAttribute("aria-pressed", String(showTable));
      card.querySelector(".table-view").hidden = !showTable;
      card.querySelector(".chart").hidden = showTable;
      const legend = card.querySelector(".legend");
      if (legend) legend.hidden = showTable;
    });
  }
  readHash();
  applyLanguage();
  render();
  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(render, 150);
  });
  window.addEventListener("hashchange", () => {
    readHash();
    applyLanguage();
    render();
  });
}

fetch("dashboard_data.json", { cache: "no-cache" })
  .then(response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  })
  .then(payload => {
    data = payload;
    for (const disruption of data.disruptions) {
      disruption.lineObjects = disruption.lines.map(id => data.lines[id]);
      disruption.typeIndex = data.types.indexOf(disruption.type);
    }
    init();
  })
  .catch(error => {
    document.getElementById("subtitle").textContent = t("loadError", { error: error.message });
  });

// Dashboard of the disruptions on Île-de-France bus lines.
// Reads dashboard_data.json (written by build_dashboard_data.py) and draws every
// chart in plain SVG. Filters and language live in the URL hash, so a view can be shared.
// Words come from dashboard_strings.js.
"use strict";

// Reference palette, slots 1-5 in order, gray for "Other": coloured by data.types order.
const TYPE_COLORS = ["#e0294a", "#ff7a1a", "#00b8a0", "#f5b800", "#9b5cf0", "#9e9e9e"];
const RANKING_COLOR = "#e0294a";
// Sequential blue ramp, from "none" (the surface) to "all".
const SEQUENTIAL = ["#ffffff", "#ffe0e4", "#ffbcc4", "#ff8f9d", "#ff5c70", "#e0294a", "#b81a38", "#850f27"];
const GRID = "#e7e7e7";
const AXIS = "#c2c2c2";
const FONT = '"Fira Sans", system-ui, -apple-system, "Segoe UI", sans-serif';

const MIN_BUSES_RANKED = 20;
const OPERATORS_SHOWN = 20;
const CANCEL_OPERATORS_SHOWN = 10;
const LIST_PAGE = 100;
const HEATMAP_MIN_WIDTH = 460; // narrower screens scroll the heatmap sideways
const LINES_LISTED = 6; // a network-wide message can name a hundred lines
const FULL_DAY_SNAPSHOTS = 48;
const PERIODS = ["all", "30", "7", "1"];
const BROWSER_LANGUAGE = (navigator.language || "en").toLowerCase().startsWith("fr") ? "fr" : "en";

const state = {
  period: "all", department: "", commune: "", company: "", operator: "",
  search: "", listShown: LIST_PAGE, allOperators: false, allCancelOperators: false, reason: "", scale: "rate", language: BROWSER_LANGUAGE,
};
let data;
let comboboxes = [];
let oneDecimal;
let twoDecimals;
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

function wrap(text, maxWidth, size = 12) {
  const lines = [];
  for (const word of text.split(" ")) {
    const last = lines[lines.length - 1];
    if (last !== undefined && textWidth(`${last} ${word}`, size) <= maxWidth) lines[lines.length - 1] = `${last} ${word}`;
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

function normalize(text) {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function rate(count, buses) {
  return buses > 0 ? (count / buses) * 100 : 0;
}

// The scale switch: disruptions per 100 buses, or plain counts.
function absolute() {
  return state.scale === "count";
}

function scaled(count, buses) {
  return absolute() ? count : rate(count, buses);
}

function fmt(value) {
  return (absolute() ? whole : oneDecimal).format(value);
}

function unit() {
  return absolute() ? t("disruptionsCount") : t("per100");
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
  return (!filters.commune || line.communes.includes(filters.commune)) &&
    (!filters.department || line.department === filters.department) &&
    (!filters.company || line.company === filters.company) &&
    (!filters.operator || line.operator === filters.operator);
}

// Where: a city (the lines serving it) or else a département. Who: an operating company
// or else a company.
function placeFilters() {
  return state.commune ? { commune: state.commune } : { department: state.department };
}

function whoFilters() {
  return state.operator ? { operator: state.operator } : { company: state.company };
}

function whereKey() {
  return state.commune ? `m:${state.commune}` : state.department ? `d:${state.department}` : "*";
}

function whoKey() {
  return state.operator ? `o:${state.operator}` : state.company ? `c:${state.company}` : "*";
}

function buses(who, where) {
  return data.buses[`${who}|${where}`] || 0;
}

// Departures scheduled on the reference day (one per bus trip).
function departures(who, where) {
  return data.departures?.[`${who}|${where}`] || 0;
}

// Cancelled departures as a share of those scheduled over `days` days, in %.
function cancelShare(cancelled, scheduledPerDay, days) {
  return scheduledPerDay > 0 ? (100 * cancelled) / (scheduledPerDay * days) : 0;
}

function communeLabel(code) {
  return `${data.communes[code]} (${code.slice(0, 2)})`;
}

function placeLabel() {
  return state.commune ? communeLabel(state.commune) : state.department;
}

function whoLabel() {
  return state.operator || label(state.company);
}

function departmentOf(code) {
  return data.departments.find(department => department.startsWith(code.slice(0, 2))) || "";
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
function barChart(container, rows, { onClick, axisTitle, unitLabel = unit(), format = fmt, axisMax = 0 }) {
  if (!rows.length) return emptyState(container, t("noBuses"));
  const width = container.clientWidth;
  const rowHeight = 30;
  const barHeight = 18;
  const labelWidth = Math.min(Math.max(...rows.map(r => textWidth(r.label))) + 16, width * 0.42);
  const plotWidth = Math.max(80, width - labelWidth - 52);
  const axis = niceAxis(Math.max(axisMax, ...rows.map(r => r.total)));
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
    svgText(group, x(row.total) + 6, top + rowHeight / 2 + 4, format(row.total));

    group.addEventListener("pointermove", event => showTip(event, row.tip));
    group.addEventListener("pointerleave", hideTip);
    group.setAttribute("tabindex", "0");
    group.setAttribute("aria-label", `${row.label}: ${format(row.total)} ${unitLabel}`);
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
      const rowValue = scaled(total, count);
      return {
        key,
        label: label(key),
        total: rowValue,
        dimmed: Boolean(selected) && key !== selected,
        segments: byType.map((n, i) => ({ value: scaled(n, count), color: TYPE_COLORS[i] })),
        tip: {
          head: `${label(key)} · ${fmt(rowValue)} ${unit()}`,
          rows: byType.map((n, i) => ({ value: fmt(scaled(n, count)), label: absolute() ? label(data.types[i]) : `${label(data.types[i])} (${n})`, color: TYPE_COLORS[i] })).filter((_, i) => byType[i] > 0),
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
  const groups = countGroups(inRange, line => line.company, placeFilters());
  const rows = typeRows(groups, data.companies, c => buses(`c:${c}`, whereKey()), state.company);
  barChart(card.querySelector(".chart"), rows, {
    axisTitle: t(absolute() ? "axisCount" : "axisRate", { where: placeLabel() }),
    onClick: key => setFilters({ company: state.company === key && !state.operator ? "" : key, operator: "" }),
  });
  fillTable(card.querySelector(".table-view"), typeTableColumns(t("companyColumn")), rows.map(r => r.table));
  return rows.map(r => r.key);
}

function renderDepartments(inRange) {
  const card = document.getElementById("card-department");
  const groups = countGroups(inRange, line => line.department, whoFilters());
  const rows = typeRows(groups, data.departments, d => buses(whoKey(), `d:${d}`), state.department);
  barChart(card.querySelector(".chart"), rows, {
    axisTitle: t(absolute() ? "axisCount" : "axisRate", { where: whoLabel() }),
    onClick: key => setFilters({ department: state.department === key && !state.commune ? "" : key, commune: "" }),
  });
  fillTable(card.querySelector(".table-view"), typeTableColumns(t("department")), rows.map(r => r.table));
}

function renderOperators(inRange) {
  const card = document.getElementById("card-operators");
  const groups = countGroups(inRange, line => line.operator, { ...placeFilters(), company: state.company });
  const ranked = Object.keys(data.operators)
    .filter(op => !state.company || data.operators[op] === state.company)
    .map(op => ({ op, buses: buses(`o:${op}`, whereKey()), total: groups.get(op)?.total || 0 }))
    .filter(row => row.buses >= MIN_BUSES_RANKED)
    .map(row => ({ ...row, rate: rate(row.total, row.buses), value: scaled(row.total, row.buses) }))
    .sort((a, b) => b.value - a.value || b.buses - a.buses);
  const shown = state.allOperators ? ranked : ranked.slice(0, OPERATORS_SHOWN);
  const selected = ranked.find(row => row.op === state.operator);
  if (selected && !shown.includes(selected)) shown.push(selected);
  barChart(card.querySelector(".chart"), shown.map(row => ({
    key: row.op,
    label: row.op,
    total: row.value,
    dimmed: Boolean(state.operator) && row.op !== state.operator,
    segments: [{ value: row.value, color: RANKING_COLOR }],
    tip: {
      head: row.op,
      rows: [
        { value: oneDecimal.format(row.rate), label: t("per100") },
        { value: whole.format(row.total), label: t("disruptionsCount") },
        { value: whole.format(row.buses), label: t("busesInService") },
      ],
      foot: label(data.operators[row.op]),
    },
  })), {
    axisTitle: t(absolute() ? "axisCount" : "axisRate", { where: placeLabel() }),
    onClick: op => setFilters(op === state.operator ? { operator: "" } : { operator: op, company: data.operators[op] }),
  });
  fillTable(card.querySelector(".table-view"),
    [{ label: t("operator") }, { label: t("companyColumn") }, { label: t("disruptions"), number: true }, { label: t("buses"), number: true }, { label: t("per100"), number: true }],
    ranked.map(row => [row.op, label(data.operators[row.op]), whole.format(row.total), whole.format(row.buses), oneDecimal.format(row.rate)]));

  const where = [placeLabel(), label(state.company)].filter(Boolean).join(", ");
  document.getElementById("operators-note").textContent = t("operatorsNote", {
    all: state.allOperators || ranked.length <= OPERATORS_SHOWN, shown: Math.min(OPERATORS_SHOWN, ranked.length), total: ranked.length, min: MIN_BUSES_RANKED, where,
  });
  const more = document.getElementById("operators-more");
  more.hidden = ranked.length <= OPERATORS_SHOWN;
  more.textContent = state.allOperators ? t("showTopOperators", { shown: OPERATORS_SHOWN }) : t("showAllOperators", { total: ranked.length });
}

function renderReasons(inRange, companyOrder) {
  const card = document.getElementById("card-reasons");
  const container = card.querySelector(".chart");
  const groups = countGroups(inRange, line => line.company, placeFilters());
  const all = countGroups(inRange, () => "all", placeFilters()).get("all");
  const operator = state.operator && countGroups(inRange, () => "operator", { ...placeFilters(), operator: state.operator }).get("operator");
  const rows = [
    { key: "", label: t("allCompaniesRow"), group: all },
    { key: "", label: state.operator, group: operator },
    ...companyOrder.filter(c => groups.has(c)).map(c => ({ key: c, label: label(c), group: groups.get(c) })),
  ].filter(row => row.group);
  fillTable(card.querySelector(".table-view"),
    [{ label: t("companyColumn") }, { label: t("disruptions"), number: true }, ...data.reasons.map(r => ({ label: `${label(r)} (%)`, number: true }))],
    rows.map(row => [row.label, whole.format(row.group.total), ...data.reasons.map(r => whole.format(percent(row.group.byReason.get(r) || 0, row.group.total)))]));
  if (!rows.length) return emptyState(container, t("noDisruptions"));

  const width = Math.max(container.clientWidth, HEATMAP_MIN_WIDTH);
  const labelWidth = Math.min(Math.max(...rows.map(r => textWidth(`${r.label} (${r.group.total})`, 12, r.key ? 400 : 600))) + 16, width * 0.3);
  const cellWidth = (width - labelWidth) / data.reasons.length;
  const cellHeight = 30;
  // Column headers shrink (down to 11px) until their longest word fits the column; a
  // word still too long is split with a hyphen.
  const headerRoom = cellWidth - 10;
  const longestWord = size => Math.max(...data.reasons.flatMap(r => label(r).split(" ").map(word => textWidth(word, size))));
  let headerSize = 12;
  while (headerSize > 11 && longestWord(headerSize) > headerRoom) headerSize -= 1;
  const lineHeight = headerSize + 3;
  const hyphenate = line => {
    const parts = [];
    while (textWidth(line, headerSize) > headerRoom && line.length > 5) {
      let cut = line.length - 3;
      while (cut > 2 && textWidth(`${line.slice(0, cut)}-`, headerSize) > headerRoom) cut -= 1;
      parts.push(`${line.slice(0, cut)}-`);
      line = line.slice(cut);
    }
    return [...parts, line];
  };
  const headers = data.reasons.map(r => wrap(label(r), headerRoom, headerSize).flatMap(hyphenate));
  const headerHeight = Math.max(...headers.map(h => h.length)) * lineHeight + 8;
  const legendTop = headerHeight + rows.length * cellHeight + 14;
  const root = svg("svg", { width, height: legendTop + 30, role: "img", "aria-label": t("reasonsAria") });

  headers.forEach((lines, c) => {
    lines.forEach((line, l) => {
      svgText(root, labelWidth + (c + 0.5) * cellWidth, headerHeight - 8 - (lines.length - 1 - l) * lineHeight, line, { class: "secondary", "text-anchor": "middle", style: `font-size:${headerSize}px` });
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

// Departures a disruption cancels on the days of [first, last] it is live.
function cancelledIn(disruption, [first, last]) {
  if (!disruption.cancelled) return 0;
  let days = 0;
  for (const [a, b] of disruption.days) days += Math.max(0, Math.min(b, last) - Math.max(a, first) + 1);
  return days * disruption.cancelled;
}

function renderCancelDays(slice, [first, last]) {
  const card = document.getElementById("card-cancel-days");
  const container = card.querySelector(".chart");
  const days = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const counts = days.map(day => slice.reduce((sum, d) => sum + cancelledIn(d, [day, day]), 0));
  fillTable(card.querySelector(".table-view"),
    [{ label: t("day") }, { label: t("snapshots"), number: true }, { label: t("cancelled"), number: true }],
    days.map((day, i) => [dayLabel(day), whole.format(data.snapshots_per_day[day]), whole.format(counts[i])]));

  const width = container.clientWidth;
  const height = 240;
  const left = 40, bottom = 26, top = 10;
  const axis = niceAxis(Math.max(1, ...counts));
  const plotWidth = width - left - 8;
  const step = plotWidth / days.length;
  const y = value => top + (1 - value / axis.top) * (height - top - bottom);
  const root = svg("svg", { width, height, role: "img", "aria-label": t("cancelDaysTitle") });
  for (const tick of axis.values) {
    svg("line", { x1: left, x2: width - 8, y1: y(tick), y2: y(tick), stroke: tick === 0 ? AXIS : GRID }, root);
    svgText(root, left - 8, y(tick) + 4, axis.format(tick), { class: "tick", "text-anchor": "end" });
  }
  const labelEvery = Math.ceil(days.length / Math.max(1, Math.floor(plotWidth / 70)));
  days.forEach((day, i) => {
    const partial = data.snapshots_per_day[day] < FULL_DAY_SNAPSHOTS;
    const x = left + i * step + step * 0.15;
    const bar = svg("rect", {
      x, y: y(counts[i]), width: Math.max(1, step * 0.7), height: y(0) - y(counts[i]),
      fill: TYPE_COLORS[1], opacity: partial ? 0.45 : 1, class: "mark", tabindex: "0",
      "aria-label": `${dayLabel(day)}: ${whole.format(counts[i])} ${t("cancelledShort")}`,
    }, root);
    if (counts[i] > 0 && step > 26) svgText(root, x + step * 0.35, y(counts[i]) - 5, whole.format(counts[i]), { class: "tick", "text-anchor": "middle" });
    if (i % labelEvery === 0) svgText(root, x + step * 0.35, height - 8, dayLabel(day), { class: "tick", "text-anchor": "middle" });
    const tip = { head: t("trendTip", { day: dayLabel(day), snapshots: data.snapshots_per_day[day] }), rows: [{ value: whole.format(counts[i]), label: t("cancelledShort"), color: TYPE_COLORS[1] }] };
    bar.addEventListener("pointermove", event => showTip(event, tip));
    bar.addEventListener("pointerleave", hideTip);
    bar.addEventListener("focus", () => showTipAt(bar, tip));
    bar.addEventListener("blur", hideTip);
  });
  container.replaceChildren(root);
}

function pctValue(value) {
  return t("pct", twoDecimals.format(value));
}

// Cancelled departures in the period, per group of lines (a disruption on several
// groups' lines counts in each).
function cancelledPerGroup(inRange, range, groupOf, filters) {
  const counts = new Map();
  for (const disruption of inRange) {
    const cancelled = cancelledIn(disruption, range);
    if (!cancelled) continue;
    const keys = new Set(disruption.lineObjects.filter(line => lineMatches(line, filters)).map(groupOf));
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + cancelled);
  }
  return counts;
}

// A row of the cancellation rankings: a share of the departures scheduled, or a count.
function cancelRow(key, rowLabel, cancelled, scheduled, days, dimmed, foot) {
  const share = cancelShare(cancelled, scheduled, days);
  const value = absolute() ? cancelled : share;
  return {
    key,
    label: rowLabel,
    total: value,
    share,
    cancelled,
    scheduled,
    dimmed,
    segments: [{ value, color: TYPE_COLORS[1] }],
    tip: {
      head: rowLabel,
      rows: [
        { value: pctValue(share), label: t("ofScheduled") },
        { value: whole.format(cancelled), label: t("cancelledShort") },
        { value: whole.format(scheduled * days), label: t("scheduledShort", { days }) },
      ],
      foot,
    },
  };
}

function cancelChartOptions(onClick) {
  return {
    axisTitle: t(absolute() ? "axisCancelCount" : "axisCancelShare", { where: placeLabel() }),
    unitLabel: absolute() ? t("cancelledShort") : t("ofScheduled"),
    format: absolute() ? fmt : pctValue,
    onClick,
  };
}

function cancelTableColumns(first) {
  return [{ label: first }, { label: t("cancelled"), number: true }, { label: t("scheduled"), number: true }, { label: t("shareCancelled"), number: true }];
}

function cancelTableRow(row) {
  return [row.label, whole.format(row.cancelled), whole.format(row.scheduled * row.days), pctValue(row.share)];
}

function renderCancelCompanies(inRange, range) {
  const card = document.getElementById("card-cancel-companies");
  const days = range[1] - range[0] + 1;
  const counts = cancelledPerGroup(inRange, range, line => line.company, placeFilters());
  const rows = data.companies
    .map(company => ({ company, scheduled: departures(`c:${company}`, whereKey()) }))
    .filter(row => row.scheduled > 0)
    .map(row => ({
      ...cancelRow(row.company, label(row.company), counts.get(row.company) || 0, row.scheduled, days,
        Boolean(state.company) && row.company !== state.company, null),
      days,
    }))
    .sort((a, b) => b.total - a.total);
  barChart(card.querySelector(".chart"), rows, cancelChartOptions(
    key => setFilters({ company: state.company === key && !state.operator ? "" : key, operator: "" })));
  fillTable(card.querySelector(".table-view"), cancelTableColumns(t("companyColumn")), rows.map(cancelTableRow));
}

// Operating companies with at least MIN_BUSES_RANKED buses that cancelled departures.
function renderCancelOperators(inRange, range) {
  const card = document.getElementById("card-cancel-operators");
  const days = range[1] - range[0] + 1;
  const counts = cancelledPerGroup(inRange, range, line => line.operator, { ...placeFilters(), company: state.company });
  const eligible = Object.keys(data.operators)
    .filter(op => !state.company || data.operators[op] === state.company)
    .filter(op => buses(`o:${op}`, whereKey()) >= MIN_BUSES_RANKED && departures(`o:${op}`, whereKey()) > 0);
  const ranked = eligible
    .filter(op => counts.get(op))
    .map(op => ({
      ...cancelRow(op, op, counts.get(op), departures(`o:${op}`, whereKey()), days,
        Boolean(state.operator) && op !== state.operator, label(data.operators[op])),
      days,
    }))
    .sort((a, b) => b.total - a.total || b.share - a.share);
  const shown = state.allCancelOperators ? ranked : ranked.slice(0, CANCEL_OPERATORS_SHOWN);
  const selected = ranked.find(row => row.key === state.operator);
  if (selected && !shown.includes(selected)) shown.push(selected);
  if (shown.length) {
    barChart(card.querySelector(".chart"), shown, cancelChartOptions(
      op => setFilters(op === state.operator ? { operator: "" } : { operator: op, company: data.operators[op] })));
  } else {
    emptyState(card.querySelector(".chart"), t("noCancellations"));
  }
  fillTable(card.querySelector(".table-view"), cancelTableColumns(t("operator")), ranked.map(cancelTableRow));
  const where = [placeLabel(), label(state.company)].filter(Boolean).join(", ");
  document.getElementById("cancel-operators-note").textContent = t("cancelOperatorsNote", {
    cancelling: ranked.length, total: eligible.length, min: MIN_BUSES_RANKED, where,
    shown: state.allCancelOperators ? ranked.length : Math.min(CANCEL_OPERATORS_SHOWN, ranked.length),
  });
  const more = document.getElementById("cancel-operators-more");
  more.hidden = ranked.length <= CANCEL_OPERATORS_SHOWN;
  more.textContent = state.allCancelOperators ? t("showTopOperators", { shown: CANCEL_OPERATORS_SHOWN }) : t("showAllOperators", { total: ranked.length });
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

// ---------- best and worst: a severity score ----------

// What a passenger loses, by type: a line interrupted or a departure cancelled leaves
// them without a bus; a deviation or a delay still gets them there.
const SEVERITY = {
  "Service interrupted": 3,
  "Cancelled departures": 2,
  "Deviation, stops not served": 1,
  "Delays, irregular service": 1,
  "Timetable change": 0.5,
  Other: 0.5,
};
const MIN_BUSES_PODIUM = 50;
const PODIUM = 3;

const PODIUM_WORST_COLOR = "#e0294a";
const PODIUM_BEST_COLOR = "#1f8a4c";
const PODIUM_STEPS = [96, 68, 46]; // block heights of 1st, 2nd and 3rd: rank, not score

// An abstract podium: 2nd, 1st, 3rd from left to right, each block as tall as its rank.
// Names stand above the blocks; the score and the rank ("=1" when tied) are inside.
function drawPodium(container, rows, color, tipOf, onClick) {
  const width = container.clientWidth;
  const order = rows.length === 1 ? [0] : rows.length === 2 ? [1, 0] : [1, 0, 2];
  const gap = 6;
  const blockWidth = Math.min(170, (width - gap * (order.length - 1)) / order.length);
  const left = (width - blockWidth * order.length - gap * (order.length - 1)) / 2;
  const names = rows.map(row => wrap(row.op, blockWidth - 8, 13).slice(0, 3));
  const nameHeight = Math.max(...names.map(lines => lines.length)) * 16 + 8;
  const base = nameHeight + PODIUM_STEPS[0];
  const ranks = rows.map(row => rows.findIndex(other => other.score === row.score) + 1);
  const root = svg("svg", { width, height: base + 2, role: "img", "aria-label": container.parentElement.querySelector("h3").textContent });
  order.forEach((i, slot) => {
    const row = rows[i];
    const x = left + slot * (blockWidth + gap);
    const height = PODIUM_STEPS[ranks[i] - 1];
    const group = svg("g", { class: `row${state.operator && row.op !== state.operator ? " dimmed" : ""}`, tabindex: "0", role: "button",
      "aria-label": `${ranks[i]}. ${row.op}: ${oneDecimal.format(row.score)} ${t("severityUnit")}` }, root);
    svg("rect", { x, y: 0, width: blockWidth, height: base, fill: "transparent" }, group);
    names[i].forEach((line, n) => {
      const text = svgText(group, x + blockWidth / 2, base - height - 8 - (names[i].length - 1 - n) * 16, line, { "text-anchor": "middle", class: "podium-name" });
      if (n === names[i].length - 1 && wrap(row.op, blockWidth - 8, 13).length > 3) text.textContent = truncate(`${line}…`, blockWidth - 8);
    });
    svg("path", { d: `M${x},${base}V${base - height + 4}A4,4 0 0 1 ${x + 4},${base - height}H${x + blockWidth - 4}A4,4 0 0 1 ${x + blockWidth},${base - height + 4}V${base}Z`, fill: color, class: "mark" }, group);
    const tied = ranks.filter(r => r === ranks[i]).length > 1;
    svgText(group, x + blockWidth / 2, base - height + 22, `${tied ? "=" : ""}${ranks[i]}`, { "text-anchor": "middle", class: "podium-rank" });
    svgText(group, x + blockWidth / 2, base - height + 38, oneDecimal.format(row.score), { "text-anchor": "middle", class: "podium-score" });
    group.style.cursor = "pointer";
    group.addEventListener("pointermove", event => showTip(event, tipOf(row)));
    group.addEventListener("pointerleave", hideTip);
    group.addEventListener("focus", () => showTipAt(group, tipOf(row)));
    group.addEventListener("blur", hideTip);
    group.addEventListener("click", () => onClick(row.op));
    group.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onClick(row.op);
      }
    });
  });
  svg("line", { x1: left - 4, x2: width - left + 4, y1: base + 0.5, y2: base + 0.5, stroke: AXIS }, root);
  container.replaceChildren(root);
}

function renderPodium(inRange) {
  const card = document.getElementById("card-podium");
  const groups = countGroups(inRange, line => line.operator, { ...placeFilters(), company: state.company });
  const weights = data.types.map(type => SEVERITY[type] ?? 1);
  const ranked = Object.keys(data.operators)
    .filter(op => !state.company || data.operators[op] === state.company)
    .map(op => ({ op, buses: buses(`o:${op}`, whereKey()), byType: groups.get(op)?.byType || data.types.map(() => 0) }))
    .filter(row => row.buses >= MIN_BUSES_PODIUM)
    .map(row => {
      const points = row.byType.map((n, i) => n * weights[i]);
      const score = rate(points.reduce((a, b) => a + b, 0), row.buses);
      return { ...row, points, score, total: row.byType.reduce((a, b) => a + b, 0) };
    })
    // Worst first; among equal scores, the operating company with more buses ranks
    // better, having kept more of them running.
    .sort((a, b) => b.score - a.score || a.buses - b.buses);
  const worst = ranked.slice(0, Math.min(PODIUM, Math.ceil(ranked.length / 2)));
  const best = ranked.slice(worst.length).slice(-PODIUM).reverse();
  const tip = row => ({
    head: `${row.op} · ${oneDecimal.format(row.score)} ${t("severityUnit")}`,
    rows: row.byType
      .map((n, i) => ({ value: whole.format(n), label: `${label(data.types[i])} × ${whole.format(weights[i])}`, color: TYPE_COLORS[i], n }))
      .filter(r => r.n > 0),
    foot: t("rowFoot", { disruptions: whole.format(row.total), buses: whole.format(row.buses) }),
  });
  const onClick = op => setFilters(op === state.operator ? { operator: "" } : { operator: op, company: data.operators[op] });
  card.querySelector(".podium-worst h3").textContent = t("podiumWorst", { n: worst.length || PODIUM });
  card.querySelector(".podium-best h3").textContent = t("podiumBest", { n: best.length || PODIUM });
  const worstBox = card.querySelector(".podium-worst .podium-chart");
  const bestBox = card.querySelector(".podium-best .podium-chart");
  if (worst.length) drawPodium(worstBox, worst, PODIUM_WORST_COLOR, tip, onClick);
  else emptyState(worstBox, t("noBuses"));
  if (best.length) drawPodium(bestBox, best, PODIUM_BEST_COLOR, tip, onClick);
  else emptyState(bestBox, t("podiumTooFew"));
  const tiedBest = ranked.filter(row => row.score === 0).length;
  const where = [placeLabel(), label(state.company)].filter(Boolean).join(", ");
  document.getElementById("podium-note").textContent = t("podiumNote", {
    total: ranked.length, min: MIN_BUSES_PODIUM, where, tied: best.length && best[0].score === 0 && tiedBest > best.length ? tiedBest : 0,
  });
  fillTable(card.querySelector(".table-view"),
    [{ label: t("operator") }, { label: t("companyColumn") }, { label: t("disruptions"), number: true }, { label: t("buses"), number: true },
      ...data.types.map(type => ({ label: label(type), number: true })), { label: t("severityColumn"), number: true }],
    ranked.map(row => [row.op, label(data.operators[row.op]), whole.format(row.total), whole.format(row.buses),
      ...row.byType.map(n => whole.format(n)), oneDecimal.format(row.score)]));
}

// ---------- tiles and list ----------

function renderTiles(slice, range) {
  const busCount = buses(whoKey(), whereKey());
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
  const cancelled = slice.reduce((sum, d) => sum + cancelledIn(d, range), 0);
  const days = range[1] - range[0] + 1;
  tiles.splice(2, 0, [t("cancelled"), whole.format(cancelled),
    t("tileCancelNote", { perDay: oneDecimal.format(cancelled / days), share: pctValue(cancelShare(cancelled, departures(whoKey(), whereKey()), days)) })]);
  document.getElementById("tiles").replaceChildren(...tiles.map(([label, value, note], i) => {
    const tile = element("div", "tile");
    tile.append(element("div", "tile-label", label), element("div", `tile-value${i >= 3 ? " text" : ""}`, value), element("div", "tile-note", note));
    return tile;
  }));
}

function renderList(slice) {
  const filters = { ...placeFilters(), ...whoFilters() };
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
    // Title, then type and reason on a second, quieter line.
    const title = row.d.messages > 1 ? `${row.d.title} (${t("messages", { n: row.d.messages })})` : row.d.title;
    const key = element("i", "type-key");
    key.style.background = TYPE_COLORS[row.d.typeIndex];
    const sub = element("div", "list-sub");
    sub.append(key, `${label(row.d.type)} · ${label(row.d.reason)}`);
    const message = element("td", "", title);
    message.append(sub);
    const first = stampLabel(row.d.first_seen);
    const last = stampLabel(row.d.last_seen);
    const seen = element("td", "nowrap", first);
    if (last !== first) seen.append(element("div", "list-sub", `→ ${last}`));
    tr.append(element("td", "", row.lines), message, element("td", "", row.operators), seen);
    return tr;
  }));
  document.getElementById("list-note").textContent = t("listNote", { n: whole.format(rows.length), count: rows.length, query });
  const more = document.getElementById("list-more");
  more.hidden = rows.length <= state.listShown;
  more.textContent = t("showMore", { n: Math.min(LIST_PAGE, rows.length - state.listShown) });
}

// Relief map: Île-de-France tilted away from the reader, one spike per city, as tall as
// the disruptions per 100 buses around it. Borders: site/idf_arrondissements.json, the
// arrondissements from IGN's ADMIN EXPRESS (france-geojson), Paris's from geo.api.gouv.fr.
// ---------- disruptions per 100 buses against distance from Paris 1er ----------

// One colour per reason; "Not stated" is grey. Checked for colour-blind separation
// across all pairs, since dots of every colour mix on the scatter.
const REASON_COLORS = {
  "Operating problems (staff, vehicles)": "#e0294a",
  "Events, markets, demonstrations": "#9b5cf0",
  "Street incident, accident, security": "#ff7a1a",
  "Obstructive parking": "#8c6a00",
  "Road traffic": "#00b8a0",
  "Strike": "#2b5cb8",
  "Not stated": "#b4b4b4",
};
const MUTED = "#dcdcdc";
const CENTRE = "75101"; // Paris 1er

function kmBetween([lon1, lat1], [lon2, lat2]) {
  const kx = 111.32 * Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
  return Math.hypot((lon1 - lon2) * kx, (lat1 - lat2) * 110.57);
}

// Ranks, ties sharing the mean of their positions.
function ranks(values) {
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const result = new Array(values.length);
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1;
    for (let k = i; k <= j; k += 1) result[order[k][1]] = (i + j) / 2;
    i = j + 1;
  }
  return result;
}

function spearman(xs, ys) {
  if (xs.length < 3) return null;
  const [rx, ry] = [ranks(xs), ranks(ys)];
  const mean = rx.reduce((a, b) => a + b, 0) / rx.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < rx.length; i += 1) {
    sxy += (rx[i] - mean) * (ry[i] - mean);
    sxx += (rx[i] - mean) ** 2;
    syy += (ry[i] - mean) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

function renderDistance(inRange) {
  const card = document.getElementById("card-distance");
  const container = card.querySelector(".chart");
  const centre = data.commune_lonlat[CENTRE];
  const who = whoKey();
  const filters = whoFilters();
  const reasons = data.reasons;
  if (state.reason && !reasons.includes(state.reason)) state.reason = "";

  // The legend: one button per reason.
  const legend = document.getElementById("distance-legend");
  legend.classList.toggle("isolating", Boolean(state.reason));
  legend.replaceChildren(...reasons.map(reason => {
    const button = element("button");
    button.type = "button";
    button.setAttribute("aria-pressed", String(state.reason === reason));
    button.title = t("distanceIsolate", label(reason));
    const swatch = element("i");
    swatch.style.background = REASON_COLORS[reason] || MUTED;
    button.append(swatch, label(reason));
    button.addEventListener("click", () => {
      state.reason = state.reason === reason ? "" : reason;
      renderDistance(inRange);
    });
    return button;
  }));

  // Disruptions per city, by reason; one disruption counts once in each city.
  const byCity = new Map();
  for (const disruption of inRange) {
    const cities = new Set();
    for (const line of disruption.lineObjects) {
      if (lineMatches(line, filters)) for (const code of line.communes) cities.add(code);
    }
    for (const code of cities) {
      if (!byCity.has(code)) byCity.set(code, new Map());
      const counts = byCity.get(code);
      counts.set(disruption.reason, (counts.get(disruption.reason) || 0) + 1);
    }
  }
  const cities = [];
  const none = [];
  for (const [code, lonLat] of Object.entries(data.commune_lonlat)) {
    const busCount = buses(who, `m:${code}`);
    if (busCount <= 0) continue;
    const km = kmBetween(lonLat, centre);
    const counts = byCity.get(code);
    if (!counts) {
      none.push({ code, km, buses: busCount });
      continue;
    }
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    // The most frequent reason; ties go to the one listed first ("Not stated" is last).
    const main = reasons.reduce((best, r) => ((counts.get(r) || 0) > (counts.get(best) || 0) ? r : best), reasons[0]);
    cities.push({ code, km, buses: busCount, disruptions: total, rate: rate(total, busCount), value: scaled(total, busCount), main, counts });
  }

  fillTable(card.querySelector(".table-view"),
    t("distanceColumns").map((name, i) => ({ label: name, number: i >= 1 && i <= 4 })),
    [...cities].sort((a, b) => a.km - b.km).map(city => [
      communeLabel(city.code), oneDecimal.format(city.km), whole.format(city.disruptions),
      whole.format(city.buses), oneDecimal.format(city.rate), label(city.main),
    ]));
  document.getElementById("distance-note").textContent = t("distanceNote", { none: whole.format(none.length) });
  if (!cities.length) return emptyState(container, t("noBuses"));

  // Scales: distance across, rate up on a log scale.
  const width = container.clientWidth;
  const left = 48, right = 16, top = 60, plotHeight = Math.min(420, Math.max(260, width * 0.42));
  const stripTop = top + plotHeight + 14, stripHeight = 34;
  const bottom = stripTop + stripHeight;
  const height = bottom + 44;
  const kmMax = Math.ceil(Math.max(...cities.map(c => c.km), ...none.map(c => c.km)) / 10) * 10;
  const x = km => left + (km / kmMax) * (width - left - right);
  // The log axis spans the data, with a little room, not whole decades.
  const logLow = Math.log10(Math.min(...cities.map(c => c.value))) - 0.08;
  const logHigh = Math.log10(Math.max(...cities.map(c => c.value))) + 0.05;
  const logMin = Math.floor(logLow), logMax = Math.ceil(logHigh);
  const y = value => top + plotHeight - ((Math.log10(value) - logLow) / Math.max(0.5, logHigh - logLow)) * plotHeight;
  const radius = count => 2 + Math.sqrt(count) * 0.42;

  const root = svg("svg", { width, height, role: "img", "aria-label": t("distanceAria") });
  for (let p = logMin; p <= logMax; p += 1) {
    for (const m of [1, 2, 5]) {
      const value = m * 10 ** p;
      if (Math.log10(value) > logHigh || Math.log10(value) < logLow) continue;
      const yy = y(value);
      svg("line", { x1: left, x2: width - right, y1: yy, y2: yy, stroke: GRID, "stroke-width": 1, "shape-rendering": "crispEdges" }, root);
      svgText(root, left - 6, yy + 4, value >= 1 ? whole.format(value) : oneDecimal.format(value), { class: "tick", "text-anchor": "end" });
    }
  }
  for (let km = 0; km <= kmMax; km += 10) {
    svgText(root, x(km), bottom + 16, whole.format(km), { class: "tick", "text-anchor": "middle" });
  }
  svg("line", { x1: left, x2: width - right, y1: bottom, y2: bottom, stroke: AXIS, "stroke-width": 1 }, root);
  svgText(root, left + (width - left - right) / 2, bottom + 36, t("distanceAxis"), { class: "secondary", "text-anchor": "middle" });
  svgText(root, 12, top + plotHeight / 2, t(absolute() ? "distanceCountAxis" : "distanceRateAxis"),
    { class: "secondary", "text-anchor": "middle", transform: `rotate(-90 12 ${top + plotHeight / 2})` });
  svgText(root, left - 6, stripTop + stripHeight / 2 + 4, t("distanceNone"), { class: "secondary", "text-anchor": "end" });

  // Where Paris ends: its farthest arrondissement centre.
  const parisEdge = Math.max(...Object.entries(data.commune_lonlat)
    .filter(([code]) => code.startsWith("751")).map(([, lonLat]) => kmBetween(lonLat, centre)));
  svg("line", { x1: x(parisEdge), x2: x(parisEdge), y1: top, y2: bottom, stroke: "#191919", "stroke-width": 1, "stroke-dasharray": "3 3" }, root);
  svgText(root, x(parisEdge) + 4, top - 6, t("distanceParis"), { class: "secondary" });

  // Cities with no disruption, in a strip under the plot; the jitter is fixed per city.
  for (const city of none) {
    const jitter = ((parseInt(city.code, 36) * 9301 + 49297) % 233280) / 233280;
    svg("circle", { cx: x(city.km), cy: stripTop + 6 + jitter * (stripHeight - 12), r: Math.max(1.5, radius(city.buses) * 0.6), fill: MUTED }, root);
  }

  // Cities with disruptions: the isolated reason's on top, in colour; the rest grey.
  const lit = city => !state.reason || city.main === state.reason;
  const drawn = [...cities].sort((a, b) => (lit(a) - lit(b)) || (b.buses - a.buses));
  for (const city of drawn) {
    const dot = svg("circle", {
      cx: x(city.km), cy: y(city.value), r: radius(city.buses),
      fill: lit(city) ? REASON_COLORS[city.main] || MUTED : MUTED,
      "fill-opacity": lit(city) ? 0.8 : 0.7, stroke: "#ffffff", "stroke-width": 1, class: "mark",
    }, root);
    const tip = {
      head: communeLabel(city.code),
      rows: [
        ...(absolute() ? [] : [{ value: oneDecimal.format(city.rate), label: t("per100") }]),
        { value: whole.format(city.disruptions), label: t("disruptions").toLowerCase() },
        { value: whole.format(city.buses), label: t("buses").toLowerCase() },
        ...reasons.filter(r => city.counts.get(r)).map(r => ({ color: REASON_COLORS[r], value: whole.format(city.counts.get(r)), label: label(r) })),
      ],
      foot: t("distanceKm", { km: oneDecimal.format(city.km) }),
    };
    dot.addEventListener("pointermove", event => showTip(event, tip));
    dot.addEventListener("pointerleave", hideTip);
  }

  // The city picked in the filters, ringed.
  const picked = state.commune && cities.find(city => city.code === state.commune);
  if (picked) {
    const [cx, cy] = [x(picked.km), y(picked.value)];
    svg("circle", { cx, cy, r: radius(picked.buses) + 3, fill: "none", stroke: "#191919", "stroke-width": 2 }, root);
    svgText(root, cx + radius(picked.buses) + 6, cy - 6, data.communes[picked.code], { class: "halo", "font-weight": 600 });
  }

  // Spearman's ρ between distance and rate, on the coloured cities with enough buses
  // (a city with a handful of buses gets a huge rate from a single message).
  const counted = cities.filter(city => lit(city) && city.buses >= MIN_BUSES_RANKED);
  const rho = spearman(counted.map(c => c.km), counted.map(c => c.value));
  const boxX = width - right;
  if (rho === null) {
    svgText(root, boxX, 26, t("distanceRhoNone", { min: MIN_BUSES_RANKED }), { class: "distance-rho-foot", "text-anchor": "end" });
  } else {
    const rhoText = new Intl.NumberFormat(t("locale"), { minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: "exceptZero" }).format(rho);
    svgText(root, boxX, 16, t("distanceRho", { rho: rhoText }), { class: "distance-rho", "text-anchor": "end" });
    svgText(root, boxX, 32, t("distanceRhoFoot", { n: whole.format(counted.length), min: MIN_BUSES_RANKED, reason: state.reason, count: absolute() }),
      { class: "distance-rho-foot", "text-anchor": "end" });
  }
  container.replaceChildren(root);
}

const MAP_SIGMA = 2; // km: how far a city's numbers spread to its neighbours
const COUNT_SIGMA = 0.7; // km: the same for counts, so that each city's spikes stand on their own
const MAP_TILT = 0.55; // 1 would be the ground seen from straight above
const MAP_PEAKS_LABELLED = 6;
const MAP_ORIGIN = [2.5, 48.7]; // lon, lat
const MAP_KM = [111.32 * Math.cos((48.7 * Math.PI) / 180), 110.57]; // km per degree
let borders = null; // arrondissement code → outline, loaded once with the data
const MAP_MAX_ZOOM = 12;
const mapView = { k: 1, x: 0, y: 0 }; // the map's zoom and pan, kept across redraws

// Spikes run from pale pink at the foot to the red of their height at the tip.
const spikeColor = share => rampColor(0.3 + 0.7 * share).fill;

// The ground: Île-de-France drawn as a relief of small square columns, as tall as the
// disruptions around them. Each column also gets a random grain, a little
// higher where more buses run, so the land reads as rough ground and the disrupted towns
// rise out of it as clusters of spikes.
const CELL_SIZES = [0.05, 0.1, 0.2, 0.4, 0.8, 1.6]; // km; the finest that the screen and the budget allow
const CELL_BUDGET = 320000; // columns drawn at most
const FIELD_STEP = 0.5; // km between the points where the disruptions around are computed
const SPIKE_KM = 0.4; // spacing of the spikes' tips on the ground, whatever the zoom
const GRAIN_KM = 0.2; // spacing of the grain's bumps
const LIGHT = [-0.6, -0.3, 0.74]; // towards the sun: west, a little south (the viewer's side), and up
const GROUND = [233, 231, 240]; // the top of bare ground, a pale lavender grey
const groundRows = new Map(); // cell size → per row of cells, the [west, east, area] stretches inside Île-de-France

// For rows of cells `cell` km high from y0 northwards, the stretches of each row's centre
// line inside each area (the index of its ring).
function scanRows(rings, y0, rowCount, cell) {
  const rows = [];
  const spans = rings.map(ring => [Math.min(...ring.map(p => p[1])), Math.max(...ring.map(p => p[1]))]);
  for (let j = 0; j < rowCount; j += 1) {
    const y = y0 + (j + 0.5) * cell;
    const runs = [];
    rings.forEach((ring, area) => {
      if (y < spans[area][0] || y > spans[area][1]) return;
      const xs = [];
      for (let i = 0, k = ring.length - 1; i < ring.length; k = i, i += 1) {
        const [xi, yi] = ring[i], [xk, yk] = ring[k];
        if ((yi > y) !== (yk > y)) xs.push(xi + ((y - yi) * (xk - xi)) / (yk - yi));
      }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) runs.push([xs[i], xs[i + 1], area]);
    });
    // Neighbouring areas' borders do not quite meet: close the slivers between them.
    runs.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const run of runs) {
      const last = merged.at(-1);
      const gap = last ? run[0] - last[1] : Infinity;
      if (gap < 0.5 && last[2] === run[2]) {
        last[1] = Math.max(last[1], run[1]);
        continue;
      }
      if (gap > 0 && gap < 0.5) last[1] = run[0] = (last[1] + run[0]) / 2;
      merged.push([...run]);
    }
    rows.push(merged);
  }
  return rows;
}

// A number in [0, 1) fixed for each cell, so the grain stays put as the map moves.
function cellNoise(i, j, salt) {
  let h = Math.imul(i, 374761393) + Math.imul(j, 668265263) + Math.imul(salt, 1013904223);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Random values at the points of a lattice `step` km apart, and in between smooth slopes
// joining them: rounded tips rather than flat-topped blocks. (x, y) in km.
function latticeNoise(x, y, step, salt) {
  const [fx, fy] = [x / step - 0.5, y / step - 0.5];
  const [i, j] = [Math.floor(fx), Math.floor(fy)];
  const [u, v] = [(fx - i) ** 2 * (3 - 2 * (fx - i)), (fy - j) ** 2 * (3 - 2 * (fy - j))];
  return (cellNoise(i, j, salt) * (1 - u) + cellNoise(i + 1, j, salt) * u) * (1 - v)
    + (cellNoise(i, j + 1, salt) * (1 - u) + cellNoise(i + 1, j + 1, salt) * u) * v;
}

const toKm = ([lon, lat]) => [(lon - MAP_ORIGIN[0]) * MAP_KM[0], (lat - MAP_ORIGIN[1]) * MAP_KM[1]];

function renderMap(inRange) {
  const card = document.getElementById("card-map");
  const container = card.querySelector(".chart");
  const who = whoKey();
  const filters = whoFilters();
  // One disruption counts once in each city its lines (those passing the filters) serve.
  const counts = new Map();
  for (const disruption of inRange) {
    const cities = new Set();
    for (const line of disruption.lineObjects) {
      if (lineMatches(line, filters)) for (const code of line.communes) cities.add(code);
    }
    for (const code of cities) counts.set(code, (counts.get(code) || 0) + 1);
  }
  const places = Object.entries(data.commune_lonlat)
    .map(([code, lonLat]) => {
      const [x, y] = toKm(lonLat);
      return { code, x, y, disruptions: counts.get(code) || 0, buses: buses(who, `m:${code}`) };
    })
    .filter(place => place.buses > 0);
  const ranked = places.filter(place => place.buses >= MIN_BUSES_RANKED)
    .map(place => ({ ...place, rate: rate(place.disruptions, place.buses) }))
    .sort((a, b) => b.rate - a.rate);
  fillTable(card.querySelector(".table-view"),
    [{ label: t("city") }, { label: t("disruptions"), number: true }, { label: t("buses"), number: true }, { label: t("totalPer100"), number: true }],
    ranked.map(place => [communeLabel(place.code), whole.format(place.disruptions), whole.format(place.buses), oneDecimal.format(place.rate)]));
  if (!places.length || !borders) {
    document.getElementById("map-note").textContent = "";
    return emptyState(container, t("noBuses"));
  }

  // Disruptions per 100 buses around a point: the cities' disruptions and buses are added
  // with weights that fall off with distance, so a city with few buses cannot make a peak
  // on its own. With counts, each city's own count spreads over COUNT_SIGMA only.
  const reach = 3 * MAP_SIGMA;
  const buckets = new Map(); // cities by square of `reach` km
  const bucketOf = (i, j) => (i + 500) * 1000 + j + 500;
  for (const place of places) {
    const key = bucketOf(Math.floor(place.x / reach), Math.floor(place.y / reach));
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(place);
  }
  // [disruptions, buses, cities] around (x, y), each weighted by distance.
  const around = (x, y, sigma) => {
    const sums = [0, 0, 0];
    const [bx, by] = [Math.floor(x / reach), Math.floor(y / reach)];
    for (let i = bx - 1; i <= bx + 1; i += 1) {
      for (let j = by - 1; j <= by + 1; j += 1) {
        for (const other of buckets.get(bucketOf(i, j)) || []) {
          const dx = other.x - x, dy = other.y - y;
          if (Math.abs(dx) > reach || Math.abs(dy) > reach) continue;
          const w = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
          sums[0] += w * other.disruptions;
          sums[1] += w * other.buses;
          sums[2] += w;
        }
      }
    }
    return sums;
  };
  for (const place of places) {
    const [disruptions, busCount] = around(place.x, place.y, MAP_SIGMA);
    place.value = absolute() ? place.disruptions : (100 * disruptions) / busCount;
  }
  const peaks = places.filter(place => place.value > 0);
  if (!peaks.length) {
    document.getElementById("map-note").textContent = "";
    return emptyState(container, t("noBuses"));
  }

  // Projection: km east and north, the north tilted away.
  const shapes = Object.entries(borders).map(([code, ring]) => ({ code, ring: ring.map(toKm) }));
  // Per area, counted from 1 as in paintGround's `areas`: its département.
  const departmentOf = [null, ...shapes.map(s => s.code.slice(0, 2))];
  const all = shapes.flatMap(s => s.ring);
  const x0 = Math.min(...all.map(p => p[0])), x1 = Math.max(...all.map(p => p[0]));
  const y0 = Math.min(...all.map(p => p[1])), y1 = Math.max(...all.map(p => p[1]));
  const regionArea = shapes.reduce((sum, { ring }) =>
    sum + Math.abs(ring.reduce((a, [x, y], i) => a + x * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * y, 0)) / 2, 0);

  // The ground's height on a grid every FIELD_STEP km: the rate around each point, sinking
  // to the ground away from the cities, and the grain, higher where more buses run (in
  // widths of a column, so the ground looks as rough at every zoom).
  const fieldCols = Math.ceil((x1 - x0) / FIELD_STEP) + 2, fieldRows = Math.ceil((y1 - y0) / FIELD_STEP) + 2;
  const fieldLevel = new Float32Array(fieldCols * fieldRows), fieldGrain = new Float32Array(fieldCols * fieldRows);
  for (let b = 0; b < fieldRows; b += 1) {
    for (let a = 0; a < fieldCols; a += 1) {
      const [x, y] = [x0 + a * FIELD_STEP, y0 + b * FIELD_STEP];
      const [disruptions, busCount, cityWeight] = around(x, y, MAP_SIGMA);
      fieldLevel[b * fieldCols + a] = absolute() ? around(x, y, COUNT_SIGMA)[0]
        : busCount > 0 ? ((100 * disruptions) / busCount) * Math.min(1, cityWeight) ** 2 : 0;
      fieldGrain[b * fieldCols + a] = 0.3 + (1 - Math.exp(-busCount / 40));
    }
  }
  const fieldAt = (field, x, y) => {
    const [fa, fb] = [(x - x0) / FIELD_STEP, (y - y0) / FIELD_STEP];
    const a = Math.max(0, Math.min(fieldCols - 2, Math.floor(fa))), b = Math.max(0, Math.min(fieldRows - 2, Math.floor(fb)));
    const [u, v] = [fa - a, fb - b];
    const at = b * fieldCols + a;
    return (field[at] * (1 - u) + field[at + 1] * u) * (1 - v) + (field[at + fieldCols] * (1 - u) + field[at + fieldCols + 1] * u) * v;
  };
  const fieldTop = Math.max(...fieldLevel);
  const top = Math.max(...peaks.map(p => p.value), absolute() ? Math.round(fieldTop) : fieldTop);
  document.getElementById("map-note").textContent = t(absolute() ? "mapCountNote" : "mapNote", { peak: fmt(top) });

  const width = container.clientWidth;
  const side = 24;
  const scale = (width - 2 * side) / (x1 - x0);
  const peakHeight = Math.min(170, width * 0.17);
  const lift = value => (top > 0 ? (value / top) * peakHeight : 0);
  const depth = y => (y1 - y) * scale * MAP_TILT;
  let rise = 0; // how far the highest ground stands above the map's back edge
  for (let b = 0; b < fieldRows; b += 1) {
    for (let a = 0; a < fieldCols; a += 1) rise = Math.max(rise, lift(fieldLevel[b * fieldCols + a]) - depth(y0 + b * FIELD_STEP));
  }
  const margin = 44 + rise;
  const height = margin + depth(y0) + 40;
  const sx = x => side + (x - x0) * scale;
  const sy = y => margin + depth(y);
  const canvas = element("canvas", "relief-ground");
  Object.assign(canvas.style, { width: `${width}px`, height: `${height}px` });
  const root = svg("svg", { width, height, role: "img", "aria-label": t("mapAria"), class: "relief" });
  const defs = svg("defs", {}, root);
  // One gradient per height band: pale at the foot, the band's colour at the tip.
  const BANDS = 10;
  for (let b = 0; b < BANDS; b += 1) {
    const gradient = svg("linearGradient", { id: `spike-${b}`, x1: 0, y1: 1, x2: 0, y2: 0 }, defs);
    svg("stop", { offset: "0%", "stop-color": SEQUENTIAL[1] }, gradient);
    svg("stop", { offset: "100%", "stop-color": spikeColor((b + 1) / BANDS) }, gradient);
  }
  // Column colours by height share: bare ground, then the spike ramp; grey ones for the
  // ground away from a selected city.
  const rgbOf = share => rampColor(0.3 + 0.7 * share).fill.match(/\d+/g).map(Number);
  const colours = Array.from({ length: 256 }, (_, q) => {
    const [share, mix] = [q / 255, Math.min(1, (q / 255) * 5)];
    return rgbOf(share).map((c, k) => GROUND[k] + (c - GROUND[k]) * mix);
  });
  const greys = colours.map((_, q) => [0, 0, 6].map(c => GROUND[1] - 50 * (q / 255) + c));
  const pack = (rgb, light) => (255 << 24 | Math.min(255, rgb[2] * light) << 16 | Math.min(255, rgb[1] * light) << 8 | Math.min(255, rgb[0] * light)) >>> 0;

  // The view: zoom k around the map, then a pan; kept across redraws. The ground
  // zooms fully, heights by k^¼ so the peaks stay in the frame.
  const view = mapView;
  const clampView = () => {
    view.k = Math.min(MAP_MAX_ZOOM, Math.max(1, view.k));
    view.x = Math.min(0, Math.max(width - width * view.k, view.x));
    view.y = Math.min(0, Math.max(height - height * view.k, view.y));
  };
  clampView();
  const px = x => view.x + view.k * sx(x);
  const py = y => view.y + view.k * sy(y);
  const tall = value => lift(value) * view.k ** 0.25;
  const foot = place => py(place.y); // where a city stands
  const world = svg("g", {}, root);
  const selected = state.commune && peaks.find(p => p.code === state.commune);
  const paris = shapes.filter(s => s.code.startsWith("75")).flatMap(s => s.ring);
  const parisCentre = paris.length && [paris.reduce((a, p) => a + p[0], 0) / paris.length, paris.reduce((a, p) => a + p[1], 0) / paris.length];
  let image = null;

  // Paints the columns in view straight into the canvas's pixels.
  function paintGround() {
    const dpr = window.devicePixelRatio || 1;
    const [w, h] = [Math.round(width * dpr), Math.round(height * dpr)];
    if (!image || image.width !== w || image.height !== h) {
      Object.assign(canvas, { width: w, height: h });
      image = new ImageData(w, h);
    }
    const pixels = new Uint32Array(image.data.buffer);
    pixels.fill(0);
    const k = view.k, grow = k ** 0.25;
    // The finest cells at least 2.4 device pixels wide whose count stays within the budget.
    const inView = Math.min(regionArea, (width / (scale * k)) * (height / (scale * k * MAP_TILT)));
    const cell = CELL_SIZES.find(c => c * scale * k * dpr >= 2.4 && inView / (c * c) <= CELL_BUDGET) ?? CELL_SIZES.at(-1);
    if (!groundRows.has(cell)) groundRows.set(cell, scanRows(shapes.map(s => s.ring), y0, Math.ceil((y1 - y0) / cell), cell));
    const rows = groundRows.get(cell);
    const cellWidth = cell * scale * k;
    const grainHeight = 0.5 * GRAIN_KM * scale * k;
    const rowAt = Y => (y1 - y0 - ((Y - view.y) / k - margin) / (scale * MAP_TILT)) / cell; // row whose south edge is at screen Y
    const slab = 6 * k;
    const jLo = Math.max(0, Math.floor(rowAt(height + tall(top) + 4)) - 1);
    const jHi = Math.min(rows.length - 1, Math.ceil(rowAt(-slab)));
    const iLo = Math.max(0, Math.floor(((-view.x) / k - side) / scale / cell));
    const iHi = Math.min(Math.ceil((x1 - x0) / cell), Math.ceil(((width - view.x) / k - side) / scale / cell));
    if (jHi < jLo || iHi < iLo) return;
    // Heights in pixels for the cells in view (NaN outside the region), one row further
    // south to know where the region's front edge is.
    const cols = iHi - iLo + 1;
    const heights = new Float32Array((jHi - jLo + 2) * cols).fill(NaN);
    const shares = new Uint8Array(heights.length);
    const areas = new Uint8Array(heights.length); // the area's index + 1, 0 outside
    const near = selected && 2 * MAP_SIGMA;
    for (let j = Math.max(0, jLo - 1); j <= jHi; j += 1) {
      const yc = y0 + (j + 0.5) * cell;
      for (const [west, east, area] of rows[j]) {
        const from = Math.max(iLo, Math.ceil((west - x0) / cell - 0.5)), to = Math.min(iHi, Math.floor((east - x0) / cell - 0.5));
        for (let i = from; i <= to; i += 1) {
          const xc = x0 + (i + 0.5) * cell;
          const spike = fieldAt(fieldLevel, xc, yc) * (0.35 + 0.65 * latticeNoise(xc - x0, yc - y0, SPIKE_KM, 1));
          const at = (j - jLo + 1) * cols + i - iLo;
          heights[at] = lift(spike) * grow + fieldAt(fieldGrain, xc, yc) * latticeNoise(xc - x0, yc - y0, GRAIN_KM, 2) * grainHeight;
          shares[at] = Math.round(255 * Math.min(1, spike / top));
          areas[at] = area + 1;
        }
      }
    }
    // From the front (south) to the back, each pixel column keeps the highest pixel painted
    // so far: a cell only paints what rises above what stands in front of it.
    const th = cellWidth * MAP_TILT; // a cell's depth on screen
    const edges = Int32Array.from({ length: cols + 1 }, (_, n) => Math.max(0, Math.min(w, Math.round(px(x0 + (iLo + n) * cell) * dpr))));
    const horizon = new Int32Array(w).fill(h);
    const slabColour = pack(GROUND, 0.8);
    const lightLength = Math.hypot(...LIGHT);
    const heightAt = (at, fallback) => (Number.isNaN(heights[at]) ? fallback : heights[at]);
    // How dark the border between areas a and b is drawn: 1 for none, darkest between
    // départements.
    const borderShade = (a, b) => (a === 0 || b === 0 || a === b ? 1 : departmentOf[a] !== departmentOf[b] ? 0.55 : 0.78);
    for (let j = jLo; j <= jHi; j += 1) {
      const ground = py(y0 + j * cell);
      const yc = y0 + (j + 0.5) * cell;
      const last = j === jHi;
      for (let n = 0; n < cols; n += 1) {
        const at = (j - jLo + 1) * cols + n;
        const H = heights[at];
        if (Number.isNaN(H) || edges[n + 1] <= edges[n]) continue;
        // Lit by the slope under the column: ground facing the sun is brighter.
        const east = (n < cols - 1 ? heightAt(at + 1, H) : H) - (n > 0 ? heightAt(at - 1, H) : H);
        const north = (last ? H : heightAt(at + cols, H)) - heightAt(at - cols, H);
        const [nx, ny] = [-east / (2 * cellWidth), -north / (2 * cellWidth)];
        const facing = (nx * LIGHT[0] + ny * LIGHT[1] + LIGHT[2]) / (Math.hypot(nx, ny, 1) * lightLength);
        const shade = 0.72 + 0.36 * Math.max(0, facing);
        const dim = near && Math.hypot(x0 + (iLo + n + 0.5) * cell - selected.x, yc - selected.y) > near;
        const rgb = (dim ? greys : colours)[shares[at]];
        const colour = pack(rgb, shade);
        // A border with the area to the west or south darkens the cell's top, at least 2 px
        // thick, but not the steep side below it.
        const border = Math.min(n > 0 ? borderShade(areas[at], areas[at - 1]) : 1, borderShade(areas[at], areas[at - cols]));
        const borderColour = pack(rgb, shade * border);
        const yTop = Math.max(0, Math.round((ground - th - H) * dpr));
        const yBorder = border < 1 ? Math.max(Math.round((ground - H) * dpr), yTop + Math.round(2 * dpr)) : yTop;
        // At the region's front edge, the side of the slab the land stands on.
        const yGround = Math.round(ground * dpr), yEnd = Number.isNaN(heights[at - cols]) ? Math.round((ground + slab) * dpr) : yGround;
        for (let x = edges[n]; x < edges[n + 1]; x += 1) {
          const end = Math.min(horizon[x], yEnd);
          if (yTop >= end) continue;
          for (let y = yTop; y < end; y += 1) pixels[y * w + x] = y < yBorder ? borderColour : y < yGround ? colour : slabColour;
          horizon[x] = yTop;
        }
      }
    }
    canvas.getContext("2d").putImageData(image, 0, 0);
  }

  function draw() {
    world.replaceChildren();
    paintGround();
    const widen = view.k ** 0.35;
    const needlePath = (x, base, h, w) => `M${(x - w).toFixed(1)},${base.toFixed(1)}L${x.toFixed(1)},${(base - h).toFixed(1)}L${(x + w).toFixed(1)},${base.toFixed(1)}Z`;
    if (selected) {
      const x = px(selected.x), base = foot(selected), h = tall(selected.value), w = 2.6 * widen;
      const share = selected.value / (top || 1);
      svg("path", { d: needlePath(x, base, h, w), fill: `url(#spike-${Math.min(BANDS - 1, Math.floor(share * BANDS))})`, stroke: "#191919", "stroke-width": 1 }, world);
    }

    // Labels on the highest spikes in view, kept apart; the selected city alone if any.
    const labels = [];
    const inView = place => {
      const x = px(place.x), y = foot(place) - tall(place.value);
      return x > 30 && x < width - 30 && y > 20 && py(place.y) < height;
    };
    if (selected) {
      labels.push({ x: px(selected.x), y: foot(selected) - tall(selected.value), half: 0, place: selected,
        name: `${data.communes[selected.code].toUpperCase()} · ${fmt(selected.value)}` });
    }
    for (const place of selected ? [] : [...peaks].filter(inView).sort((a, b) => b.value - a.value)) {
      if (labels.length === MAP_PEAKS_LABELLED) break;
      const name = data.communes[place.code].toUpperCase();
      const x = px(place.x), y = foot(place) - tall(place.value);
      const half = textWidth(name, 11, 600) / 2 + 6;
      if (labels.some(l => Math.hypot(l.place.x - place.x, l.place.y - place.y) < 10 / view.k ||
        (Math.abs(l.x - x) < l.half + half && Math.abs(l.y - y) < 24))) continue;
      labels.push({ x, y, half, name, place });
    }
    if (parisCentre && !labels.some(l => l.place.code.startsWith("75"))) {
      svgText(world, px(parisCentre[0]), py(parisCentre[1]) + 18, "PARIS", { "text-anchor": "middle", class: "relief-place halo" });
    }
    for (const { x, y, name } of labels) {
      svg("line", { x1: x, y1: y - 3, x2: x, y2: y - 14, stroke: "#191919", "stroke-width": 1, opacity: 0.5 }, world);
      svgText(world, x, y - 18, name, { "text-anchor": "middle", class: "relief-label halo" });
    }
    if (selected) svg("circle", { cx: px(selected.x), cy: foot(selected), r: 6, fill: "none", stroke: "#191919", "stroke-width": 2 }, world);
    zoomOut.disabled = reset.disabled = view.k <= 1;
    zoomIn.disabled = view.k >= MAP_MAX_ZOOM;
  }
  let frame = 0;
  const redraw = () => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); });
  };
  // Zoom by `factor` keeping the point (x, y) of the frame still.
  const zoomAt = (x, y, factor) => {
    const k = Math.min(MAP_MAX_ZOOM, Math.max(1, view.k * factor));
    view.x = x - ((x - view.x) * k) / view.k;
    view.y = y - ((y - view.y) * k) / view.k;
    view.k = k;
    clampView();
    redraw();
  };

  // Scale: from the ground to the highest spike (at this zoom).
  const legend = svg("linearGradient", { id: "map-scale" }, defs);
  [0, 0.25, 0.5, 0.75, 1].forEach(share => svg("stop", { offset: `${share * 100}%`, "stop-color": spikeColor(share) }, legend));
  svg("rect", { x: side, y: height - 22, width: 140, height: 6, rx: 2, fill: "url(#map-scale)" }, root);
  svgText(root, side, height - 28, unit(), { class: "relief-place", "text-anchor": "start" });
  svgText(root, side + 146, height - 16, fmt(top), { class: "relief-place", "text-anchor": "start" });

  // Zoom buttons, over the top right corner.
  const controls = element("div", "map-zoom");
  const button = (text, title, onClick) => {
    const b = element("button", "", text);
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.addEventListener("click", onClick);
    controls.appendChild(b);
    return b;
  };
  const zoomIn = button("+", t("mapZoomIn"), () => zoomAt(width / 2, height / 2, 2));
  const zoomOut = button("−", t("mapZoomOut"), () => zoomAt(width / 2, height / 2, 0.5));
  const reset = button("⟲", t("mapZoomReset"), () => {
    Object.assign(view, { k: 1, x: 0, y: 0 });
    redraw();
  });
  const hint = element("div", "map-hint", t("mapZoomHint"));

  // Pointer: hover the nearest city, drag to pan, pinch or Ctrl/⌘ + wheel to zoom,
  // double-click to zoom in, click a city to select it.
  const local = event => {
    const box = root.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  };
  const nearest = event => {
    const [x0p, y0p] = local(event);
    let best = null, bestDistance = 16;
    for (const place of peaks) {
      const x = px(place.x), y = foot(place), h = tall(place.value);
      const distance = Math.hypot(x - x0p, Math.max(y - h - y0p, 0, y0p - y));
      if (distance < bestDistance) [best, bestDistance] = [place, distance];
    }
    return best;
  };
  const pointers = new Map();
  let drag = null, pinch = null, moved = false;
  root.addEventListener("pointerdown", event => {
    pointers.set(event.pointerId, local(event));
    if (pointers.size === 1) {
      drag = { start: local(event), view: { ...view } };
      moved = false;
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { distance: Math.hypot(a[0] - b[0], a[1] - b[1]), k: view.k };
      drag = null;
    }
  });
  root.addEventListener("pointermove", event => {
    if (pointers.has(event.pointerId)) pointers.set(event.pointerId, local(event));
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a[0] - b[0], a[1] - b[1]);
      zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (pinch.k * distance) / pinch.distance / view.k);
      moved = true;
      return hideTip();
    }
    if (drag) {
      const [x, y] = local(event);
      const [dx, dy] = [x - drag.start[0], y - drag.start[1]];
      if (Math.hypot(dx, dy) > 4) moved = true;
      if (moved && view.k > 1) {
        root.setPointerCapture?.(event.pointerId);
        Object.assign(view, { x: drag.view.x + dx, y: drag.view.y + dy });
        clampView();
        redraw();
        return hideTip();
      }
    }
    const place = nearest(event);
    if (!place) return hideTip();
    showTip(event, {
      head: communeLabel(place.code),
      rows: [
        ...(absolute() ? [{ value: whole.format(place.disruptions), label: t("mapOwnCount") }] : [
          { value: oneDecimal.format(rate(place.disruptions, place.buses)), label: t("mapOwnRate") },
          { value: oneDecimal.format(place.value), label: t("mapAroundRate") },
        ]),
      ],
      foot: t("mapTip", { disruptions: whole.format(place.disruptions), buses: whole.format(place.buses) }),
    });
  });
  const release = event => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!pointers.size) drag = null;
  };
  root.addEventListener("pointerup", release);
  root.addEventListener("pointercancel", release);
  root.addEventListener("pointerleave", event => {
    release(event);
    hideTip();
  });
  root.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) {
      hint.classList.add("shown");
      clearTimeout(hint.timer);
      hint.timer = setTimeout(() => hint.classList.remove("shown"), 1200);
      return;
    }
    event.preventDefault();
    const [x, y] = local(event);
    zoomAt(x, y, Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.0025)));
  }, { passive: false });
  root.addEventListener("dblclick", event => {
    event.preventDefault();
    const [x, y] = local(event);
    zoomAt(x, y, event.shiftKey ? 0.5 : 2);
  });
  root.addEventListener("click", event => {
    if (moved) return;
    const place = nearest(event);
    // Clicking the selected city again clears the selection.
    if (place) setFilters({ commune: place.code === state.commune ? "" : place.code, department: "" });
  });
  draw();
  container.replaceChildren(canvas, root, controls, hint);
}

// ---------- state and wiring ----------

function render() {
  hideTip();
  const range = periodRange();
  const inRange = data.disruptions.filter(d => d.days.some(([a, b]) => a <= range[1] && b >= range[0]));
  const filters = { ...placeFilters(), ...whoFilters() };
  const slice = inRange.filter(d => d.lineObjects.some(line => lineMatches(line, filters)));

  for (const button of document.querySelectorAll("#period button")) {
    button.setAttribute("aria-checked", String(button.dataset.period === state.period));
  }
  for (const button of document.querySelectorAll("#scale button")) {
    button.setAttribute("aria-checked", String(button.dataset.scale === state.scale));
  }
  for (const node of document.querySelectorAll("[data-i18n-count]")) {
    node.textContent = t(absolute() ? node.dataset.i18nCount : node.dataset.i18n);
  }
  for (const combo of comboboxes) combo.refresh();
  document.getElementById("reset").hidden = !state.department && !state.commune && !state.company && !state.operator && state.period === "all";

  renderTiles(slice, range);
  renderPodium(inRange);
  const companyOrder = renderCompanies(inRange);
  renderDepartments(inRange);
  renderTrend(slice, range);
  renderReasons(inRange, companyOrder);
  renderCancelDays(slice, range);
  renderCancelCompanies(inRange, range);
  renderOperators(inRange);
  renderCancelOperators(inRange, range);
  renderList(slice);
  renderDistance(inRange);
  renderMap(inRange);
  writeHash();
}

function setFilters(changes) {
  Object.assign(state, changes);
  state.listShown = LIST_PAGE;
  render();
}

function writeHash() {
  const params = new URLSearchParams();
  if (state.period !== "all") params.set("period", state.period);
  if (absolute()) params.set("scale", "count");
  if (state.commune) params.set("city", state.commune);
  else if (state.department) params.set("department", state.department);
  if (state.operator) params.set("operator", state.operator);
  else if (state.company) params.set("company", state.company);
  if (state.language !== BROWSER_LANGUAGE) params.set("lang", state.language);
  const hash = params.toString();
  history.replaceState(null, "", hash ? `#${hash}` : location.pathname + location.search);
}

function readHash() {
  const params = new URLSearchParams(location.hash.slice(1));
  const period = params.get("period");
  state.period = PERIODS.includes(period) ? period : "all";
  state.scale = params.get("scale") === "count" ? "count" : "rate";
  state.language = params.get("lang") in STRINGS ? params.get("lang") : BROWSER_LANGUAGE;
  state.commune = params.get("city") in data.communes ? params.get("city") : "";
  state.department = state.commune ? departmentOf(state.commune)
    : data.departments.includes(params.get("department")) ? params.get("department") : "";
  state.operator = params.get("operator") in data.operators ? params.get("operator") : "";
  state.company = state.operator ? data.operators[state.operator]
    : data.companies.includes(params.get("company")) ? params.get("company") : "";
}

// A dropdown list with a search field (the ARIA combobox pattern): type to narrow the
// list (accents and case ignored), arrow keys to move, Enter to pick, Escape to close.
function combobox(id, { allLabel, options, value, onSelect }) {
  const input = document.getElementById(`${id}-input`);
  const list = document.getElementById(`${id}-list`);
  let shown = [];
  let active = -1;

  const refresh = () => {
    input.placeholder = allLabel();
    if (document.activeElement !== input) input.value = options().find(option => option.value === value())?.label || "";
  };
  const setActive = index => {
    list.querySelector(".active")?.classList.remove("active");
    active = index;
    const item = shown[index] && list.children[index];
    if (!item) return input.removeAttribute("aria-activedescendant");
    item.classList.add("active");
    item.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", item.id);
  };
  const close = () => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  };
  const choose = index => {
    const option = shown[index];
    if (!option) return;
    close();
    input.blur();
    onSelect(option.value);
  };
  const open = query => {
    const words = normalize(query).split(/\s+/).filter(Boolean);
    const matches = options().filter(option => {
      const text = normalize(`${option.label} ${option.search || ""}`);
      return words.every(word => text.includes(word));
    });
    shown = words.length ? matches : [{ value: "", label: allLabel(), kind: "all" }, ...matches];
    list.replaceChildren(...shown.map((option, i) => {
      const item = element("li", `option ${option.kind || ""}`, option.label);
      item.id = `${id}-option-${i}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(option.value === value()));
      item.addEventListener("mousedown", event => {
        event.preventDefault();
        choose(i);
      });
      return item;
    }));
    if (!shown.length) list.appendChild(element("li", "option empty", t("noMatch")));
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    setActive(words.length ? 0 : Math.max(0, shown.findIndex(option => option.value === value())));
  };

  input.addEventListener("focus", () => {
    input.value = "";
    open("");
  });
  input.addEventListener("input", () => open(input.value));
  input.addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (list.hidden) return open(input.value);
      setActive(Math.max(0, Math.min(shown.length - 1, active + (event.key === "ArrowDown" ? 1 : -1))));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!list.hidden) choose(active);
    } else if (event.key === "Escape") {
      close();
      input.blur();
    }
  });
  input.addEventListener("blur", () => {
    close();
    refresh();
  });
  return { refresh };
}

function makeComboboxes() {
  const byName = (a, b) => a.label.localeCompare(b.label, "fr", { numeric: true });
  const cities = Object.keys(data.communes).map(code => ({ value: code, label: communeLabel(code), search: code })).sort(byName);
  const operatorsOf = company => Object.keys(data.operators).filter(op => data.operators[op] === company)
    .map(op => ({ value: `o:${op}`, label: op, kind: "operator" })).sort(byName);
  return [
    combobox("department", {
      allLabel: () => t("allDepartments"),
      options: () => data.departments.map(department => ({ value: department, label: department })),
      value: () => state.department,
      onSelect: department => setFilters({ department, commune: "" }),
    }),
    combobox("city", {
      allLabel: () => t("allCities"),
      options: () => cities.filter(city => !state.department || city.value.startsWith(state.department.slice(0, 2))),
      value: () => state.commune,
      onSelect: commune => setFilters(commune ? { commune, department: departmentOf(commune) } : { commune: "" }),
    }),
    combobox("company", {
      allLabel: () => t("allCompanies"),
      options: () => data.companies.flatMap(company => [{ value: `c:${company}`, label: label(company), kind: "group" }, ...operatorsOf(company)]),
      value: () => (whoKey() === "*" ? "" : whoKey()),
      onSelect: who => setFilters(
        who.startsWith("o:") ? { operator: who.slice(2), company: data.operators[who.slice(2)] }
          : { company: who.slice(2), operator: "" }),
    }),
  ];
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
  twoDecimals = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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
  for (const button of document.querySelectorAll("#scale button")) button.textContent = t("scales")[button.dataset.scale];

  const longDay = new Intl.DateTimeFormat(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  for (const node of document.querySelectorAll(".reference-day")) node.textContent = longDay.format(utcDate(data.reference_day));
  const start = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(utcDate(data.first_day));
  document.getElementById("subtitle").textContent =
    t("subtitle", { start, last: stampLabel(data.updated), days: data.snapshots_per_day.length });
  fillLegends();
}

function init() {
  document.getElementById("period").replaceChildren(...PERIODS.map(value => {
    const button = element("button");
    button.type = "button";
    button.dataset.period = value;
    button.setAttribute("role", "radio");
    button.addEventListener("click", () => setFilters({ period: value }));
    return button;
  }));
  document.getElementById("scale").replaceChildren(...["rate", "count"].map(value => {
    const button = element("button");
    button.type = "button";
    button.dataset.scale = value;
    button.setAttribute("role", "radio");
    button.addEventListener("click", () => setFilters({ scale: value }));
    return button;
  }));
  for (const button of document.querySelectorAll("#language button")) {
    button.addEventListener("click", () => {
      state.language = button.dataset.lang;
      applyLanguage();
      render();
    });
  }
  comboboxes = makeComboboxes();
  document.getElementById("reset").addEventListener("click", () => {
    setFilters({ period: "all", department: "", commune: "", company: "", operator: "" });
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
  document.getElementById("cancel-operators-more").addEventListener("click", () => {
    state.allCancelOperators = !state.allCancelOperators;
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

fetch("idf_arrondissements.json")
  .then(response => (response.ok ? response.json() : null))
  .then(payload => {
    borders = payload;
    if (data) render();
  })
  .catch(() => {});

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

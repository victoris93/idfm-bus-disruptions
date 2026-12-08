"""Plot the disruptions on Île-de-France bus lines, grouped by the company running them.

Reads what ``fetch_prim_data.py`` and ``count_buses.py`` saved under ``data/`` and
draws one panel, ``data/prim_traffic_panel.png``:

- disruptions per 100 buses in service, per company, split by type (deviation,
  cancelled departures, ...);
- which reasons the messages give, per company;
- the same rate for every operating company (the local subsidiaries);
- the same rate per département, each line counted in the département holding most
  of its stops;
- once the snapshots cover two days or more: disruptions per day, by type and per
  company.

A "disruption" is one PRIM traffic message with severity BLOQUANTE or PERTURBEE that
touches a bus line or one of its stops, and is not caused by road works. Its type and
reason come from the message text, through the keyword rules below.

Run from the repository root::

    uv run plot_perturbations.py
"""

import gzip
import html
import json
import re
from pathlib import Path

import matplotlib.dates as mdates
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from loguru import logger
from matplotlib.colors import LinearSegmentedColormap
from matplotlib.gridspec import GridSpec

from data_paths import (
    BUS_TRIP_SPANS,
    LINE_DEPARTMENTS,
    PANEL,
    REFERENTIEL,
    SNAPSHOT_DIR,
)

REFERENCE_DAY = "Tue 8 Dec 2026"  # the day count_buses.py reads from the GTFS
MIN_BUSES_RANKED = 20  # smaller operating companies are left out of the ranking

# Company = the group behind each operating company, by the start of its name.
COMPANY_PREFIXES = [
    ("Transdev", "Transdev"),
    ("Keolis", "Keolis"),
    ("RATP Cap", "RATP Cap"),
    ("RD ", "RD (RATP Dev)"),
    ("RATP", "RATP"),
    ("Francilité", "Francilité"),
    ("Origami", "Origami"),
    ("SNCF", "SNCF"),
]
OTHER_COMPANY = "Other operators"

# Lines mainly outside Île-de-France (3 of 1,947) are left out of the département plot.
DEPARTMENT_NAMES = {
    "75": "75 Paris",
    "77": "77 Seine-et-Marne",
    "78": "78 Yvelines",
    "91": "91 Essonne",
    "92": "92 Hauts-de-Seine",
    "93": "93 Seine-Saint-Denis",
    "94": "94 Val-de-Marne",
    "95": "95 Val-d'Oise",
}

# A message matching several types gets the first one.
TYPE_PATTERNS = {
    "Cancelled departures": (
        r"courses? non réalisée"
        r"|ne (?:sera|seront|pourra|pourront) (?:pas )?(?:être )?assurée"
        r"|(?:pas|non) (?:assurée|effectuée?)"
        r"|(?:départ|course)s?\b[^.]{0,40}supprimé|annulé"
    ),
    "Service interrupted": (
        r"interrompu|ne circule(?:ra|ront)? pas|immobilisée|suspendu"
    ),
    "Deviation, stops not served": (
        r"dévi|desservi|reporté|déplacé|itinéraire|arrêts?\b[^.]{0,40}supprimé"
    ),
    "Delays, irregular service": (
        r"retard|ralenti|perturb|vitesse réduite|temps de parcours|attente"
    ),
    "Timetable change": r"horaire",
}
OTHER_TYPE = "Other"
TYPE_COLORS = {  # reference palette slots 1-5 in order, gray for the leftover
    "Deviation, stops not served": "#257de0",
    "Cancelled departures": "#f47230",
    "Service interrupted": "#00b894",
    "Delays, irregular service": "#f2a600",
    "Timetable change": "#ee7fac",
    OTHER_TYPE: "#a3a3a3",
}

WORKS = "Works, road closures"  # left out of every plot

# Reason given in the message: the explicit "Raison : ..." / "en raison de ..." phrase
# is matched first, the whole text only when that phrase is missing or matches nothing.
REASON_PATTERNS = {
    "Operating problems (staff, vehicles)": (
        r"exploitation|personnel|effectif|conducteur|panne|technique|véhicule|matériel"
    ),
    "Demonstration": r"manifestation",
    "Events, markets, festivities": (
        r"marché(?! international)|brocante|braderie|fête|noël|illumination|festiv"
        r"|événement|évènement|cérémonie|commémoration|défilé|course à pied|marathon"
        r"|salon"
    ),
    WORKS: (
        r"travaux|chantier|voirie|réfection|aménagement|fermeture|éboulement|barrée?"
    ),
    "Road traffic": (
        r"conditions de circulation|difficultés de circulation|embouteillage|bouchon"
        r"|congestion"
    ),
    "Obstructive parking": r"stationnement",
    "Street incident, accident, security": (
        r"voie publique|accident|sécurité|police|malveillance|colis|agression|secours"
        r"|pompiers"
    ),
    "Weather": r"intempérie|neige|verglas|météo|inondation|tempête",
    "Strike": r"grève|mouvement social",
}
NOT_STATED = "Not stated"
TITLE_LINE = re.compile(r"(?:bus|ligne)\s+([\w-]+)\s*:", re.IGNORECASE)
EXPLICIT_REASON = re.compile(
    r"(?:raison|motif)\s*:\s*([^.;<]+)"
    r"|en raison (?:de la |de l'|de l’|du |des |de |d'|d’)([^,.;:]+)"
    r"|suite (?:à la |à l'|à l’|à |au |aux )([^,.;:]+)"
)

TEXT = "#191919"
TEXT_SECONDARY = "#666666"
GRID = "#e6e6e6"
BAR = "#257de0"
SEQUENTIAL = LinearSegmentedColormap.from_list(
    "blue",
    ["#ffffff", "#cce3fd", "#84b9f3", "#338ced", "#2370cd", "#0f4a96", "#0e3d7e"],
)


def company_of(operator: str) -> str:
    """Return the group behind an operating company: 'Transdev Melun' -> Transdev."""
    for prefix, company in COMPANY_PREFIXES:
        if operator.startswith(prefix):
            return company
    return OTHER_COMPANY


def plain_text(message: str | None) -> str:
    """Strip HTML tags and entities from a PRIM message, lower-cased."""
    text = html.unescape(re.sub(r"<[^>]+>", " ", message or ""))
    return re.sub(r"\s+", " ", text).strip().lower()


def disruption_type(text: str) -> str:
    """Classify a message as the first of TYPE_PATTERNS it matches."""
    for name, pattern in TYPE_PATTERNS.items():
        if re.search(pattern, text):
            return name
    return OTHER_TYPE


def reason_in(text: str) -> str | None:
    """Return the first REASON_PATTERNS entry found in ``text``, if any."""
    for name, pattern in REASON_PATTERNS.items():
        if re.search(pattern, text):
            return name
    return None


def disruption_reason(text: str, cause: str) -> str:
    """Return the reason a message gives: explicit phrase, whole text, then cause."""
    explicit = EXPLICIT_REASON.search(text)
    phrase = (
        next((group for group in explicit.groups() if group), "") if explicit else ""
    )
    reason = reason_in(phrase) or reason_in(text)
    if reason is None and cause == "TRAVAUX":
        return WORKS
    return reason or NOT_STATED


def read_snapshot(path: Path) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Return one snapshot's disruptions and their (disruption_id, id_line) pairs."""
    payload = json.loads(gzip.decompress(path.read_bytes()))
    stamp = path.name.removeprefix("disruptions_").removesuffix(".json.gz")
    taken = pd.Timestamp(stamp).tz_convert("Europe/Paris")
    rows = []
    for item in payload["disruptions"]:
        text = plain_text(item.get("title")) + " " + plain_text(item.get("message"))
        rows.append(
            {
                "disruption_id": item["id"],
                "taken": taken,
                "severity": item["severity"],
                "cause": item["cause"],
                "periods": [
                    (pd.Timestamp(p["begin"]), pd.Timestamp(p["end"]))
                    for p in item["applicationPeriods"]
                ],
                "type": disruption_type(text),
                "reason": disruption_reason(text, item["cause"]),
                "text": text,
            }
        )
    links = pd.DataFrame(
        [
            {
                "disruption_id": disruption_id,
                "id_line": line["id"].removeprefix("line:IDFM:"),
                "line_name": line["shortName"].lower(),
                "on_line": impacted["type"] == "line",
            }
            for line in payload["lines"]
            for impacted in line["impactedObjects"]
            for disruption_id in impacted["disruptionIds"]
        ]
    )
    titles = {item["id"]: item["title"] for item in payload["disruptions"]}
    return pd.DataFrame(rows), owning_links(links, titles)


def owning_links(links: pd.DataFrame, titles: dict[str, str]) -> pd.DataFrame:
    """Keep the lines each disruption is about, out of every line PRIM lists it under.

    PRIM lists a disruption filed on a stop under every line serving that stop, so a
    "Bus 58 : Travaux" message also shows up on lines 21, 27, 38 ... Keep a disruption's
    line-level links when it has some; else the stop links of the line its title names;
    else all its stop links.
    """
    named = {
        key: match.group(1).lower()
        for key, title in titles.items()
        if (match := TITLE_LINE.match(title))
    }
    links = links.assign(is_named=links.line_name == links.disruption_id.map(named))
    has_line_link = links.on_line.groupby(links.disruption_id).transform("any")
    has_named_link = links.is_named.groupby(links.disruption_id).transform("any")
    keep = links.on_line | (~has_line_link & (links.is_named | ~has_named_link))
    return links[keep][["disruption_id", "id_line"]].drop_duplicates()


def peak_buses(spans: pd.DataFrame, by: str) -> pd.Series:
    """Return, per value of ``by``, the most bus trips in progress at one minute."""
    minutes = np.arange(0, 30 * 3600, 60)
    peaks = {}
    for key, trips in spans.groupby(by):
        starts, ends = (
            np.sort(trips.start_s.to_numpy()),
            np.sort(trips.end_s.to_numpy()),
        )
        in_progress = np.searchsorted(starts, minutes, side="right") - np.searchsorted(
            ends, minutes, side="right"
        )
        peaks[key] = int(in_progress.max())
    return pd.Series(peaks, name="buses")


def style(ax: plt.Axes, title: str, subtitle: str, grid_axis: str = "x") -> None:
    """Give an axis the panel's light, recessive look and a two-line heading."""
    ax.set_title(title, loc="left", fontsize=15, fontweight="bold", color=TEXT, pad=30)
    ax.annotate(
        subtitle,
        xy=(0, 1),
        xycoords="axes fraction",
        xytext=(0, 8),
        textcoords="offset points",
        fontsize=10.5,
        color=TEXT_SECONDARY,
        va="bottom",
    )
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)
    for side in ("left", "bottom"):
        ax.spines[side].set_color("#bdbdbd")
    ax.tick_params(colors=TEXT_SECONDARY, labelcolor=TEXT, labelsize=10.5)
    if grid_axis:
        ax.grid(axis=grid_axis, color=GRID, linewidth=0.8)
        ax.set_axisbelow(True)


def plot_rate_by_type(
    ax: plt.Axes, counts: pd.DataFrame, buses: pd.Series, total: pd.Series
) -> list[str]:
    """Stacked bars: disruptions per 100 buses per company, split by type.

    Returns:
        The companies from lowest to highest rate, the order the other plots reuse.
    """
    order = (total / buses).sort_values().index.tolist()
    rates = (
        counts.reindex(index=order, columns=list(TYPE_COLORS), fill_value=0).div(
            buses[order], axis=0
        )
        * 100
    )
    left = np.zeros(len(order))
    for name, color in TYPE_COLORS.items():
        values = rates[name].to_numpy()
        if not values.any():
            continue
        ax.barh(
            order,
            values,
            left=left,
            color=color,
            edgecolor="white",
            linewidth=2,
            height=0.7,
            label=name,
        )
        left += values
    for y, company in enumerate(order):
        ax.text(
            left[y] + 0.3,
            y,
            f"{left[y]:.1f}   ({total[company]} disruptions, {buses[company]} buses)",
            va="center",
            fontsize=10,
            color=TEXT,
        )
    ax.set_xlim(0, left.max() * 1.45)
    ax.set_xlabel(
        "Disruptions per 100 buses in service", color=TEXT_SECONDARY, fontsize=11
    )
    ax.legend(
        ncol=3,
        loc="upper center",
        bbox_to_anchor=(0.5, -0.1),
        frameon=False,
        fontsize=10,
        labelcolor=TEXT,
    )
    return order


def plot_reasons(ax: plt.Axes, shares: pd.DataFrame, counts: pd.Series) -> None:
    """Heatmap: share of each company's disruptions that give each reason."""
    image = ax.imshow(
        shares.to_numpy(), cmap=SEQUENTIAL, vmin=0, vmax=100, aspect="auto"
    )
    for (row, col), value in np.ndenumerate(shares.to_numpy()):
        if value >= 0.5:
            ax.text(
                col,
                row,
                f"{value:.0f}",
                ha="center",
                va="center",
                fontsize=10,
                color="white" if value > 55 else TEXT,
            )
    ax.set_xticks(
        range(shares.shape[1]),
        [c.replace(" (", "\n(") for c in shares.columns],
        rotation=30,
        ha="right",
    )
    ax.set_yticks(
        range(shares.shape[0]),
        [f"{company}  (n={counts[company]})" for company in shares.index],
    )
    ax.tick_params(length=0)
    for spine in ax.spines.values():
        spine.set_visible(False)
    colorbar = plt.colorbar(image, ax=ax, fraction=0.025, pad=0.01)
    colorbar.set_label("% of the company's disruptions", color=TEXT_SECONDARY)
    colorbar.outline.set_visible(False)


def plot_operator_ranking(ax: plt.Axes, table: pd.DataFrame) -> None:
    """Bars: disruptions per 100 buses for every operating company, highest on top."""
    table = table.sort_values("rate")
    ax.barh(table.index, table.rate, color=BAR, height=0.7)
    for y, row in enumerate(table.itertuples()):
        ax.text(
            row.rate + 0.3,
            y,
            f"{row.rate:.1f}  ({row.disruptions:.0f} / {row.buses:.0f})",
            va="center",
            fontsize=9,
            color=TEXT,
        )
    ax.set_ylim(-0.7, len(table) - 0.3)
    ax.set_xlim(0, table.rate.max() * 1.3)
    ax.tick_params(axis="y", labelsize=9.5)
    ax.set_xlabel(
        "Disruptions per 100 buses in service", color=TEXT_SECONDARY, fontsize=11
    )


def daily_counts(disruptions: pd.DataFrame, links: pd.DataFrame) -> pd.DataFrame:
    """Return (disruption_id, day, type, company) for each day a disruption was live.

    A day counts when a snapshot taken that day lists the disruption and one of its
    application periods overlaps that day.
    """
    rows = []
    for item in disruptions.itertuples():
        day = item.taken.tz_localize(None).normalize()
        if any(
            begin < day + pd.Timedelta(days=1) and end > day
            for begin, end in item.periods
        ):
            rows.append(
                {"disruption_id": item.disruption_id, "day": day, "type": item.type}
            )
    seen = pd.DataFrame(rows).drop_duplicates(["disruption_id", "day"])
    return seen.merge(
        links[["disruption_id", "company"]].drop_duplicates(), on="disruption_id"
    )


def plot_trend_by_type(ax: plt.Axes, daily: pd.DataFrame) -> None:
    """Lines: distinct disruptions live each day, per type, all companies together."""
    per_day = (
        daily.drop_duplicates(["disruption_id", "day"])
        .groupby(["day", "type"])
        .size()
        .unstack(fill_value=0)
    )
    for name, color in TYPE_COLORS.items():
        if name in per_day:
            ax.plot(
                per_day.index,
                per_day[name],
                color=color,
                linewidth=2,
                marker="o",
                markersize=5,
                label=name,
            )
    ax.xaxis.set_major_locator(mdates.DayLocator(interval=max(1, len(per_day) // 12)))
    ax.xaxis.set_major_formatter(mdates.DateFormatter("%d %b"))
    ax.set_ylabel("Disruptions live that day", color=TEXT_SECONDARY, fontsize=11)
    ax.legend(ncol=2, frameon=False, fontsize=10, labelcolor=TEXT)


def plot_trend_by_company(
    ax: plt.Axes, daily: pd.DataFrame, buses: pd.Series, order: list[str]
) -> None:
    """Heatmap: disruptions live each day per 100 buses, per company."""
    per_day = (
        daily.groupby(["company", "day"]).disruption_id.nunique().unstack(fill_value=0)
    )
    rates = per_day.div(buses, axis=0).reindex(order[::-1]).fillna(0) * 100
    image = ax.imshow(rates.to_numpy(), cmap=SEQUENTIAL, aspect="auto", vmin=0)
    ax.set_yticks(range(len(rates)), rates.index)
    step = max(1, len(rates.columns) // 12)
    ax.set_xticks(
        range(0, len(rates.columns), step),
        [d.strftime("%d %b") for d in rates.columns[::step]],
    )
    ax.tick_params(length=0)
    for spine in ax.spines.values():
        spine.set_visible(False)
    colorbar = plt.colorbar(image, ax=ax, fraction=0.025, pad=0.01)
    colorbar.set_label("Disruptions per 100 buses", color=TEXT_SECONDARY)
    colorbar.outline.set_visible(False)


def main() -> None:
    """Build the panel from the cached snapshots, referential and bus counts."""
    snapshot_paths = sorted(SNAPSHOT_DIR.glob("disruptions_*.json.gz"))
    parsed = [read_snapshot(path) for path in snapshot_paths]
    all_disruptions = pd.concat([d for d, _ in parsed], ignore_index=True)
    all_disruptions = all_disruptions[
        (all_disruptions.severity != "INFORMATION") & (all_disruptions.reason != WORKS)
    ]
    links = pd.concat([links for _, links in parsed]).drop_duplicates()

    referentiel = pd.read_csv(REFERENTIEL, sep=";", encoding="utf-8-sig")
    bus_lines = referentiel[referentiel.transportmode == "bus"][
        ["id_line", "operatorname"]
    ]
    bus_lines = bus_lines.merge(
        pd.read_parquet(LINE_DEPARTMENTS), on="id_line", how="left"
    )
    bus_lines["company"] = bus_lines.operatorname.map(company_of)
    bus_lines["department"] = bus_lines.department.map(DEPARTMENT_NAMES)
    links = links.merge(bus_lines, on="id_line")

    spans = pd.read_parquet(BUS_TRIP_SPANS).dropna().merge(bus_lines, on="id_line")
    buses_per_company = peak_buses(spans, "company")
    buses_per_operator = peak_buses(spans, "operatorname")
    buses_per_department = peak_buses(spans, "department")

    latest = all_disruptions.sort_values("taken").drop_duplicates(
        "disruption_id", keep="last"
    )
    on_bus = latest.merge(links, on="disruption_id")
    per_company = on_bus.drop_duplicates(["disruption_id", "company"])
    type_counts = per_company.groupby(["company", "type"]).size().unstack(fill_value=0)
    total = (
        per_company.groupby("company")
        .size()
        .reindex(buses_per_company.index, fill_value=0)
    )
    per_department = on_bus.drop_duplicates(["disruption_id", "department"])
    department_counts = (
        per_department.groupby(["department", "type"]).size().unstack(fill_value=0)
    )
    department_total = (
        per_department.groupby("department")
        .size()
        .reindex(buses_per_department.index, fill_value=0)
    )
    distinct = on_bus.drop_duplicates("disruption_id")
    logger.info(f"{len(distinct)} disruptions on bus lines, by type:")
    logger.info(distinct.type.value_counts())
    logger.info(f"reasons:\n{distinct.reason.value_counts()}")

    first, last = all_disruptions.taken.min(), all_disruptions.taken.max()
    daily = daily_counts(all_disruptions, links)
    has_trend = daily.day.nunique() >= 2

    height = 37 if has_trend else 29
    fig = plt.figure(figsize=(26, height), facecolor="white")
    grid = GridSpec(
        4 if has_trend else 3,
        2,
        figure=fig,
        width_ratios=[1.25, 1],
        top=1 - 2.4 / height,
        height_ratios=[1, 1.05, 0.85, 0.8] if has_trend else [1, 1.05, 0.85],
        hspace=0.4,
        wspace=0.42,
    )
    window = (
        f"{first:%d %b %Y}"
        if first.date() == last.date()
        else f"{first:%d %b} – {last:%d %b %Y}"
    )
    fig.suptitle(
        "Disruptions on Île-de-France bus lines, by operating company",
        x=0.06,
        y=0.985,
        ha="left",
        fontsize=22,
        fontweight="bold",
        color=TEXT,
    )
    note = (
        f"PRIM disruption feed, {len(snapshot_paths)} snapshot(s) ({window}): "
        f"{len(distinct)} distinct disruptions (severity bloquante or perturbée, "
        f"road works left out) "
        f"on bus lines or their stops. Buses = most bus trips in progress at once on "
        f"{REFERENCE_DAY}\n(IDFM GTFS). A disruption on several companies' lines "
        f"counts once for each. Type and reason are read from the message text with "
        f"the keyword rules in plot_perturbations.py."
    )
    if not has_trend:
        note += (
            "\nNo trend since the school start (1 Sept): PRIM keeps no history (its "
            "feed and its Navitia API drop ended disruptions), and the only "
            "third-party archive found covers a small, shifting part of the lines."
            "\nupdate_data.sh takes a snapshot every 30 minutes; a trend row appears "
            "once the snapshots span two days."
        )
    fig.text(
        0.06,
        0.968,
        note,
        fontsize=12,
        color=TEXT_SECONDARY,
        va="top",
        linespacing=1.5,
    )

    ax_type = fig.add_subplot(grid[0, 0])
    order = plot_rate_by_type(ax_type, type_counts, buses_per_company, total)
    style(
        ax_type,
        "Disruptions per 100 buses, by type",
        "Companies group their local subsidiaries; bar = all types, number = its total",
    )

    ax_reason = fig.add_subplot(grid[1, 0])
    overall = distinct.reason.value_counts()
    reasons = per_company.groupby(["company", "reason"]).size().unstack(fill_value=0)
    reasons.loc["All bus companies"] = overall
    reason_order = sorted(overall.index, key=lambda r: (r == NOT_STATED, -overall[r]))
    row_order = ["All bus companies"] + [c for c in order[::-1] if c in reasons.index]
    reasons = reasons.reindex(index=row_order, columns=reason_order, fill_value=0)
    plot_reasons(
        ax_reason, reasons.div(reasons.sum(axis=1), axis=0) * 100, reasons.sum(axis=1)
    )
    style(
        ax_reason,
        "Reasons given in the messages",
        "% of each company's disruptions; columns sorted by overall count",
        grid_axis="",
    )

    ax_department = fig.add_subplot(grid[2, 0])
    plot_rate_by_type(
        ax_department, department_counts, buses_per_department, department_total
    )
    style(
        ax_department,
        "Disruptions per 100 buses, by département",
        "Each line counts in the département holding most of its stops; "
        "bar = all types, number = its total",
    )

    ax_rank = fig.add_subplot(grid[0:3, 1])
    operators = (
        on_bus.drop_duplicates(["disruption_id", "operatorname"])
        .groupby("operatorname")
        .size()
    )
    ranking = pd.DataFrame(
        {"buses": buses_per_operator, "disruptions": operators}
    ).fillna(0)
    ranking = ranking[ranking.buses >= MIN_BUSES_RANKED]
    ranking["rate"] = ranking.disruptions / ranking.buses * 100
    plot_operator_ranking(ax_rank, ranking)
    style(
        ax_rank,
        "Disruptions per 100 buses, per operating company",
        f"Number = rate (disruptions / buses); companies with at least "
        f"{MIN_BUSES_RANKED} buses in service",
    )

    if has_trend:
        ax_daily = fig.add_subplot(grid[3, 0])
        plot_trend_by_type(ax_daily, daily)
        style(
            ax_daily,
            "Disruptions live each day, by type",
            "All bus companies; a disruption counts on each day it was live and seen; "
            "the last day is still filling in",
            grid_axis="y",
        )
        ax_heat = fig.add_subplot(grid[3, 1])
        plot_trend_by_company(ax_heat, daily, buses_per_company, order)
        style(
            ax_heat,
            "Disruptions live each day per 100 buses, by company",
            "Same counts, split by company",
            grid_axis="",
        )

    fig.savefig(PANEL, dpi=110, bbox_inches="tight", facecolor="white")
    logger.info(f"saved {PANEL}")


if __name__ == "__main__":
    main()

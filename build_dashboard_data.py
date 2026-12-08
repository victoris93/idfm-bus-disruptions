"""Turn the PRIM snapshots into the one JSON file the dashboard reads.

Reads what ``fetch_prim_data.py`` and ``count_buses.py`` saved under ``data/`` and
writes ``data/dashboard_data.json``:

- every disruption on a bus line, with its type, reason, lines and the days it was
  live;
- the bus lines those disruptions touch, with their operating company, département and
  the communes they serve;
- the communes served by bus;
- the number of buses in service for every company or operating company, in all of
  Île-de-France, in each département and in each commune, so the dashboard can divide
  by them under any filter.

A "disruption" is one PRIM traffic message with severity BLOQUANTE or PERTURBEE that
touches a bus line or one of its stops, and is not caused by road works. Its type and
reason come from the message text, through the keyword rules below.

Run from the repository root::

    uv run build_dashboard_data.py
"""

import gzip
import html
import json
import re
from pathlib import Path

import numpy as np
import pandas as pd
from loguru import logger

from count_buses import REFERENCE_DAY
from data_paths import (
    BUS_TRIP_SPANS,
    DASHBOARD_DATA,
    LINE_COMMUNES,
    LINE_DEPARTMENTS,
    REFERENTIEL,
    SNAPSHOT_DIR,
    STOPS,
)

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

# Lines mainly outside Île-de-France (3 of 1,947) get no département.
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
# The dashboard colours the types by their place in this list.
TYPE_ORDER = [
    "Deviation, stops not served",
    "Cancelled departures",
    "Service interrupted",
    "Delays, irregular service",
    "Timetable change",
    OTHER_TYPE,
]

WORKS = "Works, road closures"  # left out of the dashboard

# Reason given in the message: the explicit "Raison : ..." / "en raison de ..." phrase
# is matched first, the whole text only when that phrase is missing or matches nothing.
REASON_PATTERNS = {
    "Operating problems (staff, vehicles)": (
        r"exploitation|personnel|effectif|conducteur|panne|technique|véhicule|matériel"
    ),
    # RATP writes "Raison : manifestation" for protests and for markets, fairs and
    # sports events alike, so they share one reason.
    "Events, markets, demonstrations": (
        r"manifestation|marché(?! international)|brocante|braderie|fête|noël|illumination|festiv"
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

# Bus counts are kept for every pair (who runs the buses, where), keyed "who|where":
# who is "*", "c:<company>" or "o:<operating company>", where is "*", "d:<département>"
# or "m:<INSEE commune code>".
WHO_PREFIXES = {None: "*", "company": "c:", "operatorname": "o:"}
WHERE_PREFIXES = {None: "*", "department": "d:", "commune": "m:"}


def company_of(operator: str) -> str:
    """Return the group behind an operating company: 'Transdev Melun' -> Transdev."""
    for prefix, company in COMPANY_PREFIXES:
        if operator.startswith(prefix):
            return company
    return OTHER_COMPANY


def plain_text(message: str | None) -> str:
    """Strip HTML tags, entities and repeated spaces from a PRIM message."""
    text = html.unescape(re.sub(r"<[^>]+>", " ", message or ""))
    return re.sub(r"\s+", " ", text).strip()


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
    """Return one snapshot's disruptions and their (disruption_id, id_line) pairs.

    A disruption is ``live`` in a snapshot when one of its application periods
    overlaps the day the snapshot was taken (Paris time).
    """
    payload = json.loads(gzip.decompress(path.read_bytes()))
    stamp = path.name.removeprefix("disruptions_").removesuffix(".json.gz")
    taken = pd.Timestamp(stamp).tz_convert("Europe/Paris")
    day = taken.tz_localize(None).normalize()
    rows = []
    for item in payload["disruptions"]:
        title = plain_text(item.get("title"))
        text = (title + " " + plain_text(item.get("message"))).lower()
        rows.append(
            {
                "disruption_id": item["id"],
                "taken": taken,
                "title": title,
                "severity": item["severity"],
                "type": disruption_type(text),
                "reason": disruption_reason(text, item["cause"]),
                "live": any(
                    pd.Timestamp(p["begin"]) < day + pd.Timedelta(days=1)
                    and pd.Timestamp(p["end"]) > day
                    for p in item["applicationPeriods"]
                ),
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


def peak_buses(trips: pd.DataFrame) -> int:
    """Return the most of these bus trips in progress at the same minute."""
    minutes = np.arange(0, 30 * 3600, 60)
    starts, ends = np.sort(trips.start_s.to_numpy()), np.sort(trips.end_s.to_numpy())
    in_progress = np.searchsorted(starts, minutes, side="right") - np.searchsorted(
        ends, minutes, side="right"
    )
    return int(in_progress.max())


def buses_per_group(spans: pd.DataFrame, line_communes: pd.DataFrame) -> dict[str, int]:
    """Return the buses in service of every (who, where) pair, keyed as WHO_PREFIXES.

    A group's buses are its own peak, not the sum of its parts' peaks: two operating
    companies do not reach their peak at the same minute. A commune's buses are those of
    every line serving it.
    """
    by_commune = spans.merge(line_communes, on="id_line")
    counts = {}
    for who, who_prefix in WHO_PREFIXES.items():
        for where, where_prefix in WHERE_PREFIXES.items():
            columns = [column for column in (who, where) if column]
            frame = by_commune if where == "commune" else spans
            groups = frame.groupby(columns) if columns else [((), frame)]
            for values, trips in groups:
                group = dict(zip(columns, values, strict=True))
                key_who = who_prefix + group[who] if who else who_prefix
                key_where = where_prefix + group[where] if where else where_prefix
                counts[f"{key_who}|{key_where}"] = peak_buses(trips)
    return counts


def day_runs(days: list[int]) -> list[list[int]]:
    """Compress sorted day numbers into [first, last] runs: 0 1 2 5 -> [0, 2] [5, 5]."""
    runs = []
    for day in days:
        if runs and day == runs[-1][1] + 1:
            runs[-1][1] = day
        else:
            runs.append([day, day])
    return runs


def merge_copies(messages: list[dict]) -> list[dict]:
    """Merge the copies of one disruption into one record.

    PRIM often files a disruption once per direction or once per day ("Bus 235 :
    Mesures de sécurité" twice a night). Messages with the same title on the same
    lines whose live days overlap become one disruption: their days are joined, and
    the type, reason and severity of the copy seen last are kept.
    """
    messages = sorted(messages, key=lambda m: (m["title"], m["lines"], m["days"][0]))
    merged = []
    for message in messages:
        previous = merged[-1] if merged else None
        if (
            previous is not None
            and (previous["title"], previous["lines"])
            == (message["title"], message["lines"])
            and message["days"][0] <= previous["days"][-1]
        ):
            previous["days"] = sorted(set(previous["days"]) | set(message["days"]))
            previous["first_seen"] = min(previous["first_seen"], message["first_seen"])
            previous["messages"] += 1
            if message["last_seen"] > previous["last_seen"]:
                for field in ("last_seen", "severity", "type", "reason"):
                    previous[field] = message[field]
        else:
            merged.append(dict(message, messages=1))
    return merged


def main() -> None:
    """Write the dashboard's data from the snapshots, referential and bus trips."""
    snapshot_paths = sorted(SNAPSHOT_DIR.glob("disruptions_*.json.gz"))
    parsed = [read_snapshot(path) for path in snapshot_paths]
    sightings = pd.concat([d for d, _ in parsed], ignore_index=True)
    links = pd.concat([links for _, links in parsed]).drop_duplicates()

    referentiel = pd.read_csv(REFERENTIEL, sep=";", encoding="utf-8-sig")
    bus_lines = referentiel[referentiel.transportmode == "bus"][
        ["id_line", "shortname_line", "operatorname"]
    ]
    bus_lines = bus_lines.merge(
        pd.read_parquet(LINE_DEPARTMENTS), on="id_line", how="left"
    )
    bus_lines["company"] = bus_lines.operatorname.map(company_of)
    bus_lines["department"] = bus_lines.department.map(DEPARTMENT_NAMES)
    links = links.merge(bus_lines[["id_line"]], on="id_line")

    latest = sightings.sort_values("taken").drop_duplicates(
        "disruption_id", keep="last"
    )
    latest = latest[
        (latest.severity != "INFORMATION")
        & (latest.reason != WORKS)
        & latest.disruption_id.isin(links.disruption_id)
    ].set_index("disruption_id")

    sightings = sightings[sightings.disruption_id.isin(latest.index)]
    links = links[links.disruption_id.isin(latest.index)]
    first_day = sightings.taken.min().tz_localize(None).normalize()
    sightings["day"] = (
        sightings.taken.dt.tz_localize(None).dt.normalize() - first_day
    ).dt.days
    live_days = sightings[sightings.live].groupby("disruption_id").day.unique()
    seen = sightings.groupby("disruption_id").taken.agg(["min", "max"])
    lines_of = links.groupby("disruption_id").id_line.unique()

    messages = [
        {
            "id": disruption_id,
            "title": item.title,
            "severity": item.severity,
            "type": item.type,
            "reason": item.reason,
            "first_seen": f"{seen.at[disruption_id, 'min']:%Y-%m-%dT%H:%M}",
            "last_seen": f"{seen.at[disruption_id, 'max']:%Y-%m-%dT%H:%M}",
            "days": sorted(int(d) for d in live_days[disruption_id]),
            "lines": sorted(lines_of[disruption_id]),
        }
        for disruption_id, item in latest.iterrows()
        if disruption_id in live_days.index
    ]
    disruptions = merge_copies(messages)
    for disruption in disruptions:
        disruption["days"] = day_runs(disruption["days"])
    line_communes = pd.read_parquet(LINE_COMMUNES)
    communes_of = line_communes.groupby("id_line").commune.unique()
    used_lines = bus_lines[bus_lines.id_line.isin(links.id_line)]
    lines = {
        row.id_line: {
            "name": row.shortname_line,
            "operator": row.operatorname,
            "company": row.company,
            "department": None if pd.isna(row.department) else row.department,
            "communes": sorted(communes_of.get(row.id_line, [])),
        }
        for row in used_lines.itertuples()
    }
    stops = pd.read_csv(
        STOPS,
        sep=";",
        usecols=["arrtown", "arrpostalregion"],
        dtype=str,
        encoding="utf-8-sig",
    )
    town_of = stops.dropna().drop_duplicates("arrpostalregion")
    town_of = town_of.set_index("arrpostalregion").arrtown
    communes = {
        code: town_of[code]
        for code in sorted(line_communes.commune.unique())
        if code[:2] in DEPARTMENT_NAMES and code in town_of.index
    }

    spans = pd.read_parquet(BUS_TRIP_SPANS).dropna().merge(bus_lines, on="id_line")
    taken = pd.Series(
        [
            pd.Timestamp(
                path.name.removeprefix("disruptions_").removesuffix(".json.gz")
            )
            for path in snapshot_paths
        ]
    ).dt.tz_convert("Europe/Paris")
    per_day = (taken.dt.tz_localize(None).dt.normalize() - first_day).dt.days
    reasons = latest.reason.value_counts()
    payload = {
        "updated": f"{taken.max():%Y-%m-%dT%H:%M}",
        "first_day": f"{first_day:%Y-%m-%d}",
        "snapshots_per_day": per_day.value_counts()
        .reindex(range(per_day.max() + 1), fill_value=0)
        .tolist(),
        "reference_day": f"{REFERENCE_DAY:%Y-%m-%d}",
        "types": TYPE_ORDER,
        "reasons": sorted(reasons.index, key=lambda r: (r == NOT_STATED, -reasons[r])),
        "not_stated": NOT_STATED,
        "companies": [company for _, company in COMPANY_PREFIXES] + [OTHER_COMPANY],
        "departments": list(DEPARTMENT_NAMES.values()),
        "operators": dict(
            bus_lines[["operatorname", "company"]].drop_duplicates().to_numpy()
        ),
        "communes": communes,
        "buses": buses_per_group(spans, line_communes),
        "lines": lines,
        "disruptions": disruptions,
    }
    partial = DASHBOARD_DATA.with_suffix(".part")
    partial.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")), "utf-8"
    )
    partial.rename(DASHBOARD_DATA)
    logger.info(
        f"{len(disruptions)} disruptions ({len(messages)} PRIM messages) on "
        f"{len(lines)} bus lines, "
        f"{len(snapshot_paths)} snapshots -> {DASHBOARD_DATA} "
        f"({DASHBOARD_DATA.stat().st_size / 1e3:.0f} kB)"
    )


if __name__ == "__main__":
    main()

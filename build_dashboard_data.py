"""Turn the disruption history into the one JSON file the dashboard reads.

Reads what ``update_history.py`` and ``count_buses.py`` saved under ``data/`` and
writes ``data/dashboard_data.json``:

- every disruption on a bus line, with its type, reason, lines and the days it was
  live;
- the bus lines those disruptions touch, with their operating company, département and
  the communes they serve;
- the communes served by bus;
- the number of buses in service, and of departures scheduled on the reference day, for
  every company or operating company, in all of Île-de-France, in each département and
  in each commune, so the dashboard can divide by them under any filter.

A "disruption" is one PRIM traffic message with severity BLOQUANTE or PERTURBEE that
touches a bus line or one of its stops, and is not caused by road works. Its type and
reason come from the message text, through the keyword rules below.

Run from the repository root::

    uv run build_dashboard_data.py
"""

import json
import re

import numpy as np
import pandas as pd
from loguru import logger

from data_paths import (
    BUS_TRIP_SPANS,
    DASHBOARD_DATA,
    HISTORY_MESSAGES,
    HISTORY_SNAPSHOTS,
    LINE_COMMUNES,
    LINE_DEPARTMENTS,
    REFERENCE_DAY_FILE,
    REFERENTIEL,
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
EXPLICIT_REASON = re.compile(
    r"(?:raison|motif)\s*:\s*([^.;<]+)"
    r"|en raison (?:de la |de l'|de l’|du |des |de |d'|d’)([^,.;:]+)"
    r"|suite (?:à la |à l'|à l’|à |au |aux )([^,.;:]+)"
)

CANCELLED = "Cancelled departures"
# Departure times in a cancellation message: "16h42", "07:06", "9 h 30".
DEPARTURE_TIME = re.compile(r"\b([01]?\d|2[0-3])\s?[h:]\s?([0-5]\d)\b")
# Times that bound a period rather than name a departure: "de 9h30 à 12h30",
# "entre 9h et 12h", "à partir de 20h00", "jusqu'à 22h00", "dès 6h00"...
TIME = r"\d{1,2}\s?[h:]\s?\d{0,2}"
NOT_DEPARTURES = re.compile(
    rf"(?:\b(?:de|entre|depuis)\s+{TIME}\s*(?:à|a|et|jusqu['’]à)\s*{TIME})"
    rf"|(?:(?:à partir de|a partir de|jusqu['’]à|jusqu['’]a|dès|des|après|avant|vers)\s+{TIME})",
    re.IGNORECASE,
)


def cancelled_departures(text: str) -> set[str]:
    """Return the departure times a cancellation message lists, as HH:MM."""
    text = NOT_DEPARTURES.sub(" ", text)
    return {f"{int(h):02d}:{m}" for h, m in DEPARTURE_TIME.findall(text)}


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


def peak_buses(trips: pd.DataFrame) -> int:
    """Return the most of these bus trips in progress at the same minute."""
    minutes = np.arange(0, 30 * 3600, 60)
    starts, ends = np.sort(trips.start_s.to_numpy()), np.sort(trips.end_s.to_numpy())
    in_progress = np.searchsorted(starts, minutes, side="right") - np.searchsorted(
        ends, minutes, side="right"
    )
    return int(in_progress.max())


def per_group(
    spans: pd.DataFrame, line_communes: pd.DataFrame, measure
) -> dict[str, int]:
    """Return ``measure`` of the trips of every (who, where) pair, keyed as WHO_PREFIXES.

    ``measure`` is peak_buses (a group's buses are its own peak, not the sum of its
    parts' peaks: two operating companies do not reach their peak at the same minute)
    or len (the departures scheduled that day). A commune's trips are those of every
    line serving it.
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
                counts[f"{key_who}|{key_where}"] = int(measure(trips))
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
    lines whose live days overlap become one disruption: their days and cancelled
    departure times are joined, and the type, reason and severity of the copy seen last
    are kept.
    """
    messages = sorted(
        messages,
        key=lambda m: (m["title"], m["lines"], m["days"][0], m["first_seen"], m["id"]),
    )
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
            previous["departures"] = previous["departures"] | message["departures"]
            if message["last_seen"] > previous["last_seen"]:
                for field in ("last_seen", "severity", "type", "reason"):
                    previous[field] = message[field]
        else:
            merged.append(dict(message, messages=1))
    return merged


def main() -> None:
    """Write the dashboard's data from the history, referential and bus trips."""
    history = pd.read_parquet(HISTORY_MESSAGES)
    snapshot_stamps = pd.read_parquet(HISTORY_SNAPSHOTS).stamp

    referentiel = pd.read_csv(REFERENTIEL, sep=";", encoding="utf-8-sig")
    bus_lines = referentiel[referentiel.transportmode == "bus"][
        ["id_line", "shortname_line", "operatorname"]
    ]
    bus_lines = bus_lines.merge(
        pd.read_parquet(LINE_DEPARTMENTS), on="id_line", how="left"
    )
    bus_lines["company"] = bus_lines.operatorname.map(company_of)
    bus_lines["department"] = bus_lines.department.map(DEPARTMENT_NAMES)
    bus_line_ids = set(bus_lines.id_line)

    text = (history.title + " " + history.message).str.lower()
    history["type"] = text.map(disruption_type)
    history["reason"] = [
        disruption_reason(t, cause)
        for t, cause in zip(text, history.cause, strict=True)
    ]
    history["lines"] = [
        sorted(line for line in lines if line in bus_line_ids)
        for lines in history.lines
    ]
    history = history[
        (history.severity != "INFORMATION")
        & (history.reason != WORKS)
        & (history.lines.str.len() > 0)
    ]
    first_day = history.first_seen.min().tz_localize(None).normalize()
    reasons = history.reason.value_counts()
    used_line_ids = set(history.lines.explode())
    history = history[history.live_days.str.len() > 0]

    messages = [
        {
            "id": item.disruption_id,
            "title": item.title,
            "severity": item.severity,
            "type": item.type,
            "reason": item.reason,
            "departures": (
                cancelled_departures(f"{item.title} {item.message}")
                if item.type == CANCELLED
                else set()
            ),
            "first_seen": f"{item.first_seen:%Y-%m-%dT%H:%M}",
            "last_seen": f"{item.last_seen:%Y-%m-%dT%H:%M}",
            "days": sorted(
                (pd.Timestamp(day) - first_day).days for day in item.live_days
            ),
            "lines": item.lines,
        }
        for item in history.itertuples()
    ]
    disruptions = merge_copies(messages)
    for disruption in disruptions:
        disruption["days"] = day_runs(disruption["days"])
        # Departures cancelled on each day the disruption is live.
        departures = disruption.pop("departures")
        if departures:
            disruption["cancelled"] = len(departures)
    line_communes = pd.read_parquet(LINE_COMMUNES)
    communes_of = line_communes.groupby("id_line").commune.unique()
    used_lines = bus_lines[bus_lines.id_line.isin(used_line_ids)]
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
        usecols=["arrtown", "arrpostalregion", "arrgeopoint"],
        dtype={"arrtown": str, "arrpostalregion": str},
        encoding="utf-8-sig",
    )
    town_of = stops[["arrpostalregion", "arrtown"]].dropna()
    town_of = town_of.drop_duplicates("arrpostalregion")
    town_of = town_of.set_index("arrpostalregion").arrtown
    communes = {
        code: town_of[code]
        for code in sorted(line_communes.commune.unique())
        if code[:2] in DEPARTMENT_NAMES and code in town_of.index
    }
    # Where each commune is on the map: the mean of its stops' longitude and latitude.
    located = stops[stops.arrpostalregion.isin(communes)].dropna(subset=["arrgeopoint"])
    lat_lon = located.arrgeopoint.str.split(",", expand=True).astype(float)
    centres = (
        lat_lon.set_axis(["lat", "lon"], axis=1)
        .groupby(located.arrpostalregion)
        .mean()
        .round(4)
    )
    commune_lonlat = {code: [row.lon, row.lat] for code, row in centres.iterrows()}

    spans = pd.read_parquet(BUS_TRIP_SPANS).dropna().merge(bus_lines, on="id_line")
    taken = pd.to_datetime(snapshot_stamps, utc=True).dt.tz_convert("Europe/Paris")
    per_day = (taken.dt.tz_localize(None).dt.normalize() - first_day).dt.days
    payload = {
        "updated": f"{taken.max():%Y-%m-%dT%H:%M}",
        "first_day": f"{first_day:%Y-%m-%d}",
        "snapshots_per_day": per_day.value_counts()
        .reindex(range(per_day.max() + 1), fill_value=0)
        .tolist(),
        "reference_day": REFERENCE_DAY_FILE.read_text().strip(),
        "types": TYPE_ORDER,
        "reasons": sorted(reasons.index, key=lambda r: (r == NOT_STATED, -reasons[r])),
        "not_stated": NOT_STATED,
        "companies": [company for _, company in COMPANY_PREFIXES] + [OTHER_COMPANY],
        "departments": list(DEPARTMENT_NAMES.values()),
        "operators": dict(
            bus_lines[["operatorname", "company"]].drop_duplicates().to_numpy()
        ),
        "communes": communes,
        "commune_lonlat": commune_lonlat,
        "buses": per_group(spans, line_communes, peak_buses),
        # Departures scheduled on the reference day: one per bus trip.
        "departures": per_group(spans, line_communes, len),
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
        f"{len(snapshot_stamps)} snapshots -> {DASHBOARD_DATA} "
        f"({DASHBOARD_DATA.stat().st_size / 1e3:.0f} kB)"
    )


if __name__ == "__main__":
    main()

"""Add new PRIM snapshots to the disruption history.

Rereading every snapshot at each run gets slow (48 a day), and in the cloud it would
mean downloading all of them first. So each snapshot is read once, and what the
dashboard needs from it is added to two tables under ``data/history/``:

- ``messages.parquet``: one row per PRIM message ever seen, with its title, text, cause
  and severity as last seen, when it was first and last seen, the days it was live
  (Paris dates) and the lines it is about. The text is kept, so new keyword rules in
  ``build_dashboard_data.py`` apply to the past too.
- ``snapshots.parquet``: one row per snapshot read (its UTC time and message count).

A message is live on a day when a snapshot taken that day lists it and one of its
application periods covers that day.

Run from the repository root::

    uv run update_history.py             # add the snapshots on disk not read yet
    uv run update_history.py --from-raw  # rebuild the history from every snapshot
"""

import argparse
import gzip
import html
import json
import re
from pathlib import Path

import pandas as pd
from loguru import logger

from data_paths import (
    HISTORY_MESSAGES,
    HISTORY_SNAPSHOTS,
    all_snapshots,
    snapshot_stamp,
)

TITLE_LINE = re.compile(r"(?:bus|ligne)\s+([\w-]+)\s*:", re.IGNORECASE)


def plain_text(message: str | None) -> str:
    """Strip HTML tags, entities and repeated spaces from a PRIM message."""
    text = html.unescape(re.sub(r"<[^>]+>", " ", message or ""))
    return re.sub(r"\s+", " ", text).strip()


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


def read_snapshot(path: Path) -> tuple[pd.Timestamp, dict[str, dict]]:
    """Return when a snapshot was taken (Paris time) and what it says of each message."""
    payload = json.loads(gzip.decompress(path.read_bytes()))
    taken = pd.Timestamp(snapshot_stamp(path)).tz_convert("Europe/Paris")
    day = taken.tz_localize(None).normalize()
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
        ],
        columns=["disruption_id", "id_line", "line_name", "on_line"],
    )
    titles = {item["id"]: item["title"] for item in payload["disruptions"]}
    lines_of = owning_links(links, titles).groupby("disruption_id").id_line.agg(set)
    messages = {}
    for item in payload["disruptions"]:
        live = any(
            pd.Timestamp(period["begin"]) < day + pd.Timedelta(days=1)
            and pd.Timestamp(period["end"]) > day
            for period in item["applicationPeriods"]
        )
        messages[item["id"]] = {
            "title": plain_text(item.get("title")),
            "message": plain_text(item.get("message")),
            "cause": item.get("cause"),
            "severity": item["severity"],
            "live_day": f"{day:%Y-%m-%d}" if live else None,
            "lines": lines_of.get(item["id"], set()),
        }
    return taken, messages


def add_snapshot(history: dict[str, dict], path: Path) -> int:
    """Add one snapshot to ``history`` (message id -> record); return its size."""
    taken, messages = read_snapshot(path)
    for disruption_id, seen in messages.items():
        record = history.setdefault(
            disruption_id,
            {
                "first_seen": taken,
                "last_seen": taken,
                "live_days": set(),
                "lines": set(),
            },
        )
        record["first_seen"] = min(record["first_seen"], taken)
        if taken >= record["last_seen"] or "title" not in record:
            record["last_seen"] = taken
            for field in ("title", "message", "cause", "severity"):
                record[field] = seen[field]
        if seen["live_day"]:
            record["live_days"].add(seen["live_day"])
        record["lines"] |= seen["lines"]
    return len(messages)


def load_history() -> tuple[dict[str, dict], pd.DataFrame]:
    """Return the saved messages (id -> record) and snapshot table, empty if none."""
    snapshots = pd.DataFrame({"stamp": pd.Series(dtype=str), "messages": 0})
    if not HISTORY_MESSAGES.exists():
        return {}, snapshots
    frame = pd.read_parquet(HISTORY_MESSAGES)
    history = {
        row.pop("disruption_id"): row
        | {
            "live_days": set(row["live_days"]),
            "lines": set(row["lines"]),
        }
        for row in frame.to_dict("records")
    }
    return history, pd.read_parquet(HISTORY_SNAPSHOTS)


def save_history(history: dict[str, dict], snapshots: pd.DataFrame) -> None:
    """Write both tables, each through a temporary file so a crash leaves the old one."""
    frame = pd.DataFrame(
        [
            {
                "disruption_id": disruption_id,
                **record,
                "live_days": sorted(record["live_days"]),
                "lines": sorted(record["lines"]),
            }
            for disruption_id, record in history.items()
        ]
    )
    HISTORY_MESSAGES.parent.mkdir(parents=True, exist_ok=True)
    for table, target in ((frame, HISTORY_MESSAGES), (snapshots, HISTORY_SNAPSHOTS)):
        partial = target.with_suffix(".part")
        table.to_parquet(partial, index=False)
        partial.rename(target)


def main() -> None:
    """Add the snapshots on disk that the history does not have yet."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--from-raw",
        action="store_true",
        help="forget the saved history and rebuild it from every snapshot on disk",
    )
    args = parser.parse_args()
    history, snapshots = ({}, None) if args.from_raw else load_history()
    known = set() if snapshots is None else set(snapshots.stamp)
    new = [path for path in all_snapshots() if snapshot_stamp(path) not in known]
    if not new:
        logger.info(f"no new snapshot; the history holds {len(known)}")
        return
    added = [
        {"stamp": snapshot_stamp(path), "messages": add_snapshot(history, path)}
        for path in new
    ]
    snapshots = pd.concat(
        [frame for frame in (snapshots, pd.DataFrame(added)) if frame is not None],
        ignore_index=True,
    ).sort_values("stamp", ignore_index=True)
    save_history(history, snapshots)
    logger.info(
        f"added {len(new)} snapshots; the history holds {len(snapshots)} snapshots "
        f"and {len(history)} messages"
    )


if __name__ == "__main__":
    main()

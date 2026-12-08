"""Where the scripts read and write their data.

Everything lives under ``data/`` next to the scripts, or under the folder named by the
``IDFM_DATA_DIR`` environment variable. ``sync_drive.sh`` copies ``raw/snapshots/``,
``history/`` and ``static/`` to and from Google Drive; the rest is rebuilt from them.
"""

import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("IDFM_DATA_DIR", REPO_ROOT / "data"))

# One PRIM response per run, in a folder per month: raw/snapshots/2026-12/...
SNAPSHOT_DIR = DATA_DIR / "raw" / "snapshots"
GTFS_ZIP = DATA_DIR / "raw" / "IDFM-gtfs.zip"

# What every snapshot adds to (update_history.py).
HISTORY_DIR = DATA_DIR / "history"
HISTORY_MESSAGES = HISTORY_DIR / "messages.parquet"
HISTORY_SNAPSHOTS = HISTORY_DIR / "snapshots.parquet"

# Downloaded or computed once a month (fetch_prim_data.py --static, count_buses.py).
STATIC_DIR = DATA_DIR / "static"
REFERENTIEL = STATIC_DIR / "referentiel_des_lignes.csv"
STOPS = STATIC_DIR / "arrets.csv"
BUS_TRIP_SPANS = STATIC_DIR / "bus_trip_spans.parquet"
LINE_DEPARTMENTS = STATIC_DIR / "bus_line_departments.parquet"
LINE_COMMUNES = STATIC_DIR / "bus_line_communes.parquet"
REFERENCE_DAY_FILE = STATIC_DIR / "bus_reference_day.txt"

DASHBOARD_DATA = DATA_DIR / "dashboard_data.json"
SITE_DIR = DATA_DIR / "site"


def snapshot_path(stamp: str) -> Path:
    """Return where the snapshot taken at ``stamp`` (20261208T103002Z) is saved."""
    return SNAPSHOT_DIR / f"{stamp[:4]}-{stamp[4:6]}" / f"disruptions_{stamp}.json.gz"


def snapshot_stamp(path: Path) -> str:
    """Return the UTC time in a snapshot's file name: 20261208T103002Z."""
    return path.name.removeprefix("disruptions_").removesuffix(".json.gz")


def all_snapshots() -> list[Path]:
    """Return every snapshot on disk, oldest first, in monthly folders or not."""
    return sorted(SNAPSHOT_DIR.rglob("disruptions_*.json.gz"), key=snapshot_stamp)

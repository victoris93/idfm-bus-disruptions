"""Where the scripts read and write their data.

Everything lives under ``data/`` next to the scripts, or under the folder named by the
``IDFM_DATA_DIR`` environment variable (for example a synced Drive folder).
"""

import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("IDFM_DATA_DIR", REPO_ROOT / "data"))
RAW_DIR = DATA_DIR / "raw"
SNAPSHOT_DIR = RAW_DIR / "snapshots"
GTFS_ZIP = RAW_DIR / "IDFM-gtfs.zip"
REFERENTIEL = RAW_DIR / "referentiel_des_lignes.csv"
STOPS = RAW_DIR / "arrets.csv"
BUS_TRIP_SPANS = DATA_DIR / "bus_trip_spans.parquet"
LINE_DEPARTMENTS = DATA_DIR / "bus_line_departments.parquet"
LINE_COMMUNES = DATA_DIR / "bus_line_communes.parquet"
DASHBOARD_DATA = DATA_DIR / "dashboard_data.json"

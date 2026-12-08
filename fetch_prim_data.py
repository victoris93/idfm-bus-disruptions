"""Download the PRIM / IDFM data behind the bus-disruption plots.

PRIM's disruption feed (``disruptions_bulk``) only lists what is live or announced right
now: disruptions that ended are gone, and PRIM keeps no history (its Navitia endpoints
neither, even with ``since``/``until``). Each run therefore saves one gzipped,
timestamped snapshot under ``data/raw/snapshots/<month>/``; the "Collect" workflow
runs it every 30 minutes, so the history fills in as days pass.

Run from the repository root::

    uv run fetch_prim_data.py --static   # line referential, stop list, GTFS (monthly)
    uv run fetch_prim_data.py            # one disruption snapshot
    uv run fetch_prim_data.py --skip-if-newer-than 20
                                         # no snapshot if one is under 20 minutes old

It reads ``PRIM_API_KEY`` from the environment or from the repository's ``.env``.
"""

import argparse
import gzip
import os
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pandas as pd
import requests
from loguru import logger

from data_paths import (
    GTFS_ZIP,
    HISTORY_SNAPSHOTS,
    REFERENTIEL,
    REPO_ROOT,
    STOPS,
    all_snapshots,
    snapshot_path,
    snapshot_stamp,
)

DISRUPTIONS_URL = (
    "https://prim.iledefrance-mobilites.fr/marketplace/disruptions_bulk/disruptions/v2"
)
IDFM_OPENDATA = (
    "https://data.iledefrance-mobilites.fr/api/explore/v2.1/catalog/datasets"
)
STATIC_SOURCES = {
    REFERENTIEL: f"{IDFM_OPENDATA}/referentiel-des-lignes/exports/csv?delimiter=%3B",
    GTFS_ZIP: "https://eu.ftp.opendatasoft.com/stif/GTFS/IDFM-gtfs.zip",
    STOPS: f"{IDFM_OPENDATA}/arrets/exports/csv?delimiter=%3B",
}


def prim_api_key() -> str:
    """Return the PRIM key from the environment, else from the repository's .env."""
    if key := os.environ.get("PRIM_API_KEY"):
        return key
    env_file = REPO_ROOT / ".env"
    text = env_file.read_text() if env_file.exists() else ""
    match = re.search(r"^(?:export\s+)?PRIM_API_KEY=(\S+)", text, re.MULTILINE)
    if match is None:
        raise RuntimeError("PRIM_API_KEY is missing from the environment and from .env")
    return match.group(1).strip("'\"")


def download(url: str, target: Path) -> None:
    """Stream ``url`` into ``target``."""
    logger.info(f"downloading {target.name}")
    target.parent.mkdir(parents=True, exist_ok=True)
    with requests.get(url, stream=True, timeout=600) as response:
        response.raise_for_status()
        partial = target.with_suffix(target.suffix + ".part")
        with partial.open("wb") as f:
            for chunk in response.iter_content(chunk_size=1 << 20):
                f.write(chunk)
        partial.rename(target)
    logger.info(f"saved {target} ({target.stat().st_size / 1e6:.1f} MB)")


def take_snapshot() -> None:
    """Save the live disruption list as ``snapshots/disruptions_<UTC time>.json.gz``."""
    headers = {"apikey": prim_api_key(), "Accept": "application/json"}
    response = requests.get(DISRUPTIONS_URL, headers=headers, timeout=120)
    response.raise_for_status()
    target = snapshot_path(datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ"))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(gzip.compress(response.content))
    logger.info(f"saved {target} ({target.stat().st_size / 1e3:.0f} kB)")


def last_snapshot_time() -> datetime | None:
    """Return when the newest snapshot was taken, on disk or in the history."""
    stamps = [snapshot_stamp(path) for path in all_snapshots()]
    if HISTORY_SNAPSHOTS.exists():
        stamps += pd.read_parquet(HISTORY_SNAPSHOTS).stamp.tolist()
    if not stamps:
        return None
    return datetime.strptime(max(stamps), "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)


def main() -> None:
    """Download the static sources, or take one disruption snapshot."""
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--static",
        action="store_true",
        help="download the line referential, stop list and GTFS instead of a snapshot",
    )
    parser.add_argument(
        "--skip-if-newer-than",
        type=float,
        metavar="MINUTES",
        help="take no snapshot when the newest one is younger than this",
    )
    args = parser.parse_args()
    if args.static:
        for target, url in STATIC_SOURCES.items():
            download(url, target)
        return
    last = last_snapshot_time()
    if (
        args.skip_if_newer_than is not None
        and last is not None
        and datetime.now(UTC) - last < timedelta(minutes=args.skip_if_newer_than)
    ):
        logger.info(f"skipped: the last snapshot was taken at {last:%H:%M:%S} UTC")
        return
    take_snapshot()


if __name__ == "__main__":
    main()

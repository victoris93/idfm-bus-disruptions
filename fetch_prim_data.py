"""Download the PRIM / IDFM data behind the bus-disruption plots.

PRIM's disruption feed (``disruptions_bulk``) only lists what is live or announced right
now: disruptions that ended are gone, and PRIM keeps no history (its Navitia endpoints
neither, even with ``since``/``until``). Each run therefore saves one gzipped,
timestamped snapshot under ``data/raw/snapshots/``; ``update_data.sh`` runs it every
30 minutes, so the trend plot fills in as days pass. The line referential, the stop list
and the GTFS are downloaded once.

Run from the repository root::

    uv run fetch_prim_data.py

It reads ``PRIM_API_KEY`` from the environment or from the repository's ``.env``.
"""

import gzip
import os
import re
from datetime import UTC, datetime
from pathlib import Path

import requests
from loguru import logger

from data_paths import GTFS_ZIP, REFERENTIEL, REPO_ROOT, SNAPSHOT_DIR, STOPS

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
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    target = SNAPSHOT_DIR / f"disruptions_{stamp}.json.gz"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(gzip.compress(response.content))
    logger.info(f"saved {target} ({target.stat().st_size / 1e3:.0f} kB)")


def main() -> None:
    """Download the static sources once, then one disruption snapshot."""
    for target, url in STATIC_SOURCES.items():
        if not target.exists():
            download(url, target)
    take_snapshot()


if __name__ == "__main__":
    main()

"""Time span of every bus trip scheduled on one school weekday, from the IDFM GTFS.

The plot script turns these spans into "buses in service at the morning peak" for each
operating company: a trip in progress needs one bus, so the largest number of trips in
progress at once is the number of buses the company has on the road. It undercounts the
fleet a little (buses resting at a terminus and spares are not on a trip).

Run after ``fetch_prim_data.py``::

    uv run count_buses.py

Writes ``data/bus_trip_spans.parquet`` (id_line, start_s, end_s).
"""

import zipfile

import pandas as pd
from loguru import logger

from data_paths import BUS_TRIP_SPANS as OUTPUT
from data_paths import GTFS_ZIP

# A Tuesday in term time, inside the GTFS validity.
REFERENCE_DAY = pd.Timestamp("2026-12-08")
BUS_ROUTE_TYPE = 3


def active_service_ids(gtfs: zipfile.ZipFile, day: pd.Timestamp) -> set[str]:
    """Return the GTFS service_ids running on ``day`` (calendar plus its exceptions)."""
    calendar = pd.read_csv(gtfs.open("calendar.txt"), dtype={"service_id": str})
    weekday = day.day_name().lower()
    date = int(day.strftime("%Y%m%d"))
    runs = calendar[
        (calendar[weekday] == 1)
        & (calendar.start_date <= date)
        & (calendar.end_date >= date)
    ]
    services = set(runs.service_id)
    exceptions = pd.read_csv(gtfs.open("calendar_dates.txt"), dtype={"service_id": str})
    exceptions = exceptions[exceptions.date == date]
    services |= set(exceptions.service_id[exceptions.exception_type == 1])
    services -= set(exceptions.service_id[exceptions.exception_type == 2])
    return services


def to_seconds(times: pd.Series) -> pd.Series:
    """Convert GTFS ``H:MM:SS`` strings (hours may pass 24) to seconds after midnight.

    Blank times (on-demand stops, which carry a pickup window instead) become NaN.
    """
    return pd.to_timedelta(times, errors="coerce").dt.total_seconds()


def main() -> None:
    """Write the start and end time of every bus trip running on REFERENCE_DAY."""
    with zipfile.ZipFile(GTFS_ZIP) as gtfs:
        routes = pd.read_csv(
            gtfs.open("routes.txt"), usecols=["route_id", "route_type"], dtype=str
        )
        bus_routes = set(routes.route_id[routes.route_type == str(BUS_ROUTE_TYPE)])
        trips = pd.read_csv(
            gtfs.open("trips.txt"),
            usecols=["route_id", "service_id", "trip_id"],
            dtype=str,
        )
        services = active_service_ids(gtfs, REFERENCE_DAY)
        trips = trips[trips.route_id.isin(bus_routes) & trips.service_id.isin(services)]
        logger.info(f"{len(trips)} bus trips on {REFERENCE_DAY.date()}")

        stop_times = pd.read_csv(
            gtfs.open("stop_times.txt"),
            usecols=["trip_id", "arrival_time", "departure_time"],
            dtype=str,
            engine="pyarrow",
        )
    stop_times = stop_times[stop_times.trip_id.isin(set(trips.trip_id))]
    logger.info(f"{len(stop_times)} stop times on those trips")
    stop_times["departure_s"] = to_seconds(stop_times.departure_time)
    stop_times["arrival_s"] = to_seconds(stop_times.arrival_time)
    spans = stop_times.groupby("trip_id").agg(
        start_s=("departure_s", "min"), end_s=("arrival_s", "max")
    )

    spans = spans.join(trips.set_index("trip_id").route_id, how="inner").reset_index()
    spans["id_line"] = spans.route_id.str.removeprefix("IDFM:")
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    spans[["id_line", "start_s", "end_s"]].to_parquet(OUTPUT, index=False)
    logger.info(f"saved {OUTPUT} ({len(spans)} trips, {spans.id_line.nunique()} lines)")


if __name__ == "__main__":
    main()

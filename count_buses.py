"""Bus trips, line départements and line communes for one school weekday, from the GTFS.

The weekday is the Tuesday with the most bus trips in the timetables, so a school
holiday is never picked while the timetables cover a school week.

``build_dashboard_data.py`` turns the trip spans into "buses in service" for each
company, département or commune: a trip in progress needs one bus, so the largest number
of trips in progress at once is the number of buses on the road. It undercounts the
fleet a little (buses resting at a terminus and spares are not on a trip).

Each line is also given the communes of the stops it serves that day (INSEE code from
IDFM's stop list), and one département: the one holding most of those stops.

Run after ``fetch_prim_data.py --static``::

    uv run count_buses.py

Writes, under ``data/static/``, ``bus_trip_spans.parquet`` (id_line, start_s, end_s),
``bus_line_departments.parquet`` (id_line, department), ``bus_line_communes.parquet``
(id_line, commune) and ``bus_reference_day.txt`` (the Tuesday counted).
"""

import zipfile

import pandas as pd
from loguru import logger

from data_paths import BUS_TRIP_SPANS as OUTPUT
from data_paths import (
    GTFS_ZIP,
    LINE_COMMUNES,
    LINE_DEPARTMENTS,
    REFERENCE_DAY_FILE,
    STOPS,
)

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


def busiest_tuesday(gtfs: zipfile.ZipFile, trips: pd.DataFrame) -> pd.Timestamp:
    """Return the Tuesday, among those the timetables cover, with the most bus trips."""
    calendar = pd.read_csv(gtfs.open("calendar.txt"), dtype={"service_id": str})
    first = pd.to_datetime(str(calendar.start_date.min()))
    last = pd.to_datetime(str(calendar.end_date.max()))
    trips_per_service = trips.service_id.value_counts()
    tuesdays = pd.date_range(first, last, freq="W-TUE")
    counts = {
        day: int(trips_per_service.reindex(list(active_service_ids(gtfs, day))).sum())
        for day in tuesdays
    }
    return max(counts, key=counts.get)


def to_seconds(times: pd.Series) -> pd.Series:
    """Convert GTFS ``H:MM:SS`` strings (hours may pass 24) to seconds after midnight.

    Blank times (on-demand stops, which carry a pickup window instead) become NaN.
    """
    return pd.to_timedelta(times, errors="coerce").dt.total_seconds()


def main() -> None:
    """Write the bus trips running on the busiest Tuesday, and each line's places."""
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
        trips = trips[trips.route_id.isin(bus_routes)]
        reference_day = busiest_tuesday(gtfs, trips)
        services = active_service_ids(gtfs, reference_day)
        trips = trips[trips.service_id.isin(services)]
        logger.info(f"{len(trips)} bus trips on {reference_day.date()}")

        stop_times = pd.read_csv(
            gtfs.open("stop_times.txt"),
            usecols=["trip_id", "arrival_time", "departure_time", "stop_id"],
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

    stops = pd.read_csv(
        STOPS,
        sep=";",
        usecols=["arrid", "arrpostalregion"],
        dtype=str,
        encoding="utf-8-sig",
    )
    commune_of_stop = stops.set_index("arrid").arrpostalregion
    served = stop_times[["trip_id", "stop_id"]].merge(
        trips[["trip_id", "route_id"]], on="trip_id"
    )
    served = served.drop_duplicates(["route_id", "stop_id"])
    served["commune"] = served.stop_id.str.removeprefix("IDFM:").map(commune_of_stop)
    served["department"] = served.commune.str[:2]
    logger.info(
        f"{served.department.isna().mean():.1%} of served stops have no commune"
    )
    departments = (
        served.dropna(subset=["department"])
        .groupby("route_id")
        .department.agg(lambda codes: codes.value_counts().index[0])
        .rename_axis("id_line")
        .reset_index()
    )
    departments["id_line"] = departments.id_line.str.removeprefix("IDFM:")
    departments.to_parquet(LINE_DEPARTMENTS, index=False)
    logger.info(f"saved {LINE_DEPARTMENTS} ({len(departments)} lines)")

    communes = (
        served.dropna(subset=["commune"])[["route_id", "commune"]]
        .drop_duplicates()
        .rename(columns={"route_id": "id_line"})
    )
    communes["id_line"] = communes.id_line.str.removeprefix("IDFM:")
    communes.to_parquet(LINE_COMMUNES, index=False)
    logger.info(f"saved {LINE_COMMUNES} ({communes.commune.nunique()} communes)")
    REFERENCE_DAY_FILE.write_text(f"{reference_day:%Y-%m-%d}\n")


if __name__ == "__main__":
    main()

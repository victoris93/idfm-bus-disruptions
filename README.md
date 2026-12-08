# Île-de-France bus disruptions, by operating company

Which companies running Île-de-France bus lines have the most disruptions per bus, for
which reasons, and is it getting worse? This repo collects the live disruption feed of
[PRIM](https://prim.iledefrance-mobilites.fr/) (Île-de-France Mobilités' open data
platform) every 30 minutes and draws one panel from it.

![Example panel, 7 Dec 2026](docs/example_panel_2026-12-07.png)

*The panel on 7 Dec 2026, from the first snapshots. Road works are left out.*

## Why it collects snapshots

PRIM only lists disruptions that are live or announced. Once a disruption ends it is
gone: neither the `disruptions_bulk` feed nor PRIM's Navitia API (`line_reports`,
`disruptions`, `traffic_reports`, even with `since`/`until`) returns ended ones, and IDFM
publishes no archive of bus disruptions. So the history starts the day you start
collecting. The panel adds a per-day trend row once the snapshots cover two days.

## Setup

You need [uv](https://docs.astral.sh/uv/) and a free PRIM API key (create an account on
PRIM, then generate a key in your developer space).

```bash
echo "PRIM_API_KEY=<your key>" > .env      # git-ignored
uv sync
uv run fetch_prim_data.py      # line referential, stop list, GTFS (once) and one snapshot
uv run count_buses.py          # bus trips and line départements, from the GTFS (once)
uv run plot_perturbations.py   # -> data/prim_traffic_panel.png
```

To collect every 30 minutes, add this line to your crontab (`crontab -e`):

```
*/30 * * * * /path/to/idfm-bus-disruptions/update_data.sh
```

`update_data.sh` takes one snapshot, redraws the panel and appends to
`data/update_data.log`.

## Data

Everything is written under `data/` (git-ignored). Set `IDFM_DATA_DIR` to use another
folder, for example a synced drive:

| Path | What |
|---|---|
| `raw/snapshots/disruptions_<UTC time>.json.gz` | one PRIM `disruptions_bulk` response (~200 kB) |
| `raw/referentiel_des_lignes.csv` | IDFM line referential: line id → operating company |
| `raw/arrets.csv` | IDFM stop list: stop id → INSEE commune code |
| `raw/IDFM-gtfs.zip` | IDFM timetables (GTFS), used to count buses |
| `bus_trip_spans.parquet` | start and end of every bus trip on Tue 8 Dec 2026 |
| `bus_line_departments.parquet` | the département of each bus line |
| `prim_traffic_panel.png` | the panel |

## How the panel is computed

- **Disruption**: a PRIM message with severity *bloquante* or *perturbée* on a bus line
  or one of its stops. A message filed on a stop is listed by PRIM under every line
  serving that stop; it is kept only on the line its title names
  ("Bus 58 : Travaux …"). Messages whose reason is road works are left out.
- **Company**: the `operatorname` of the line in IDFM's line referential, grouped by the
  start of the name (Transdev, Keolis, RATP Cap, RD = RATP Dev, Francilité, the rest as
  "Other operators"). The ranking on the right keeps the local operating companies.
- **Département**: each line counts in the département holding most of the stops it
  serves (INSEE code from IDFM's stop list); the 3 lines mainly outside Île-de-France are
  left out of that chart.
- **Buses**: the most bus trips in progress at the same minute on Tue 8 Dec 2026, from
  the GTFS. Buses waiting at a terminus are not counted, so this is a little below the
  fleet.
- **Type and reason**: keyword rules on the message text (`TYPE_PATTERNS` and
  `REASON_PATTERNS` in `plot_perturbations.py`); the explicit "Raison : …" or
  "en raison de …" phrase is read first.

## Limits

- No data before collection starts (see above). A live list also favours long
  disruptions: a short incident between two snapshots is missed.
- Type and reason come from keyword rules, not from a field PRIM fills in.
- The bus counts come from one weekday's timetable.
- One third-party archive of PRIM incidents exists
  ([Suivi-trafic-IDF](https://github.com/L59Kcvot/Suivi-trafic-IDF), since 26 Sept 2026),
  but it is not used: on 7 Dec it held 58 live bus incidents against 675 in PRIM's feed,
  almost only RATP Cap and Keolis Argenteuil lines, so its counts follow its coverage
  rather than the traffic.

## Sources

- PRIM, [Messages info trafic – requête globale](https://prim.iledefrance-mobilites.fr/en/apis/idfm-disruptions_bulk) (`disruptions_bulk`)
- IDFM open data, [Référentiel des lignes](https://data.iledefrance-mobilites.fr/explore/dataset/referentiel-des-lignes/)
- IDFM open data, [Arrêts](https://data.iledefrance-mobilites.fr/explore/dataset/arrets/)
- IDFM open data, [Offre horaires TC (GTFS)](https://data.iledefrance-mobilites.fr/explore/dataset/offre-horaires-tc-gtfs-idfm/)

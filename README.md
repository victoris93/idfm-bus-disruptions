# Île-de-France bus disruptions, by operating company

Which companies running Île-de-France bus lines have the most disruptions per bus, for
which reasons, and is it getting worse? This repo collects the live disruption feed of
[PRIM](https://prim.iledefrance-mobilites.fr/) (Île-de-France Mobilités' open data
platform) every 30 minutes and publishes a dashboard from it:
**[victoris93.github.io/idfm-bus-disruptions](https://victoris93.github.io/idfm-bus-disruptions/)**.

[![The dashboard on 8 Dec 2026](docs/dashboard_2026-12-08.png)](https://victoris93.github.io/idfm-bus-disruptions/)

*The dashboard on 8 Dec 2026, after the first day of snapshots. Road works are left out.*

The dashboard is in English and French (switch at the top right; it opens in French
for a browser set to French). It filters by period, département, city and company or
operating company, each from a dropdown list you can type into (click a bar to filter
too), and every chart has a table view. A filtered view can be shared: the filters live in the
address, for example
[`#department=78 Yvelines&company=Keolis`](https://victoris93.github.io/idfm-bus-disruptions/#department=78%20Yvelines&company=Keolis),
or in French, [`#lang=fr`](https://victoris93.github.io/idfm-bus-disruptions/#lang=fr).

## Why it collects snapshots

PRIM only lists disruptions that are live or announced. Once a disruption ends it is
gone: neither the `disruptions_bulk` feed nor PRIM's Navitia API (`line_reports`,
`disruptions`, `traffic_reports`, even with `since`/`until`) returns ended ones, and IDFM
publishes no archive of bus disruptions. So the history starts the day you start
collecting.

## Setup

You need [uv](https://docs.astral.sh/uv/) and a free PRIM API key (create an account on
PRIM, then generate a key in your developer space).

```bash
echo "PRIM_API_KEY=<your key>" > .env      # git-ignored
uv sync
uv run fetch_prim_data.py        # line referential, stop list, GTFS (once) and one snapshot
uv run count_buses.py            # bus trips and line départements, from the GTFS (once)
uv run build_dashboard_data.py   # -> data/dashboard_data.json
./publish_dashboard.sh --no-push # -> data/site/
python3 -m http.server -d data/site   # preview at http://localhost:8000
```

To collect every 30 minutes, add this line to your crontab (`crontab -e`):

```
*/30 * * * * /path/to/idfm-bus-disruptions/update_data.sh
```

`update_data.sh` takes one snapshot, rebuilds the dashboard's data, publishes it and
appends to `data/update_data.log`.

## Publishing

`publish_dashboard.sh` copies `site/` and `data/dashboard_data.json` into `data/site/`
and force-pushes that folder to the `gh-pages` branch, which GitHub Pages serves. The
branch always holds a single commit, so the data, rebuilt every 30 minutes, does not pile
up in the repository's history. The page is static: it draws every chart in the
browser from `dashboard_data.json`, with no library; `site/dashboard_strings.js` holds
its English and French words.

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
| `bus_line_communes.parquet` | the communes each bus line serves |
| `dashboard_data.json` | what the dashboard reads (below) |
| `site/` | the published page |

`dashboard_data.json` holds the disruptions (title, type, reason, lines, first and last
time seen, and the days they were live as `[first, last]` runs of day numbers counted
from `first_day`), the bus lines they touch (with the communes they serve), the communes
served by bus, the snapshots taken each day, and the buses in service of every
(who, where) pair, keyed `who|where`: who is `*`, `c:<company>` or
`o:<operating company>`, where is `*`, `d:<département>` or `m:<INSEE code>`.

## How the dashboard is computed

- **Disruption**: a PRIM message with severity *bloquante* or *perturbée* on a bus line
  or one of its stops. A message filed on a stop is listed by PRIM under every line
  serving that stop; it is kept only on the line its title names
  ("Bus 58 : Travaux …"). PRIM often files one disruption several times (once per
  direction, for example): messages with the same title on the same lines whose live
  days overlap count as one. Messages whose reason is road works are left out.
- **Live days**: a disruption counts on a day when a snapshot taken that day lists it
  and one of its application periods covers that day. The period filter keeps the
  disruptions live on at least one of its days.
- **Company**: the `operatorname` of the line in IDFM's line referential, grouped by the
  start of the name (Transdev, Keolis, RATP Cap, RD = RATP Dev, Francilité, the rest as
  "Other operators"). The ranking of operating companies keeps those with at least 20
  buses in service.
- **Département**: each line counts in the département holding most of the stops it
  serves (INSEE code from IDFM's stop list); the 3 lines mainly outside Île-de-France
  have none.
- **City**: a city's disruptions and buses are those of the bus lines serving it (one or
  more of their stops is in the city). Paris is split into its arrondissements.
- **Buses**: the most bus trips in progress at the same minute on Tue 8 Dec 2026, from
  the GTFS, computed for each group (and each group within each city or département) on
  its own (two groups do not peak at the same
  minute). Buses waiting at a terminus are not counted, so this is a little below the
  fleet. A disruption on several groups' lines counts once in each.
- **Type and reason**: keyword rules on the message text (`TYPE_PATTERNS` and
  `REASON_PATTERNS` in `build_dashboard_data.py`); the explicit "Raison : …" or
  "en raison de …" phrase is read first.

## Limits

- No data before collection starts (see above). A live list also favours long
  disruptions: a short incident between two snapshots is missed. Days with fewer than
  48 snapshots (the first one, and today) are marked on the daily chart.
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

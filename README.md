# zssk-mcp

Standalone MCP server that exposes **Slovak Railways (ZSSK / ŽSR) GTFS timetable data**
to any MCP-compatible client (Claude Desktop, Claude Code, etc.).

This is a personal pet project — no production infra, no real-time delays in v1.

<div align="center">

[Overview](#overview) · [Tools](#tools-exposed) · [Install](#install--run) · [Testing](#testing-the-mcp) · [Claude Setup](#register-with-claude-desktop) · [Examples](#example-prompts)

</div>

---

## Overview

<details open>
<summary><strong>Data source</strong></summary>
<br>

- **Feed** (zip, no auth): published in the national open-data catalog —
  [data.slovensko.sk — Grafikon vlakovej dopravy vo formáte GTFS](https://data.slovensko.sk/datasety/ebeeedf1-aca2-451a-bdc0-35d536714888).
  The server asks the catalog for the current file link on every download.
  The former direct address,
  `https://www.zsr.sk/files/pre-cestujucich/cestovny-poriadok/gtfs/gtfs.zip`,
  now redirects to a ŽSR page that points to the catalog.
- **Publisher (per `feed_info.txt`):** iTranSys, s.r.o. (<https://itransys.eu>), on behalf of ŽSR.
- **Coverage:** all passenger rail in Slovakia, not only ZSSK. `agency.txt` lists
  ZSSK, RegioJet, Leo Express and Leo Express Slovensko (earlier feeds also
  listed Trenčianska elektrická železnica; the 2026/27 one does not). The name
  `zssk-mcp` reflects the dominant operator; the feed itself is the ŽSR
  national grafikon.
- **Refresh cadence:** the feed is versioned by release date (`feed_version`
  field, e.g. `20260415`). It's reissued irregularly when the published
  timetable changes. This server replaces its copy once it is over 24h old,
  at startup and while running (force it with `ZSSK_GTFS_REFRESH=1`).
- **License:** **CC0-1.0 / Public Domain.** Reported by
  [Transitland for this feed](https://www.transit.land/feeds/f-eo0-zssk)
  (license URL: <https://creativecommons.org/publicdomain/zero/1.0/>).

</details>

<details>
<summary><strong>Disclaimer</strong></summary>
<br>

> **This is an unofficial, independent project.** It is **not affiliated with,
> endorsed by, or sponsored by** Železnice Slovenskej republiky (ŽSR),
> Železničná spoločnosť Slovensko (ZSSK), iTranSys s.r.o., or any other rail
> operator listed in the feed (RegioJet, Leo Express, Trenčianska elektrická
> železnica, etc.).
>
> The author has **no relationship** with any of those organizations. The
> project only consumes publicly available open data that ŽSR publishes in
> the national open-data catalog ([data.slovensko.sk](https://data.slovensko.sk))
> and exposes it through an MCP interface.
>
> The names "ZSSK", "ŽSR", and other operator/brand names are used **only to
> describe the data source**. All trademarks belong to their respective
> owners. Data is provided as-is with no guarantees of accuracy, completeness,
> or timeliness. Use at your own risk.

</details>

<details>
<summary><strong>Project layout</strong></summary>
<br>

```
src/
  entities/         pure domain types (no imports from adapters)
    station.ts
    trip.ts
    stop-time.ts
    service.ts
    route.ts
    agency.ts
    line-section.ts                (a stretch of a train's route under a line number)
    gtfs-index.ts
  use-cases/        pure logic over a GtfsIndex
    resolve-station.ts
    resolve-place.ts               (a typed name → the stations of a town)
    geo-distance.ts
    resolve-agency.ts
    service-calendar.ts            (+ date-range check, toMinutesGtfs)
    train-category.ts
    feed-status.ts                 (warning + buildFeedInfo)
    booking-link.ts                (v5: per-operator deep-link builder)
    border-crossing.ts             (v5: CZ/AT/HU/PL/UA/DE detection)
    search-stations.ts             (v5: browse-style station search)
    export-ics.ts                  (v5: RFC-5545 VEVENT generator)
    badges.ts                      (v6: compact indicators for results)
    render-trip-route.ts           (v6: ASCII route timeline)
    render-service-calendar.ts     (v6: monthly run-day grid)
    render-timetable-chart.ts      (v6: hourly departure histogram)
    next-departures-from.ts        (v7: "now" wrapper, Europe/Bratislava TZ)
    get-trip-geojson.ts            (v7: GeoJSON LineString for maps)
    compare-trips.ts               (v7: 2–5 trips side-by-side)
    find-reachable-stations.ts     (v7: stations within N minutes, with up to two changes)
    svg-projection.ts              (v8: shared equirectangular + svgEscape)
    render-trip-map.ts             (v8: SVG route map)
    render-reachable-map.ts        (v8: SVG isochrone-style reach map)
    find-connection.ts
    find-connection-with-transfer.ts
    find-connection-with-two-transfers.ts   (journeys on three trains, for plan-trip)
    find-trip-by-number.ts
    find-stations-nearby.ts
    get-timetable.ts
    check-delay.ts
    keep-feed-fresh.ts             (when a running server replaces its copy of the feed)
    train-lines.ts                 (line numbers a train carries on a stretch)
    list-lines.ts                  (lines of the regional transport systems)
    plan-trip.ts                   (direct trains and journeys with one or two changes in one answer)
    page-of-list.ts                (the part of a list one answer holds, and what it says about the rest)
  adapters/         external-world concerns
    gtfs-loader.ts  (download + cache + parse)
    mcp-server.ts   (MCP SDK wiring)
  main.ts           composition root
scripts/
  smoke.ts            smoke test + structural sanity assertions
  overnight.test.ts   offline checks for trains across midnight (hand-built feed)
  feed-download.test.ts   offline checks for fetching the feed (faked catalog and file host)
  feed-refresh.test.ts    offline checks for refreshing the feed while running (faked clock)
  lines.test.ts           offline checks for line numbers and networks (hand-built feed)
  plan-trip.test.ts       offline checks for journeys with a change and the single search (hand-built feeds)
  places.test.ts          offline checks for searching by the name of a town (hand-built feeds)
  station-names.test.ts   offline checks for how a typed name is matched against the feed's spelling
  paging.test.ts          offline checks that every list says how long it is and can be read to its end
  last-train.test.ts      offline checks for the latest-first order and for journeys that run on into the next morning
  after-midnight.test.ts  offline checks for the day and hour next to a clock after midnight, booking links, and questions that name such a clock
  transfer-wait.test.ts   offline checks for how long a change of trains may take when the question says so
  answer-size.test.ts     offline checks for how much a client has to read: no layout, the booking caveat said once, fewer journeys when asked for
  unknown-inputs.test.ts  offline checks that an input a tool does not have is refused, with the inputs it does have
  two-changes.test.ts     offline checks for journeys with two changes: when one is offered, which of several, and the search against a plain enumeration
  reachable-two-changes.test.ts   offline checks for stations reached with two changes: when one is named so, the time allowed, the map, and the search against a plain enumeration
.cache/             ignored by git — GTFS zip and extracted files
```

</details>

---

## Tools exposed

| Tool | Purpose | Since |
| --- | --- | --- |
| `plan_trip` | Direct trains and journeys with one or two changes in one list — the place to start. | after v8 |
| `find_connection` | **Direct** train connections between two stations on a given date. | v1 |
| `find_connection_with_transfer` | Journeys with exactly one change (5 min ≤ wait ≤ 180 min unless the question asks otherwise). | v2 |
| `get_timetable` | Departures from a station on a given date. | v1 |
| `find_trip_by_number` | Full stop list for a train identified by human number (`Ex 603`, `R 681`). | v3 |
| `find_stations_nearby` | Stations within a radius of a lat/lon, sorted by distance (haversine). | v3 |
| `search_stations` | Autocomplete-style station search by name (ranked whole name > whole words > partly typed word > inside the name). | v5 |
| `export_connection_as_ics` | Return an RFC-5545 iCal (.ics) event for a trip_id + date. | v5 |
| `get_feed_info` | Feed metadata tool (mirror of the `zssk://feed/info` resource). | v5 |
| `render_trip_route` | ASCII timeline of a trip's stops (fixed-width, chat-renderable). | v6 |
| `render_service_calendar` | Monthly grid showing which days a train runs. | v6 |
| `render_timetable_chart` | Hourly histogram of station departures. | v6 |
| `next_departures_from` | "Now" wrapper — next N departures from a station in Europe/Bratislava time. | v7 |
| `get_trip_geojson` | GeoJSON Feature (LineString) of a trip's path for map rendering. | v7 |
| `compare_trips` | Side-by-side comparison of 2–5 trips on one date. | v7 |
| `find_reachable_stations` | Stations reachable within N minutes (direct, or with one or two changes). | v7 |
| `render_trip_map` | Self-contained SVG map of a trip's route (uses GTFS `route_color`). | v8 |
| `render_reachable_map` | Isochrone-style SVG: dots colored green→red by travel time from origin. | v8 |
| `list_lines` | Line numbers (S50, R10, …) of the regional transport systems, by system or by station. | after v8 |
| `check_delay` | Real-time delay lookup. Returns `not_implemented` — pending source decision. | v1 stub |

All query tools are marked `readOnly`, non-destructive, idempotent, and
closed-world via MCP tool annotations, so clients can route them through
automated pipelines without extra confirmations.

<details>
<summary><strong>Operator filter (v2)</strong></summary>
<br>

`plan_trip`, `find_connection`, `find_connection_with_transfer` and
`get_timetable` all accept an optional `operator` argument. Accepted values: agency-name
substrings (e.g. `RegioJet`, `Leo Express`) or short codes (`ZSSK`, `RJ`,
`LE`, `Trezka`). Unknown values return a `no_match_operator` response with
the list of available agencies, rather than silently returning nothing.

</details>

<details>
<summary><strong>Train-type filter (v3)</strong></summary>
<br>

Same three search tools accept an optional `train_types: string[]` argument.
Values are case-insensitive ZSSK categories: `Os` (local), `R` (rýchlik),
`REX` (regional express), `Ex` (expres), `IC`, `EC`, plus private carriers
`RJ` (RegioJet), `LE` (Leo Express). Category is parsed from
`route_short_name` (first token). Omit or pass `[]` to include all categories.

</details>

<details>
<summary><strong>Feed-expiry warning (v3)</strong></summary>
<br>

Tool responses gain a `_feed_warning` field when the GTFS feed's
`feed_end_date` is within 14 days (`severity: "warning"`) or already past
(`severity: "expired"`). The field is omitted when there is nothing to flag.
Refresh with `ZSSK_GTFS_REFRESH=1` ahead of the December grafikon switchover.

</details>

<details>
<summary><strong>via, arrive_by, wheelchair_only (v4)</strong></summary>
<br>

`plan_trip`, `find_connection` and `find_connection_with_transfer` take
three more optional arguments:

- **`via: string`** — intermediate station the journey must pass through
  (fuzzy-matched). For direct search, the trip must visit via strictly
  between from and to. For transfer search, via may be the interchange or
  lie on either leg; with two changes, either interchange or any of the
  three legs. Unknown via returns `no_match` with `which: "via"`.
- **`arrive_by: string`** (`HH:MM`) — upper bound on arrival time at
  the destination. Pair with `departure_after` to bracket a travel window.
  `arrive_by` alone gives "last train arriving by X". Both take hours past
  midnight, up to `47:59`: `arrive_by: "25:00"` is "there by one in the
  morning" (see Trains across midnight).
- **`wheelchair_only: boolean`** — restricts results to trips explicitly
  marked `wheelchair_accessible=1` in `trips.txt`. Trips with unknown
  status (`0`) are excluded.

`get_timetable` and `find_trip_by_number` also take `wheelchair_only`.

</details>

<details>
<summary><strong>Date-out-of-range status (v4)</strong></summary>
<br>

Every date-taking tool (`plan_trip`, `find_connection`,
`find_connection_with_transfer`, `get_timetable`, `find_trip_by_number`) now returns
`{ status: "date_out_of_range", feedStartDate, feedEndDate }` when the
requested date falls outside the feed's validity window — instead of
silently returning an empty list that looks like "no trains".

</details>

<details>
<summary><strong>sort_by, booking deep-links, international (v5)</strong></summary>
<br>

- **`sort_by`** on `plan_trip`, `find_connection` and
  `find_connection_with_transfer`:
  `"earliest_departure"` (default), `"earliest_arrival"` (when you actually
  arrive), `"shortest_trip"` (total travel time), or `"latest_departure"`
  (from the last train of the day backwards).
- Every connection / leg / trip result now carries a **`booking`** object
  with `{ provider, url }`. The URL is a best-effort deep-link into
  the operator's booking portal (`ik.zssk.sk` for ZSSK/Trezka, RegioJet
  for RJ, Leo Express for LE) with `from`, `to`, `date`, `time` query
  params. If the portal ignores them, the user still lands on the right
  site and fills the form manually. The tools that return a link say so
  in their descriptions, once, not in every link.
- Every result also carries **`international: boolean`** and
  **`borderCountries: string[]`** (ISO 3166-1 alpha-2), detected by a
  conservative substring match on stop names / headsign against a
  hardcoded list of CZ / AT / HU / PL / UA / DE hub cities. Only
  cross-border services flip the flag.

</details>

<details>
<summary><strong>Visual rendering — ASCII (v6)</strong></summary>
<br>

The three `render_*` tools return fixed-width text blocks you can drop
straight into a chat message. Unicode is kept minimal (`●`, `·`, `│`,
`─`, `→`, plus `♿` / `⇄` where semantically relevant) — no emoji cascade.

**`render_trip_route(trip_id, date)`** — a trip's full stop list as a
vertical timeline:

```
Ex 603 TATRAN · Bratislava hl.st. → Košice · 2026-04-21
duration 5 h 38 min · 17 stops · ZSSK · ♿ accessible

04:15  ● Bratislava hl.st.
       │
04:20  ● Bratislava-Vinohrady
       │
...
09:53  ● Košice
```

**`render_service_calendar(train_number, month)`** — month grid showing
which days a train runs:

```
April 2026
Mo Tu We Th Fr Sa Su
       ●  ●  ●  ●  ●
 ●  ●  ●  ●  ●  ●  ●
...
```

**`render_timetable_chart(station, date)`** — hourly histogram of
departures from a station:

```
Žilina · 2026-04-21 · 156 departures

05 ●●●●●●●●● (9)
06 ●●●●●●●●● (9)
...
```

Every connection / leg / trip also carries a `badges` array: `accessibility` (♿),
`international` (⇄ with country codes), `express` (»), `private_operator` (»),
`regional` (·). Safe to ignore if the client doesn't render indicators.

</details>

<details>
<summary><strong>SVG map rendering (v8)</strong></summary>
<br>

Two tools return self-contained SVG maps — no external tile servers, no
internet required, rendered inline by MCP clients that support
`image/svg+xml` (Claude Desktop does; plain-text clients get the SVG in
the text payload as a fallback).

- **`render_trip_map(trip_id, date)`** — geographic map of one trip's
  path. Station coordinates projected with equirectangular + cos(lat)
  correction. Route polyline uses the `route_color` from `routes.txt`
  when set (ZSSK populates it — Ex/TATRAN is `#FF671F`, etc.).
  Endpoints get full station-name labels; intermediate stops get time
  labels staggered above/below to avoid collisions, and the station
  name lives in the SVG `<title>` tooltip.
- **`render_reachable_map(from, date, within_minutes, max_transfers)`** —
  isochrone-style map. Origin ringed in dark, reachable stations as dots
  colored on an HSL scale (green=fast → red=slow) relative to the
  budget. Transfer-reached stations carry a `via …` line in their
  tooltip, with both stations where there are two changes. A small
  gradient legend sits in the bottom-right.

```bash
npm run smoke
open /tmp/zssk-trip-map.svg /tmp/zssk-reach-map.svg
```

</details>

<details>
<summary><strong>Trains across midnight</strong></summary>
<br>

GTFS files a night train under the day it starts, with times past `24:00`.
A search for a date therefore looks at two service days: the date's own,
and the day before for whatever is still running after midnight. Asking
for Wednesday shows the train that left its first station on Tuesday
evening and calls at your station at `00:22`.

- Times in a result are clocks on the searched date. The date's own trains
  that run past midnight keep the GTFS form (`24:22` = 00:22 the next day).
- Every connection, leg and departure carries **`serviceDate`** — the day
  the train's timetable belongs to. Trip-based tools
  (`render_trip_route`, `export_connection_as_ics`, `compare_trips`,
  `get_trip_geojson`, `render_trip_map`) take that as their `date`.
- A change may wait across midnight: the onward train can belong to the
  day before, the same day, or the next one.
- A journey with a change that runs on past midnight is measured against
  the next day's trains as well (see Planning a trip).

Applies to `plan_trip`, `find_connection`, `find_connection_with_transfer`,
`get_timetable`, `next_departures_from`, `render_timetable_chart`,
`find_reachable_stations` and `render_reachable_map`.

**Which day and hour that is.** A clock that is not on the date asked for
has the calendar day and hour next to it, in `departureDateTime` or
`arrivalDateTime`:

```json
{ "departureTime": "22:50", "arrivalTime": "34:30", "arrivalDateTime": "2027-01-13T10:30" }
```

- A clock on the date itself has no such field, so the field is also the
  sign that the moment is on another day. The clocks themselves stay as
  they are: lists are sorted by them, and questions take them.
- It is there for a journey, for each of its legs, for a departure in a
  station's timetable, for a station reached, and for a train looked up
  on its own, stop by stop: `plan_trip`, `find_connection`,
  `find_connection_with_transfer`, `get_timetable`, `next_departures_from`,
  `find_reachable_stations`, `find_trip_by_number`, `compare_trips`,
  `get_trip_geojson` and the summary of `render_trip_route`. Times are
  local, without a zone.
- In a timetable, a train of the day before that pulled in before midnight
  and leaves after it has its arrival the evening before:
  `"arrivalTime": "23:57", "arrivalDateTime": "2027-01-11T23:57"`.
- A booking link asks for the day and hour the train leaves:
  `date=2027-01-13&time=03:10` for a departure written `27:10`.
- `departure_after` and `arrive_by` take the same clocks, up to `47:59`,
  so one read in an answer can be sent back. `arrive_by: "25:00"` keeps
  the journeys that are there by one in the morning. `departure_after:
  "24:30"` searches what is left of that date's timetable; the next
  morning's own trains are in the answer for the next date.
- Drawings keep the timetable's clocks: the route diagram, the maps and
  the timetable chart are labelled as before.

</details>

<details>
<summary><strong>Lines and networks</strong></summary>
<br>

Around Bratislava, Žilina and in the east, trains also run under a line
number of the regional integrated transport system: `S50`, `R10`. The feed
carries these in `trip_lines.txt`, ŽSR's own addition to GTFS.

- Every connection, leg, departure and looked-up trip carries **`lines`**:
  the line, its network, and the stations between which the train runs
  under it. A connection lists the lines on the stretch you ride; a
  departure, the line the train leaves that station under; a trip looked up
  by number, every stretch.
- **A line belongs to part of a route, not to a train.** `R 703` is `R50`
  from Bratislava to Trnava (IDS BK) and again from Považská Bystrica to
  Žilina (IDS PLUS), with no line in between. A train can also change its
  line on the way, and about four in ten trains have none.
- **A name is unique only within its network.** `S1` near Žilina and `S1`
  in the east are different lines, which is why the network is always shown.
- **`line`** on `find_connection` and `get_timetable` keeps only trains under
  that line (`"s50"` and `"S 50"` both work). An unknown one returns
  `no_match_line` with the lines that exist.
- **`list_lines`** lists the lines by network with terminals, number of
  stations and number of trains; `station` narrows it to lines calling
  there, `network` to one system (`"východ"` is enough).

</details>

<details>
<summary><strong>Planning a trip</strong></summary>
<br>

`plan_trip` answers "how do I get from A to B" in one call: direct trains
and journeys with one or two changes, in one list, 20 to an answer.

- **Every direct train is listed**, even a slow one that changing trains
  would overtake.
- **A journey with changes is listed only when nothing beats it**: no
  journey with as many or fewer changes leaves no earlier and arrives no
  later. A tie goes to the journey with fewer changes, and no journey is
  dropped for one with more.
- **That holds across midnight.** A journey that ends the next morning is
  also measured against the trains of the next service day, which the
  answer itself does not list. Without this a day's list ends with a night
  spent on a detour: Bratislava hl.st. at 22:50, a change at Košice, Zvolen
  at 10:30 the next day, though the morning's direct train leaves later and
  is there sooner.
- **Two trains are offered once.** When they share several stations, any of
  them would do for the change; the one with the longest wait is given,
  since the arrival is the same and the slack is the largest. Of journeys
  on three trains that leave and arrive at the same minutes one is given
  too: the one whose shorter change is the longest.
- Each journey carries `changes` (0, 1 or 2), `totalDurationMinutes` and a
  leg in `legs` for each train. With one change it also has `transferAt`
  and `transferWaitMinutes`; with two, `transfers`: `{ at, waitMinutes }`
  for each change, in order. Legs have the same fields wherever they
  appear.
- It takes the arguments of `find_connection` except `line`.

**Two changes.** Some places have no journey with one change between them.
On a weekday that is four of the 56 directions between the eight regional
capitals: Prešov to Nitra, Prešov to Banská Bystrica, and back. With two
changes Prešov – Nitra is fourteen journeys a day, from just under six
hours to seven and a half:

```jsonc
// plan_trip from Prešov to Nitra on a weekday: Os 8503, Ex 502, Os 5147
{ "changes": 2, "departureTime": "05:19", "arrivalTime": "11:13",
  "transfers": [ { "at": "Kysak", "waitMinutes": 6 },
                 { "at": "Trnava", "waitMinutes": 17 } ],
  "totalDurationMinutes": 354, "legs": [ /* 3 */ ] }
```

- **`max_transfers`** — the most changes a journey may have: `0`, `1` or
  `2`, and `2` when it is not given. With `1` the answer is what it was
  before journeys with two changes were looked for; any other value is
  refused.
- What is asked of a journey is asked of all of it: `operator`,
  `train_types` and `wheelchair_only` of each of the three trains,
  `min_transfer_minutes` and `max_transfer_minutes` of each change. `via`
  may be either change or a stop of any of the three trains.
- A train that goes on to the destination itself is not left on the way
  for a faster one: that journey has fewer changes and is found as such.
- Three changes are not looked for.

What it adds on a weekday of the 2026/27 timetable, and what it costs:

| Between | Directions without a journey | Journeys added | Time to answer |
| --- | --- | --- | --- |
| the 40 busiest stations | 184 of 1,560, now 2 | 6,049 to the 25,849 there were | 52 ms, was 28 |
| 40 stations spread over the network | 1,341 of 1,560, now 577 | 5,742 to the 1,621 there were | 12 ms, was 6 |

An answer is longer to read as well: a journey on three trains is 2.1 KB
where one on one or two trains is 1.4 (see How much there is to read).

`find_connection_with_transfer` follows the same rules among journeys
with a change, and searches every pair of trains rather than stopping at a
fixed number. On Banská Bystrica – Košice, which has no direct train, that
is eleven journeys spread from 04:50 to 18:50.

The older tools stay for narrower questions: `find_connection` for direct
trains only or a line filter, `find_connection_with_transfer` for journeys
with a change only.

**The last train.** `sort_by: "latest_departure"` turns the list round: the
first journey is the last way to leave that day, and the answers that
follow go back towards the morning.

- With `arrive_by` the first journey is the latest one that still gets
  there in time: "when do I have to leave to be in Košice by 17:00?".
- A train that leaves after midnight belongs to the day it started on and
  comes first, written the way the feed writes it: from Žilina to
  Bratislava hl.st. the list opens with the night train at `27:10` (03:10
  the next morning), then the evening's last at `21:28`.
- Two journeys that leave together: the one that arrives sooner first.

**Time to change.** A change takes 5 minutes at least and the wait is 180
minutes at most, at each change of a journey with two. Two optional
arguments of `plan_trip` and `find_connection_with_transfer` move either
end, in whole minutes from 0 to 720:

- **`min_transfer_minutes`** — the least time to change. With `15` a
  tight change gives way to a later onward train: from Bratislava hl.st.
  to Humenné after 07:00 the answer is `07:42–14:27` with 8 minutes at
  Košice, and with fifteen minutes asked for `08:42–16:27` with 68. Below
  5 every change the timetable shows is offered; whether one that tight
  can be made the feed does not say.
- **`max_transfer_minutes`** — the longest wait. `30` keeps only quick
  changes; a value above 180 finds journeys between places with hours
  between their trains, and takes longer to answer (about twice as long
  at 720).
- A minimum above the maximum is refused, and that includes
  `max_transfer_minutes` below 5 given alone.
- `transferWaitMinutes` in each journey says how long the wait is, and
  `waitMinutes` in each of the `transfers` of a journey with two changes.

`find_reachable_stations` and `render_reachable_map` take
`min_transfer_minutes` as well, for each change of `max_transfers: 1` or
`2`, so "where can I get to" and "how do I get there" agree on what a
change takes. They need no maximum: the wait comes out of
`within_minutes`.

</details>

<details>
<summary><strong>Stations within reach</strong></summary>
<br>

`find_reachable_stations` answers "where can I get to from here in N
minutes": for every station the fastest way there among the trains that
leave from `departure_after` on, no longer than `within_minutes`.
`render_reachable_map` draws the same stations.

- **`max_transfers`** — the most changes a way there may have: `0`, `1`
  or `2`, and `0`, direct trains only, when it is not given. Any other
  value is refused.
- A station reached with one change names it in `viaTransfer`. One
  reached with two names both, in order, in `viaTransfers` instead, and
  only where that is faster than every way with fewer changes: a tie goes
  to the fewer.
- `min_transfer_minutes` is asked of each change, and the three trains
  are three different trains.
- On the map the tooltip of such a station names both changes, and the
  line under the title says `up to 2 transfers`.
- Three changes are not looked for.

```jsonc
// find_reachable_stations from Prešov on a weekday,
// within_minutes: 480, max_transfers: 2
{ "stopName": "Žilina", "durationMinutes": 190, "arrivalTime": "08:29",
  "viaTransfer": "Kysak" },
{ "stopName": "Nitra", "durationMinutes": 354, "arrivalTime": "11:13",
  "viaTransfers": ["Kysak", "Trnava"] }
```

What a second change adds on a weekday of the 2026/27 timetable, and what
it costs (stations reached with one change at most → with two):

| From | Within 2 hours | Within 8 hours | Reached sooner than with one change | Time to answer (8 hours) |
| --- | --- | --- | --- | --- |
| Bratislava hl.st. | 218 → 222 | 675 → 827 | 69, by 28 min at the median | 122 → 261 ms |
| Žilina | 185 → 185 | 674 → 827 | 119, by 49 min | 136 → 275 ms |
| Košice | 173 → 173 | 690 → 804 | 95, by 33 min | 89 → 188 ms |
| Prešov | 119 → 135 | 199 → 678 | 13, by 40 min | 33 → 75 ms |
| Nitra | 122 → 152 | 218 → 659 | 28, by 72 min | 18 → 59 ms |
| Banská Bystrica | 119 → 124 | 389 → 739 | 94, by 6 min | 29 → 84 ms |
| Humenné | 76 → 83 | 349 → 586 | 193, by 85 min | 19 → 58 ms |
| Komárno | 78 → 105 | 196 → 516 | 87, by 48 min | 11 → 40 ms |

- Close by a third train buys little; over a day's travel it is what
  reaches most of the network from a station off the main line.
- The search takes two to four times as long as with one change, and
  stays under 300 ms.
- There is more to read: from Prešov within eight hours 199 stations in
  one answer become 678 in four, 83 KB in all, and the map of them, its
  picture and text together, grows from 67 to 237 KB.

It agrees with `plan_trip` asked station by station. Of some 3,600
stations reached with two changes from 14 stations across the network,
all but 7 take exactly as long as the fastest journey `plan_trip` has
there. Those 7 leave a train that goes on to the station itself for a
faster one, which `plan_trip` does not offer. A way that runs on past
midnight `plan_trip` measures against the next day's trains as well, and
may leave out.

</details>

<details>
<summary><strong>Lists that go on past one answer</strong></summary>
<br>

An answer holds only part of a long list, and says so. Every answer with a
list carries two fields:

- **`found`** is how many results fit the question, in this answer or not.
- **`nextOffset`** is `null` when the list ends in this answer. Otherwise
  the same call with `offset` set to it returns the results that follow.

```jsonc
// plan_trip from Bratislava to Trnava on a weekday
{ "status": "ok", "found": 84, "nextOffset": 20, "journeys": [ /* 20 */ ] }
// the same call with offset: 20
{ "status": "ok", "found": 84, "nextOffset": 40, "journeys": [ /* 20 */ ] }
```

| Tool | One answer holds |
| --- | --- |
| `plan_trip`, `find_connection`, `find_connection_with_transfer` | `limit` journeys (default 20, 1 to 20) |
| `get_timetable` | `limit` departures (default 20, up to 200) |
| `search_stations` | `limit` stations (default 20, up to 100) |
| `find_stations_nearby` | 50 stations |
| `find_reachable_stations` | 200 stations |

`offset` works with any `sort_by`: the answers put together are the whole
list in the order asked for, each result once.

`next_departures_from` has no `offset`, because "now" moves between two
calls. Its `found` is the number of trains still to leave today;
`get_timetable` lists the whole day. `render_reachable_map` draws every
station it finds.

Why it matters: on a weekday of the 2026/27 timetable a third of the
`plan_trip` answers between the 40 busiest stations hold more than 20
journeys, and 522 of the 907 stations have more than 20 departures a day.

</details>

<details>
<summary><strong>How much there is to read</strong></summary>
<br>

An answer is read by a model or a program, and every byte of it is paid
for in the client's context. Three things keep it small:

- **No layout.** The text of every answer is JSON on one line, without
  indentation, and so is the `zssk://feed/info` resource. To read one by
  eye, pipe it through `jq`.
- **`limit`** on `plan_trip`, `find_connection` and
  `find_connection_with_transfer`: how many journeys one answer holds, 1
  to 20, and 20 when it is not given. "When is the next train to Žilina"
  needs three journeys, not twenty. `found` and `nextOffset` work as for
  any list: with `limit: 3` the answer says `"nextOffset": 3`, and the same
  call with `offset: 3` gives the next three.
- **The booking caveat once.** A `booking` link is `{ provider, url }`.
  That the link is best-effort is said in the description of each tool
  that returns one, not repeated in every train.

```jsonc
// plan_trip from Bratislava hl.st. to Žilina on a weekday, limit: 3
{ "status": "ok", "found": 36, "nextOffset": 3, "journeys": [ /* 3 */ ] }
```

What it comes to on a weekday of the 2026/27 timetable, for `plan_trip`
between the 40 busiest stations (18 journeys in the usual answer):

| Answer | Size at the median | Largest |
| --- | --- | --- |
| before: indented, caveat in every link, one change at most | 35.3 KB | 59.7 KB |
| now, `max_transfers: 1` | 18.5 KB | 31.1 KB |
| now | 24.0 KB | 40.1 KB |
| now, `limit: 5` | 7.5 KB | 11.9 KB |
| now, `limit: 1` | 1.6 KB | 2.6 KB |

Journeys with two changes are what the usual answer has grown by since:
there are more journeys to list, and one on three trains is 2.1 KB where
one on one or two is 1.4.

The tools without booking links lose their indentation only: the
timetable of Bratislava hl.st. goes from 9.5 to 6.4 KB, the stations
reachable from there in three hours with one change from 32.8 to 22.7 KB.

</details>

<details>
<summary><strong>An input a tool does not have</strong></summary>
<br>

A tool takes the inputs its schema lists and no others. A name that is
misspelt, or borrowed from another tool, is refused:

```
plan_trip { from: "Bratislava hl.st.", to: "Košice", date: "2027-01-12", wheelchair: true }
→ MCP error -32602: Input validation error: Invalid arguments for tool plan_trip:
  No such input: `wheelchair`. This tool takes: from, to, date, departure_after,
  arrive_by, operator, train_types, via, wheelchair_only, sort_by,
  min_transfer_minutes, max_transfer_minutes, limit, offset.
```

The refusal names what was sent and what can be sent instead, so the
question can be put again as it was meant. Every input schema in the tool
list says `"additionalProperties": false`, which tells a client the same
before it asks.

Such an input used to be dropped and the question answered without it. A
wrong *required* input was always refused; a wrong optional one gave an
answer that read as the answer to the question asked (a weekday of the
2026/27 timetable):

| Sent | Came back | Was meant |
| --- | --- | --- |
| `plan_trip` Bratislava hl.st. → Košice, `wheelchair: true` | 16 journeys | the 13 a wheelchair gets on: `wheelchair_only` |
| the same, `departure_afer: "18:00"` | 16 journeys, from the morning on | the 2 after 18:00: `departure_after` |
| the same, `train_type: ["Ex"]` | 16 journeys | 13: `train_types` |
| `get_timetable` at Žilina, `operators: "RegioJet"` | 178 departures | 9: `operator` |
| `find_reachable_stations` from Žilina, `limit: 5` | 95 stations | the tool has no `limit` |
| `next_departures_from` at Žilina, `date: "2027-01-12"` | the departures of today | the tool has no `date`: `get_timetable` does |

</details>

<details>
<summary><strong>Station matching</strong></summary>
<br>

Stations are fuzzy-matched against `stops.txt:stop_name`. A name is
compared word by word:

- **Case and diacritics do not matter.** `Zilina` resolves to `Žilina`.
- **Spaces, hyphens and dots only separate words.** `Poprad Tatry` finds
  `Poprad-Tatry`, `Bratislava hl. st.` finds `Bratislava hl.st.`.
- **A word the feed cuts short may be written in full.** `Nové Mesto nad
  Váhom` finds `Nové Mesto n.Váhom`, `Bratislava hlavná stanica` finds
  `Bratislava hl.st.`, `Devínska Nová Ves` finds `Devínska N.Ves`. The dot
  in the feed marks the cut, so there is no list of abbreviations to keep
  up to date.
- **A cut word alone is not a match.** At least one word has to be in the
  name letter for letter, or `Strážky` would also find `St. Anton`.

The best fit wins: whole name → whole words → a word still being typed →
letters inside the name. So `Zvolen` matches the Zvolen stations and not
`Zvolenská Slatina`. If several stations fit equally well the tool returns
`{ status: "ambiguous", candidates: [...] }` instead of guessing.

Not covered: a short form typed where the feed has the full word
(`B. Bystrica`), foreign short forms without a dot (`Wien Hauptbahnhof` for
`Wien Hbf`, `Sankt Pölten` for `St.Pölten`), names in another language
(`Viedeň`, `Vienna`) and typos.

**Towns.** In `plan_trip`, `find_connection` and
`find_connection_with_transfer` the `from` and `to` arguments also take the
name of a town:

- **A name that several nearby stations begin with stands for all of
  them.** `Bratislava` covers ten stations, `Wien` seven, `Zvolen` three.
  Picking one station loses trains: on a weekday of the 2026/27 timetable
  Bratislava – Wien has 23 direct trains from the main station and 46 from
  the town, the rest leaving from Petržalka.
- **A name that is a station covers its neighbours too.** `Fiľakovo` is a
  station, but most trains stop only at `Fiľakovo zast.` a kilometre away;
  both are searched.
- **Nearby means within 15 km** of the station carrying the name, or of
  the busiest one when none does. Towns far apart that share a name
  (`Bánovce n.Ondavou`, `Bánovce n.Bebravou`) stay `ambiguous`.
- **A train is offered once.** When it calls at several stations of the
  town, it is boarded or left at the station named exactly as typed, else
  at the busiest one that still fits `departure_after` and `arrive_by`.
  `fromStop` and `toStop` name that station.
- **The answer says what a name covered** in `fromStations` and
  `toStations`. A full station name (`Bratislava hl.st.`) pins that
  station.
- **No change is made inside the town being left**: the second train could
  have been boarded there to begin with.

A name is taken as written, so a word that starts several neighbouring
villages (`Tatranská`) is read as one place too; the stations are listed in
the answer. Timetable and departure tools, and the `via` argument, still
want one station.

Platform codes: the ŽSR feed does not include per-trip platform data. When
`stops.txt` carries a `platform_code` it's returned; otherwise `platformCode`
is `null`.

</details>

<details>
<summary><strong>Still out of scope</strong></summary>
<br>

- Real-time delays / GTFS-RT (tracked as #1 in `ROADMAP.md`)
- Journeys with three or more changes
- Ticket booking, fares, seat selection

</details>

---

## Install & run

**Requirements:** Node.js ≥ 20 · npm

```bash
npm install
npm run dev       # start the stdio MCP server (development, via tsx)

# production-ish:
npm run build     # tsc → ./dist
npm start         # node dist/main.js
```

First startup downloads and caches the GTFS zip to `.cache/zssk-gtfs.zip`.
Subsequent starts reuse the cache if it's less than 24 hours old.

- **No restart needed.** A running server checks the copy's age on every
  request. Once it is over 24 hours old, that request is still answered from
  it while a new one is fetched in the background for the requests after. An
  idle server fetches nothing.
- **A failed refresh is not fatal.** If the catalog or the file can't be
  reached, or what comes back isn't a readable timetable, the server keeps
  (or starts from) the copy it has and tries again an hour later at the
  earliest. Only a start with no cached copy at all fails.
- **`get_feed_info`** shows when the copy in use was downloaded, the catalog
  entry it came from, and why the last refresh failed, if it did.
- **`ZSSK_GTFS_REFRESH=1`** forces a download at startup and makes its failure
  an error; CI runs with it so a broken source is noticed.
- **`ZSSK_GTFS_TIMEOUT_MS`** is how long the catalog and the file host get to
  answer (default `30000`).

```bash
npm test            # offline checks: hand-built feeds, faked feed download (no network)
npm run smoke       # the above, then a smoke test against live data
npm run typecheck   # tsc --noEmit, strict mode
```

---

## Testing the MCP

<details>
<summary><strong>1. Smoke script</strong></summary>
<br>

Exercises every use-case directly in-process (no MCP transport):

```bash
npm run smoke
```

It runs `npm test` first: offline checks for trains across midnight on a
small hand-built feed, so they don't depend on what the live timetable
happens to contain, and for fetching the feed against a faked catalog and
file host, so a bad answer from either can be tried out. Journeys with two
changes, and the stations reached with two, are checked there against a
plain enumeration of every three trains, on feeds made by chance.

The live checks are run for today, or for the next weekday on which the
train they follow (`Ex 603`) runs; which days those are is read from the
feed. `SMOKE_DATE` runs them as of another day, so a public holiday or the
feed's last day can be tried without waiting for one:

```bash
SMOKE_DATE=2027-01-01 npx tsx scripts/smoke.ts
```

The feed is fetched at most once in a run, at its start. The script ends
with a second start of the loader, which must find that copy and read it:
with `ZSSK_GTFS_REFRESH=1`, as in CI, the download is forced for the first
start only.

</details>

<details>
<summary><strong>2. MCP Inspector (recommended during development)</strong></summary>
<br>

The official Anthropic UI for poking at MCP servers. Shows the tool list,
renders an input form per tool, and displays JSON-RPC traffic and stderr logs.

```bash
# dev (no build step):
npx @modelcontextprotocol/inspector npx -y tsx /absolute/path/to/zssk-mcp/src/main.ts

# after build:
npm run build
npx @modelcontextprotocol/inspector node /absolute/path/to/zssk-mcp/dist/main.js
```

Opens at `http://localhost:6274` with an auth token printed to the terminal.

</details>

<details>
<summary><strong>3. Manual stdio (JSON-RPC over pipes)</strong></summary>
<br>

```bash
(echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"cli","version":"0"}}}'; \
 echo '{"jsonrpc":"2.0","method":"notifications/initialized"}'; \
 echo '{"jsonrpc":"2.0","id":2,"method":"tools/list"}') \
 | npm run dev --silent
```

</details>

<details>
<summary><strong>4. Claude Code CLI</strong></summary>
<br>

```bash
npm run build
claude mcp add zssk -- node /absolute/path/to/zssk-mcp/dist/main.js
claude mcp list
```

</details>

<details>
<summary><strong>Scenarios to cover by hand</strong></summary>
<br>

- Town name in a route search (`from: "Bratislava"`, `to: "Wien"`) → trains from several Bratislava stations, each offered once; `fromStations` lists the ten.
- Ambiguous station in a timetable (`station: "Bratislava"`) or a name shared by far-apart towns (`from: "Bánovce"`) → expect `status: "ambiguous"` with candidates.
- Diacritic-free input (`station: "Zilina"`) → resolves to `Žilina`.
- A name typed another way than the feed writes it (`Nové Mesto nad Váhom`, `Bratislava Petržalka`, `Bratislava hl. st.`) → resolves to `Nové Mesto n.Váhom`, `Bratislava-Petržalka`, `Bratislava hl.st.`.
- Unknown `operator` value → `no_match_operator` with the agency list.
- `line: "S50"` from Bratislava hl.st. to Trnava → only S50 trains; `line: "S99"` → `no_match_line`.
- `find_connection_with_transfer` between cities with no direct train — verify 5 min ≤ wait ≤ 180 min.
- `plan_trip` from Bratislava hl.st. to Humenné with `departure_after: "07:00"` → the first journey changes at Košice with 8 minutes to spare; with `min_transfer_minutes: 15` no journey has a `transferWaitMinutes` under 15, and `min_transfer_minutes: 30` with `max_transfer_minutes: 20` is refused.
- `plan_trip` between cities with both kinds of journey (Kúty → Trnava) → direct trains and changes interleaved by time, no change that a direct train beats.
- `plan_trip` from Prešov to Nitra → fourteen journeys, each with `changes: 2`, three `legs` and two `transfers`, the first at `05:19` by way of Kysak and Trnava; with `max_transfers: 1` none, and `max_transfers: 3` is refused.
- `find_reachable_stations` from Prešov with `within_minutes: 480` and `max_transfers: 2` → `found` near 680 where `max_transfers: 1` gives about 200; Nitra is there in 354 minutes with `"viaTransfers": ["Kysak", "Trnava"]`, Žilina as before with `"viaTransfer": "Kysak"`; `max_transfers: 3` is refused.
- `sort_by: "latest_departure"` from Žilina to Bratislava hl.st. → the night train at `27:10` first, then `21:28`; with `arrive_by: "17:00"` the first journey is the last one that arrives by then.
- `plan_trip` from Bratislava hl.st. to Zvolen osob.st. on a weekday → no journey that leaves at 22:50 and arrives at 10:30 the next day by way of Košice.
- `arrive_by: "25:00"` from Bratislava hl.st. to Trenčín → the journeys that are there by one in the morning, among them the train at `22:55` with `"arrivalTime": "24:20"` and an `arrivalDateTime` of the next day at `00:20`; `arrive_by: "48:00"` is refused.
- `sort_by: "latest_departure"` from Žilina to Bratislava hl.st. → the first journey says `"departureDateTime": "…T03:10"` on the day after the date, and its booking link asks for that day at `03:10`.
- `get_timetable` at Galanta → the first train of the day, which pulled in at `23:56`, has an `arrivalDateTime` of the evening before.
- A busy pair (`from: "Bratislava"`, `to: "Trnava"`) → `found` well above 20 and `nextOffset: 20`; the same call with `offset: 20` continues the list, and the last answer has `nextOffset: null`.
- `plan_trip` from Bratislava hl.st. to Žilina with `limit: 3` → three journeys, the same `found` as without it and `nextOffset: 3`; with `offset: 3` as well, the next three. `limit: 0` and `limit: 21` are refused.
- Any answer, as it arrives → one line of JSON, no indentation; a `booking` link has a `provider` and a `url` and nothing else.
- `plan_trip` with `wheelchair: true`, or `find_reachable_stations` with `limit: 5` → refused with ``No such input: `wheelchair`. This tool takes: …`` and the inputs the tool does have; the same call with `wheelchair_only: true` is answered.
- `next_departures_from` at Bratislava hl.st. late on a weekday evening → still lists trains, with `found` counting those left today.
- Weekend / past date → `serviceRunsOn` filters correctly.
- `ZSSK_GTFS_REFRESH=1 npm run dev` → forces a zip re-download.
- Terminus stops don't leak into `get_timetable` as phantom departures.

</details>

---

## Register with Claude Desktop

Add an entry to your `claude_desktop_config.json`
(macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`):

```jsonc
{
  "mcpServers": {
    "zssk": {
      "command": "node",
      "args": ["/absolute/path/to/zssk-mcp/dist/main.js"]
    }
  }
}
```

Run `npm run build` first so `dist/main.js` exists. For a dev setup without a
build step:

```jsonc
{
  "mcpServers": {
    "zssk": {
      "command": "npx",
      "args": ["-y", "tsx", "/absolute/path/to/zssk-mcp/src/main.ts"]
    }
  }
}
```

Then restart Claude Desktop.

> **Note.** The server resolves its cache directory relative to its own
> location on disk (not `process.cwd()`), so Claude Desktop — which spawns the
> binary with `cwd=/` — won't trip over `mkdir '.cache'`. Override via
> `ZSSK_CACHE_DIR` if you need to place it elsewhere.

---

## Example prompts

Once the server is wired in, you can talk to it in plain language — the client
picks the right tool from the schemas. If multiple MCP servers could match,
nudge it with the server name (`"through zssk…"`).

<details>
<summary><strong>Station timetable · direct trains · operator filter</strong></summary>
<br>

```
Show departures from Žilina tomorrow, limit 10.
What leaves Bratislava hl.st. today after 18:00?

Find a train from Bratislava hl.st. to Košice tomorrow morning.
Is there an overnight train Bratislava hl.st. → Humenné tonight?

Any RegioJet from Žilina to Praha on Friday?
Leo Express departures from Bratislava hl.st. tomorrow.
```

</details>

<details>
<summary><strong>Transfer routing · fuzzy matching</strong></summary>
<br>

```
How do I get from Skalité to Štrba on Saturday?
Route with one transfer: Trenčín → Humenné tomorrow.
Prešov to Nitra on Tuesday, two changes at most.

Departures from Zilina tomorrow.          (resolves to Žilina)
Find a train Kosice → Presov today.
```

</details>

<details>
<summary><strong>Error paths worth seeing</strong></summary>
<br>

```
What leaves Bratislava today after 18:00?
→ status: "ambiguous" with candidates (a timetable wants one station)

Trains by operator "Flixtrain" from Bratislava hl.st.
→ no_match_operator with the full agency list

Check the delay of train Ex 42.
→ not_implemented (stub)

plan_trip called with `wheelchair: true` (the input is `wheelchair_only`)
→ refused: No such input: `wheelchair`. This tool takes: from, to, date, …
```

</details>

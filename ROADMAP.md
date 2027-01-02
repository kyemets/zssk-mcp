# zssk-mcp — roadmap

Status after v0.8.0 (`feat/v0.8-map-render`).

---

## ✅ Done in v8

### SVG map rendering — two new tools

Self-contained SVG output, no tile servers, no internet. Returned as both
an `image/svg+xml` content item (for inline rendering in Claude Desktop /
similar capable clients) and a text payload with the raw SVG + structured
metadata (so plain-text clients still have the whole thing).

- **`render_trip_map(trip_id, date)`** — geographic projection of one
  trip. Stop coordinates come from `stops.txt`, projected with
  equirectangular + cos(lat) correction (fine for a country the size of
  Slovakia, no projection library needed). Route line uses GTFS
  `route_color` when the feed sets it — ZSSK populates it on named
  trains (TATRAN / KRIVÁŇ / ZEMPLÍN etc.), so Ex 603 renders in the
  real ZSSK Ex-class orange `#FF671F`. Endpoint stops get full labels;
  intermediates get time-only labels staggered above/below the line, and
  station names live in the circle's SVG `<title>` tooltip so the map
  stays readable at any zoom.

- **`render_reachable_map(from, date, within_minutes, max_transfers)`** —
  isochrone-style dot map. Origin ringed in dark; reachable stations as
  colored dots on an HSL green→red scale relative to `within_minutes`.
  Transfer-reached stations carry a `via …` line in their tooltip.
  Small gradient legend in the bottom-right.

### Route entity gains `color` + `textColor`

Parsed from `routes.txt:route_color` / `route_text_color`. Normalized to
uppercase six-hex without the `#` prefix; garbage values normalize to
`null` so downstream code can rely on the shape.

### Shared projection helper

`src/use-cases/svg-projection.ts` holds the equirectangular projector
and a defensive `svgEscape`. Both map renderers share it, so the
geometry looks consistent between trip-map and reach-map.

---

## ✅ Fixed after v8

### Trains across midnight

A search for a date only looked at that date's service day, so a train
filed under the day before (GTFS times past `24:00`) was invisible the
next morning. Every date-scanning use-case now also reads the previous
service day's post-midnight tail, and a transfer may wait across midnight
onto another service day. Results carry `serviceDate` so trip-based tools
get the right day. Covered offline by `scripts/overnight.test.ts`.

Same loop, found on the way: `find_reachable_stations` stopped scanning an
interchange at the first too-late departure, though stop times there are
in feed-file order, not clock order. It now checks every departure.

### Feed download

ŽSR moved the archive: `zsr.sk/…/gtfs.zip` now redirects to a web page that
points to the national open-data catalog. The loader saved that page as the
zip, so the server could not start, and a working cached copy was replaced
by it for a day. The loader now asks the catalog (`data.slovensko.sk`) for
the current file link and refuses a download that isn't a zip, leaving the
cache as it was. Covered offline by `scripts/feed-download.test.ts`.

### Feed reliability

The feed was loaded once at startup: a server left running kept serving the
copy it started with, and a failed download stopped a start even when a
usable copy was cached. Now a running server replaces a copy older than a
day in the background when a request comes in, a failed refresh falls back
to the cached copy (retry after an hour), requests to the source time out
after 30 s, and an archive that can't be read as a timetable never replaces
one that can. `get_feed_info` reports the download time, the source and the
last failed refresh. Covered offline by `scripts/feed-refresh.test.ts` and
`scripts/feed-download.test.ts`.

The 2026/27 feed no longer lists Trenčianska elektrická železnica. The
`Trezka` alias stays; the smoke test checks it against a hand-built agency
instead of the live list.

### Journeys with a change

`find_connection_with_transfer` kept the first five onward trains at each
change station and stopped after 500 candidates, both counted in feed-file
order rather than clock order, so on busy pairs it could miss the earliest
arrival. What it did return was mostly the same journey again: the same two
trains changed at another shared station, or a slower way of catching the
same onward train, so twenty results rarely got past the first morning
hours. It now tries every pair of trains, offers each pair once, and leaves
out a journey when another leaves no earlier and arrives no later. Covered
offline by `scripts/plan-trip.test.ts`.

### Station names typed another way

A typed name was compared with the feed's as one string, so anything
spelled differently was not found: `Nové Mesto nad Váhom` (the feed writes
`n.Váhom`), `Bratislava Petržalka` (the feed has a hyphen), `Bratislava
hl. st.` (the feed has no space). Names are now compared word by word.
Spaces, hyphens and dots only separate the words, and a word the feed cuts
short with a dot stands for the longer word typed in its place. On the
2026/27 feed all 135 names with a cut word are found when written out in
full, in every tool. Covered offline by `scripts/station-names.test.ts`.

### Next departures at the busiest stations

`next_departures_from` read the first 200 departures of the day and looked
for the next ones among them. Two stations have more than that on a
weekday of the 2026/27 timetable, so in the evening the tool returned
nothing while trains were still running: at Bratislava-Vinohrady after
19:39 (36 trains hidden), at Bratislava hl.st. after 21:36 (16 hidden). It
now reads the whole day. The reachability map had the same kind of cut: it
drew the first 200 stations of what could be 600 or more. It now draws all
of them. Covered offline by `scripts/paging.test.ts`.

### Nights spent on a detour

A journey with a change was measured only against the trains boarded on
the same date. One that ran on past midnight therefore stayed in the list
even when a train of the next morning left later and arrived sooner:
Bratislava hl.st. at 22:50, a change at Košice, Zvolen at 10:30 the next
day, 11.7 hours, with a direct train at hand in the morning. On a weekday
of the 2026/27 timetable that was 524 journeys in 351 of the 1,376 pairs
between the 40 busiest stations. Such a journey is now measured against
the next service day's trains as well, direct ones and journeys with a
change; those trains themselves stay in the next day's answer. Covered
offline by `scripts/last-train.test.ts`.

### Booking links after midnight

A booking link was put together from the date that was searched and the
clock as the answer writes it. For a train that leaves after midnight
that asked the operator's site for `date=2027-01-12&time=27:10`: an hour
no site knows, on the day before the train runs. On a weekday of the
2026/27 timetable that was 1,280 of the 39,978 links in the journeys
between the 40 busiest stations. A link now asks for the day and hour the
train leaves, `date=2027-01-13&time=03:10`. Covered offline by
`scripts/after-midnight.test.ts`.

### One download in a run of the live check

The smoke script ends with a second start of the loader, there to show
what a start from the cached copy costs. CI runs with
`ZSSK_GTFS_REFRESH=1`, and that made the second start download the feed
once more: two downloads in every run, and a run whose checks had all
passed failed when the data portal dropped the second connection. The
download is now forced for the first start only. The second reads the
copy, in about 0.1 s where the download took 0.9, and the script fails if
it fetches the feed while the copy is fresh.

---

## ✅ Added after v8

### Lines and networks

Results now say which line a train runs under (`S50`, `R10`) and in which
regional transport system, read from the feed's `trip_lines.txt`. A line
applies to a stretch of the route rather than to the whole train, and the
same name in two systems is two lines, so every entry carries its network
and the stations it runs between. `find_connection` and `get_timetable`
take a `line` filter; the new `list_lines` tool lists the lines by system
or by station. Covered offline by `scripts/lines.test.ts`.

### Single route search

`plan_trip` answers a route question in one call instead of a direct search
followed by a transfer search. Every direct train is listed; a journey with
a change is listed only when no other journey, direct or not, leaves no
earlier and arrives no later. Journeys of both kinds share one shape:
`changes`, total duration and one or two legs. The two older tools stay for
narrower questions. Covered offline by `scripts/plan-trip.test.ts`.

### Searching by town

`plan_trip`, `find_connection` and `find_connection_with_transfer` take the
name of a town as `from` or `to`. A name that several stations within 15 km
begin with stands for all of them, so `Bratislava` no longer comes back as
ambiguous and trains from Petržalka or Nové Mesto are not lost by picking
the main station. A train calling at several of the town's stations is
offered once; the answer lists the stations the name covered and each leg
names the one used. Station matching now prefers whole words, so `Zvolen`
no longer drags in `Zvolenská Slatina`. Covered offline by
`scripts/places.test.ts`.

### Lists that go on past one answer

Answers were cut without a word: 20 journeys, 20 departures, 50 stations
nearby, 200 reachable stations. On a weekday nearly a third of the
`plan_trip` answers between the 40 busiest stations had more than 20
journeys, with the 20 shown ending in mid-afternoon. Every answer with a
list now says how many results fit the question (`found`) and where the
list goes on (`nextOffset`, `null` at its end), and seven tools take
`offset` to return the results that follow. Continuing by number rather
than by a later `departure_after` works for every sort order and for
departures the feed writes as `24:10`. Covered offline by
`scripts/paging.test.ts`.

### The last train

`sort_by: "latest_departure"` in the three route searches lists journeys
from the last one of the day backwards, so "when is the last train?" is
the first row of one answer rather than the last row of the last one. With
`arrive_by` the first row is the latest journey that still arrives in
time. Trains that leave after midnight belong to the day they started on
and come first. Covered offline by `scripts/last-train.test.ts`.

### The day and hour after midnight

A clock such as `34:30` is exact but has to be worked out: which day, and
what hour. On a weekday of the 2026/27 timetable 1,003 of the 1,376 pairs
between the 40 busiest stations have such a clock in their answer, most
of them from a second train of the next morning. Wherever a clock is not
on the date asked for, the answer now carries the calendar day and hour
next to it, `"arrivalTime": "34:30", "arrivalDateTime":
"2027-01-13T10:30"`, in every tool that answers with clocks; a clock on
the date itself has no such field. The clocks stay, since lists are
sorted by them. `departure_after` and `arrive_by` take them as well, up
to `47:59`, so "be there by one in the morning" is `arrive_by: "25:00"`.
Covered offline by `scripts/after-midnight.test.ts`.

### Time to change trains

A change used to take 5 minutes at least and 180 at most, for everyone. On
a weekday of the 2026/27 timetable 27% of the changes between the 40
busiest stations are under ten minutes, and in 289 of the 877 pairs whose
quickest journey has a change that change is one of them: fine for one
traveller, too tight for another with luggage or a pram.
`min_transfer_minutes` and `max_transfer_minutes` in `plan_trip` and
`find_connection_with_transfer` now move either end, from 0 to 720
minutes, and `min_transfer_minutes` does the same in
`find_reachable_stations` and `render_reachable_map`. Without them every
answer is what it was. A minimum above the maximum is refused. Covered
offline by `scripts/transfer-wait.test.ts`.

### How much there is to read

A `plan_trip` answer between the 40 busiest stations was 35 KB at the
median and up to 60 KB: thousands of tokens of a client's context for one
question. 38% of that was indentation, and the sentence saying a booking
link is best-effort, repeated in every train, was a sixth of the rest.
Answers are now JSON on one line, the sentence is in the descriptions of
the five tools that return a link, and the three route searches take a
`limit` of 1 to 20 journeys. The same answer is 18.5 KB, 6.9 KB with
`limit: 5`. Nothing else in an answer changed: over 33,744 answers of all
20 tools the new text is the old one without layout and without
`booking.note`. Covered offline by `scripts/answer-size.test.ts`.

### An input a tool does not have

An input a tool does not have used to be dropped and the question answered
without it. A misspelt required input was refused anyway; a misspelt
optional one gave an answer that read as right: `wheelchair: true` in
place of `wheelchair_only` returned all 16 journeys from Bratislava to
Košice, three of them on a train a wheelchair does not get on, and
`limit: 5` sent to `find_reachable_stations` returned 95 stations. Every
tool now refuses such an input, names it, and lists the inputs it does
take; every input schema says `additionalProperties: false`. A question
without such an input is answered exactly as before. Covered offline by
`scripts/unknown-inputs.test.ts`.

### Two changes

`plan_trip` looked for journeys with one change at most, and on a weekday
of the 2026/27 timetable that left 184 of the 1,560 directions between the
40 busiest stations without an answer, and Prešov without a way to Nitra
or Banská Bystrica. It now looks for journeys on three trains as well: 2
of those directions are left, and Prešov – Nitra is fourteen journeys a
day. A journey is listed only when none with as many or fewer changes
leaves no earlier and arrives no later, so a list that had journeys keeps
them all and gains only what a second change buys. Such a journey has
`changes: 2`, three legs and `transfers`, where each change is and how
long it takes. `max_transfers` sets the most changes (0, 1 or 2; 2 when
not given), and with `max_transfers: 1` every answer is what it was. The
search takes about twice as long, and the usual answer between those
stations is 24.0 KB where it was 18.5. Covered offline by
`scripts/two-changes.test.ts`, which sets the search against a plain
enumeration of every three trains.

### Stations reached with two changes

`find_reachable_stations` and `render_reachable_map` stopped at one
change, so they could say a station was out of reach to which `plan_trip`
had a journey: from Prešov within eight hours 199 stations, and Nitra and
Banská Bystrica not among them. `max_transfers: 2` now looks for ways on
three trains as well: 678 stations from Prešov, 827 from Bratislava hl.st.
where there were 675. A station reached so names both changes in
`viaTransfers`, and only where that is faster than every way with fewer
changes, so a station that was in the answer keeps its shape unless a
third train gets there sooner. `min_transfer_minutes` is asked of each
change. Direct trains only stays the default, and with `max_transfers` of
0 or 1 every answer is what it was. The search takes two to four times as
long, under 300 ms, and a long list runs to more answers of 200. Covered
offline by `scripts/reachable-two-changes.test.ts`, which sets the search
against a plain enumeration of every three trains.

---

## ✅ Done earlier

### v7 — reachability and geo
- `next_departures_from`, `get_trip_geojson`, `compare_trips`,
  `find_reachable_stations`.

### v6 — visual rendering
- `render_trip_route`, `render_service_calendar`,
  `render_timetable_chart`, unified `badges` array.

### v5 — integrations
- Booking deep-links, `sort_by`, `international`, `search_stations`,
  `export_connection_as_ics`, `get_feed_info`.

### v4 — ergonomics extras
- `via`, `arrive_by`, `wheelchair_only`, `date_out_of_range`,
  `zssk://feed/info` resource.

### v3
- `find_trip_by_number`, `find_stations_nearby`, `train_types`,
  feed-expiry warning, tool annotations.

### v2
- `find_connection_with_transfer`, `operator` filter, CC0-1.0 confirmed.

---

## 🛑 Still open

### #1 Real-time delays

Unchanged. Source decision still required. `check_delay` remains a stub.

### Ticket prices

Booking deep-links (v5) are the honest compromise. Not revisiting.

---

## Explicitly still out of scope

- Routing with three or more changes.
- Interactive HTML/Leaflet map with OSM tiles — adds internet dependency
  and a JS runtime; SVG in-response is the right level for an MCP that
  should work offline from the loaded feed.
- Ticket booking automation.
- Web UI / dashboard.
- Docker / k8s.
- A full test framework.
- A database.

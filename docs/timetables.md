# Timetables, train routes and updates

Reference for running Hungarian transport: where the timetable data comes
from, how to add the MÁV feed for train routes, and how the indexes are kept
current. The [user manual](manual/README.md) covers the cards themselves.

## Contents

- [MÁV train routes](#máv-train-routes)
- [Live positions and route shapes](#live-positions-and-route-shapes)
- [Keeping the GTFS indexes current](#keeping-the-gtfs-indexes-current)
- [Timetable sensors](#timetable-sensors)
- [When an update fails](#when-an-update-fails)
- [Feed sources](#feed-sources)
- [Card-only install and building the indexes](#card-only-install-and-building-the-indexes)

## MÁV train routes

MÁV publishes its timetable (GTFS, CC0 licence) only to registered users.
Releases ship a MÁV index matched to the OSM rails with pfaedle when the
repository that builds them has a MÁV login (see
[Releases with the MÁV index](#releases-with-the-máv-index)); such an
install needs nothing more. Between releases the integration fetches the
same index built twice a day (04:45 and 14:20 UTC) from MÁV's newest feed
([The daily MÁV index](#the-daily-máv-index)), so the routes are at most a
day behind MÁV, however long ago the release was cut. Without an index a train's map relies on a live
Transitous lookup, which sometimes finds no trip, and on BKK FUTÁR, which
only knows trains around Budapest. With one, every train in Hungary draws
its own route.

To build it on your own Home Assistant instead (a fork's release without
the secrets, the daily index turned off, or a feed of your own):

1. Register at <https://www.mavcsoport.hu/gtfs-igenybejelento>. MÁV emails
   the download address and a login.
2. Download the zip (`gtfsMavMenetrend.zip`).
3. Put it at `/config/hungarian-transport/mav-gtfs.zip`. With the
   **File editor** app: open the `hungarian-transport` folder (create it if
   missing), choose *Upload file*, then rename the file to `mav-gtfs.zip`.
4. Run the `hungarian_transport.rebuild_mav_index` action, or upload the
   feed. A restart is enough only when your feed is newer than the index
   that came with the release (see *The release's index* below).

The integration then builds `mav-index.json.gz` next to the card:

- **Every stop pattern of every train.** A train number can run a longer or
  shorter route on different days (936 sometimes continues to Szombathely),
  so each pattern is kept with its route and its stations. The map picks the
  pattern that serves your two stations, in order, and puts the pins on that
  train's own station coordinates.
- **The timetable.** The index also carries every trip of the feed with its
  days and times (`ts`, `tc`, `tr`, `tp`, `tm`, `tt`, described in
  `mav_timetable.py`), for the departures shown [without
  internet](realtime.md#without-internet). An index built before that has
  none; the next daily index or release brings it.
- **Checked trip by trip.** After each build, every trip in the feed is
  drawn the way the card would draw it, and every one of its stations must
  lie within 300 m of the route. An index with fewer than 50 trains, or with
  fewer than 99% of them passing, is not written: the previous index stays in
  use and a notification says so. The result is in the action's response and
  in the log. A train is looked up by its number (`856`, `rjx 62`) or its line
  (`S30`, `S150`, `IR87`); rail routes named otherwise (the Szeged tram-train's
  `1` and `1A`) are left out, and the response counts and names them
  (`unkeyed_trips`, `unkeyed_routes`).
- **Rebuilt when needed.** A HACS update replaces the card's folder, so the
  index is rebuilt at startup whenever it is missing or was built from another
  feed (by the feed's `feed_version`). A feed whose build failed is not built
  again at every start; its Repairs issue comes back instead, and the
  `rebuild_mav_index` action forces a new try.
- **The release's index.** Without a local feed the index a release shipped
  is used as it is: nothing is built and nothing is reported. With one, the
  newer feed wins at startup. A feed's date is the one its `feed_version`
  starts with (`20261022.M2ChangeID`), else its `feed_start_date`, else its
  `feed_end_date`. An index of the local feed's own `feed_version` is kept,
  whoever built it ([Which index wins for the same
  feed](#which-index-wins-for-the-same-feed)), and so is one from a newer
  feed: the log says once that the local feed was not used. A shipped index of an older feed is
  replaced by a build of the local feed, once after each update. A local
  feed that cannot be dated is built, as is one of the same date. A local
  feed past its `feed_end_date` is never built over a shipped index.
- **You choose.** An upload or the `rebuild_mav_index` action always builds
  the local feed, whatever its age. That index stays at the next starts; the
  next update that ships a newer feed's index replaces it again, and so does
  the daily index once it is of a newer feed than the one you uploaded.

MÁV's own `shapes.txt` is coarse: an 8 km chord cuts across the fields
between Székesfehérvár and Kelenföld. A route that misses one of its
stations is replaced by the line through its stations, so a train never
skips its stops on the map. For routes that follow the tracks, run the feed
through [pfaedle](https://github.com/ad-freiburg/pfaedle) first:

```bash
docker run --rm -v "$PWD":/data ghcr.io/ad-freiburg/pfaedle:latest \
  -D -m rail -x /data/hungary-latest.osm.pbf -i /data/mav-gtfs.zip
```

Then zip `gtfs-out/` and use that as `mav-gtfs.zip`. With a pfaedle feed
(October 2026) all 24,994 trips of 2,623 trains passed the check.

### Which index wins for the same feed

One `feed_version` can be indexed twice: from a pfaedle-matched feed
(releases, the daily index) and from MÁV's official zip, which mostly gives
the line through the stations. Every place that may replace an index with
another of the same feed (the startup check, the daily index, the local
update script) follows one rule (`mav_index.same_feed_replaces`):

1. An index is *pfaedle-fitted* when at least 90% of its variants follow a
   shape rather than their station line (read from the index itself; the
   release guard `MAV_MIN_FITTED` publishes none below that).
2. A fitted index is replaced only by another fitted one more than 4 KiB
   larger: never by a stop-sequence index, nor by a build not made yet.
3. A stop-sequence index is replaced by a fitted one, and by another
   stop-sequence one more than 4 KiB larger.
4. A build not made yet (its kind and size unknown) replaces no index of its
   own feed. So startup does not rebuild a feed that was only copied again,
   and the update script does not build MÁV's zip over the daily index of
   the same feed; a pfaedle directory (`MAV_PFAEDLE_DIR`) counts as fitted
   and may replace a stop-sequence index. An upload or the
   `rebuild_mav_index` action always builds.

**Updating automatically.** An admin can upload the zip instead of copying
it. The response contains the build and check results:

```bash
curl -X POST -H "Authorization: Bearer $HA_TOKEN" \
  --data-binary @mav-gtfs.zip \
  http://homeassistant.local:8123/api/hungarian_transport/mav_gtfs
```

A daily job that downloads (and pfaedle-matches) the feed can end with this
call. With the [daily index](#the-daily-máv-index) on (the
default) such a job is no longer needed to keep the routes current: it only
matters for a feed of your own, or with the daily index turned off.

### Releases with the MÁV index

The release workflow builds `mav-index.json.gz` when the repository has the
MÁV login as Actions secrets. Settings → Secrets and variables → Actions:

| Name | Kind | Value |
| --- | --- | --- |
| `MAV_GTFS_USER` | secret | the user name from MÁV's e-mail |
| `MAV_GTFS_PASSWORD` | secret | its password |
| `MAV_GTFS_URL` | variable, optional | the zip's address; default `https://www.mavcsoport.hu/gtfs/gtfsMavMenetrend.zip` |
| `VOLAN_GTFS_URL` | variable, optional | another Volán zip address (see [Feed sources](#feed-sources)) |

With both secrets set, every release run downloads MÁV's zip over https
with HTTP Basic auth (the credentials go to a netrc file for that host only,
never onto a command line or into the log), checks its length and zip directory, matches it to
the [Geofabrik](https://download.geofabrik.de/europe/hungary.html) Hungary
extract (cached for a week; when Geofabrik's latest extract cannot be
downloaded or fails its md5, its dated extract of one of the 3 days before)
with a pinned pfaedle image, and builds and
audits the index with `scripts/build_mav_index.py`. About a minute of
pfaedle; the run summary shows the trains, lines and audit. The index ships
only when it passes the audit (99% of the trains) and at least 90% of its
stop patterns follow their pfaedle route: an index on MÁV's own coarse
shapes is never released. A refused login (HTTP 401/403) is not retried,
so wrong credentials cost one login per run; pfaedle gets 30 minutes. When
the download, pfaedle or the audit fails, and on a run without the secrets,
the release still goes out with the previous release's MÁV index (when the
card still reads its format), the failure with a warning. A repository
whose releases never had one (a fork) ships none. The OSM extract is cached
only after a build that went through. The **MÁV index** workflow runs the
same pipeline on a pull request that touches it, or by hand, builds the index a second time
from the same downloaded zip to check that it is reproducible, and keeps it
as a 3-day artifact without publishing anything.

### The timetables on GitHub Pages

MÁV publishes a new feed almost every day, and the Volán and city
publishers every few days or weeks; a release comes only with new code. The
**Daily timetables (GitHub Pages)** workflow
(`.github/workflows/mav-index-daily.yml`) publishes all three on GitHub
Pages, under `https://bator.github.io/hungarian-transport/`, so that new
timetables never need a new version: the MÁV index on every run, the Volán
and city indexes once a week ([below](#the-volán-and-city-indexes)). It runs
twice a day, at 04:45 and 14:20 UTC.
In November 2026 MÁV's feed of the day appeared between about 03:20 and
10:00 UTC, once only in the afternoon, and GitHub started the scheduled runs
hours late (one set for 03:15 started between 10:00 and 11:30 UTC every
day). So the 04:45 run usually builds the day's feed, and the 14:20 one
catches a feed MÁV publishes in the afternoon. A run started by hand
(`workflow_dispatch`) comes on top; one run goes at a time and one waits, and
the times are chosen so that at most one scheduled run can meet a dispatch
sent between 09:30 and 11:30 UTC, so a waiting run is never cancelled by a
third. A run that finds nothing new to publish deploys nothing.
The files:

| File | What it is |
| --- | --- |
| `mav-index.json.gz` | the integration's train route index |
| `mav-index.json` | the MÁV manifest (below) |
| `mav-index.json.sig` | its ed25519 signature, as `timetables.json.sig` ([below](#release-feed-signature-and-feed-checks)) |
| `mav-gtfs.zip` | MÁV's official GTFS, byte for byte as downloaded for this build (CC0) |
| `mav-pfaedle-overlay.zip` | pfaedle's `shapes.txt`, `stop_times.txt` and `trips.txt` of the same feed |
| `timetables.json` | the Volán and city manifest ([below](#the-volán-and-city-indexes)) |
| `timetables.json.sig` | the manifest's ed25519 signature ([below](#release-feed-signature-and-feed-checks)) |
| `volan-index.json.gz`, `city-index.json.gz` | the Volán and city indexes, byte for byte as the release's builders write them |
| `volan-shapes-<hash>/`, `city-shapes-<hash>/` | each index's route shapes: the folder its head names (`"sh"`), 64 files `00.json.gz` to `63.json.gz` |
| `ATTRIBUTION.txt`, `index.html` | what the files are, sources and licences, for the whole site |

The overlay holds the three tables pfaedle rewrites when it matches every
train to the OpenStreetMap rails: use them in place of the official feed's
tables of the same names (for a GTFS consumer such as Dawarich, or anything
else). It is zipped deterministically (sorted names, fixed timestamps,
deflate at level 9), so the same three tables give the same bytes; pfaedle
itself writes slightly different tables on every run, even for the same feed,
so the overlay's bytes do not decide whether to publish (below). The MÁV
files are about 35 MB; a site over 500 MB (half of GitHub Pages' 1 GB limit)
is not published, and the run's log lists every file's size.

**Attribution.** The MÁV GTFS is published by MÁV-csoport under CC0 1.0;
`ATTRIBUTION.txt` names MÁV-csoport (<https://www.mavcsoport.hu/gtfs>) as
its source. The shapes (in the overlay and in the route index) are derived
from OpenStreetMap data: © OpenStreetMap contributors, Open Database License
(ODbL) 1.0; credit them when you publish anything built on these files.
The Volán and city indexes are built from the feeds in [Feed
sources](#feed-sources), under their publishers' terms; `ATTRIBUTION.txt`
and `index.html` name those sources and licences as well (CC BY 4.0 for
Máté Gyöngyösi's feeds: credit them too).

**Where the CC0 statement comes from.** From MÁV-csoport's GTFS page,
<https://www.mavcsoport.hu/gtfs>, which sits behind the same registered
login as the feed (<https://www.mavcsoport.hu/gtfs-igenybejelento>; without
one it answers HTTP 401). The site republishes `mav-gtfs.zip` on that
statement alone, and nothing checks it automatically: the repository owner
should keep it verified and stop publishing the zip if MÁV's terms change.

**Checking a download.** Each deploy attests the files that run built (a
build provenance attestation, as for the release zips), taken from the very
files Pages deployed: `timetables.json` every time; `mav-index.json.gz`,
`mav-index.json`, `mav-gtfs.zip` and `mav-pfaedle-overlay.zip` when the run
built a new MÁV part; `volan-index.json.gz` or `city-index.json.gz` and the
shards of its shapes folder when the run built that index. A file carried
over from the live site is not attested again: it keeps the attestation of
the run that built it. Attesting it again would vouch for bytes the run
took from Pages rather than from its own build, so a file that reached
Pages some other way (a run dispatched from another branch, say) could
never pick up a `refs/heads/main` attestation by being carried:

```sh
gh attestation verify mav-gtfs.zip --repo bator/hungarian-transport \
  --signer-workflow bator/hungarian-transport/.github/workflows/mav-index-daily.yml \
  --source-ref refs/heads/main
gh attestation verify volan-index.json.gz --repo bator/hungarian-transport \
  --signer-workflow bator/hungarian-transport/.github/workflows/mav-index-daily.yml \
  --source-ref refs/heads/main
```

`--source-ref` pins the branch: a run started by hand from another branch
signs with a workflow file of the same name, and its files do not pass.

The attestation is made after the deploy, in a job of its own, so a
Sigstore outage never holds back the day's files; the run is then red, and
the files it deployed have none (the check fails, it never passes) until a
later run deploys again, or "Re-run failed jobs" attests them while the
run's Pages artifact is kept (three days). That re-run repeats only the
attestation, never the deploy. It waits in the workflow's concurrency group
like any run, and made while another run waits there, it cancels that one:
re-run when no run of the workflow is queued.
The integration does not check the attestation: Home Assistant has no
Sigstore client, and the integration takes no new dependency for one. It
checks each file against its manifest's size and sha256, and both
manifests are signed: `mav-index.json.sig` and `timetables.json.sig`
([below](#release-feed-signature-and-feed-checks)), one ed25519 key for
both. So the integration trusts the workflow's signing key, not whoever
answers for `bator.github.io`.

#### The daily MÁV index

`mav-index.json`, the MÁV manifest, names the manifest `format` (1), the
index `schema`, the `feed` (`feed_version`), `built_at` (UTC), `size`,
`sha256`, the content `digest` (`scripts/index_digest.py`), trains and
lines, the audit (trains and trips that passed), the `commit` it was built
from, and a `gtfs` object (sizes here are examples):

```json
"gtfs": {
 "feed_version": "20261101.M2ChangeID",
 "official": {"name": "mav-gtfs.zip", "size": 31000000, "sha256": "…"},
 "overlay": {"name": "mav-pfaedle-overlay.zip", "size": 4000000, "sha256": "…",
             "files": ["shapes.txt", "stop_times.txt", "trips.txt"]},
 "attribution": "ATTRIBUTION.txt"
}
```

`gtfs.feed_version` is the official feed's, always the index's `feed`. A
consumer can fetch the small manifest first and download the zips only when
`feed_version` or a `sha256` changed.

No new MÁV index is published, and the site keeps the previous day's MÁV
files (a deploy for new Volán or city indexes carries them over), when the
secrets are missing, the download, pfaedle or the audit fails, the site is
refused (a feed whose `feed_version` does not start with a real date, a site
over 500 MB), or the index and MÁV's zip are the ones already published
(the overlay's bytes are not compared), the published manifest is under
12 hours old and its `mav-index.json.sig` verifies; older, the same content
is published again for its new `built_at`, and so it is when that signature
is missing or does not verify (the site carries no unsigned MÁV manifest,
below). A failure is a warning while the published manifest's
`built_at` is less than 2 days old; the run fails (red) when it is 2 days
old or older, or names no build time, and at once when MÁV refuses the login
(HTTP 401/403, which is never retried: only new credentials help). The
`built_at` counts only when `mav-index.json.sig` verifies (read again once,
11 minutes later, when it does not or is not there: Pages' cache, below); a
published manifest without a signature that verifies fails the run too, as
installs take nothing from it and its `built_at` is anyone's
(`scripts/mav_daily_verdict.py`), and so does one whose `.sig` is no
signature (over 1 KiB) or that the site refuses with another client error
(HTTP 4xx): whoever can put files on Pages could make one so. The same
holds for `mav-index.json` itself: one that is not there (HTTP 404, read
again once 11 minutes later, as a 404 Pages' cache kept), that the site
refuses with another client error, that is over 64 KiB or that is not a
JSON object fails the run too, as every install's daily MÁV check fails
on it; only a repository without the MÁV secrets, which publishes no MÁV
files, gets a warning for the 404, read once without the wait. A published
manifest, or its signature, that cannot be read for a network error, a
timeout or a server error (HTTP 5xx) leaves the run green with a warning.

An index with fewer than half the trains and lines of the published one is
refused (`scripts/mav_shrink_guard.py`; the repository variable
`MAV_ALLOW_SHRINK=1` accepts an intended reduction). The published counts
are compared only when the manifest's signature verifies: one who can put
files on Pages could otherwise name a million trains and so stop every
build. Without such a manifest (none, it does not read, or its signature
does not verify) the latest stable release's MÁV index is compared instead
(the highest `vX.Y.Z` that is no draft or prerelease, by version, as the
`timetables` job picks it, not GitHub's "latest" release, which a backport
released after it would be; GitHub's "latest" only when the releases
cannot be listed), and without that either the index is published with a
warning that nothing was compared.

The integration reads `mav-index.json` about 10 to 20 minutes after Home
Assistant starts (and after the options are saved, which reloads the
integration, so a changed option takes effect the same day), then once a
day at the **Daily check time** of its options (06:00 local time unless
changed, plus up to 5 minutes), and installs the index only when all of
these hold:

- `mav-index.json.sig` (one line, the base64 of the 64-byte ed25519
  signature over the exact bytes of `mav-index.json`, by the same key as
  `timetables.json.sig`, [below](#the-volán-and-city-indexes)) verifies the
  manifest: a missing, malformed or wrong signature installs nothing (the
  first one is looked at again 11 minutes later, as for a download that
  does not match, below; a failed round after that). Only the Pages
  manifest needs one: an upload or a build of your own feed is yours;
- the manifest's format and the index schema are the ones this version reads
  (a newer one is skipped, with one line in the log);
- its feed is the one of the index in use and the [same-feed
  rule](#which-index-wins-for-the-same-feed) lets it replace that one (a
  stop-sequence build of the feed is replaced, a fitted one stays); or its
  feed is newer, by the date its `feed_version` starts with, than the index
  in use, and newer than a local `mav-gtfs.zip` by the rule above: a local
  feed of the same date or newer, or one that cannot be dated, keeps its
  own index, but only while that index is the one in use (built from the
  feed as it is now, or of its `feed_version`). A local feed whose build
  failed, was interrupted or refused by the audit keeps nothing;
- the download has the manifest's size (it is read no further: a longer
  one is another generation's, below) and sha256, has no data after its
  gzip stream, unpacks to that schema and feed, and has at least 50 trains
  whose routes and stations all resolve.

The Pages cache (Fastly, `max-age=600`) keys on the path alone, ignoring a
query string and `Cache-Control: no-cache`, so for up to ten minutes after a
deploy it can hand out the new manifest with the previous index, or the
other way round. A download that does not match its manifest (size or
sha256) is therefore looked at again 11 minutes later with only a debug
line, and is not a round; a download failing to match again before one
matched (or before the next startup or daily round) is a failed round,
whichever manifest it is of, so two generations the cache hands out in turn
never keep the check settling. Both files come from `https://bator.github.io/hungarian-transport/`
only, and no redirect is followed: should the site move (GitHub Pages
redirects every `github.io` URL once a custom domain is set), each round
fails with a warning naming the redirect until an update of the integration
reads the new address. The index is written next to the card the way a
build writes it (a temp file, then a rename) and never while a local build
runs or waits. A restart of Home Assistant or a reload of the integration
during the write waits for it and for its record (the MÁV route index
sensor's `source: daily`), then ends the check: that check is neither
recorded nor notified, and the next one finds the index up to date. A failed round, or one that found a build running, is tried
again 20 minutes later, up to 6 times until the next daily round. The day's feed is on Pages
around midday or in the afternoon (above), so a round that finds the
manifest's feed of an earlier day (or the manifest built over 20 hours ago)
looks again two to three hours later, up to 4 times after the daily (or the
startup) round and never past midnight: from 06:00, the last look is in the
afternoon. Each look is one request for the small manifest; the index is
downloaded only when its feed is newer. A failed round leaves the index as it is and logs one
warning, not one per round; no Repairs issue. Open dashboards pick the new index up at their next
reload (the card revalidates it, and Home Assistant answers with a new ETag).

#### The Volán and city indexes

The Volán and city indexes are rebuilt once a week, not on every run: their
publishers change a timetable every few days or weeks, and a rebuild
downloads every city feed again. The `timetables` job of a run rebuilds an
index when the published `timetables.json` lacks it or names it built 6 days
12 hours ago or earlier. Each index counts on its own: a city index whose
guard refuses it for days is tried again on every run, and the Volán index
next to it is neither rebuilt nor deployed again for it. Both are rebuilt
when `timetables.json`

- is missing (HTTP 404: the site's first such run, or a fork) or cannot be
  read,
- names another index schema than the latest stable release builds (see
  below),

and on a run started by hand with the `timetables` input ticked (rebuild the
Volán and city indexes now). 6 days 12 hours, not 7 days: GitHub starts
the scheduled runs hours late, by a different amount every day. With a full
week, a morning run that started a little earlier than the one a week before
would find the indexes a few minutes too young and leave them to the
afternoon run, and the rebuild would drift later week by week. With half a
day to spare, the same morning run of the next week rebuilds them.

A publisher's next zip often comes only on the day the last one ends, or a
few days later, and the town would then have no departures until the weekly
rebuild. So the afternoon run (one that starts at 12:00 UTC or later) also
builds the city index on the last day of any operator's timetable in it, and
1, 3 and 6 days after it, to look for that operator's next zip (`ends` in
`timetables.json`; `LOOK_DAYS` in `scripts/pages_timetables.py`). That is the
last day with at least a quarter of the trips of its fullest day around the
build: a few trips that go on for longer (Kaposvár's one Sunday trip in
November 2026) are no timetable. When one of
them has a later timetable, the index is published like any other build. So
it is when it has a town the published index lacks (one whose looks are over:
every build of the city index goes on looking for it), or a later timetable of
a town that the published index would lose within a week. Otherwise it is
thrown away and the published one stays, so an operator whose
season is over (Bahart) costs a few builds, not a daily one, and the installs
download nothing. After the sixth day the weekly rebuild finds it.

The rebuild runs the builders (`scripts/build_volan_index.py`,
`scripts/build_city_index.py`) of the latest stable release, never main's:
the highest `vX.Y.Z` that is not a prerelease, checked out for the job, as
the weekly timetable release before it built them with its stable tag's
code. What installs read is so always built by released code; a change to
the builders on main reaches the site with the next release. Only the
workflow's own script that checks and packs the indexes
(`scripts/pages_timetables.py`) comes from main, and the index schema it
checks for is the stable release's. A repository without a stable release
(a new fork) builds no Volán or city index, with a warning. The builders
run with the release's
repository secrets and variables (`BAHART_GTFS_URL`,
`MOBILITY_DATABASE_REFRESH_TOKEN`, `TRANSITLAND_API_KEY`, `VOLAN_GTFS_URL`,
`HUNGARIAN_TRANSPORT_ALLOW_MISSING`; no MÁV login) and the release's guards
([When an update fails](#when-an-update-fails)). The previous indexes they
are compared with are the ones on the site (checked against
`timetables.json`, shapes included), or, when the site has none that check
out, the stable release's. A city feed whose download fails, or whose new
zip has already ended or lost most of its trips, keeps
its part of that previous index (*City feed carried over*, see [When an
update fails](#when-an-update-fails)), so one publisher's outage does not
hold back the other feeds; so do the Volán towns while the Volán zip is
refused, does not download, or has their timetable ended or cut. Volán and city are independent: a builder that
fails, or whose guard refuses its index, leaves only that index as it is on
the site, with a warning on the run.

BKK's timetable (`bkk-index.json.gz`) is a third index of the same rebuild and
the same `timetables.json`: built once a week by the stable release's
`scripts/build_bkk_index.py` in a step of its own, so nothing that happens to
it holds back the other two. It has no shapes, and the integration reads it
only [without internet](realtime.md#without-internet). A release ships the
one of its day too (in `hungarian-transport.zip`, not in the frontend zip);
when BKK's download or the builder fails there, the previous release's, else
none, with a warning on the run.
The builder refuses a feed with fewer than 50,000 trips and one that has
ended.

Every deploy replaces the whole site, so the run's `site` job puts it
together from both parts: the MÁV files of this run, else the ones already
published (every file `mav-index.json` names, when its signature verifies);
each Volán or city index of
this run, else the published one with its shapes, checked against the
published `timetables.json` (the size and sha256 of every file). It deploys
when the MÁV part or at least one of the two indexes is new. A published
Volán or city index that cannot be carried over (a file does not download,
or does not match, also when fetched again once, 11 minutes after the job's
first read of the site: Pages' CDN may serve the previous deploy's file next
to the new manifest for up to 10 minutes, as with a signature below) is left
out of the new site with a warning: installs then find it not published and
keep the one they have, and the next run finds it missing and rebuilds it.
A MÁV file that cannot be carried over (fetched again the same way), or a
published manifest that is there but cannot be read, fails the run instead, and nothing is deployed:
every install's daily MÁV check reads those files, and the next run tries
again. A manifest that is not there at all (404) carries nothing and is no
failure. The `site` job runs whatever the other two jobs did (a job that
failed or ran out of time only makes no part, and the published files are
carried over in its place), unless the run itself is cancelled.

`timetables.json` (at most 64 KiB) describes both indexes (sizes, hashes
and counts here are examples):

```json
{
 "format": 1,
 "schema": 29,
 "built_at": "2026-11-16T10:40:00Z",
 "commit": "…",
 "indexes": {
  "volan": {
   "url": "volan-index.json.gz", "size": 3600000, "sha256": "…",
   "feed": "volan:01716.20261102", "built_at": "2026-11-16T10:40:00Z",
   "trips": 120000, "stops": 9000,
   "release_feed": "volan:01716.20261026", "release_version": "v1.10.24",
   "shapes": {"dir": "volan-shapes-0123456789", "n": 64,
              "files": {"00.json.gz": {"size": 90000, "sha256": "…"}, "…": {}}}
  },
  "city": {
   "url": "city-index.json.gz", "size": 1400000, "sha256": "…",
   "feed": "miskolc:1.3;veszprem:20260831-1;…", "built_at": "2026-11-09T10:35:00Z",
   "trips": 60000, "stops": 7000, "operators": 22,
   "ends": {"miskolc": "20270131", "veszprem": "20261230", "…": "…"},
   "shapes": {"dir": "city-shapes-…", "n": 64, "files": {"…": {}}}
  }
 }
}
```

- `format` is the manifest's (1); `schema` the indexes' format (`"v"` in
  each index, the same for both); `built_at` is when this site was put
  together, `commit` the commit of the run.
- Per index: `url`, `size` and `sha256` of the index file; `feed`, exactly
  the index's own `"feed"` (the Volán feed version, or the city operators'
  feed versions); `built_at`, when that index was built; `trips`, `stops`,
  and for the city index `operators` and `ends`: the last day of each
  operator's timetable, for a few days also of one that left the index because
  its calendar ended (manifests from before it lack it, and the integration
  ignores it: it tells the next runs when to look for a new zip, above).
- `shapes` names the folder from the index's head (`dir`), its number of
  files (`n`, 64) and the size and sha256 of each, `00.json.gz` to
  `63.json.gz`; it is `null` for an index without shapes.
- `release_feed` (optional; manifests from before it lack it, and versions
  that do not know it ignore it): the `feed` of the latest stable release's
  index of the same kind when this index was built, or `null`.
- `release_version` (optional, only next to a `release_feed`; older
  manifests lack it): that stable release's tag as GitHub names it, for
  example `"v1.10.24"`: the release whose index `release_feed` is, and
  whose builders built this one. The integration compares it with its own
  version (below).
- An index carried over from the previous site keeps its entry as it was,
  `built_at` included, so the week counts from its last real build. An
  index that was never built is not listed.

**The signature.** Next to the manifest the site publishes
`timetables.json.sig`: one line, the base64 of the 64-byte ed25519
signature over the exact bytes of `timetables.json`. The workflow signs with
a private key that is a secret of this repository's Pages workflow; the
integration ships the public half (`PAGES_PUBLIC_KEY` in
`weekly_timetables.py`, raw 32 bytes in base64) and checks it with the
`cryptography` package Home Assistant itself depends on. The manifest names
the size and sha256 of every other file, so the signature vouches for the
whole download: a site that answers for `bator.github.io` but is not the
workflow's (a hijacked DNS name, an interception the system trusts) cannot
make the integration install anything, and neither can a manifest edited
after it was signed. A manifest whose signature is missing, malformed or
does not verify installs nothing: right after a deploy the cache can pair
the new manifest with the previous signature (or still answer 404 for it),
so the first such check is looked at again 11 minutes later, quietly, and
one failing again is a failed round with one warning. The integration
ships a list of public keys (`PAGES_PUBLIC_KEYS` in `mav_daily.py`, the
current one first) and takes a signature by any of them, so the key can
change without breaking installs: a new key goes into the list a release
before the site signs with it, the old one leaves a release later. A
well-formed signature that none of the listed keys verifies has reason
`unknown_key`: it is signed by a key this version does not know: a newer
key, another deploy's signature, or not the site's, and the integration
cannot tell which. Looked at again and still so, it is a failed round like
any other, with the usual retries (and a day of the daily MÁV check's
failure streak), on 3 consecutive days (`UNKNOWN_KEY_DAYS`; a day without
it starts the count over, a signature that verifies ends it). From the
fourth day on it is `unsupported` (the site most likely signs with a key
newer than this version: update the integration), said once in the log at
info level, not retried, and neither a failure nor a success of the daily
MÁV check (a failure streak it left open stays open).

Because the indexes are the stable release's, the site's `schema` changes
only with a release: the first run after a release that changes the index
format rebuilds both, and from then on installs of an older version skip
the Volán and city indexes there (`unsupported`) and keep theirs until they
update. An index published before that of the old format is not carried
into a site of the new one.

##### Release feed, signature and feed checks

- **`release_feed`.** Each entry also names `release_feed`: the `feed` of
  the latest stable release's index of the same name (in its
  `hungarian-transport-frontend.zip`) when that index was built, for
  example `"release_feed": "volan:01716.20261026"` next to
  `"feed": "volan:01716.20261102"`. The `timetables` job reads it from the
  zip's directory and the heads of its indexes, by HTTP Range requests (a
  few hundred kilobytes, not the whole zip; the whole zip only when the
  server answers no ranges). An index is also rebuilt when its
  `release_feed` is not that feed, or it has none: it was built against
  another release, from another baseline, and the new release's builders
  and guards have not seen it yet. The entry also names that release's
  tag, `release_version` (the `timetables` job passes the tag it checked
  out to `due`, which writes it with the feeds for `part`), and an index
  whose `release_version` is not that tag (or that has none) is rebuilt as
  well, even when the feeds are the same: installs decide by
  `release_version` (a version newer than it keeps its own city index
  against the Pages one until the site is rebuilt against its release,
  `weekly_timetables.py` `release_newer`, below). An index the release
  zip lacks has nothing to compare, and a release zip that cannot be read leaves both rules out for
  the run, with a warning (the age rule still holds). An entry carried over
  keeps its `release_feed` and `release_version`. A stable release (not a
  `-rev` prerelease) that is the highest stable one, by version, also
  starts the daily workflow on main with the `timetables` input ticked,
  from its own `pages` job (`actions: write`, and `contents: read` to list
  the releases), so both indexes are rebuilt minutes after the release
  rather than at the next scheduled run, within about 12 hours (plus
  GitHub's late starts). A stable tag of an older line (a backport) starts
  nothing: the site is built against the highest one. The release's own
  tag counts among the listed ones, since a listing made right after the
  release was created may not show it yet, and the dispatch names it (the
  workflow's `release` input): the daily run lists the releases again a
  minute later, and counts that tag too once GitHub, asked for the release
  by its tag, says it is published and no draft or prerelease (a value
  that is not `vX.Y.Z`, or one GitHub does not confirm, is left out with a
  warning, and the listing decides). That run may replace
  one waiting in the workflow's concurrency group, which would have done
  the same; when the releases cannot be listed or the run cannot be
  started, the release run warns and the next scheduled run catches up.
- **`timetables.json.sig`, `mav-index.json.sig`.** Every deploy signs
  `timetables.json` (it is written anew on every deploy, so a run that only
  brings a new MÁV index signs it too), and `mav-index.json` whenever the
  site has it (a new one, or a carried one whose signature verified, so the
  same bytes and the same signature again): each file is one line, the
  base64 of the 64-byte ed25519 signature over the exact bytes of its
  manifest as deployed. The
  public key, which the integration pins, is
  `iUfHMDrTTf+3dV7JUu8ktyihkUfpkeTQRQxym955kq8=` (base64 of the raw 32
  bytes; `PAGES_SIGNING_PUBLIC_KEY` in `scripts/sign_manifest.py`). The
  workflow's `sign` job signs the site the `site` job assembled, with
  openssl, and only then makes the Pages artifact. The private key
  (`PAGES_SIGNING_KEY`, base64 of the raw 32-byte key) is a secret of the
  `github-pages` environment, whose deployment branch policy admits only
  main, and the job runs only on main: a run dispatched from another
  branch, or a workflow changed on one, never sees it. Within the job only
  the signing step has it, in its environment; it reaches openssl on stdin
  (openssl runs without it in its environment) and is never printed. The
  job's token reads contents only (it checks out that one script, without
  credentials). The script checks the key against
  the pinned public key and the signature against it; without the secret,
  with another key, or with a signature that does not verify, the job fails
  and nothing is deployed: an unsigned manifest is never published (so a
  fork without the secret deploys nothing). Before the key is read, the
  job refuses a site older than the one GitHub Pages serves
  (`sign_manifest.py live-check`, each published manifest by its own
  signature verifying: `timetables.json` names a later `built_at`, an index
  it lists names a later `built_at` than the site's entry of that name, or
  `mav-index.json` names a later `built_at` than the site's, or the site
  has none): "Re-run failed jobs" after a failed sign job signs and
  deploys that run's site as it was made (its artifact is kept three
  days), and after a failed site job assembles the site again around that
  run's MÁV and timetables parts (kept as long) with a `timetables.json`
  of the re-run's time, which is only worth it while no later run has
  deployed. A file carried over from the live site has the `built_at` it
  has there and passes; a published manifest that cannot be read or is
  not trusted holds nothing back. Check a download with
  `python3 scripts/sign_manifest.py verify --site <folder>` (both
  manifests, when the folder has `mav-index.json`).
- **An unsigned published manifest is no manifest.** Since every deploy
  signs its manifest anew, the workflow never trusts the published
  `timetables.json` without its signature: the `due`, `baseline` and
  `assemble` steps (`pages_timetables.py`) fetch `timetables.json.sig` and
  verify it over the exact bytes fetched before they use anything of the
  manifest. One without a signature that verifies (none yet, the first run
  after signing came in; another key; entries changed after signing) counts
  as no published manifest, with a warning: both indexes are due, their
  baseline is the stable release's, and nothing is carried over from the
  site; a run that rebuilds only one of them, or only the MÁV index,
  publishes the site without the other, which the next run rebuilds. A
  signature that does not verify is read again once, with its manifest,
  11 minutes after the step's first read of the site
  (`pages_timetables.py` `SIG_SETTLE_S`): GitHub Pages' CDN caches each
  file on its own for up to 10 minutes, keyed on the path alone (a query
  string or a request's `no-cache` does not get past it), so right after a
  deploy it may serve one deploy's manifest next to the other's `.sig`, and
  right after the first deploy with a signature still the 404 it took for
  the `.sig` before (a run queued right behind that deploy), so a `.sig`
  that is not there next to a manifest that is gets the same second read.
  One wait covers every manifest of the step, so the `due` step and the
  `site` job take at most 11 minutes longer (their time limits allow for
  it; the wait for a file that does not match its manifest, or does not
  read, a timeout on the 30 MB MÁV zip say, is the same one, and such a
  file is fetched once more). The
  build job's `mav_pages_site.py` reads a `mav-index.json.sig` that does not
  verify, or is not there, again the same way before it deploys the same
  content again for it, and so does the verdict. A cache's copy of the
  previous deploy can also be consistent, its manifest with its own `.sig`:
  it verifies. The `due` step and the build job's `mav_pages_site.py` name
  the `built_at` of the published manifest they read (signature verified),
  and the `site` job's `assemble` takes them (`--timetables-built-at`,
  `--mav-built-at`): a published manifest older than that is read again
  once past the cache, and when it is still older nothing is deployed, so
  `built_at` never goes backwards from one deploy to the next. A manifest
  such a job read that is then not there (HTTP 404) is read again the same
  way, and nothing is deployed when it is still not there: the site would
  go up without its files. When the run made no MÁV part (the build
  failed, was refused, or there are no secrets), the build job's verdict
  step (`mav_daily_verdict.py`) names the published `mav-index.json`'s
  verified `built_at` instead, so the MÁV files the site job carries have
  the same floor. The same holds for
  `mav-index.json`: its files are carried only when `mav-index.json.sig`
  verifies. The build job takes an unsigned one for none and publishes
  the day's index from its own build (signed) even when the content is the
  same; a run without a MÁV build of its own (MÁV down, no secrets) then
  deploys nothing, as a site without the MÁV files would break every
  install's daily MÁV check, and the files on Pages stay until a run builds
  the MÁV index again. A missing signature (HTTP 404, the first run after
  this came in) is a warning. A signature that is there but does not
  verify, also on the second read, turns the run red: the `signatures` job
  fails after the deploy, which takes nothing from that manifest and
  replaces it with a signed one (a red site or sign job would hold that
  deploy back, with a new key pair for good). When it is `mav-index.json`
  and the run has no MÁV build of its own, the `site` job fails at once
  and nothing is deployed.
- **Plain http.** Only a feed whose entry says `"insecure": true` comes
  over plain http, after https failed, with a warning: today Miskolc, whose
  https certificate names another host. The weekly build takes it that way
  too, as a release does; otherwise Miskolc would never update there and,
  once its calendar ran out, the city guard would refuse the whole city
  index. `HUNGARIAN_TRANSPORT_HTTPS_ONLY=1` (`scripts/gtfs_compact.py`)
  forbids plain http for every feed; neither workflow sets it.
- **Feed dates far ahead.** An index whose feed (for the city index, any
  operator's) names a date more than 400 days after the build is not
  published, and the one on the site stays (`pages_timetables.py part`):
  installs order feeds by that date, so a `feed_end_date` written as the
  version would beat every correct index after it. The city builder refuses
  such a zip on its own (`build_city_index.py`, `MAX_FEED_AHEAD_DAYS`), so
  that feed keeps its part of the previous index and the other feeds still
  update; the daily MÁV index is held to the same limit
  (`mav_pages_site.py`). The city builder's date limit runs with the
  stable release's code, so it takes effect with the first stable release
  that has it; the
  `part` check and the signature come from main and hold at once.

**Installing them.** The integration checks `timetables.json` in the same
round as the daily MÁV index, right after it: about 10 to 20 minutes after
Home Assistant starts (or the options are saved) and then once a day at the
*Daily check time*. A failed check is tried again a few times that day. A
manifest whose `format` or `schema` this version does not read is skipped
(one line in the log; nothing installed). Otherwise each index is installed
when it is missing from `www/` or its feed on the site is newer than the
one in use:

- Volán: the date in its feed version is later.
- City: compared operator by operator. No operator in both indexes may have
  an older dated feed on the site, and at least one has a later one, or the
  set of operators differs. A feed that cannot be dated counts as newer when
  it differs. The builder adds a mark of the zip's content to the version of
  such a feed (`miskolc:1.3+qfkzbd`, `pecs:+qfkzbd`; `marked_version` in
  `scripts/gtfs_compact.py`): Miskolc writes `1.3` into every new timetable and
  Pécs no version at all, so without it a new one looked like the one in use
  and was not installed.
- A date more than 400 days after today is no date (a typo, or an end date
  taken for the version): such an entry on the site is refused, and an index
  in use that names one counts as older, so it never holds back the real
  builds that follow.
- When the city index in use is a release's (neither one the integration
  installed from the site nor the local updater's copy), the entry names a
  `release_version`, and the integration's own version is newer than that
  release (a later stable release the site has not rebuilt against yet, or
  a `-rev` beta, numbered two patches up), the operator rule cannot tell
  which is newer: this version's index may add an operator, or update a
  feed that has no date, which the rule takes for news. Then only an index
  newer by the local updater's strict rule replaces it (every operator
  still there, none dated older, an undated one unchanged, one later);
  otherwise it stays (`superseded`, reason `release_newer`) until the site
  rebuilds against this release. A `-rev` beta is never a baseline (only a
  stable release starts a rebuild), so on a beta that could last until the
  next stable release while the index's feeds age: once an operator both
  indexes have is dated more than 21 days older in the index in use than
  on the site (`RELEASE_STALE`), the operator rule decides again. Only the
  operators both have count: one the beta added, or one dated months
  ahead in both, holds back no other. The
  integration's own version is the one in
  `custom_components/hungarian_transport/manifest.json` on disk, not the
  one Home Assistant loaded: a HACS update replaces the release's files and
  its indexes before the restart. A version not newer than
  `release_version` (one that has not updated to that release yet, or that
  release itself) goes by the operator rule, since the site's build knew
  its index or a newer one; so does an entry without `release_version`.
  Versions compare as semver (`1.10.26-rev.1` is newer than `1.10.24`,
  `1.10.24-rev.3` older). The Volán index is one dated feed, so newer is
  newer there.

So an index the [local rebuild](#keeping-the-gtfs-indexes-current) made
from newer feeds stays, and so does a release's index whose feeds are newer
than the site's. While the local rebuild still runs, its copy in
`/config/hungarian-transport` also has to be beaten by its own strict rule
(above), or its next run would put the copy back (`local_wins`). It counts
as running when that copy, `state.json` or `update.log` there was written in
the last 14 days (`UPDATER_IDLE`); the copy of one you have given up holds
back nothing, and the rules above decide. After a HACS update the release's indexes are served until that
check runs, which installs the site's again when they are newer.

Nothing in `www/` changes until the download checks out: the index's size
and sha256, a single gzip stream, its head (`"v"` the manifest's `schema`,
`"feed"` its feed, `"sh"` its shapes), and the size and sha256 of every
shapes file; at most 48 MiB for an index, 8 MiB for a shapes file and
160 MiB for an index with its shapes. A file that does not match right after
a deploy, or one the manifest names that the site answers 404 for (a cached
manifest of the previous deploy naming its shapes folder), is looked at
again later, as for the MÁV index (the Pages cache, above). The shapes
folder goes in first, written under a temporary name and renamed into place
(a folder of that name that already checks out is kept; one that does not is
swapped, and put back should the swap fail), then the index, as a temp file
renamed over the old one, so the card never reads an index whose shapes are
missing. The index file gets the entry's `built_at` as its time, which the
sensors show as its build time. Shapes files that checked out stay in the
temporary folder when a download fails or is stopped (a restart of Home
Assistant, a reload of the integration), also once it is done and before
the install, so the next try of the same entry fetches only the rest; a temporary folder left for an hour is removed. The previous shapes folder is
marked retired and removed 26 hours later: an open dashboard keeps the old
index until it reloads (at the latest at midnight) and reads its shapes
until then. Retired folders are looked at in every check that gets as far as
an index and decides about it (not one whose manifest or signature failed or
is of a format this version does not read, nor an index that fails its
checks, fails to download or is looked at again later) and at every start
of the integration, also with *Weekly Volán and city timetables from
GitHub* off. The timetable sensors update at once, and the install is
recorded, so a later release that ships the same feeds or older ones does
not announce them as new timetables.

#### Options, privacy and notifications

**Opting out.** Settings → Devices & services → Hungarian transport →
Configure: *Daily MÁV route index from GitHub* for the MÁV index, *Weekly
Volán and city timetables from GitHub* for the other two and BKK's; both are on by
default. Off, Home Assistant makes no request to GitHub Pages for those
indexes and uses the ones it has: the release's, one installed from Pages
before (until an update of the integration replaces it), or the ones it
builds from your feeds.

**Privacy.** With the MÁV option on, Home Assistant contacts
`bator.github.io` (GitHub Pages) once a day for `mav-index.json` and its
one-line signature `mav-index.json.sig`, and up to 4 more times that day
for these two alone while the manifest is not yet of the day; the index
itself only when it is newer. With the timetables option on, once a day
for `timetables.json` and `timetables.json.sig`, and for the indexes and
their shapes only when they are newer (about once a week). A restart and
an options save start a check too. A check right after a deploy may find a
download that does not match its manifest or signature (the Pages cache,
above): it reads them once more 11 minutes later. A check that failed is
tried again, the MÁV one up to 6 times 20 minutes apart, the timetables
one up to 3 times 30 minutes apart. Each is a plain HTTPS GET (never the
GTFS zips), no cookies, nothing beyond what any HTTP request carries (your
IP address, and Home Assistant's user agent with its version). Nothing
about your configuration is sent.

**Notifications.** With *Notify about timetable updates* on in the same
options, the integration creates a persistent notification (one per kind; a
new one replaces the old) when:

- the daily MÁV index was installed (its trains and lines, and the last day
  it runs).
  MÁV publishes almost daily, so this one calls the service below only with
  *Also notify about daily MÁV index installs* on. Not when the round only
  installs again the index it installed last (a HACS update put the
  release's older one back in the meantime);
- the Volán, city or BKK index from GitHub Pages was installed: a table of
  the timetables that changed and until which day each runs, the first to end
  on top. That is the last day with at least a quarter of the trips of its
  fullest day around today (`timetable_ends.py`, the rule of `ends` above),
  read from the installed index. The city index has a row per operator whose
  feed changed; the towns Volán runs are one row that opens to their names.
  Under the table,
  the operators that are no longer in the index: run out (their timetable
  ended and the publisher has no new one yet; they come back with it) or
  left out for another reason;
  not when the round only installs again the index it installed last (a
  HACS update put the release's older one back in the meantime);
- after an update of the integration, the indexes it ships (Volán, city,
  MÁV) are of other feeds than the ones it saw before, in the same table. The
  first run only records them; changes the integration makes itself (the
  daily MÁV index, the Volán and city indexes from Pages, a local build)
  are not news, nor a shipped index whose feeds the integration already
  installed from Pages, nor a shipped MÁV index older than the daily one in
  use;
- the daily MÁV index failed on 3 consecutive days: once, and the notification
  goes away when a round succeeds again. A day with only rounds that found
  a build running (or a manifest this version does not read) neither counts
  nor breaks the streak; a day without any round (Home Assistant off) starts
  it over. A round that went through while the manifest was built more than
  3 days ago counts as a failure: the site is no longer rebuilt. The
  notification is shown again after a restart while its streak is open.

Timetable news (the shipped indexes and the Volán and city indexes from
Pages) comes at most once a local day: Home Assistant restarting after
several updates in a day, or a Pages round after an update, notifies
once; the rest is only logged, with no service call.

*Also call this service* (`domain.service`, for example `script.ertesit` or
`notify.mobile_app_iphone`) is called with `title` and `message` along with
each notification, the message as plain text: the names of what changed,
without the table (a daily install only with the option above). The call
waits until Home Assistant has started: at the first start after an update
scripts and `notify.mobile_app_*` are not registered yet when the
integration sets up. The options form lists the scripts (by their name,
also when the entity was renamed) and the `notify.*` services (not
`notify.notify`, `notify.send_message` or `notify.persistent_notification`),
and takes a typed name as well; it refuses a malformed or missing service,
and a typed `None` (only the list's **— none —** means none). A stored
service that is gone is listed as *(missing)* and kept, so the other
options can still be saved. A service that fails later is logged, never
retried. The texts are
Hungarian when Home Assistant's language is Hungarian, else English.

**For forks.** The integration always reads `bator.github.io`. A fork's
workflow publishes on its own Pages site; enable Settings → Pages → *Source:
GitHub Actions* first, or its deploy job stops with an error saying so.

## Live positions and route shapes

Live positions come from BKK FUTÁR for Budapest city and rail, from MÁV EMMA
for trains, from utas.hu for Volán coaches, and from Szombathely GTFS-RT for
that city's buses. Volán, the Volánbusz town networks, Paks, Debrecen,
Orosháza, Veszprém, Miskolc and MÁV trains also get delays and positions
from GTFS-Realtime and mavplusz.hu, no companion needed
([realtime.md](realtime.md)). Other municipal operators stay on the
official static GTFS.
Train, coach, and Szombathely dots need the companion `bkk_stop` services
`coach_positions` and `coach_shape` on the Home Assistant host. The MÁV
seat-reservation marker is provided by this integration's
`hungarian_transport.elvira_between` service. The timetable still lists
without the optional position services.

Tapping a Volán or city departure opens a map with the trip's route. With
the integration's *Ask mavplusz.hu* option on (the default) it is asked of
mavplusz.hu first (`hungarian_transport.planner_trip`,
[realtime.md](realtime.md#privacy)) and drawn when the trip there calls at
the card's stops in that order. When it does not answer within two seconds,
has no such trip, or the option is off, the route is the feed's own
`shapes.txt`. The shapes are simplified (10 m) and shipped next to
the indexes in `volan-shapes-<hash>/` and `city-shapes-<hash>/`, split into 64
small files, so a map downloads one file of at most ~140 kB, from Home
Assistant: with the option off, this route needs no third-party service. The
map's background does, whatever the option: the browser loads every map's
tiles from OpenStreetMap France (`tile.openstreetmap.fr`), which sees the
browser's IP address and the area shown. When those tiles fail, the map takes
them from Home Assistant's own tile proxy (2026.9 or newer). A trip
without a route from either falls back to Transitous, and then to a line through its stops. City trams, trolleybuses,
the ferries, the Sikló (funicular) and the Libegő (aerial lift) keep their
GTFS vehicle type.

A feed that runs from `frequencies.txt` (the Sikló every 10 minutes, the
Dunakeszi ferry every 20) is expanded into one trip per start: from each
`start_time`, every `headway_secs`, while before `end_time`, as GTFS
specifies for both `exact_times` values. Service more frequent than every
5 minutes (the Libegő's chairs, every 20 seconds) is listed every 5 minutes:
the board shows that the lift runs and how long the ride takes, not every
chair.

A coach that waits at a stop arrives and leaves at two times, and a Volán
station's stands are rows of their own in the feed: the coach sets down at
one at 15:59 and takes on at another at 16:05. The index joins such rows to
one call. Its minute is the departure of the last row that takes on, and a
ride to it ends at the arrival of the first row that sets down. A stop where
a trip only sets down (`pickup_type` 1) is not listed as a departure, one
where it only takes on (`drop_off_type` 1) is no destination, and a trip's
last stop is never a departure. Stops by arrangement (2 and 3) count as
both. A trip row says what its minutes alone do not in an optional eighth
element: `[[position, minutes, ...], [positions], [positions]]`, the calls
reached that many minutes before their minute, those nobody boards at and
those nobody alights at. The index keeps its `schema`: a version from before
it reads the same index, with the right timetable minutes, and still lists
the stops where a trip only sets down. With live delays it can show a
departure from a station's second stand too late, by up to the wait between
the two stands: it adds the delay at the stand where the coach sets down to
the minute it leaves the other. Updating the integration corrects this.
GitHub Pages serves such an index only once a stable release that writes it
is out, so the update is there first.

The Volán index keeps a station's stands one stop, at the station's place. A
stand more than 100 m from there (Bátonyterenye's depot is 668 m off) has
its own place in the index's `"pp"` (lat, lon in 1e-5 degrees, as `"g"`),
and the eighth element's fourth list, `[position, place, ...]`, names the
calls there, so the map puts the pin at the stand the coach uses. A version
from before it leaves both out and shows the station's place. The city index
lists such a stand as a stop of its own instead: a city card reads every
stop of its stop's name, a Volán card one.

## Keeping the GTFS indexes current

HACS installs the indexes that were built when the GitHub release was cut,
and a published release never changes afterwards. A release is made for
new code only, and ships the indexes current at release time: Volán, city,
and MÁV when built. Between releases the integration installs the newer
timetables itself from GitHub Pages: the Volán and city indexes rebuilt
every week, and the MÁV index every day ([The timetables on GitHub
Pages](#the-timetables-on-github-pages)). So new timetables need no new
version, and HACS offers an update only for new code. (Up to the 1.10
releases, a weekly job published new timetables as a patch release on the
latest stable code instead.)

Version numbers: a `rev` run publishes main as the prerelease
`X.Y.(Z+2)-rev.N` after stable `X.Y.Z` (1.9.15-rev.1 after 1.9.13), leaving
the next patch (1.9.14) free. The weekly timetable releases used to take
that number; the gap stays so that existing beta installs stay ordered: a
beta install on `X.Y.(Z+2)-rev.N` is only offered a higher version, and a
series that started on the next patch instead would rank below it. A later
`rev` run continues an open series, or starts one two patches above a newer
stable. A `patch` run publishes main under the open series' number
(1.9.15), so what the beta ran ships under its own version; without an open
series it is the next patch. The version is picked from GitHub's list of
releases and tags; when GitHub does not answer, the run stops instead of
guessing. A release run compares the new indexes with the last published
release's; a stable or `-rev` run skips `-rc` releases there, so what an
`-rc` lost is noticed again. A city feed that is gone, a feed that lost more
than half of its trips, or a Volán index with far too few trips fails the
run. Trips whose own service has ended (a summer timetable in October) do not
count as lost: the comparison is on the trips that still run, and when those
are under a quarter of the old index, the new one has to keep 90% of them
(under 50 still running: all trips). A failed run makes no release (see [When an
update fails](#when-an-update-fails)). A city feed whose download fails or
whose zip does not load keeps the previous release's timetable, with a
warning (feeds of up to three hosts at once), as on the weekly Pages rebuild.
To accept a feed that is gone for good, list its id in the `allow_missing`
input of a manual release run, or in the `HUNGARIAN_TRANSPORT_ALLOW_MISSING`
repository variable for every run, the weekly Pages rebuild included (the
input adds to the variable), and drop it from `CITY_FEEDS`. A feed that only
an `-rc` run was allowed to lose needs this again on the next stable or `-rev`
release (the variable, when that one is made by pushing a tag).
A city feed whose new zip starts after today (V-Busz put Veszprém's
December timetable up on 26 November, valid from 1 December) keeps the
previous index's trips of that operator for the days before it, with a
warning naming the days bridged; every city build does this, from the
previous index. So does one of which only a small part runs already (a night
line, the weekend service, a few special days of any size): a day with under a quarter
of the previous index's trips is bridged when the new zip runs at least half
of them on a later day of the same kind (workday, Saturday or Sunday) within
five weeks, and did not on such a day in the four weeks before (a special
day's own trips do not count as such a day). After a
workday on which the new zip already ran in full, a Saturday or Sunday
without trips is a holiday and is not bridged. A timetable that only got
smaller has no such later day and is taken as it is. The `bridge_from` input of a manual release run (a release
tag such as `v1.10.24`) takes those trips from that release's city index
instead of the previous release's.
The local rebuild below keeps an install current every day, ahead of the
weekly indexes on Pages.
Every release also publishes `SHA256SUMS`, `hungarian-transport-build.json`
and a build provenance attestation: check a download with
`sha256sum -c SHA256SUMS`
(next to the zips) or

```sh
gh release download v1.10.20 --repo bator/hungarian-transport --pattern hungarian-transport.zip
gh attestation verify hungarian-transport.zip --repo bator/hungarian-transport \
  --signer-workflow bator/hungarian-transport/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

`--signer-workflow` pins the release workflow: another workflow of the
repository signs with the same repository, and its files do not pass.
`--source-ref` is the ref the run started from: `refs/heads/main` for a
release the workflow tagged itself, a manual run (`"event":
"workflow_dispatch"` in `hungarian-transport-build.json`; a manual run from
another branch stops before it builds anything), which is how releases are
made, and the weekly timetable releases up to 1.10 (`"event": "schedule"`).
Only a release cut by pushing its tag (`"event": "push"`) was built from
`refs/tags/<tag>`, and passes with that instead.
The attestation names the commit of the workflow run that built the zip;
`hungarian-transport-build.json` gives `built_commit` (the tag's) and
`workflow_commit` (the run's), the same commit. On a weekly timetable
release up to 1.10 they differ: the workflow ran on the head of `main` and
built the stable tag's commit.

To rebuild them yourself on Home Assistant OS:

1. Copy `scripts/*.py` and `scripts/run_update.sh` to `/config/hungarian-transport/`
   (`build_mav_index.py` included). The scripts read GTFS with the
   integration's `gtfs_feed.py` in `/config/custom_components/hungarian_transport/`,
   so copy the scripts of the installed release; without the integration
   installed, copy `custom_components/hungarian_transport/gtfs_feed.py` next
   to them. pfaedle output stays on the builder host,
   not on Home Assistant OS — without it the official zip is stop-sequence,
   not OSM rails. To download MÁV's zip there, set `MAV_GTFS_URL`,
   `MAV_GTFS_USER` and `MAV_GTFS_PASSWORD` in
   `/config/hungarian-transport/.env` (HTTP Basic over https only, never
   sent on after a redirect, never logged). A release's or the daily
   pfaedle index of the same feed beats such a stop-sequence build, which is
   then not built at all ([the same-feed
   rule](#which-index-wins-for-the-same-feed)).
2. Copy `packages/hungarian_transport.yaml` into a Home Assistant package
   directory (`packages: !include_dir_named packages`).
3. Restart Home Assistant. The automation runs at 04:30 in Home Assistant's
   own time zone (Settings → System → General) and five minutes after a core
   start. It HEADs the Volán zip (`opendata.utas.hu`, then KTI when that
   fails, or `VOLAN_GTFS_URL`) and the municipal feeds (over https; plain http
   only for the city feeds marked insecure) and rebuilds only when the
   fingerprint changed. A server that gives no usable fingerprint is
   downloaded, and a zip byte for byte the same as the one the index was
   built from is no change either. A new Volán zip replaces the kept
   `volanbusz_gtfs.zip` only once its index built. The run writes
   `volan-index.json.gz` / `city-index.json.gz` atomically into
   `/config/custom_components/hungarian_transport/www/`, where the integration
   serves the card from (the old `/config/www/community/hungarian-transport/`
   folder is used only when the integration is not installed). A durable copy
   is also kept under `/config/hungarian-transport/` so a HACS update that
   overwrote the integration folder is restored on the next run, unless the
   release ships a newer index schema than your copied scripts build. Such
   scripts do not rebuild that index either: the run skips it, keeps the
   shipped one and says *… kihagyva: … has index schema N, these scripts
   build M* until you copy the new `scripts/` over. For
   `mav-index.json.gz`, of two builds of the same feed the [same-feed
   rule](#which-index-wins-for-the-same-feed) decides, of different feeds
   the later build wins, so an index the integration built from an
   uploaded zip is kept. A local `mav-gtfs.zip` or
   pfaedle directory also rebuilds `mav-index.json.gz`, unless the served
   index is of the same `feed_version` and the [same-feed
   rule](#which-index-wins-for-the-same-feed) keeps it; with `MAV_GTFS_URL`
   set, each daily run downloads the zip again once it is 20 hours old. A MÁV
   index that fails its audit is not written. Volán, city and MÁV fail
   independently: each failed rebuild keeps that index as it was, and the
   rest of the run goes on. A city feed that failed is
   downloaded and rebuilt again on the next run; one left out because its
   calendar ended is not, until the publisher posts a new zip. A download
   shorter than its `Content-Length`, or a zip without a readable directory,
   is a failed download. A new city or Volán zip the index does not take
   leaves the zip in place: one that does not load is downloaded again next
   run; one the feed guard refuses (no trips, its calendar ended, most of its
   trips gone; for Volán fewer than 10,000 coach trips, fewer than 200 intercity
   lines below four digits, or a timetable that starts later) is not, while the publisher serves it, for up to 7 days and
   not past the last service day of the city zip in place or the day before
   the Volán timetable starts, then it is built again. A MÁV feed whose index
   fails its audit or is too small is likewise not built again for 7 days
   while it is the same feed; a MÁV build that crashed is tried again next
   run, a HACS update in between included (the feed is compared with the
   index's build time, not with when HACS unpacked it). A feed that fails to download, or whose new zip (MÁV feed) the index
   does not take, keeps its last zip; once that has gone on three days in a
   row the webhook says so, then weekly while it lasts (the same for
   `MAV_GTFS_URL`). The shapes folders travel with their indexes.
   Simplifying the Volán `shapes.txt` (8 million points) takes about a
   minute on a desktop and longer on a Raspberry Pi; `run_update.sh` allows
   30 minutes.

Set `HUNGARIAN_TRANSPORT_WWW` in `/config/hungarian-transport/.env` if you
installed the card somewhere else, for example
`/config/www/hungarian-transport` for the manual `/local` install.
`HUNGARIAN_TRANSPORT_WEBHOOK` there sends the update's messages, those of
`run_update.sh` included, to another webhook URL. That file wins over a
`/config/.env`; `export KEY=value` and `# comments` after a value are fine.
Point `notify.admins` at whatever notifier you use, or drop that automation.

## Timetable sensors

The integration has four sensors on one service device, *Hungarian
transport*, so a dashboard or an automation can tell which timetables the
cards use and when they changed:

| Entity | State | Attributes |
| --- | --- | --- |
| `sensor.hungarian_transport_mav_route_index` (MÁV route index) | date of the served MÁV index's feed (`20261030.M2ChangeID` → 2026-10-30) | `feed_version`; `source`: `daily` (the daily index installed it), `local` (a build of `/config/hungarian-transport/mav-gtfs.zip`, an upload, or the local updater, whose durable copy is this index) or `release`; `installed_at` (UTC); `trains`, `lines`; `fitted_share` (the share of routes that follow the rails rather than the line through the stations); `audit_ok_ratio` when the build or the manifest gave one |
| `sensor.hungarian_transport_volan_timetable` (Volán timetable) | date in the Volán index's feed version (`volan:01716.20261102` → 2026-11-02) | `feed_version`, `trips`, `stops`, `updated_at` (the index's build time from its gzip header, else the file's time, which an install from Pages sets to the entry's `built_at`), `source`: `pages` when it is the index the integration installed from [GitHub Pages](#the-volán-and-city-indexes), `local_updater` when the updater's copy in `/config/hungarian-transport` is this index, else `release`; `pages_checked_at`, `pages_result`, `pages_reason`, `pages_settling` (below) |
| `sensor.hungarian_transport_city_timetables` (City timetables) | when the city index was built (timestamp) | `operators`, `trips`, and `feeds` (operator → feed version) when there are at most 10; `source`: `pages`, `local_updater` or `release`, as for Volán; `pages_checked_at`, `pages_result`, `pages_reason`, `pages_settling` (below) |
| `sensor.hungarian_transport_daily_mav_check` (Daily MÁV check) | when the daily MÁV index last ran (timestamp; unknown before its first round) | `result`: `installed`, `up_to_date`, `superseded` (www/ serves a newer feed than the manifest's), `local_wins`, `busy`, `failed`, `unsupported`, or `disabled` with the option off; `reason` when it failed or was unsupported (as `pages_reason` below); `manifest_feed`, `manifest_built_at`; `pages_settling` while a check looks again (as below; the other attributes stay the last check's); `next_run` (UTC), `failure_streak` (days in a row) |

These are the ids of a Home Assistant that was not set to Hungarian when the
sensors were created; they do not change by themselves later. Created in
Hungarian, they are, in the table's order, `sensor.hungarian_transport_mav_utvonal_index`,
`sensor.hungarian_transport_volan_menetrend`,
`sensor.hungarian_transport_varosi_menetrendek` and
`sensor.hungarian_transport_napi_mav_ellenorzes`.

`pages_checked_at` is when the integration last read `timetables.json`
(UTC), and `pages_result` what that check did for this index: `installed`,
`up_to_date` (the site serves the feed in use), `superseded` (the index in
use has a newer feed than the site's, or is a release's newer than the one
the site's build started from), `local_wins` (the local updater
ran in the last 14 days and its copy in `/config/hungarian-transport` has
feeds the site's do not beat; the integration leaves it, so the two never
take turns), `not_published` (the
manifest has no entry for this index), `failed` (the manifest, its signature or the download did not check out;
the index stays as it was), `unsupported` (a manifest format or index
schema this version does not read, or a signature by a key it does not
know on more than 3 days in a row), or `disabled` with the *Weekly Volán and city timetables from GitHub*
option off. `pages_reason` says why an index was not installed:
`served_newer` or `release_newer` (`superseded`, above), `bad_signature`
(the signature is missing, malformed or does not verify), `unknown_key`
(signed by a key this version does not know: a newer key, another deploy's
signature, or not the site's; `failed` on its first 3 days),
`not_found` (a file the manifest names is not on the site), `mismatch` (a
download is not the file the manifest describes), `too_large` (the
manifest, or the MÁV index by its Content-Length, is larger than this
version takes: no cache mismatch, so it is retried as a failure, not looked
at again sooner; an index longer than its manifest says is a `mismatch`), else
the error's text (at most 120 characters). `pages_settling` is the reason of a check still
looking again (a download that did not match right after a deploy), on the
Daily MÁV check sensor too; the check 11 minutes later replaces it with its
result. The MÁV check never says `release_newer` or `served_newer`.

An index sensor is unavailable while its index is missing from www/. The
sensors update right after the daily index, a Pages install or a local MÁV
build changed something, and every 30 minutes otherwise, which catches the
local updater and HACS. Each index is read again only when its file changed
(size or time), in the background: the Volán and city indexes are
streamed, not loaded. The city index's operator list (`"o"`) is its last
key, after the stop aliases (`"al"`); the sensor finds it wherever it is,
so an index built with the aliases after it still counts its operators.

An entities card for a dashboard:

```yaml
type: entities
title: Timetables
entities:
  - entity: sensor.hungarian_transport_mav_route_index
    secondary_info: last-changed
  - type: attribute
    entity: sensor.hungarian_transport_mav_route_index
    attribute: source
    name: MÁV index source
  - entity: sensor.hungarian_transport_volan_timetable
  - type: attribute
    entity: sensor.hungarian_transport_volan_timetable
    attribute: source
    name: Volán timetable source
  - entity: sensor.hungarian_transport_city_timetables
    format: relative
  - entity: sensor.hungarian_transport_daily_mav_check
    format: relative
  - type: attribute
    entity: sensor.hungarian_transport_daily_mav_check
    attribute: result
    name: Daily MÁV check result
```

## When an update fails

The local update sends its failures to the webhook (and so to
`notify.admins`); `run_update.sh` sends the ones the script cannot report
itself. `/config/hungarian-transport/update.log` has the details.

- *… frissítés sikertelen: …* — a feed did not download, did not parse or
  failed a guard. That index stays as it was.
  A city feed or `MAV_GTFS_URL` that does not download, and a city, Volán
  (`volan`) or MÁV (`mav-build`) feed whose new zip the index does not take,
  is only reported once that has gone on three days in a row
  (`download failing: <id> since …`, then weekly): a URL that does not
  download has probably moved. The last zip stays in the index until its
  calendar ends. `last new zip rejected` or `last new zip does not load`
  means the feed downloads, but the index keeps the old zip;
  `update.log` says why.
- *Új menetrend: … (skipped: …)* — the index was rebuilt without these
  feeds: they failed to download or parse, and are tried again next run.
- *… frissítés kihagyva: … has index schema N, these scripts build M* — a
  release shipped a newer index format than the copied scripts write; the
  shipped index stays. Copy all of `scripts/` again.
- *… el sem indult* or *… összeomlott (exit N)* — the script could not start
  or crashed. Usually `/config/hungarian-transport/` holds a half-copied set
  of scripts: copy all of `scripts/` again.
- *… megszakítva* or *… megölve* — Home Assistant restarted during the run,
  the 30-minute limit hit, or the host ran out of memory.

The indexes from GitHub Pages fail on two sides:

- On GitHub, a Volán or city build that fails, or that a guard below
  refuses, leaves the published index on the site, with a warning on the
  run. That index keeps its old `built_at`, so the next run (twice a day)
  tries again. When the published index was built 9 days ago or longer (or
  is not there) and the run did not build it either, the run is red (the
  `freshness` job; it holds back no deploy): something refuses or breaks it
  on every run, and the installs' timetables run out. A published file that cannot be carried over into the new
  site fails the run, and nothing is deployed: the site stays as it was.
- In Home Assistant, a check that fails (GitHub unreachable, a redirect, a
  file that still does not match its manifest when looked at again) leaves
  `www/` as it was, logs a warning and shows `failed` in the sensors'
  `pages_result`; it is tried again later that day and at the next daily
  check. A manifest this version does not read (`unsupported`) installs
  nothing until the integration is updated; the indexes in use stay.

The city index (locally, in a release run and in the weekly Pages rebuild)
is not replaced when the rebuild would lose a feed that the index in place
still runs, or more than half of a feed's trips. Each feed is judged on its own. A feed whose trips
in the index have all ended has nothing left to lose; one that still runs is
compared on the trips that still run (a trip counts while its own service
has days left), on both sides, as long as they are at least a quarter of its
trips and at least 50: a feed whose summer service ended is compared on its
autumn trips alone. When only a handful still run, all its trips are the
yardstick, so a feed that really shrank is refused then too, unless at least
a quarter of them still run and the new zip has more than half as many: a
small town's old timetable, joined to its new one, has ended. A trip whose
service has no running day in the zip (no weekday, no added date; a tenth of
Szeged's) is left out of the index and never counts as running. There is no
check on the index's total, so feeds whose calendars end together (several
on 31 December) leave without holding back the rest. The Volán index is a
single feed, compared the same way: it is refused with fewer than half the
trips of the one in place. The message names the feed:

- `<id> missing (had N trips)` — the feed did not download or parse.
  On the weekly Pages rebuild and in a release run such a feed keeps its
  timetable from the previous index (the Pages rebuild: the site's, else the
  latest release's; a release run: the previous release's) instead, with a
  *City feed carried over* warning that names the error, when the previous
  index has a running timetable of it and the feeds failing so are on no more
  than three hosts (more is the network, not one publisher; menetbrand and
  gy-mate.hu serve eight feeds each); the towns of the Volán zip
  (`volan-local`) are kept the same way when that zip is refused or does not
  download (then its host counts among the three); a feed listed in
  `HUNGARIAN_TRANSPORT_ALLOW_MISSING` is left out as before. A release run
  carries since 1.10.27: menetbrand's empty Debrecen zip of 2 December 2026
  (every file 0 bytes) failed the release before.
- `<id> calendar ended YYYY-MM-DD (had N trips, the previous index runs until
  YYYY-MM-DD)` — the publisher's new zip ends before the timetable already
  in the index.
- `<id> N trips vs M` — most of the feed's trips are gone.
  On the weekly Pages rebuild and in a release run a feed with either of
  these two keeps its timetable from the previous index as well, with the
  same warning and unless `HUNGARIAN_TRANSPORT_ALLOW_MISSING` lists it; when
  such feeds are on more than three hosts at once, none does and the index
  is refused (that is a fault of the build). A local update does so for the
  Volán towns only (from the index in place); a city's new zip of that kind
  is not used there, and the old one stays.
- `<id> N trips vs M (K of them of the route types its new source keeps)` —
  a feed whose source changed on purpose (Szeged, see [Feed
  sources](#feed-sources)) kept less than half of the old zip's trips of
  the modes it still runs, or under 50.

A feed whose calendar has ended is left out of the index with a warning.
That is not a failure once the timetable the index had for it has ended as
well: Bahart after the last sailing of the season, the Kecskemét narrow-gauge
railway out of season, or a feed published for a few weeks at a time
(Miskolc) whose next zip is late. It comes back with the
rebuild that finds the publisher's next zip: on GitHub Pages one of the looks
on the days after its end, or the weekly one
([above](#the-volán-and-city-indexes)). Until then a card of that city lists
what mavplusz.hu or Transitous has for its own stop, and no departures
otherwise: never those of a stop of the same name in another city.

A Volán index whose calendar has ended is refused outright, and so is
one whose timetable starts after today while the index in place still runs
(the publisher put the next one up early, also when a small part of it runs
already, told as for a city feed above): the index in place stays, and the
same zip is taken from its first day on. A release run fails until then.

To accept a loss on purpose, set `HUNGARIAN_TRANSPORT_ALLOW_MISSING` to the
feed ids (comma-separated, `volan-local` for the Volán local lines,
`volan-regional` for the intercity lines below four digits, or `all`) in `/config/hungarian-transport/.env`, and clear it once the feed is
back; on GitHub use the `allow_missing` input or the repository variable
above. Locally it also lets a named feed's new zip replace the one in place
when the guard would refuse it (a timetable cut on purpose).

The Volán feed is split by the name of its intercity agency ("… Helyközi
busz"): the agglomeration's 3-digit lines (445 in December 2026) go to the
Volán index by that name alone. A renamed agency, or lines moved to another
one, would drop them from the Volán cards and list them as a town network's.
Both builders therefore refuse a Volán zip with fewer than 200 such lines
("the Helyközi agency's lines are not where they were"). Teach
`is_helykozi` (`scripts/build_volan_index.py`) the new name; name
`volan-regional` above only when the lines have really left the feed.

There is no direct coach between, for example, Székesfehérvár
autóbusz-állomás and Kelenföld — such services terminate at Népliget. The card
reflects the official GTFS, so it will not invent a connection.

## Feed sources

Where the publisher has no fixed zip URL, or one behind a login, the city
index uses the public menetbrand `/download/<slug>` proxy (Debrecen DKV,
Kecskemét KeKo, Kaposvár, Dombóvár, Hódmezővásárhely, Kiskunhalas,
Tatabánya, Várpalota). The [menetbrand catalog](https://gtfs.menetbrand.com/letoltes/)
lists DKV as *Nem publikus* and KeKo as *Igénylés* (on request), and neither
feed states a licence; KeKo's own address
(<https://timetable.keko.hu/Kecskemet_GTFS.zip>) answers 401. Orosháza's
local buses come from the town's own export at gpspositions.net.

Mór's local buses (`mor`, lines 1, 1A, 2 and 3, run by M-BUSSAL Kft.) come from
the network's own zip, <https://helyi.morikozlekedes.hu/letoltes/gtfs.zip>,
under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) by its
[developer page](https://helyi.morikozlekedes.hu/fejlesztoknek.html). Its
service alerts are read too ([realtime.md](realtime.md#service-alerts)).

Szeged's trams and trolleybuses come from SZKT's own zip,
<https://gtfs.szkt.hu/zipstore/szkt-szeged-hu.zip> (its
[developer page](https://szkt.hu/fejlesztoknek-gtfs-adatbazis), NAP profile
11), and from menetbrand's byte-identical `/download/szeged/` copy when that
host fails. Only the SZKT agency is read: the same zip has MÁV's Szeged local
buses (agency `hkir_V-33367`), which the Volán feed already gives as
`volan-szeged`, and the tram-train to Hódmezővásárhely is in MÁV's own GTFS
(route `1`). Until November 2026 the index read
`szegedimenetrend.hu/google_transit.zip`, a December 2025 zip with
Volánbusz, SZKT and MÁV-START in one operator, whose calendar exceptions end
on 10 January 2026; the builders no longer download it. The trolleybuses
carry the extended `route_type` 800, which the card shows as trolleybuses.
SZKT cuts its stop names to 25 characters ("Belv. tem. II.", "Londoni krt.
(Bakay N. u."); the index shows them in full, as the old zip named the same
stops (`SZEGED_STOP_NAMES` in `scripts/build_city_index.py`), and closes a
bracket a cut left open in any city feed.

The new Szeged feed is much smaller than the old one. While the index in
place (the Pages site, the latest release, a local rebuild) still holds the
old zip, which it recognises by its missing `feed_version` and its buses
(`route_type` 3) and tram-train (109), the guard compares the rebuild with
the old zip's trams and trolleybuses only: it must keep half of them, and at
least 50 trips, so a broken zip is still refused (`replaces` in
`scripts/build_city_index.py`). This holds whenever the new builders first
run, as the weekly Pages build and the release use the latest stable
release's. Once the index holds the new feed (`szeged:<feed_version>` in
its `feed`), Szeged is guarded as any feed. A missing Szeged feed is refused
as before, except on the weekly Pages rebuild, which carries a failed
download over from the previous index (see [When an update
fails](#when-an-update-fails)): while that index still holds the old zip,
the carried part leaves its buses and tram-train out (they are in
`volan-szeged` and the MÁV index) and keeps the old trams and trolleybuses.

Every Szeged stop has a new id (`szeged:SZ_…`). The index gives the trams'
and trolleybuses' stops their old ids back, from a static table in
`scripts/build_city_index.py` (`SZEGED_STOP_IDS`, SZKT stop id -> old id,
the old stop's latitude and longitude and its basic modes), applied when the feed loads: the stop takes the old id and stop number (a
card matches a saved stop by the number in its id) and keeps the feed's own
id, the one realtime feeds name the stop by, as the fifth element of its
stop row (`[id, name, number, operator, feed id]`). So a card of any version
finds a saved stop under its old id, which matters as the integration
installs new indexes every week without a card update. An old id left over,
where two old stops became one new one, is in `SZEGED_STOP_ALIASES` (old id -> SZKT stop
id and the old stop's latitude and longitude) and goes
into the index's alias table (`"al"`, old id and stop index), which the
cards released with it read. Of the 179 old tram and trolleybus stop ids,
170 are the stops' own ids again, six are aliases (two of them by name:
Dózsa utca's trolleybus stop, which moved 57 m, and Vásárhelyi Pál utca's
tram stop, now Vásárhelyi Pál út, 140 m away), and three are not found and
are picked again (the two trolleybus stops of Budapesti körút (József
Attila sugárút), whose SZKT stops are tram stops only, and Agyagos utca,
234 m away). A feed stop more than 60 m from its old stop's place, or
served by none of its modes (the opposite pole of another mode within
60 m), keeps the feed's id (the feed gave the id to another stop), and the
build warns, once per build; an alias to such a stop, to a stop more than
160 m from the alias's old stop, or to a stop the feed lacks, is left out
of `"al"` for that build, and the warnings and the build info
(`dropped_aliases`) count it.

The tables do not depend on the index in place, so every build (the
release, the weekly Pages build, Home Assistant's local updater, which
copies `scripts/*.py`) gives the same stops the same ids, a build that left
Szeged out for a week (`HUNGARIAN_TRANSPORT_ALLOW_MISSING`, or a calendar
that ran out before SZKT's next block) loses nothing, and the alias table
neither grows nor needs to expire. No other feed's ids are touched: a feed
keeps its stop ids unless `CITY_FEEDS` names tables for it (`stop_ids`,
`stop_aliases`). `scripts/stop_id_map.py` generated them from the city
index of v1.10.22 (the last with the old zip; in the release's
`hungarian-transport.zip`) and SZKT's zip: an old stop whose id the feed
lacks goes to a stop of the same mode within 50 m, one to one, a stop of
the same name first (case, accents, spaces and punctuation ignored), then
the nearest; a renamed stop ("Centrum Áruház", now "Mikszáth K. utca")
still pairs with the stop at its place. An old stop left over is an alias
of the stop it would have paired with; one with no stop of its mode within
50 m is an alias of the nearest stop of its name and mode within 150 m (a
name here also without its bracketed part and with "utca" and "út" alike,
a stop of the very same name first); at
most four aliases per stop. When SZKT renumbers stops again, the build
counts every table stop the feed has under neither its new nor its old id
(the old zip still in place is no renumbering), as a `Stop id table stale`
annotation on GitHub Actions and a `warn` line elsewhere; the build info
has `kept_ids`, `listed_ids` and `table_ids`, and the build prints a
`stop ids:` summary line. Run the script again against the same v1.10.22
index and the new zip:

```bash
gh release download v1.10.22 -R bator/hungarian-transport -p hungarian-transport.zip
python3 scripts/stop_id_map.py hungarian-transport.zip szeged.zip --write
```

Each feed's tables sit in a generated block of their own in
`scripts/build_city_index.py` (`# --- szeged stop id tables: … ---`);
`--write` replaces only that feed's block, and refuses a feed whose
`CITY_FEEDS` entry does not name its own `<FEED>_STOP_IDS` and
`<FEED>_STOP_ALIASES`. A new feed needs its empty block and the two
references added by hand first.

What Szeged users have to change themselves:

- A local-bus card (`helyi: true`, `city: szeged`) no longer shows buses:
  Szeged's buses are only in `volan-szeged`. Its stop is not found, and the
  card has no departures, unless a tram or trolleybus stop has exactly its
  name: then it shows that stop's trams and trolleybuses (32 of the 410 old
  stop ids the index dropped, six of them 200–540 m away, such as Kereskedő
  köz). Either way, set `city: volan-szeged` and pick the stop again.
- The tram-train to Hódmezővásárhely (old lines 1 and 1A) left the city
  board: use a MÁV card (`mav: true`) with its station.
- A stop that is not found (one of the three above) is picked again.

Pécs (Tüke Busz) is fetched from <https://mobilitas.biokom.hu/gtfs/> over
https. Hódmezővásárhely's zip (HVSZ, via menetbrand) ran until 30 November
2026; the operator is out of the index until menetbrand publishes a newer
one.

The Budavári Sikló, the Zugligeti Libegő, the Dunakeszi–Horány ferry, the
Pásztor ferry (Szentendre–Szigetmonostor), the Szántód–Tihany ferry
(`balaton-komp`; Bahart's own zip has only its ships), the Üröm minibus,
Dombóvár's buses (Inter Tan-Ker since 1 October 2026; menetbrand's older
PTKE zip is the fallback) and BKV's passenger-carrying tram pull-outs and
pull-ins (`budapest-villamos-kiallas`, rebuilt hourly about three weeks
ahead, with a TripUpdates feed) come from
[Máté Gyöngyösi's feeds](https://github.com/gy-mate/gtfs-feeds) on
`gy-mate.hu/gtfs` (its S3 bucket is the mirror): every Hungarian feed of
that repository is in the index. They are under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/):
credit them when you publish anything built on these files. BKK's own GTFS
(and so FUTÁR) has neither the Sikló, the Libegő nor the depot trips.

Not wired:

- Weekendbus (Csömör/Pécel) still hosts a zip (`apps.weekendbus.hu`, the same
  one menetbrand serves), but its calendar ended 2025-12-31 (`feed_version`
  20250119). Those lines now run as Volán / MÁV.
- GYSEV: its trains run in MÁV's GTFS (the MÁV index). The separate GYSEV
  zip (a mirror at jbb.ghsq.de, no shapes, no licence) adds only services in
  Austria (Wien–Deutschkreutz, Graz–Fehring, Graz–Szentgotthárd, whose only
  Hungarian station is Szentgotthárd) and rail replacement buses.

Same-town networks stay apart: a city feed and Volánbusz's local lines of
the same town (Szeged: SZKT's trams and trolleybuses beside the Volán buses)
are separate operators in the picker, with their own stop ids, and a card
reads one operator, so no departure is listed twice. Székesfehérvár had its
local buses twice until 1.10.26, from menetbrand's zip (`szekesfehervar`,
"Székesfehérvár — helyi") and from the Volán feed (`volan-szekesfehervar`),
the same 34 lines and trips: only the Volán one has the trip ids the
realtime feeds know, so the menetbrand zip left the index
(`build_city_index.RETIRED_FEEDS`). A card saved with it takes
`volan-szekesfehervar` and the stops that took its own (the table in
`src/retired-cities.js`, made by `scripts/retired_city_map.py` from the
1.10.25 index; same name within 150 m, else the nearest stop within
100 m) when it loads; the saved YAML changes only when the card is edited
and saved. Debrecen, Kecskemét and Orosháza have no Volánbusz local
lines in the Volán feed. Bahart prefers the
official keyed NAP URL from `BAHART_GTFS_URL` in a gitignored `.env`
(`/config/hungarian-transport/.env` on Home Assistant). Transitland v2 and
Mobility Database keys in the same file are a catalog fallback. Without
those secrets the public menetbrand zip is used, including GitHub Actions
unless the matching repository secrets are set.

The Volán feed comes from <https://opendata.utas.hu/public-gtfs/volanbusz_gtfs.zip>,
the address MÁV announced for it, and from
<https://gtfs.kti.hu/public-gtfs/volanbusz_gtfs.zip> (the same zip) when
that fails. `VOLAN_GTFS_URL` (in `.env`, or as a repository variable for
the release) replaces the first; KTI stays the fallback. An `http://`
address there is fetched over https.

These feeds still need a form or login:

- MÁV / GYSEV rail GTFS: <https://www.mavcsoport.hu/gtfs-igenybejelento>.
  See [MÁV train routes](#máv-train-routes); releases build it with the
  repository's MÁV secrets.
- National Access Point (BAHART's keyed URL and others): <https://napportal.kozut.hu/>

BKK static GTFS is public, but Budapest already uses live FUTÁR, so that zip
is not folded into `city-index.json.gz`. Its timetable has an index of its
own, `bkk-index.json.gz`, read only for the departures shown [without
internet](realtime.md#without-internet): the releases and the weekly Pages
rebuild make it
(`scripts/build_bkk_index.py`) from
<https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip>. The BKK Open Data key is only for
FUTÁR / GTFS-RT.

## Card-only install and building the indexes

For a frontend-only manual install, unzip `hungarian-transport-frontend.zip`
from a GitHub release into `/config/www/hungarian-transport/` and add the
`/local/hungarian-transport/hungarian-transport.js` resource (`type: module`).
The zip holds the card bundle, the `leaflet/` folder the maps load, and the
GTFS indexes with their shapes folders. This does not install the ELVIRA
backend, and nothing installs the newer indexes from GitHub Pages either:
download them yourself (`timetables.json` names each file and its shapes
folder, see [The Volán and city indexes](#the-volán-and-city-indexes)) or
use the local rebuild.

To build the indexes yourself, run the builders from the repository root.
They write into the current directory, not into `dist/`:

```bash
python3 scripts/build_volan_index.py   # volan-index.json.gz, volan-shapes-<hash>/
python3 scripts/build_city_index.py    # city-index.json.gz, city-shapes-<hash>/
python3 scripts/audit_city_shapes.py city-index.json.gz   # does each line reach its stops, in order?
```

Then copy `dist/hungarian-transport.js`, `dist/leaflet/`, both indexes and the
shapes folder each index names into `/config/www/hungarian-transport/`. The
`*.json.gz` files committed in `dist/` are an old snapshot without shapes; do
not ship them. For the local daily rebuild, set
`HUNGARIAN_TRANSPORT_WWW=/config/www/hungarian-transport`.

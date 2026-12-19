# Control room and wall speedometer (unscrypted#128)

Design date 2026-12-14. Mock approved by the owner: `docs/mocks/control-room-mock.html` (sample data).
Owner decisions: restart is in the first version; data comes from a small collector; other levers wait.

## Goal

- The wall shows the internet speed, readable by the household.
- A signed-in control room shows what the server and each project are doing, and can restart a project's container.

## Pieces

**Collector** (new, optional sidecar in this repo's compose, its own pinned image).
The only piece with access to Docker, disks or the NAS API. It serves JSON on `127.0.0.1` only and every
request needs a shared token from a secrets file. unscrypted runs on host networking, so it can reach it.

**Admin server** (existing, behind the existing sign-in). Serves the control room page, its hide switches,
and the restart call (CSRF token, as for other changes).

**Dashboard server** (existing, no sign-in). Reads only the speed summary. No restart, no server details.

## What the collector reports

| Panel | Data | Read how often | Expected source |
|---|---|---|---|
| Machine | CPU, memory, CPU temperature, uptime | 10 s while the page is open | TrueNAS API (seen working) |
| Network | NAS traffic in and out | 10 s while open | TrueNAS API |
| Storage | pool use and health, last scrub, replication | 5 min | TrueNAS API |
| Disks | temperature, bad-sector counts, last self-test | 30 min | SMART tools on the host disks |
| Projects | container state, health, uptime, restarts, CPU, memory, version and build, recent errors | 10 s while open | Docker |
| Alerts | NAS alerts in plain words, updates waiting | 5 min | TrueNAS API |
| Cameras | reachable or not | existing | the dashboard's own checks |
| Internet speed | down, up, time tested, 24 h history | see below | speed test run by the collector |

Which projects and containers appear is per-install configuration. Nothing about one house is in the code.

## Speed test

- Settings slider: 10 m, 15 m, 30 m, 1 h, 3 h, 6 h, 12 h, 24 h, only after connection changes.
- At every position, a lost connection that returns and holds for one minute triggers a test.
- One test runs at a time.
- Proposed engine: plain HTTP download and upload against Cloudflare's speed endpoints (nothing to license
  or accept). To be confirmed by a trial before building on it.
- It measures the wired line into the NAS, not Wi-Fi.
- The wall states: normal, testing, no internet, last test failed (shows the older figure and says so),
  never tested, collector not set up.

## Restart

- Only containers named in the collector's configuration. No free-form commands, no other Docker actions.
- Confirm step; warns that restarting unscrypted drops the page and blips HomeKit.
- Reports "came back healthy" or why it did not, and logs who, what and when.

## Hiding

Each panel has a switch. A problem found by a hidden panel still lights the alarm banner.

## Failures (never silent)

Every panel shows the age of its data. A source that cannot be read says which, why and what to do; it
never shows an empty or old value as current. Collector down: the control room says so and the wall
speedometer says its figure is stale.

## Security

Docker access and disk access amount to root on the NAS. That is why they sit in the collector alone:
loopback only, token required, a fixed list of operations, a read-only TrueNAS API key, no secrets logged.

## Testing

Unit tests with recorded sample replies for each source; slider and trigger logic with a fake clock;
restart refused for anything off the list; live check on the test install, restarting a test container only.

## Build order

1. Trial (throwaway): confirm the collector can read each source from inside a container.
2. Collector and control room, read-only.
3. Wall speedometer and slider.
4. Restart.

## Not in this version

Scrub, self-test, alert dismiss, updates, reboot, router statistics, UPS and fan readings (none reported).

## Stage 3 as built (2026-12-14)

The speed engine is LibreSpeed (`librespeed-cli`), not the Cloudflare endpoints proposed above, which
refused requests after a few runs. The collector keeps the schedule and history and reads the how-often
setting from the dashboard's settings. The default is every 6 hours, because one test on a fast line
moves hundreds of megabytes. `GET /v1/speed` needs no token and gives the wall figures only.
The server can be fixed per install (`UNSCRYPTED_SPEED_SERVER`).
The wall meter has a "Check now" button: `POST /v1/speed/test`, refused while a test is running, while
offline, or within a minute of the last one.

## Stage 4 as built

Every listed project gets a restart button, one per container (owner's choice). The collector restarts only
containers named in `collector.json`, writes who, what and when to `/state/restarts.json` before doing
anything (no record, no restart), then waits up to 3 minutes for the container to come back and reports how
it went. The call needs the collector token; the admin route needs a sign-in and CSRF token.

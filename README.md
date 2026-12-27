# Deluge for Homey

<p align="center">
  <img src="docs/images/overview.png" alt="Deluge for Homey: Homey talks to the Deluge Web UI on the local network" width="100%">
</p>

<p>
  <a href="https://homey.app/a/com.thomastorp.deluge/test/"><img src="docs/images/badge-homey.svg" alt="Homey: test version"></a>
  <img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fthotorp%2Fhomey-deluge%2Fmain%2Fapp.json&query=%24.version&label=version&color=2ea44f" alt="App version">
  <img src="https://img.shields.io/badge/Homey%20Pro-%E2%89%A5%2012.0.0-475569" alt="Requires Homey Pro 12.0.0 or newer">
  <a href="https://deluge-torrent.org/"><img src="https://img.shields.io/badge/Deluge-Web%20UI-094491?logo=deluge&logoColor=white" alt="Deluge: Web UI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
</p>

**[Installation](#installation)** · **[Screenshots](#screenshots)** · **[What it shows](#what-it-shows)** · **[Flow cards](#flow-cards)** · **[Polling](#polling)** · **[Development](#development)**

**Deluge for Homey** monitors and controls a [Deluge](https://deluge-torrent.org/) BitTorrent
client. It talks to the Deluge Web UI over its JSON-RPC endpoint, so no plugins or extra
services are needed on the Deluge side.

> [!IMPORTANT]
> You need `deluge-web` running, connected to a `deluged` daemon, and reachable from Homey on
> your local network (port 8112 by default).

## Highlights

- **Speeds and counts.** Download and upload speed, torrents and free space, all logged to
  Insights.
- **Know when it is done.** Triggers for finished, added and removed torrents.
- **Add torrents from a Flow.** Magnet link or `.torrent` URL, optionally to a chosen folder.
- **Control.** Pause, resume, recheck, remove, and set speed limits.
- **Light on the network.** With no Flows that need it, the full torrent list is never fetched.

## Installation

1. Install the [test version from the Homey App Store](https://homey.app/a/com.thomastorp.deluge/test/).
2. Make sure `deluge-web` is running and connected to a `deluged` daemon.
3. In Homey, add the device **Deluge → Deluge server**.
4. Enter the host, port (8112), and the Web UI password (the default is `deluge`).

Host, port, HTTPS, password and the update interval can all be changed later under the
device's settings. Changing any connection setting is verified against Deluge before it is
saved.

## Screenshots

<p>
  <a href="docs/screenshots/device.png"><img src="docs/screenshots/device.png" alt="Deluge device in Homey" width="250"></a>
</p>

The numbers are sample values.

## What it shows

| Capability | Description |
| --- | --- |
| Pause all torrents | Button |
| Resume all torrents | Button |
| Download speed | Payload download rate in MB/s |
| Upload speed | Payload upload rate in MB/s |
| Downloading | Number of torrents in the *Downloading* state |
| Seeding | Number of torrents in the *Seeding* state |
| Torrents | Total number of torrents |
| Free space | Free space on the Deluge download volume, in GB |
| All torrents paused | Read-only status |

Every value is logged to Insights.

## Flow cards

| Type | Card |
| --- | --- |
| Trigger | A torrent finished downloading, was added, or was removed |
| Trigger | Downloading started, Downloading stopped |
| Trigger | Transfer speed changed |
| Condition | Is downloading, Is paused |
| Condition | Download speed above, Upload speed above |
| Condition | Number of torrents above, Free space below |
| Action | Add a torrent (magnet link or `.torrent` URL), optionally to a folder |
| Action | Pause all, Resume all, Pause a torrent, Resume a torrent |
| Action | Force recheck a torrent |
| Action | Remove a torrent, keeping or deleting the files |
| Action | Set speed limits |

## Polling

Every update asks Deluge for the session rates, the free space, and the number of torrents per
state. The counts come from `core.get_filter_tree`, which is a single small response no matter how
many torrents you have, asking for the status of every torrent is many times larger.

The full torrent list is only fetched when at least one Flow uses **a torrent was added**,
**a torrent was removed** or **a torrent finished downloading**, since those are the only cards
that need to know about individual torrents. The app watches for Flow changes and adjusts on the
fly. With several hundred torrents and no such Flows, this is the difference between tens of
kilobytes per poll and a few hundred bytes.

If Deluge cannot be reached, the device is marked unavailable and the polling backs off, skipping
one more round for each consecutive failure, up to eight.

## Development

```bash
npm test
homey app validate --level publish
homey app install
```

App and driver artwork is generated from a single teardrop definition:

```bash
node tools/build-images.js
```

Version history is in [.homeychangelog.json](.homeychangelog.json).

## Disclaimer

This is a community project. It is not made by, affiliated with or endorsed by the Deluge project.
Product names and logos belong to their owners and are used only to show what the app
works with. The Homey logo is a trademark of Athom B.V.

## License

MIT, see [LICENSE](LICENSE).

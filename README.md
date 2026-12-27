# Deluge for Homey

Monitor and control a [Deluge](https://deluge-torrent.org/) BitTorrent client from Homey.

The app talks to the **Deluge Web UI** over its JSON-RPC endpoint (`/json`, port 8112 by default),
so no plugins or extra services are needed on the Deluge side — just `deluge-web` running, connected
to a `deluged` daemon, and reachable from Homey on your LAN. No runtime dependencies.

## Install

Test version in the Homey App Store:
<https://homey.app/a/com.thomastorp.deluge/test/>

## Screenshot

The numbers are sample values.

<p>
  <a href="docs/screenshots/device.png"><img src="docs/screenshots/device.png" alt="Deluge device in Homey" width="250"></a>
</p>

## Setup

1. Make sure `deluge-web` is running and connected to a `deluged` daemon.
2. In Homey, add the device **Deluge → Deluge server**.
3. Enter the host, port (8112), and the Web UI password (the default is `deluge`).

Host, port, HTTPS, password and the update interval can all be changed later under the device's
settings. Changing any connection setting is verified against Deluge before it is saved.

## What the device shows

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

**Triggers** — a torrent finished downloading, a torrent was added, a torrent was removed,
downloading started, downloading stopped, transfer speed changed.

**Conditions** — is downloading, is paused, download speed above, upload speed above,
number of torrents above, free space below.

**Actions** — add a torrent (magnet link or `.torrent` URL), add a torrent to a folder,
pause all, resume all, pause a torrent, resume a torrent, force recheck a torrent,
remove a torrent (keeping or deleting the files), set speed limits.

## Polling

Every update asks Deluge for the session rates, the free space, and the number of torrents per
state. The counts come from `core.get_filter_tree`, which is a single small response no matter how
many torrents you have — asking for the status of every torrent is many times larger.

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

## License

MIT, see [LICENSE](LICENSE).

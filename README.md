# Deluge for Homey

Monitor and control a [Deluge](https://deluge-torrent.org/) BitTorrent client from Homey.

The app talks to the **Deluge Web UI** over its JSON-RPC endpoint (`/json`, port 8112 by default),
so no plugins or extra services are needed on the Deluge side — just `deluge-web` running and
reachable from Homey on your LAN.

## Setup

1. Make sure `deluge-web` is running and reachable, and that it is connected to a `deluged` daemon.
2. In Homey, add the device **Deluge → Deluge server**.
3. Enter the host, port (8112), and the Web UI password (the default is `deluge`).

Everything can be changed later under the device's Advanced settings, including how often
Homey polls Deluge for new values.

## What the device shows

| Capability | Description |
| --- | --- |
| Paused | Toggle that pauses/resumes all torrents |
| Download speed | Payload download rate in MB/s |
| Upload speed | Payload upload rate in MB/s |
| Downloading | Number of torrents in the *Downloading* state |
| Seeding | Number of torrents in the *Seeding* state |
| Torrents | Total number of torrents |
| Free space | Free space on the Deluge download volume, in GB |

All values are logged to Insights.

## Flow cards

**Triggers** — a torrent finished downloading, a torrent was added, a torrent was removed,
downloading started, downloading stopped, transfer speed changed.

**Conditions** — is downloading, is paused, download speed above, upload speed above,
number of torrents above, free space below.

**Actions** — add a torrent (magnet link or `.torrent` URL), pause all, resume all,
pause a torrent, resume a torrent, remove a torrent (keeping or deleting the files),
set speed limits.

## Development

```bash
npm install -g homey
homey app validate --level publish
homey app run --remote
```

## License

MIT

Monitor and control your Deluge BitTorrent client from Homey.

The app connects to the Deluge Web UI over its local JSON-RPC endpoint, so nothing extra needs to be installed on the Deluge side. Just make sure deluge-web is running, connected to a deluged daemon, and reachable from Homey on your network.

WHAT YOU GET

Add a "Deluge server" device with the host, port (8112 by default) and your Web UI password, and the device page gives you:

- Buttons to pause and resume all torrents
- Download speed and upload speed in MB/s
- Number of downloading, seeding and total torrents
- Free space on the download volume
- Whether everything is currently paused

Every value is logged to Insights, so you can graph your traffic over time.

FLOWS

Triggers: a torrent finished downloading, a torrent was added, a torrent was removed, downloading started, downloading stopped, transfer speed changed. The torrent cards give you the name and size as tags.

Conditions: is downloading, is paused, download speed above, upload speed above, number of torrents above, free space below.

Actions: add a torrent from a magnet link or a .torrent URL, add a torrent straight into a chosen folder, pause all, resume all, pause a single torrent, resume a single torrent, force a recheck, remove a torrent with or without its files, and set the download and upload speed limits.

BUILT FOR BIG LIBRARIES

Torrent counts are read from Deluge's filter tree, which stays small whether you have ten torrents or a thousand. The full torrent list is only fetched when you actually have a Flow that reacts to individual torrents.

SETTINGS

Host, port, HTTPS and password can all be changed later under the device settings, along with how often Homey polls Deluge for new values. The connection is verified before new settings are saved.

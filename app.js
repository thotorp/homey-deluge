'use strict';

const Homey = require('homey');

class DelugeApp extends Homey.App {

  async onInit() {
    this._registerConditions();
    this._registerActions();
    this.log('Deluge-appen er startet');
  }

  _registerConditions() {
    const flow = this.homey.flow;

    flow.getConditionCard('is_downloading')
      .registerRunListener(async args => args.device.getCapabilityValue('deluge_torrents_downloading') > 0);

    flow.getConditionCard('is_paused')
      .registerRunListener(async args => args.device.getCapabilityValue('deluge_paused') === true);

    flow.getConditionCard('download_speed_above')
      .registerRunListener(async args => args.device.getCapabilityValue('deluge_download_speed') > args.speed);

    flow.getConditionCard('upload_speed_above')
      .registerRunListener(async args => args.device.getCapabilityValue('deluge_upload_speed') > args.speed);

    flow.getConditionCard('torrents_above')
      .registerRunListener(async args => {
        const capability = {
          total: 'deluge_torrents_total',
          downloading: 'deluge_torrents_downloading',
          seeding: 'deluge_torrents_seeding',
        }[args.state];
        return args.device.getCapabilityValue(capability) > args.count;
      });

    flow.getConditionCard('free_space_below')
      .registerRunListener(async args => {
        const free = args.device.getCapabilityValue('deluge_free_space');
        // Deluge kan svare uten ledig plass (f.eks. eldre daemon); da vet vi ikke,
        // og en betingelse vi ikke kan svare på skal være usann.
        if (typeof free !== 'number') return false;
        return free < args.space;
      });
  }

  _registerActions() {
    const flow = this.homey.flow;

    flow.getActionCard('add_torrent')
      .registerRunListener(async args => args.device.addTorrent(args.uri));

    flow.getActionCard('pause_all')
      .registerRunListener(async args => args.device.pauseAll());

    flow.getActionCard('resume_all')
      .registerRunListener(async args => args.device.resumeAll());

    const pauseTorrent = flow.getActionCard('pause_torrent');
    pauseTorrent.registerRunListener(async args => args.device.pauseTorrent(args.torrent.id));
    pauseTorrent.registerArgumentAutocompleteListener('torrent',
      async (query, args) => args.device.getTorrentAutocomplete(query));

    const resumeTorrent = flow.getActionCard('resume_torrent');
    resumeTorrent.registerRunListener(async args => args.device.resumeTorrent(args.torrent.id));
    resumeTorrent.registerArgumentAutocompleteListener('torrent',
      async (query, args) => args.device.getTorrentAutocomplete(query));

    const removeTorrent = flow.getActionCard('remove_torrent');
    removeTorrent.registerRunListener(async args => args.device.removeTorrent(args.torrent.id, args.data === 'delete'));
    removeTorrent.registerArgumentAutocompleteListener('torrent',
      async (query, args) => args.device.getTorrentAutocomplete(query));

    flow.getActionCard('set_speed_limits')
      .registerRunListener(async args => args.device.setSpeedLimits(args.download, args.upload));
  }

}

module.exports = DelugeApp;

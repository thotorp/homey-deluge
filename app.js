'use strict';

const Homey = require('homey');

class DelugeApp extends Homey.App {

  async onInit() {
    this._registerConditions();
    this._registerActions();
    this.log('Deluge app started');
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
        // Deluge can respond without free space (e.g. an older daemon); then we do not know,
        // and a condition we cannot answer should be false.
        if (typeof free !== 'number') return false;
        return free < args.space;
      });
  }

  _registerActions() {
    const flow = this.homey.flow;

    flow.getActionCard('add_torrent')
      .registerRunListener(async args => args.device.addTorrent(args.uri));

    flow.getActionCard('add_torrent_to_folder')
      .registerRunListener(async args => args.device.addTorrent(args.uri, {
        download_location: args.folder,
      }));

    flow.getActionCard('pause_all')
      .registerRunListener(async args => args.device.pauseAll());

    flow.getActionCard('resume_all')
      .registerRunListener(async args => args.device.resumeAll());

    // The cards that target one specific torrent share the autocomplete listener.
    const perTorrent = [
      ['pause_torrent', (device, args) => device.pauseTorrent(args.torrent.id)],
      ['resume_torrent', (device, args) => device.resumeTorrent(args.torrent.id)],
      ['recheck_torrent', (device, args) => device.recheckTorrent(args.torrent.id)],
      ['remove_torrent', (device, args) => device.removeTorrent(args.torrent.id, args.data === 'delete')],
    ];

    for (const [id, run] of perTorrent) {
      const card = flow.getActionCard(id);
      card.registerRunListener(async args => run(args.device, args));
      card.registerArgumentAutocompleteListener('torrent',
        async (query, args) => args.device.getTorrentAutocomplete(query));
    }

    flow.getActionCard('set_speed_limits')
      .registerRunListener(async args => args.device.setSpeedLimits(args.download, args.upload));
  }

}

module.exports = DelugeApp;

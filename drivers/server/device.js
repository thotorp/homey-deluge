'use strict';

const Homey = require('homey');
const { DelugeClient, countStates } = require('../../lib/deluge');

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;

// After a failed round we skip the following rounds, one more for each failure,
// up to this cap. With a 15 second interval this keeps the network quiet while
// Deluge is down, without it taking long to come back.
const MAX_BACKOFF_ROUNDS = 8;

class DelugeDevice extends Homey.Device {

  async onInit() {
    await this._migrateCapabilities();

    // The previous round of torrents, as id -> { name, size, finished }.
    // Used to derive added / removed / finished.
    this._torrents = null;
    this._firstPoll = true;
    this._polling = false;
    this._failures = 0;
    this._skipRounds = 0;

    // Until we know better we fetch the whole torrent list. See _refreshCardUsage.
    this._needsTorrentDetail = true;

    this._triggers = {
      finished: this.homey.flow.getDeviceTriggerCard('torrent_finished'),
      added: this.homey.flow.getDeviceTriggerCard('torrent_added'),
      removed: this.homey.flow.getDeviceTriggerCard('torrent_removed'),
      downloadingStarted: this.homey.flow.getDeviceTriggerCard('downloading_started'),
      downloadingStopped: this.homey.flow.getDeviceTriggerCard('downloading_stopped'),
      speedChanged: this.homey.flow.getDeviceTriggerCard('speed_changed'),
    };

    this.registerCapabilityListener('deluge_pause_all', async () => this.pauseAll());
    this.registerCapabilityListener('deluge_resume_all', async () => this.resumeAll());

    // deluge_paused was a toggle up to 1.0.2 and is now a pure state.
    // Devices added before that still have the settable version lying around,
    // so the listener stays in place to avoid "Missing Capability Listener"
    // if someone presses the old toggle.
    this.registerCapabilityListener('deluge_paused', async value => {
      if (value) await this.pauseAll();
      else await this.resumeAll();
    });

    this._watchCardUsage();
    this._buildClient();
    this._startPolling();
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.some(key => ['host', 'port', 'password', 'ssl'].includes(key))) {
      // Test the new values before they are allowed to be saved. If we throw here,
      // Homey rejects the change and shows the error to the user.
      const probe = new DelugeClient({
        host: newSettings.host,
        port: newSettings.port,
        password: newSettings.password,
        ssl: newSettings.ssl,
      });
      try {
        await probe.login();
        await probe.getRates();
      } catch (err) {
        throw new Error(this._translate(err));
      }
    }

    // onSettings runs before the values are saved, so we rebuild the client
    // shortly afterwards: getSettings() then reads the new values.
    this.homey.setTimeout(() => {
      this._buildClient();
      this._startPolling();
    }, 500);
  }

  async onDeleted() {
    this._stopPolling();
  }

  /**
   * New capabilities in the manifest are not added to devices that are already
   * paired: they have to be added explicitly. Runs before the listeners are registered.
   */
  async _migrateCapabilities() {
    for (const capability of ['deluge_pause_all', 'deluge_resume_all']) {
      if (this.hasCapability(capability)) continue;
      await this.addCapability(capability).catch(this.error);
    }
  }

  // ------------------------------------------------------------ Connection

  _buildClient() {
    const { host, port, password, ssl } = this.getSettings();
    this.client = new DelugeClient({ host, port, password, ssl });
  }

  /** Translates a DelugeError into the user's language. */
  _translate(err) {
    if (err && err.token) return this.homey.__(err.token, err.tags);
    return (err && err.message) || String(err);
  }

  _startPolling() {
    this._stopPolling();
    const seconds = Number(this.getSetting('poll_interval')) || 15;
    this._failures = 0;
    this._skipRounds = 0;
    this._poll().catch(this.error);
    this._pollTimer = this.homey.setInterval(() => this._poll().catch(this.error), seconds * 1000);
  }

  _stopPolling() {
    if (this._pollTimer) {
      this.homey.clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  // --------------------------------------------------------- Card usage

  /**
   * Fetching the status of every single torrent is by far the most expensive call:
   * with a few hundred torrents it is tens of kilobytes of JSON each round. It is
   * only needed for the triggers that deal with individual torrents, so we ask
   * Homey whether any flows use them at all, and skip the call if none do.
   */
  _watchCardUsage() {
    const cards = [this._triggers.added, this._triggers.removed, this._triggers.finished];
    for (const card of cards) card.on('update', () => this._refreshCardUsage().catch(this.error));
    this._refreshCardUsage().catch(this.error);
  }

  async _refreshCardUsage() {
    const cards = [this._triggers.added, this._triggers.removed, this._triggers.finished];

    try {
      const counts = await Promise.all(cards.map(card => card.getArgumentValues(this)));
      const inUse = counts.some(values => values.length > 0);
      if (inUse !== this._needsTorrentDetail) {
        this.log(inUse
          ? 'Flows use the torrent triggers, fetching the full torrent list'
          : 'No flows use the torrent triggers, fetching counts only');
      }
      this._needsTorrentDetail = inUse;
      if (!inUse) this._torrents = null;
    } catch (err) {
      // If we cannot find out, we do the work. The wrong way to be wrong.
      this._needsTorrentDetail = true;
    }
  }

  // ------------------------------------------------------------- Polling

  async _poll() {
    // A slow Deluge must not let rounds pile up on top of each other.
    if (this._polling) return;
    if (this._skipRounds > 0) {
      this._skipRounds--;
      return;
    }

    this._polling = true;
    try {
      await this._pollOnce();
      this._failures = 0;
      if (!this.getAvailable()) await this.setAvailable().catch(this.error);
    } catch (err) {
      this._failures++;
      this._skipRounds = Math.min(this._failures, MAX_BACKOFF_ROUNDS);
      this.error('Could not fetch status from Deluge:', err.message);
      await this.setUnavailable(this._translate(err)).catch(this.error);
    } finally {
      this._polling = false;
    }
  }

  async _pollOnce() {
    const rates = await this.client.getRates();
    const freeSpace = await this.client.getFreeSpace().catch(() => null);

    // If we need the torrent list anyway, we count the states from it instead
    // of also asking for the filter tree.
    let torrents = null;
    let counts;
    if (this._needsTorrentDetail) {
      torrents = await this.client.getTorrents();
      counts = countStates(Object.values(torrents));
    } else {
      counts = await this.client.getCounts();
    }

    const download = rates.download / BYTES_PER_MB;
    const upload = rates.upload / BYTES_PER_MB;

    const previousDownloading = this.getCapabilityValue('deluge_torrents_downloading');
    const previousDownload = this.getCapabilityValue('deluge_download_speed');
    const previousUpload = this.getCapabilityValue('deluge_upload_speed');

    await this._set('deluge_download_speed', round(download, 2));
    await this._set('deluge_upload_speed', round(upload, 2));
    await this._set('deluge_torrents_total', counts.total);
    await this._set('deluge_torrents_downloading', counts.downloading);
    await this._set('deluge_torrents_seeding', counts.seeding);
    await this._set('deluge_paused', counts.total > 0 && counts.paused === counts.total);
    if (freeSpace !== null) await this._set('deluge_free_space', round(freeSpace / BYTES_PER_GB, 1));

    if (torrents) await this._triggerTorrentChanges(torrents);

    if (!this._firstPoll) {
      if (previousDownloading === 0 && counts.downloading > 0) {
        await this._triggers.downloadingStarted.trigger(this).catch(this.error);
      }
      if (previousDownloading > 0 && counts.downloading === 0) {
        await this._triggers.downloadingStopped.trigger(this).catch(this.error);
      }
      if (round(download, 2) !== previousDownload || round(upload, 2) !== previousUpload) {
        await this._triggers.speedChanged.trigger(this, {
          download: round(download, 2),
          upload: round(upload, 2),
        }).catch(this.error);
      }
    }

    this._firstPoll = false;
  }

  /**
   * Compares this round with the previous one and fires the cards for added,
   * removed and finished. The first round only builds the baseline, otherwise
   * all existing torrents would be reported as new.
   */
  async _triggerTorrentChanges(torrents) {
    const current = new Map();
    for (const [id, torrent] of Object.entries(torrents)) {
      current.set(id, {
        name: torrent.name,
        size: round((torrent.total_size || 0) / BYTES_PER_GB, 2),
        finished: Boolean(torrent.is_finished),
      });
    }

    const previous = this._torrents;
    this._torrents = current;
    if (previous === null) return;

    for (const [id, torrent] of current) {
      const before = previous.get(id);
      if (!before) {
        await this._triggers.added.trigger(this, { name: torrent.name, size: torrent.size }).catch(this.error);
        // A torrent that is already finished when it appears (e.g. added with
        // existing files) should not also report "finished".
        continue;
      }
      if (!before.finished && torrent.finished) {
        await this._triggers.finished.trigger(this, { name: torrent.name, size: torrent.size }).catch(this.error);
      }
    }

    for (const [id, torrent] of previous) {
      if (!current.has(id)) {
        await this._triggers.removed.trigger(this, { name: torrent.name }).catch(this.error);
      }
    }
  }

  async _set(capability, value) {
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch(this.error);
  }

  // -------------------------------------------------------- Flow actions

  /** Runs a call and translates the error before it reaches the user. */
  async _run(work) {
    try {
      return await work();
    } catch (err) {
      throw new Error(this._translate(err));
    }
  }

  async addTorrent(uri, options = {}) {
    await this._run(() => this.client.add(uri, options));
    // Fetch fresh values right away so the counters and triggers do not wait
    // for the next poll round.
    await this._poll();
  }

  async pauseAll() {
    await this._run(() => this.client.pauseAll());
    await this._set('deluge_paused', true);
  }

  async resumeAll() {
    await this._run(() => this.client.resumeAll());
    await this._set('deluge_paused', false);
  }

  async pauseTorrent(id) {
    await this._run(() => this.client.pauseTorrent(id));
  }

  async resumeTorrent(id) {
    await this._run(() => this.client.resumeTorrent(id));
  }

  async recheckTorrent(id) {
    await this._run(() => this.client.recheckTorrent(id));
  }

  async removeTorrent(id, removeData) {
    await this._run(() => this.client.removeTorrent(id, removeData));
    await this._poll();
  }

  async setSpeedLimits(download, upload) {
    await this._run(() => this.client.setSpeedLimits({ download, upload }));
  }

  /**
   * Fills the autocomplete fields in the flow cards with torrents from Deluge.
   */
  async getTorrentAutocomplete(query) {
    const torrents = await this._run(() =>
      this.client.call('core.get_torrents_status', [{}, ['name', 'state', 'progress']]));
    const search = String(query || '').toLowerCase();

    return Object.entries(torrents || {})
      .map(([id, torrent]) => ({
        id,
        name: torrent.name,
        description: `${torrent.state} — ${Math.round(torrent.progress)}%`,
      }))
      .filter(item => item.name.toLowerCase().includes(search))
      .sort((a, b) => a.name.localeCompare(b.name))
      // Homey shows a handful at a time, and a few hundred hits is just slow.
      .slice(0, 50);
  }

}

function round(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

module.exports = DelugeDevice;

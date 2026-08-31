'use strict';

const Homey = require('homey');
const { DelugeClient } = require('../../lib/deluge');

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;

class DelugeDevice extends Homey.Device {

  async onInit() {
    await this._migrateCapabilities();

    // Forrige runde med torrents, som id -> { name, size, finished }.
    // Brukes til å utlede lagt til / fjernet / fullført.
    this._torrents = null;
    this._firstPoll = true;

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

    // deluge_paused var en bryter fram til 1.0.2 og er nå en ren tilstand.
    // Enheter som ble lagt til før det har fortsatt den settbare utgaven
    // liggende, så lytteren blir stående for å unngå «Missing Capability
    // Listener» hvis noen trykker på den gamle bryteren.
    this.registerCapabilityListener('deluge_paused', async value => {
      if (value) await this.pauseAll();
      else await this.resumeAll();
    });

    this._buildClient();
    this._startPolling();
  }

  async onSettings({ changedKeys }) {
    // Bygg klienten på nytt hvis noe med tilkoblingen er endret, og start
    // pollingen på nytt hvis intervallet er endret. onSettings kjører før de
    // nye verdiene er lagret, så vi venter et øyeblikksbilde med setTimeout.
    this.homey.setTimeout(() => {
      if (changedKeys.some(key => ['host', 'port', 'password', 'ssl'].includes(key))) {
        this._buildClient();
      }
      this._startPolling();
    }, 500);
  }

  async onDeleted() {
    this._stopPolling();
  }

  /**
   * Nye kapabiliteter i manifestet blir ikke lagt til på enheter som allerede
   * er paret — de må legges til eksplisitt. Kjøres før lytterne registreres.
   */
  async _migrateCapabilities() {
    for (const capability of ['deluge_pause_all', 'deluge_resume_all']) {
      if (this.hasCapability(capability)) continue;
      await this.addCapability(capability).catch(this.error);
    }
  }

  // ------------------------------------------------------------ Tilkobling

  _buildClient() {
    const { host, port, password, ssl } = this.getSettings();
    this.client = new DelugeClient({ host, port, password, ssl });
  }

  _startPolling() {
    this._stopPolling();
    const seconds = Number(this.getSetting('poll_interval')) || 15;
    this._poll().catch(this.error);
    this._pollTimer = this.homey.setInterval(() => this._poll().catch(this.error), seconds * 1000);
  }

  _stopPolling() {
    if (this._pollTimer) {
      this.homey.clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  // ------------------------------------------------------------- Polling

  async _poll() {
    let snapshot;
    try {
      snapshot = await this.client.getSnapshot();
    } catch (err) {
      this.error('Klarte ikke å hente status fra Deluge:', err.message);
      await this.setUnavailable(this.homey.__('error.unreachable')).catch(this.error);
      return;
    }

    if (!this.getAvailable()) await this.setAvailable().catch(this.error);

    const torrents = snapshot.torrents || {};
    const ids = Object.keys(torrents);

    let downloading = 0;
    let seeding = 0;
    let allPaused = ids.length > 0;

    for (const id of ids) {
      const state = torrents[id].state;
      if (state === 'Downloading') downloading++;
      if (state === 'Seeding') seeding++;
      if (state !== 'Paused') allPaused = false;
    }

    // Deluge oppgir både total og payload; payload er den brukeren kjenner igjen
    // fra klienten, siden den utelater protokolloverhead.
    const download = (snapshot.status.payload_download_rate ?? snapshot.status.download_rate ?? 0) / BYTES_PER_MB;
    const upload = (snapshot.status.payload_upload_rate ?? snapshot.status.upload_rate ?? 0) / BYTES_PER_MB;

    const previousDownloading = this.getCapabilityValue('deluge_torrents_downloading');
    const previousDownload = this.getCapabilityValue('deluge_download_speed');
    const previousUpload = this.getCapabilityValue('deluge_upload_speed');

    await this._set('deluge_download_speed', Math.round(download * 100) / 100);
    await this._set('deluge_upload_speed', Math.round(upload * 100) / 100);
    await this._set('deluge_torrents_total', ids.length);
    await this._set('deluge_torrents_downloading', downloading);
    await this._set('deluge_torrents_seeding', seeding);
    await this._set('deluge_paused', allPaused);
    if (snapshot.freeSpace !== null) {
      await this._set('deluge_free_space', Math.round((snapshot.freeSpace / BYTES_PER_GB) * 10) / 10);
    }

    await this._triggerTorrentChanges(torrents);

    if (!this._firstPoll) {
      if (previousDownloading === 0 && downloading > 0) {
        await this._triggers.downloadingStarted.trigger(this).catch(this.error);
      }
      if (previousDownloading > 0 && downloading === 0) {
        await this._triggers.downloadingStopped.trigger(this).catch(this.error);
      }
      const speedChanged = Math.round(download * 100) !== Math.round(previousDownload * 100)
        || Math.round(upload * 100) !== Math.round(previousUpload * 100);
      if (speedChanged) {
        await this._triggers.speedChanged.trigger(this, {
          download: Math.round(download * 100) / 100,
          upload: Math.round(upload * 100) / 100,
        }).catch(this.error);
      }
    }

    this._firstPoll = false;
  }

  /**
   * Sammenligner denne runden med forrige og fyrer av kortene for lagt til,
   * fjernet og fullført. Første runde bygger bare opp utgangspunktet, ellers
   * hadde alle eksisterende torrents blitt meldt som nye.
   */
  async _triggerTorrentChanges(torrents) {
    const current = new Map();
    for (const [id, torrent] of Object.entries(torrents)) {
      current.set(id, {
        name: torrent.name,
        size: Math.round(((torrent.total_size || 0) / BYTES_PER_GB) * 100) / 100,
        finished: Boolean(torrent.is_finished) || torrent.progress >= 100,
      });
    }

    const previous = this._torrents;
    this._torrents = current;
    if (previous === null) return;

    for (const [id, torrent] of current) {
      const before = previous.get(id);
      if (!before) {
        await this._triggers.added.trigger(this, { name: torrent.name, size: torrent.size }).catch(this.error);
        // Et torrent som allerede er ferdig når det dukker opp (f.eks. lagt til
        // med eksisterende filer) skal ikke også melde "fullført".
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

  // -------------------------------------------------------- Flow-handlinger

  async addTorrent(uri) {
    await this.client.add(uri);
    // Hent friske verdier med én gang så tellerne og triggerne ikke venter
    // på neste pollrunde.
    await this._poll();
  }

  async pauseAll() {
    await this.client.pauseAll();
    await this._set('deluge_paused', true);
  }

  async resumeAll() {
    await this.client.resumeAll();
    await this._set('deluge_paused', false);
  }

  async pauseTorrent(id) {
    await this.client.pauseTorrent(id);
  }

  async resumeTorrent(id) {
    await this.client.resumeTorrent(id);
  }

  async removeTorrent(id, removeData) {
    await this.client.removeTorrent(id, removeData);
    await this._poll();
  }

  async setSpeedLimits(download, upload) {
    await this.client.setSpeedLimits({ download, upload });
  }

  /**
   * Fyller autocomplete-feltene i flow-kortene med torrents fra Deluge.
   */
  async getTorrentAutocomplete(query) {
    const torrents = await this.client.call('core.get_torrents_status', [{}, ['name', 'state', 'progress']]);
    const search = String(query || '').toLowerCase();

    return Object.entries(torrents || {})
      .map(([id, torrent]) => ({
        id,
        name: torrent.name,
        description: `${torrent.state} — ${Math.round(torrent.progress)}%`,
      }))
      .filter(item => item.name.toLowerCase().includes(search))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

}

module.exports = DelugeDevice;

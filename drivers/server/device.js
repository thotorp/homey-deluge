'use strict';

const Homey = require('homey');
const { DelugeClient, countStates } = require('../../lib/deluge');

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;

// Etter en mislykket runde hopper vi over de neste rundene, én flere for hver
// gang, opp til dette taket. Med 15 sekunders intervall gir det ro på nettet
// når Deluge er nede, uten at det tar lang tid å komme tilbake.
const MAX_BACKOFF_ROUNDS = 8;

class DelugeDevice extends Homey.Device {

  async onInit() {
    await this._migrateCapabilities();

    // Forrige runde med torrents, som id -> { name, size, finished }.
    // Brukes til å utlede lagt til / fjernet / fullført.
    this._torrents = null;
    this._firstPoll = true;
    this._polling = false;
    this._failures = 0;
    this._skipRounds = 0;

    // Fram til vi vet bedre henter vi hele torrentlista. Se _refreshCardUsage.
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

    // deluge_paused var en bryter fram til 1.0.2 og er nå en ren tilstand.
    // Enheter som ble lagt til før det har fortsatt den settbare utgaven
    // liggende, så lytteren blir stående for å unngå «Missing Capability
    // Listener» hvis noen trykker på den gamle bryteren.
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
      // Test de nye verdiene før de får lov til å bli lagret. Kaster vi her,
      // avviser Homey endringen og viser feilen til brukeren.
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

    // onSettings kjører før verdiene er lagret, så vi bygger klienten på nytt
    // like etterpå — da leser getSettings() de nye verdiene.
    this.homey.setTimeout(() => {
      this._buildClient();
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

  /** Oversetter en DelugeError til brukerens språk. */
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

  // --------------------------------------------------------- Kortbruk

  /**
   * Å hente status for hver enkelt torrent er det klart dyreste kallet — med
   * noen hundre torrents blir det titalls kilobyte JSON hver runde. Det
   * trengs bare for triggerne som handler om enkelttorrents, så vi spør
   * Homey om noen flows i det hele tatt bruker dem, og hopper over kallet
   * hvis ingen gjør det.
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
          ? 'Flows bruker torrent-triggerne — henter full torrentliste'
          : 'Ingen flows bruker torrent-triggerne — henter bare tellere');
      }
      this._needsTorrentDetail = inUse;
      if (!inUse) this._torrents = null;
    } catch (err) {
      // Klarer vi ikke å finne det ut, gjør vi jobben. Feil vei å ta feil på.
      this._needsTorrentDetail = true;
    }
  }

  // ------------------------------------------------------------- Polling

  async _poll() {
    // En treg Deluge må ikke få runder til å hope seg opp oppå hverandre.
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
      this.error('Klarte ikke å hente status fra Deluge:', err.message);
      await this.setUnavailable(this._translate(err)).catch(this.error);
    } finally {
      this._polling = false;
    }
  }

  async _pollOnce() {
    const rates = await this.client.getRates();
    const freeSpace = await this.client.getFreeSpace().catch(() => null);

    // Trenger vi torrentlista uansett, teller vi tilstandene fra den i stedet
    // for å be om filtertreet i tillegg.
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
   * Sammenligner denne runden med forrige og fyrer av kortene for lagt til,
   * fjernet og fullført. Første runde bygger bare opp utgangspunktet, ellers
   * hadde alle eksisterende torrents blitt meldt som nye.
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
        // Et torrent som allerede er ferdig når det dukker opp (f.eks. lagt til
        // med eksisterende filer) skal ikke også melde «fullført».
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

  /** Kjører et kall og oversetter feilen før den når brukeren. */
  async _run(work) {
    try {
      return await work();
    } catch (err) {
      throw new Error(this._translate(err));
    }
  }

  async addTorrent(uri, options = {}) {
    await this._run(() => this.client.add(uri, options));
    // Hent friske verdier med én gang så tellerne og triggerne ikke venter
    // på neste pollrunde.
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
   * Fyller autocomplete-feltene i flow-kortene med torrents fra Deluge.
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
      // Homey viser en håndfull av gangen, og noen hundre treff er bare tregt.
      .slice(0, 50);
  }

}

function round(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

module.exports = DelugeDevice;

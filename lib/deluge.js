'use strict';

// Minimal klient for Deluge sitt Web UI JSON-RPC-endepunkt (/json).
//
// Vi bruker Node sine innebygde http/https-moduler i stedet for node-fetch:
// da slipper vi en avhengighet, og vi får full kontroll på både session-
// cookien og selvsignerte sertifikater (deluge-web med SSL på bruker som
// regel et selvsignert sertifikat).

const http = require('node:http');
const https = require('node:https');

class DelugeError extends Error {

  constructor(message, code) {
    super(message);
    this.name = 'DelugeError';
    this.code = code;
  }

}

class DelugeClient {

  /**
   * @param {object} opts
   * @param {string} opts.host      IP eller vertsnavn til deluge-web
   * @param {number} opts.port      Port, normalt 8112
   * @param {string} opts.password  Web UI-passordet (standard: "deluge")
   * @param {boolean} [opts.ssl]    true hvis deluge-web kjører https
   * @param {string} [opts.path]    Sti til JSON-endepunktet, normalt /json
   * @param {number} [opts.timeout] Millisekunder før en forespørsel gis opp
   */
  constructor({ host, port = 8112, password, ssl = false, path = '/json', timeout = 10000 }) {
    this.host = host;
    this.port = Number(port);
    this.password = password;
    this.ssl = Boolean(ssl);
    this.path = path;
    this.timeout = timeout;

    this._id = 0;
    this._cookie = null;
    // Deluge 2 svarer med tomme resultater i stedet for feil når web-grensesnittet
    // ikke er koblet til daemonen, så vi må sjekke og koble til selv.
    this._daemonChecked = false;
  }

  get baseUrl() {
    return `${this.ssl ? 'https' : 'http'}://${this.host}:${this.port}${this.path}`;
  }

  /** Rå JSON-RPC-kall uten innlogging eller gjenforsøk. */
  _rpc(method, params = []) {
    const body = JSON.stringify({ method, params, id: ++this._id });
    const transport = this.ssl ? https : http;

    const options = {
      host: this.host,
      port: this.port,
      path: this.path,
      method: 'POST',
      timeout: this.timeout,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Accept: 'application/json',
      },
    };
    if (this._cookie) options.headers.Cookie = this._cookie;
    // Selvsignerte sertifikater er normen for deluge-web.
    if (this.ssl) options.rejectUnauthorized = false;

    return new Promise((resolve, reject) => {
      const req = transport.request(options, res => {
        const setCookie = res.headers['set-cookie'];
        if (setCookie && setCookie.length) {
          const session = setCookie
            .map(c => c.split(';')[0])
            .find(c => c.startsWith('_session_id='));
          if (session) this._cookie = session;
        }

        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');

          if (res.statusCode !== 200) {
            reject(new DelugeError(`HTTP ${res.statusCode} fra ${this.baseUrl}`, res.statusCode));
            return;
          }

          let json;
          try {
            json = JSON.parse(text);
          } catch (err) {
            reject(new DelugeError('Uventet svar fra Deluge (ikke JSON) — peker verten mot deluge-web?'));
            return;
          }

          if (json.error) {
            reject(new DelugeError(json.error.message || 'Ukjent Deluge-feil', json.error.code));
            return;
          }
          resolve(json.result);
        });
      });

      req.on('timeout', () => req.destroy(new DelugeError('Tidsavbrudd mot Deluge')));
      req.on('error', err => reject(err instanceof DelugeError ? err : new DelugeError(err.message)));
      req.write(body);
      req.end();
    });
  }

  /** Logger inn og oppretter en session. */
  async login() {
    this._cookie = null;
    const ok = await this._rpc('auth.login', [this.password]);
    if (ok !== true) throw new DelugeError('Feil passord til Deluge Web UI');
    this._daemonChecked = false;
    return true;
  }

  /**
   * Sørger for at web-grensesnittet faktisk er koblet til en deluged-daemon.
   * Uten dette returnerer core.*-kallene tomme objekter uten å feile.
   */
  async _ensureDaemon() {
    if (this._daemonChecked) return;
    const connected = await this._rpc('web.connected', []);
    if (!connected) {
      const hosts = await this._rpc('web.get_hosts', []);
      if (!hosts || !hosts.length) throw new DelugeError('Deluge Web UI har ingen daemon å koble til');
      // Hver oppføring er [id, host, port, brukernavn]; vi tar den første.
      await this._rpc('web.connect', [hosts[0][0]]);
    }
    this._daemonChecked = true;
  }

  /** JSON-RPC-kall med automatisk innlogging hvis sessionen er utløpt. */
  async call(method, params = [], { retry = true } = {}) {
    if (!this._cookie) await this.login();
    if (method.startsWith('core.')) await this._ensureDaemon();

    try {
      return await this._rpc(method, params);
    } catch (err) {
      // Kode 1 = "Not authenticated" i Deluge. Logg inn på nytt og prøv én gang til.
      const expired = err instanceof DelugeError && (err.code === 1 || /not authenticated/i.test(err.message));
      if (retry && expired) {
        await this.login();
        this._daemonChecked = false;
        if (method.startsWith('core.')) await this._ensureDaemon();
        return this._rpc(method, params);
      }
      throw err;
    }
  }

  // ------------------------------------------------------------- Lesing

  /**
   * Henter alt vi trenger for én oppdateringsrunde i ett jafs.
   * @returns {Promise<{status: object, torrents: object, freeSpace: number}>}
   */
  async getSnapshot() {
    const [status, torrents, freeSpace] = await Promise.all([
      this.call('core.get_session_status', [[
        'payload_download_rate',
        'payload_upload_rate',
        'download_rate',
        'upload_rate',
      ]]),
      this.call('core.get_torrents_status', [{}, [
        'name', 'state', 'progress', 'total_size', 'is_finished', 'save_path',
      ]]),
      this.call('core.get_free_space', []).catch(() => null),
    ]);

    return {
      status: status || {},
      torrents: torrents || {},
      freeSpace: typeof freeSpace === 'number' ? freeSpace : null,
    };
  }

  // ------------------------------------------------------------ Handling

  addMagnet(uri) {
    return this.call('core.add_torrent_magnet', [uri, {}]);
  }

  addUrl(url) {
    return this.call('core.add_torrent_url', [url, {}]);
  }

  /**
   * Legger til et torrent uansett om strengen er en magnetlenke eller en URL.
   */
  add(uri) {
    const value = String(uri).trim();
    if (value.startsWith('magnet:')) return this.addMagnet(value);
    if (/^https?:\/\//i.test(value)) return this.addUrl(value);
    throw new DelugeError('Torrenten må være en magnet:-lenke eller en http(s)-URL');
  }

  /** Pauser alle torrents. Kallet heter forskjellige ting i Deluge 1 og 2. */
  async pauseAll() {
    try {
      return await this.call('core.pause_session', []);
    } catch (err) {
      return this.call('core.pause_all_torrents', []);
    }
  }

  async resumeAll() {
    try {
      return await this.call('core.resume_session', []);
    } catch (err) {
      return this.call('core.resume_all_torrents', []);
    }
  }

  pauseTorrent(id) {
    return this.call('core.pause_torrent', [[id]]).catch(() => this.call('core.pause_torrent', [id]));
  }

  resumeTorrent(id) {
    return this.call('core.resume_torrent', [[id]]).catch(() => this.call('core.resume_torrent', [id]));
  }

  removeTorrent(id, removeData = false) {
    return this.call('core.remove_torrent', [id, Boolean(removeData)]);
  }

  /**
   * Setter fartsgrenser. Deluge regner i KiB/s, og -1 betyr ubegrenset.
   */
  setSpeedLimits({ download, upload }) {
    const config = {};
    if (download !== undefined && download !== null) config.max_download_speed = Number(download);
    if (upload !== undefined && upload !== null) config.max_upload_speed = Number(upload);
    if (!Object.keys(config).length) return Promise.resolve();
    return this.call('core.set_config', [config]);
  }

  getConfig(keys) {
    return this.call('core.get_config_values', [keys]);
  }

}

module.exports = { DelugeClient, DelugeError };

'use strict';

// Minimal klient for Deluge sitt Web UI JSON-RPC-endepunkt (/json).
//
// Vi bruker Node sine innebygde http/https-moduler i stedet for node-fetch:
// da slipper vi en avhengighet, og vi får full kontroll på både session-
// cookien og selvsignerte sertifikater (deluge-web med SSL på bruker som
// regel et selvsignert sertifikat).
//
// Feilmeldinger bærer en `token` som peker inn i locales/, slik at teksten
// brukeren ser oversettes ved grensesnittet i stedet for å ligge hardkodet
// her. `message` er en engelsk reserve for logging.

const http = require('node:http');
const https = require('node:https');

class DelugeError extends Error {

  /**
   * @param {string} message         Engelsk tekst til loggen
   * @param {object} [opts]
   * @param {string} [opts.token]    Nøkkel i locales/, f.eks. "error.timeout"
   * @param {object} [opts.tags]     Innsettingsverdier til oversettelsen
   * @param {number} [opts.code]     JSON-RPC- eller HTTP-kode
   */
  constructor(message, { token, tags, code } = {}) {
    super(message);
    this.name = 'DelugeError';
    this.token = token;
    this.tags = tags;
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
    // Settes hvis daemonen ikke kan core.get_filter_tree, slik at vi ikke
    // prøver på nytt hver eneste runde.
    this._noFilterTree = false;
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
            reject(new DelugeError(`HTTP ${res.statusCode} from ${this.baseUrl}`, {
              token: 'error.http',
              tags: { code: res.statusCode },
              code: res.statusCode,
            }));
            return;
          }

          let json;
          try {
            json = JSON.parse(text);
          } catch (err) {
            reject(new DelugeError('Response was not JSON', { token: 'error.not_json' }));
            return;
          }

          if (json.error) {
            reject(new DelugeError(json.error.message || 'Unknown Deluge error', {
              token: 'error.rpc',
              tags: { message: json.error.message || 'unknown' },
              code: json.error.code,
            }));
            return;
          }
          resolve(json.result);
        });
      });

      req.on('timeout', () => req.destroy(new DelugeError('Request timed out', { token: 'error.timeout' })));
      req.on('error', err => reject(err instanceof DelugeError
        ? err
        : new DelugeError(err.message, { token: 'error.unreachable' })));
      req.write(body);
      req.end();
    });
  }

  /** Logger inn og oppretter en session. */
  async login() {
    this._cookie = null;
    const ok = await this._rpc('auth.login', [this.password]);
    if (ok !== true) throw new DelugeError('Wrong Web UI password', { token: 'error.bad_password' });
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
      if (!hosts || !hosts.length) {
        throw new DelugeError('Web UI has no daemon to connect to', { token: 'error.no_daemon' });
      }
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
      const expired = err instanceof DelugeError
        && (err.code === 1 || /not authenticated/i.test(err.message));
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
   * Overføringsfart i byte per sekund. Payload-tallene utelater
   * protokolloverhead og er de samme som Deluge selv viser.
   */
  async getRates() {
    const status = await this.call('core.get_session_status', [[
      'payload_download_rate',
      'payload_upload_rate',
      'download_rate',
      'upload_rate',
    ]]) || {};

    return {
      download: status.payload_download_rate ?? status.download_rate ?? 0,
      upload: status.payload_upload_rate ?? status.upload_rate ?? 0,
    };
  }

  /**
   * Antall torrents per tilstand, hentet fra filtertreet. Det er ett lite svar
   * uansett hvor mange torrents som ligger i Deluge, i motsetning til å hente
   * status for hver enkelt — som fort blir titalls kilobyte ved noen hundre.
   */
  async getCounts() {
    if (this._noFilterTree) return this._countsFromList();

    try {
      const tree = await this.call('core.get_filter_tree', [true, ['tracker_host', 'label', 'owner']]);
      const states = {};
      for (const entry of (tree && tree.state) || []) states[entry[0]] = entry[1];
      if (!('All' in states)) throw new DelugeError('Filter tree without All', { token: 'error.rpc' });

      return {
        total: states.All,
        downloading: states.Downloading || 0,
        seeding: states.Seeding || 0,
        paused: states.Paused || 0,
      };
    } catch (err) {
      // Eldre daemoner mangler kallet. Fall tilbake én gang, og husk det.
      this._noFilterTree = true;
      return this._countsFromList();
    }
  }

  async _countsFromList() {
    const torrents = await this.call('core.get_torrents_status', [{}, ['state']]) || {};
    return countStates(Object.values(torrents));
  }

  /**
   * Full liste med de feltene triggerne trenger. Kalles bare når enheten
   * faktisk har flows som bryr seg om enkelttorrents.
   */
  async getTorrents() {
    return await this.call('core.get_torrents_status', [{}, [
      'name', 'state', 'total_size', 'is_finished',
    ]]) || {};
  }

  async getFreeSpace() {
    const bytes = await this.call('core.get_free_space', []);
    return typeof bytes === 'number' ? bytes : null;
  }

  // ------------------------------------------------------------ Handling

  /**
   * Legger til et torrent uansett om strengen er en magnetlenke eller en URL.
   * @param {string} uri
   * @param {object} [options] Deluge-opsjoner, f.eks. { download_location }
   */
  add(uri, options = {}) {
    const value = String(uri || '').trim();
    if (value.startsWith('magnet:')) return this.call('core.add_torrent_magnet', [value, options]);
    if (/^https?:\/\//i.test(value)) return this.call('core.add_torrent_url', [value, options]);
    throw new DelugeError('Not a magnet link or http(s) URL', { token: 'error.invalid_uri' });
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

  // Deluge 2 tar en liste med id-er, Deluge 1 tar én id.
  pauseTorrent(id) {
    return this.call('core.pause_torrent', [[id]]).catch(() => this.call('core.pause_torrent', [id]));
  }

  resumeTorrent(id) {
    return this.call('core.resume_torrent', [[id]]).catch(() => this.call('core.resume_torrent', [id]));
  }

  removeTorrent(id, removeData = false) {
    return this.call('core.remove_torrent', [id, Boolean(removeData)]);
  }

  recheckTorrent(id) {
    return this.call('core.force_recheck', [[id]]).catch(() => this.call('core.force_recheck', [id]));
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

}

/** Teller tilstander i en liste med torrent-statuser. */
function countStates(list) {
  let downloading = 0;
  let seeding = 0;
  let paused = 0;

  for (const torrent of list) {
    if (torrent.state === 'Downloading') downloading++;
    else if (torrent.state === 'Seeding') seeding++;
    else if (torrent.state === 'Paused') paused++;
  }

  return { total: list.length, downloading, seeding, paused };
}

module.exports = { DelugeClient, DelugeError, countStates };

'use strict';

// Minimal client for Deluge's Web UI JSON-RPC endpoint (/json).
//
// We use Node's built-in http/https modules instead of node-fetch: that saves
// a dependency, and we get full control over both the session cookie and
// self-signed certificates (deluge-web with SSL enabled usually uses a
// self-signed certificate).
//
// Error messages carry a `token` that points into locales/, so that the text
// the user sees is translated at the interface instead of being hardcoded
// here. `message` is an English fallback for logging.

const http = require('node:http');
const https = require('node:https');

class DelugeError extends Error {

  /**
   * @param {string} message         English text for the log
   * @param {object} [opts]
   * @param {string} [opts.token]    Key in locales/, e.g. "error.timeout"
   * @param {object} [opts.tags]     Interpolation values for the translation
   * @param {number} [opts.code]     JSON-RPC or HTTP code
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
   * @param {string} opts.host      IP or hostname of deluge-web
   * @param {number} opts.port      Port, normally 8112
   * @param {string} opts.password  Web UI password (default: "deluge")
   * @param {boolean} [opts.ssl]    true if deluge-web runs https
   * @param {string} [opts.path]    Path to the JSON endpoint, normally /json
   * @param {number} [opts.timeout] Milliseconds before a request is given up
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
    // Deluge 2 responds with empty results instead of errors when the web interface
    // is not connected to the daemon, so we have to check and connect ourselves.
    this._daemonChecked = false;
    // Set if the daemon does not support core.get_filter_tree, so that we do not
    // retry every single round.
    this._noFilterTree = false;
  }

  get baseUrl() {
    return `${this.ssl ? 'https' : 'http'}://${this.host}:${this.port}${this.path}`;
  }

  /** Raw JSON-RPC call without login or retry. */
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
    // Self-signed certificates are the norm for deluge-web.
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

  /** Logs in and creates a session. */
  async login() {
    this._cookie = null;
    const ok = await this._rpc('auth.login', [this.password]);
    if (ok !== true) throw new DelugeError('Wrong Web UI password', { token: 'error.bad_password' });
    this._daemonChecked = false;
    return true;
  }

  /**
   * Makes sure the web interface is actually connected to a deluged daemon.
   * Without this, the core.* calls return empty objects without failing.
   */
  async _ensureDaemon() {
    if (this._daemonChecked) return;
    const connected = await this._rpc('web.connected', []);
    if (!connected) {
      const hosts = await this._rpc('web.get_hosts', []);
      if (!hosts || !hosts.length) {
        throw new DelugeError('Web UI has no daemon to connect to', { token: 'error.no_daemon' });
      }
      // Each entry is [id, host, port, username]; we take the first one.
      await this._rpc('web.connect', [hosts[0][0]]);
    }
    this._daemonChecked = true;
  }

  /** JSON-RPC call with automatic login if the session has expired. */
  async call(method, params = [], { retry = true } = {}) {
    if (!this._cookie) await this.login();
    if (method.startsWith('core.')) await this._ensureDaemon();

    try {
      return await this._rpc(method, params);
    } catch (err) {
      // Code 1 = "Not authenticated" in Deluge. Log in again and retry once.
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

  // ------------------------------------------------------------- Reading

  /**
   * Transfer rate in bytes per second. The payload figures exclude protocol
   * overhead and are the same ones Deluge itself shows.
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
   * Number of torrents per state, taken from the filter tree. It is one small response
   * no matter how many torrents Deluge holds, unlike fetching the status of each
   * one, which quickly becomes tens of kilobytes with a few hundred.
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
      // Older daemons lack the call. Fall back once, and remember it.
      this._noFilterTree = true;
      return this._countsFromList();
    }
  }

  async _countsFromList() {
    const torrents = await this.call('core.get_torrents_status', [{}, ['state']]) || {};
    return countStates(Object.values(torrents));
  }

  /**
   * Full list with the fields the triggers need. Only called when the device
   * actually has flows that care about individual torrents.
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

  // ------------------------------------------------------------ Actions

  /**
   * Adds a torrent whether the string is a magnet link or a URL.
   * @param {string} uri
   * @param {object} [options] Deluge options, e.g. { download_location }
   */
  add(uri, options = {}) {
    const value = String(uri || '').trim();
    if (value.startsWith('magnet:')) return this.call('core.add_torrent_magnet', [value, options]);
    if (/^https?:\/\//i.test(value)) return this.call('core.add_torrent_url', [value, options]);
    throw new DelugeError('Not a magnet link or http(s) URL', { token: 'error.invalid_uri' });
  }

  /** Pauses all torrents. The call has different names in Deluge 1 and 2. */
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

  // Deluge 2 takes a list of ids, Deluge 1 takes a single id.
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
   * Sets speed limits. Deluge counts in KiB/s, and -1 means unlimited.
   */
  setSpeedLimits({ download, upload }) {
    const config = {};
    if (download !== undefined && download !== null) config.max_download_speed = Number(download);
    if (upload !== undefined && upload !== null) config.max_upload_speed = Number(upload);
    if (!Object.keys(config).length) return Promise.resolve();
    return this.call('core.set_config', [config]);
  }

}

/** Counts states in a list of torrent statuses. */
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

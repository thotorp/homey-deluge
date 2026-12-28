'use strict';

const Homey = require('homey');
const { DelugeClient } = require('../../lib/deluge');

class DelugeDriver extends Homey.Driver {

  async onInit() {
    this.log('Deluge driver is ready');
  }

  async onPair(session) {
    session.setHandler('connect', async data => {
      const host = String(data.host || '').trim();
      const port = Number(data.port) || 8112;
      const password = String(data.password || '');
      const ssl = Boolean(data.ssl);

      if (!host) throw new Error(this.homey.__('pair.error_no_host'));

      const client = new DelugeClient({ host, port, password, ssl });

      try {
        await client.login();
        // Verifies that the web interface is actually talking to a daemon:
        // without this, pairing would succeed against a Deluge that can do nothing.
        await client.getRates();
      } catch (err) {
        throw new Error(err.token ? this.homey.__(err.token, err.tags) : err.message);
      }

      return {
        name: `Deluge (${host})`,
        data: { id: `${host}:${port}` },
        settings: { host, port, password, ssl, poll_interval: 15 },
      };
    });
  }

}

module.exports = DelugeDriver;

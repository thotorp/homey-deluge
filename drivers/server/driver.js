'use strict';

const Homey = require('homey');
const { DelugeClient } = require('../../lib/deluge');

class DelugeDriver extends Homey.Driver {

  async onInit() {
    this.log('Deluge-driveren er klar');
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
        // Verifiserer at web-grensesnittet faktisk snakker med en daemon —
        // uten dette ville paringen lyktes mot en Deluge som ikke kan noe.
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

'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { DelugeClient, DelugeError, countStates } = require('../lib/deluge');

function client() {
  return new DelugeClient({ host: '127.0.0.1', port: 8112, password: 'x' });
}

test('countStates counts each state separately', () => {
  const counts = countStates([
    { state: 'Downloading' },
    { state: 'Downloading' },
    { state: 'Seeding' },
    { state: 'Paused' },
    { state: 'Checking' },
  ]);

  assert.deepStrictEqual(counts, { total: 5, downloading: 2, seeding: 1, paused: 1 });
});

test('countStates on an empty list gives only zeros', () => {
  assert.deepStrictEqual(countStates([]), { total: 0, downloading: 0, seeding: 0, paused: 0 });
});

test('add rejects something that is neither a magnet nor a URL', () => {
  assert.throws(() => client().add('just some text'), err => {
    assert.ok(err instanceof DelugeError);
    assert.strictEqual(err.token, 'error.invalid_uri');
    return true;
  });
});

test('add rejects empty input', () => {
  assert.throws(() => client().add(''), DelugeError);
  assert.throws(() => client().add(null), DelugeError);
});

test('add picks the right Deluge call based on the form of the link', () => {
  const calls = [];
  const c = client();
  c.call = (method, params) => {
    calls.push([method, params]);
    return Promise.resolve('id');
  };

  c.add('  magnet:?xt=urn:btih:abc  ');
  c.add('https://example.test/file.torrent', { download_location: '/mnt/x' });

  assert.strictEqual(calls[0][0], 'core.add_torrent_magnet');
  // Whitespace around the link should be trimmed before it is sent.
  assert.strictEqual(calls[0][1][0], 'magnet:?xt=urn:btih:abc');
  assert.strictEqual(calls[1][0], 'core.add_torrent_url');
  assert.deepStrictEqual(calls[1][1][1], { download_location: '/mnt/x' });
});

test('setSpeedLimits sends only the fields that are actually set', async () => {
  const calls = [];
  const c = client();
  c.call = (method, params) => {
    calls.push([method, params]);
    return Promise.resolve();
  };

  await c.setSpeedLimits({ download: 500 });
  assert.deepStrictEqual(calls[0][1][0], { max_download_speed: 500 });

  await c.setSpeedLimits({ download: -1, upload: -1 });
  assert.deepStrictEqual(calls[1][1][0], { max_download_speed: -1, max_upload_speed: -1 });

  // With no values we should not call Deluge at all.
  await c.setSpeedLimits({});
  assert.strictEqual(calls.length, 2);
});

test('getRates prefers the payload figures, but falls back', async () => {
  const c = client();

  c.call = async () => ({ payload_download_rate: 1000, payload_upload_rate: 200 });
  assert.deepStrictEqual(await c.getRates(), { download: 1000, upload: 200 });

  c.call = async () => ({ download_rate: 900, upload_rate: 100 });
  assert.deepStrictEqual(await c.getRates(), { download: 900, upload: 100 });

  c.call = async () => null;
  assert.deepStrictEqual(await c.getRates(), { download: 0, upload: 0 });
});

test('getCounts reads the filter tree', async () => {
  const c = client();
  c.call = async () => ({
    state: [['All', 25], ['Downloading', 2], ['Seeding', 16], ['Paused', 7]],
  });

  assert.deepStrictEqual(await c.getCounts(), {
    total: 25, downloading: 2, seeding: 16, paused: 7,
  });
});

test('getCounts falls back to the torrent list, and only once', async () => {
  const c = client();
  const methods = [];

  c.call = async (method, params) => {
    methods.push(method);
    if (method === 'core.get_filter_tree') throw new DelugeError('nope');
    return { a: { state: 'Seeding' }, b: { state: 'Paused' } };
  };

  assert.deepStrictEqual(await c.getCounts(), {
    total: 2, downloading: 0, seeding: 1, paused: 1,
  });
  await c.getCounts();

  // The filter tree should only have been tried the first time.
  assert.strictEqual(methods.filter(m => m === 'core.get_filter_tree').length, 1);
});

test('getFreeSpace returns null when Deluge does not reply with a number', async () => {
  const c = client();
  c.call = async () => null;
  assert.strictEqual(await c.getFreeSpace(), null);

  c.call = async () => 1234;
  assert.strictEqual(await c.getFreeSpace(), 1234);
});

test('pauseAll falls back to the Deluge 1 call', async () => {
  const methods = [];
  const c = client();
  c.call = async method => {
    methods.push(method);
    if (method === 'core.pause_session') throw new DelugeError('unknown method');
    return true;
  };

  await c.pauseAll();
  assert.deepStrictEqual(methods, ['core.pause_session', 'core.pause_all_torrents']);
});

test('baseUrl is built from host, port and protocol', () => {
  assert.strictEqual(client().baseUrl, 'http://127.0.0.1:8112/json');
  const secure = new DelugeClient({ host: 'deluge.local', port: 8443, password: 'x', ssl: true });
  assert.strictEqual(secure.baseUrl, 'https://deluge.local:8443/json');
});

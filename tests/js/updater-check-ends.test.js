'use strict';

/** Every update check ends with an answer: one that breaks off, one after a cancelled download, one without an answer. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const https = require('node:https');
const Module = require('node:module');

const load = Module._load;
Module._load = function loadWithoutElectron(request, ...rest) {
  return request === 'electron' ? { app: { getVersion: () => '0.5.4' }, shell: {} } : load.call(this, request, ...rest);
};
const { checkForUpdates } = require('../../src/updater');
const { createUpdaterService } = require('../../src/main/updater-service');
Module._load = load;

const SERVER_BROKE_OFF = 'Request has been aborted by the server';
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function start(t, options = {}) {
  const updater = new EventEmitter();
  const fails = (message) => async () => {
    updater.checks = (updater.checks || 0) + 1;
    updater.emit('checking-for-update');
    const error = new Error(message);
    updater.emit('error', error);
    throw error;
  };
  updater.checkForUpdates = async () => { updater.emit('update-available', { version: '0.5.5' }); return {}; };
  updater.downloadUpdate = () => new Promise((_resolve, reject) => { updater.rejectDownload = reject; });
  const service = createUpdaterService({
    app: { isPackaged: true, getVersion: () => '0.5.4' }, platform: 'win32', distributionMode: { isStoreBuild: false },
    autoUpdater: updater, log: { warn() {}, log() {} }, ...options,
  });
  t.after(() => service.dispose());
  return { service, updater, fails, status: () => [service.getState().status, service.getState().error?.code] };
}

test('a check that fails after a cancelled download says so', async (t) => {
  const { service, updater, fails, status } = start(t);
  await service.checkForUpdates({ manual: true });
  await service.downloadUpdate();
  await service.cancelUpdateDownload();
  updater.rejectDownload(new Error('cancelled'));
  updater.emit('error', new Error(SERVER_BROKE_OFF));
  await settle();
  assert.deepEqual(status(), ['available', undefined], 'the cancel itself is no error');

  updater.checkForUpdates = fails('net::ERR_INTERNET_DISCONNECTED');
  await service.checkForUpdates({ manual: true });
  assert.deepEqual(status(), ['error', 'UPDATE_NETWORK_ERROR']);
});

for (const message of [SERVER_BROKE_OFF, 'cancelled']) {
  test(`a check that ends with "${message}" is a failed check, and the next one runs`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { service, updater, fails, status } = start(t);
    updater.checkForUpdates = fails(message);
    service.startPeriodicChecks();
    t.mock.timers.tick(5000);
    await settle();
    assert.equal(status()[0], 'error');
    t.mock.timers.tick(6 * 60 * 60 * 1000);
    await settle();
    assert.equal(updater.checks, 2);
    assert.equal(status()[0], 'error');
  });
}

test('a download that the server breaks off is a failed download', async (t) => {
  const { service, updater, status } = start(t);
  await service.checkForUpdates();
  await service.downloadUpdate();
  updater.rejectDownload(new Error(SERVER_BROKE_OFF));
  await settle();
  assert.deepEqual(status(), ['error', 'UPDATE_NETWORK_ERROR']);
  assert.equal(service.getState().error.step, 'download');
});

test('an install that ends with "cancelled" lets the app go on', async (t) => {
  let armed = false;
  const { service, updater, status } = start(t, { armUpdateQuit: () => { armed = true; }, disarmUpdateQuit: () => { armed = false; } });
  updater.quitAndInstall = () => {};
  await service.checkForUpdates();
  updater.emit('update-downloaded', { version: '0.5.5' });
  await service.installUpdateNow();
  assert.equal(armed, true);
  updater.emit('error', new Error('cancelled'));
  assert.equal(armed, false);
  assert.equal(status()[0], 'error');
  assert.equal(service.getState().error.step, 'install');
});

/** The check without electron-updater, against a real server on this computer. */
async function askServer(t, answer, limits) {
  for (const method of ['log', 'error']) t.mock.method(console, method, () => {});
  const server = http.createServer(answer);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  t.mock.method(https, 'get', (_url, options, onAnswer) => http.get(
    { host: '127.0.0.1', port: server.address().port, ...options }, onAnswer,
  ));
  return checkForUpdates({ throwOnError: true, limits });
}

const LONG = 60 * 1000;

test('a server that never answers ends the check', async (t) => {
  await assert.rejects(askServer(t, () => {}, { silentMs: 50, totalMs: LONG }), /ETIMEDOUT/);
});

test('a server that sends a little at a time ends the check too', async (t) => {
  await assert.rejects(askServer(t, (_request, response) => {
    response.writeHead(200);
    const timer = setInterval(() => response.write(' '), 10);
    response.on('close', () => clearInterval(timer));
  }, { silentMs: LONG, totalMs: 200 }), /ETIMEDOUT/);
});

test('an answer that breaks in the middle ends the check', async (t) => {
  await assert.rejects(askServer(t, (_request, response) => {
    response.writeHead(200, { 'content-length': 500 });
    response.write('{"tag_name":', () => response.destroy());
  }, { silentMs: LONG, totalMs: LONG }), /ECONNRESET|aborted/);
});

test('a whole answer is read as before', async (t) => {
  const update = await askServer(t, (_request, response) => {
    response.end(JSON.stringify({ tag_name: 'v0.5.5', html_url: 'https://example.com', assets: [] }));
  });
  assert.equal(update.version, '0.5.5');
});

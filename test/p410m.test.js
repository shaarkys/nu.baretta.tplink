'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const { fixture } = require('./helpers/tplink-device-fixture');
const connection = require('../drivers/p410m/connection');
const { getPairedCredentialSettings, resolvePairingCredentials } = require('../lib/tplink-credentials');

const host = '192.0.2.10';
const info = { model: 'P410M(EU)', type: 'SMART.TAPOPLUG', deviceId: 'plug-1', device_on: true, alias: 'Garden' };
const credentials = { username: 'owner@example.com', password: 'test-only-password' };

test('P410M discovery resolves the authenticated identity and pairing rejects a changed target', async () => {
  let target = info;
  let finishScan;
  let finalized = 0;
  class Client extends EventEmitter {
    async getSysInfo() { return target; }
    startDiscovery({ filterCallback }) {
      assert.equal(filterCallback({ ...info, model: 'P410M2' }), false);
      assert.equal(filterCallback({ ...info, type: 'IOT.SMARTPLUGSWITCH' }), false);
      assert.equal(filterCallback(info), true);
      this.emit('plug-new', { host, deviceId: 'discovery-id' });
    }
    stopDiscovery() {}
  }
  const driverPath = require.resolve('../drivers/p410m/driver');
  const localRequire = createRequire(driverPath);
  const driverModule = { exports: {} };
  runInNewContext(readFileSync(driverPath, 'utf8'), {
    module: driverModule,
    require(name) {
      if (name === 'homey') return { Driver: class {} };
      if (name === './connection') return { ...connection, createClient: () => new Client() };
      return localRequire(name);
    },
  }, { filename: driverPath });
  const driver = new driverModule.exports();
  driver.getDevices = () => [];
  driver.log = () => {};
  driver.homey = {
    setTimeout(callback) { finishScan = callback; return 1; },
    clearTimeout() {},
    app: {
      resolvePairingCredentials: input => resolvePairingCredentials(input, credentials),
      finalizePairingCredentials(resolution) {
        finalized++;
        return { settings: getPairedCredentialSettings(resolution) };
      },
    },
  };
  const handlers = new Map();
  await driver.onPair({ setHandler: (name, handler) => handlers.set(name, handler) });
  const discovery = handlers.get('discover')({});
  finishScan();
  const [candidate] = await discovery;
  assert.equal(candidate.deviceId, 'plug-1');
  assert.equal(candidate.ip, host);

  target = { ...info, deviceId: 'replacement' };
  await assert.rejects(handlers.get('get_device')(candidate), /expected Tapo P410M/);
  assert.equal(finalized, 0);
  target = info;
  const paired = await handlers.get('get_device')(candidate);
  assert.equal(paired.data.id, 'plug-1');
  assert.equal(paired.settings.devicePassword, '');
  assert.equal(finalized, 1);

  const cancelled = handlers.get('discover')({});
  handlers.get('disconnect')();
  assert.equal((await cancelled).length, 0);
});

async function deviceFixture(getReading) {
  const { device } = fixture('p410m');
  device.startPolling = () => {};
  device.getData = () => ({ id: 'plug-1' });
  await device.onInit();
  const calls = [];
  const client = {
    async getSysInfo() { return info; },
    getPlug({ host: address }) {
      return {
        host: address,
        client,
        async setPowerState(value) { calls.push(value); },
        async sendSmartCommand(command) {
          calls.push(command);
          return getReading(command);
        },
      };
    },
  };
  device.client = client;
  return { device, calls, client };
}

test('P410M preserves negative watts and maps daily import and export in kWh', async () => {
  let usage = { current_power: -91304, today_energy: 6, today_energy_mwh: 6127,
    today_charge_energy: 42, today_charge_energy_mwh: 42498 };
  const { device, calls } = await deviceFixture(() => usage);
  await device.getStatus();
  assert.equal(device.values.onoff, true);
  assert.equal(device.values.measure_power, -91.304);
  assert.equal(device.values['p410m_daily_energy.imported'], 0.006127);
  assert.equal(device.values['p410m_daily_energy.exported'], 0.042498);
  assert.deepEqual(calls, ['get_energy_usage']);

  usage = { current_power: 0, today_energy: 0, today_charge_energy: 0 };
  await device.getStatus();
  assert.equal(device.values.measure_power, 0);
  assert.equal(device.values['p410m_daily_energy.imported'], 0);
  assert.equal(device.values['p410m_daily_energy.exported'], 0);
  assert.deepEqual(calls, ['get_energy_usage', 'get_energy_usage']);
});

test('P410M falls back to signed watts and blocks relay writes to another device', async () => {
  const { device, client, calls } = await deviceFixture(command => {
    if (command === 'get_energy_usage') throw new SyntaxError('Invalid meter response');
    return { current_power: -91 };
  });
  await device.getStatus();
  assert.equal(device.values.measure_power, -91);
  assert.equal(device.values['p410m_daily_energy.exported'], undefined);
  assert.equal(device.getAvailable(), true);
  client.getSysInfo = async () => ({ ...info, deviceId: 'replacement' });
  await assert.rejects(device.setRelay(false), /expected Tapo P410M/);
  assert.deepEqual(calls, ['get_energy_usage', 'get_current_power']);

  client.getSysInfo = async () => info;
  await device.setRelay(false);
  assert.equal(calls.at(-1), false);
});

'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { Client } = require('tplink-smarthome-api');
const { fixture } = require('./helpers/tplink-device-fixture');

test('KP405 brightness changes control the relay and publish the reported output level', async () => {
  const state = { relay_state: 1, brightness: 51 };
  const commands = [];
  let rejectPowerOn = false;
  const sysInfo = () => ({
    err_code: 0, deviceId: 'plug-1', model: 'KP405(US)',
    type: 'IOT.SMARTPLUGSWITCH', alias: 'Dimmer', mac: '00:11:22:33:44:55',
    hw_ver: '1.0', sw_ver: '1.0.0', feature: 'TIM', ...state,
  });

  class MockNetworkClient extends Client {
    async getSysInfo() { return sysInfo(); }

    getPlug(options) {
      const plug = super.getPlug(options);
      plug.send = async payload => {
        const request = typeof payload === 'string' ? JSON.parse(payload) : payload;
        const response = {};
        for (const [module, fields] of Object.entries(request)) {
          response[module] = {};
          for (const [command, params] of Object.entries(fields)) {
            if (command === 'set_relay_state') {
              if (params.state === 1 && rejectPowerOn) throw new Error('Test relay rejected power-on');
              commands.push(['relay', params.state]);
              state.relay_state = params.state;
            } else if (command === 'set_brightness') {
              commands.push(['brightness', params.brightness]);
              state.brightness = params.brightness;
            }
            response[module][command] = command === 'get_sysinfo' ? sysInfo() : { err_code: 0 };
          }
        }
        return JSON.stringify(response);
      };
      return plug;
    }
  }

  const { device, logs } = fixture('kp405', { Client: MockNetworkClient });
  await device.getStatus();
  assert.equal(device.values.dim, 0.51, logs.join('\n'));
  assert.equal(device.values.onoff, true);

  await device.onCapabilityDim(0);
  assert.deepEqual(commands.splice(0), [['relay', 0]]);
  assert.equal(state.brightness, 51);
  // Simulate Homey retaining stale values when the hardware is switched off.
  device.values.onoff = true;
  device.values.dim = 0.51;
  await device.getStatus();
  assert.equal(device.values.onoff, false);
  assert.equal(device.values.dim, 0);

  rejectPowerOn = true;
  await assert.rejects(device.onCapabilityDim(1), /Test relay rejected power-on/);
  assert.deepEqual(commands.splice(0), [['brightness', 100]]);
  assert.equal(device.values.onoff, false);
  assert.equal(device.values.dim, 0);

  rejectPowerOn = false;
  await device.onCapabilityDim(1);
  assert.deepEqual(commands.splice(0), [['brightness', 100], ['relay', 1]]);
  assert.equal(device.values.onoff, true);
  assert.equal(device.values.dim, 1);

  await device.onCapabilityDim(0.001);
  assert.deepEqual(commands, [['brightness', 1]]);
  assert.equal(device.values.dim, 0.01);
});

test('KP405 pairing and manual settings prevent duplicate IP addresses', async () => {
  const modulePath = require.resolve('../drivers/kp405/driver');
  const originalLoad = Module._load;
  Module._load = function (name, ...args) {
    if (name === 'homey') return { Driver: class {} };
    return originalLoad.call(this, name, ...args);
  };
  let Driver;
  try {
    Driver = require(modulePath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  }

  const { device, requests } = fixture('kp405');
  const duplicateAddress = device.getSettings().settingIPAddress;
  const freeAddress = '192.0.2.11';
  const peer = { getSettings: () => ({ settingIPAddress: '192.0.2.12' }) };
  const driver = new Driver();
  driver.getDevices = () => [device, peer];
  driver.log = () => {};
  device.driver = driver;

  const handlers = new Map();
  await driver.onPair({
    setHandler: (name, handler) => handlers.set(name, handler),
    emit: async () => assert.ok(handlers.has('list_devices')),
  });
  await handlers.get('get_devices')({ ip: duplicateAddress, name: 'Already paired' });
  await assert.rejects(handlers.get('list_devices')(), /already uses this IP address/);
  await handlers.get('get_devices')([
    { ip: duplicateAddress, name: 'Already paired' },
    { ip: freeAddress, name: 'New dimmer' },
    { ip: freeAddress, name: 'Repeated result' },
  ]);
  const [{ data, name, settings }, ...extra] = await handlers.get('list_devices')();
  assert.equal(extra.length, 0);
  assert.ok(data.id);
  assert.equal(name, 'New dimmer');
  assert.equal(settings.settingIPAddress, freeAddress);

  const changeAddress = settingIPAddress => device.onSettings({
    newSettings: { ...device.getSettings(), settingIPAddress, dynamicIp: false },
    changedKeys: ['settingIPAddress'],
  });
  await assert.rejects(changeAddress(peer.getSettings().settingIPAddress), /already uses this IP address/);
  assert.deepEqual(requests, []);
  await changeAddress(freeAddress);
  assert.deepEqual(requests, [freeAddress]);
});

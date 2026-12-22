'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Client } = require('tplink-smarthome-api');
const manifest = require('../app.json');
const { fixture, flush } = require('./helpers/tplink-device-fixture');

const BULBS = manifest.drivers.filter(driver => driver.class === 'light').map(driver => driver.id);
// P410M has no LED or dimmer; HS107 has its own connection layer and test file.
const DRIVERS = manifest.drivers.filter(driver => !['p410m', 'hs107'].includes(driver.id));
const COMMANDS = { onoff: true, ledonoff: true, dim: 0.5, light_hue: 0.5, light_saturation: 0.5,
  light_temperature: 0.5, light_mode: 'color' };

async function initialized(id) {
  const f = fixture(id);
  const { capabilities } = manifest.drivers.find(driver => driver.id === id);
  for (const key of Object.keys(f.device.values)) if (!capabilities.includes(key)) delete f.device.values[key];
  for (const key of capabilities) if (!(key in f.device.values)) f.device.values[key] = null;
  f.listeners = {};
  f.device.registerCapabilityListener = (key, listener) => { f.listeners[key] = listener; };
  f.device.registerMultipleCapabilityListener = (keys, listener) => {
    for (const key of keys) f.listeners[key] = value => listener({ [key]: value }, {});
  };
  f.device.driver = { isAddressInUse: () => false };
  await f.device.onInit();
  return f;
}

for (const id of ['ks230', 'es20m']) {
  test(`${id}: brightness follows the device and commands control the relay`, async () => {
    const state = { relay_state: 1, brightness: 51 };
    const commands = [];
    let reject = null;
    const sysInfo = () => ({ err_code: 0, deviceId: 'plug-1', model: id.toUpperCase() + '(US)',
      type: 'IOT.SMARTPLUGSWITCH', alias: 'Dimmer', mac: '00:11:22:33:44:55',
      hw_ver: '1.0', sw_ver: '1.0.0', feature: 'TIM', led_off: 0, ...state });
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
              if (command === reject) throw new Error('Test command rejected');
              if (command === 'set_relay_state') { commands.push(['relay', params.state]); state.relay_state = params.state; }
              if (command === 'set_brightness') { commands.push(['brightness', params.brightness]); state.brightness = params.brightness; }
              response[module][command] = command === 'get_sysinfo' ? sysInfo() : { err_code: 0 };
            }
          }
          return JSON.stringify(response);
        };
        return plug;
      }
    }
    const { device, logs } = fixture(id, { Client: MockNetworkClient });
    device.values.dim = null;
    await device.getStatus();
    assert.equal(device.values.dim, 0.51, logs.join('\n'));

    // A manual change at the switch.
    state.brightness = 20;
    await device.getStatus();
    assert.equal(device.values.dim, 0.2);

    await device.onCapabilityDim(0);
    assert.deepEqual(commands.splice(0), [['relay', 0]]);
    await device.getStatus();
    assert.equal(device.values.onoff, false);
    assert.equal(device.values.dim, 0);

    reject = 'set_brightness';
    await assert.rejects(device.onCapabilityDim(0.7), /Test command rejected/);
    reject = 'set_relay_state';
    await assert.rejects(device.onCapabilityDim(0.7), /Test command rejected/);
    assert.equal(device.values.onoff, false);
    assert.equal(device.values.dim, 0);
    commands.length = 0;

    reject = null;
    await device.onCapabilityDim(0.28);
    assert.deepEqual(commands, [['brightness', 28], ['relay', 1]]);
    assert.equal(device.values.onoff, true);
    assert.equal(device.values.dim, 0.28);
    await assert.rejects(device.onCapabilityDim(NaN), /Brightness must be/);
  });
}

for (const { id, capabilities } of DRIVERS) {
  test(`${id}: every failed command rejects without storing the requested value`, async () => {
    const f = await initialized(id);
    f.error = f.infoError = new Error('Test device unreachable');
    for (const capability of capabilities.filter(key => key in COMMANDS)) {
      f.device.values[capability] = 'unchanged';
      await assert.rejects(async () => f.listeners[capability](COMMANDS[capability], {}), /Test device unreachable/, capability);
      assert.equal(f.device.values[capability], 'unchanged', capability);
    }
    f.device.onDeleted();
  });

  if (capabilities.includes('ledonoff')) {
    test(`${id}: LED commands reach the device and polling follows external changes`, async () => {
      const f = await initialized(id);
      await f.listeners.ledonoff(true);
      await f.listeners.ledonoff(false);
      assert.deepEqual(f.commands.filter(c => c.command === 'led').map(c => c.value), [true, false]);
      for (const led_off of [0, 1]) {
        f.sysInfo = { led_off };
        f.device.plug = null;
        await f.device.getStatus();
        assert.equal(f.device.values.ledonoff, led_off === 0, f.logs.join('\n'));
      }
      // Firmware that omits the field must not change the known state.
      f.sysInfo = {};
      f.device.plug = null;
      await f.device.getStatus();
      assert.equal(f.device.values.ledonoff, false);
      f.device.onDeleted();
    });
  }
}

for (const id of ['ks230', 'es20m', 'kp105']) {
  test(`${id}: a new polling interval replaces the running timer`, async () => {
    const f = await initialized(id);
    assert.equal(f.timers.size, 1);
    await f.device.onSettings({ oldSettings: { pollingInterval: 10 }, newSettings: { pollingInterval: 30 },
      changedKeys: ['pollingInterval'] });
    assert.equal(f.timers.size, 1);
    const [start] = f.timers;
    f.timers.delete(start);
    start.callback();
    assert.deepEqual([...f.timers].map(timer => timer.delay), [30000]);
    await flush();
    f.device.onDeleted();
    assert.equal(f.timers.size, 0);
  });
}

for (const id of ['ks225', 's500d']) {
  test(`${id}: shows 0% while off and turns on when brightness is raised`, async () => {
    const f = await initialized(id);
    f.sysInfo = { relay_state: 0, brightness: 60 };
    await f.device.getStatus();
    assert.equal(f.device.values.dim, 0);
    const getPlug = f.device.client.getPlug.bind(f.device.client);
    f.device.client.getPlug = options => Object.assign(getPlug(options), {
      dimmer: { setBrightness: async value => f.commands.push({ command: 'brightness', value }) } });
    await f.listeners.dim(0.4);
    assert.deepEqual(f.commands.map(c => [c.command, c.value]), [['brightness', 40], ['power', true]]);
    f.commands.length = 0;
    f.sysInfo = { relay_state: 1 };
    await f.listeners.dim(0.5);
    assert.deepEqual(f.commands.map(c => [c.command, c.value]), [['brightness', 50]]);
    f.device.onDeleted();
  });
}

for (const id of BULBS) {
  test(`${id}: publishes every supported light value and shows 0% while off`, async () => {
    const f = await initialized(id);
    const { values } = f.device;
    await f.device.getStatus();
    await flush();
    assert.equal(values.onoff, true);
    assert.equal(values.dim, 0.6);
    if ('light_hue' in values) assert.equal(values.light_hue, 0.5);
    if ('light_saturation' in values) assert.equal(values.light_saturation, 0.5);
    if ('light_temperature' in values) {
      assert.equal(values.light_temperature, 0.92);
      for (const [color_temp, expected] of [[0, 0], [9500, 0], [2000, 1]]) {
        f.lightState = { color_temp };
        await f.device.getStatus();
        await flush();
        assert.equal(values.light_temperature, expected);
      }
      // Missing fields must not publish NaN.
      f.lightState = { color_temp: undefined, hue: undefined, saturation: undefined };
      await f.device.getStatus();
      await flush();
      assert.equal(values.light_temperature, 1);
      assert.equal(values.light_saturation, 0.5);
    }

    f.lightState = { on_off: 0 };
    await f.device.getStatus();
    await flush();
    assert.equal(values.onoff, false);
    assert.equal(values.dim, 0);

    await f.listeners.dim(0.4);
    assert.deepEqual({ ...f.commands.at(-1).value }, { transition_period: 30, brightness: 40, on_off: 1 });
    assert.equal(values.onoff, true);
    assert.equal(values.dim, 0.4);
    // Existing behavior: zero selects the minimum level without switching the bulb.
    await f.listeners.dim(0);
    assert.deepEqual({ ...f.commands.at(-1).value }, { transition_period: 30, brightness: 5 });
    f.device.onDeleted();
  });
}

test('SMART LED state is read at most once a minute and never fails the status poll', async () => {
  const { syncLedState } = require('../lib/tplink-led');
  const f = fixture('ks225');
  const { getRecovery } = require('../lib/tplink-recovery');
  const recovery = getRecovery(f.device);
  const poll = recovery.beginPoll();
  f.device.values.ledonoff = false;
  let reads = 0;
  let failure = null;
  const plug = { shouldUseSmartMethods: () => true, supportsSmartLed: true, negotiateSmartComponents: async () => {},
    getLedState: async () => { reads++; if (failure) throw failure; return true; } };
  const run = () => syncLedState(f.device, { sysInfo: { led_off: 1 }, plug, recovery, poll });
  await run();
  await run();
  assert.equal(reads, 1);
  assert.equal(f.device.values.ledonoff, true);
  f.device._ledReadAt -= 60000;
  failure = new Error('LED request failed');
  await run();
  assert.equal(reads, 2);
  assert.equal(f.device.values.ledonoff, true);
  assert.ok(f.logs.some(line => line.includes('LED request failed')));
  plug.supportsSmartLed = false;
  f.device._ledReadAt -= 60000;
  await run();
  assert.equal(reads, 2);
});

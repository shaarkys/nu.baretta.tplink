'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const manifest = require('../app.json');
const { fixture, flush } = require('./helpers/tplink-device-fixture');

const driverOf = id => manifest.drivers.find(driver => driver.id === id);

for (const id of ['hs100', 'hs103', 'ep10', 'hs200', 'hs210']) {
  test(`${id}: a physical change right after a Homey command is corrected by the next poll`, async () => {
    const f = fixture(id);
    f.sysInfo = { relay_state: 0 };
    await f.device.getStatus();
    // Homey stored the acknowledged "on" command, then the button turned the relay off again.
    f.device.values.onoff = true;
    await f.device.getStatus();
    assert.equal(f.device.values.onoff, false);
    f.sysInfo = { relay_state: 1 };
    await f.device.getStatus();
    f.device.values.onoff = false;
    await f.device.getStatus();
    assert.equal(f.device.values.onoff, true);
  });
}

for (const id of ['hs110', 'kp115', 'ep25', 'hs300']) {
  test(`${id}: meter reset, undo and retry always use the device total`, async () => {
    const f = fixture(id);
    const { device } = f;
    const poll = async () => { await device.getStatus(); await flush(); return device.values.meter_power; };
    await assert.rejects(device.meter_reset(), /No energy reading/);
    // The fixture meter always reports a raw total of 10.
    assert.equal(await poll(), 10);
    device.totalOffset = 7;
    assert.equal(await poll(), 3);
    await device.meter_reset();
    await device.meter_reset();
    assert.equal(device.settings.totalOffset, 10);
    assert.equal(device.values.meter_power, 0);
    assert.equal(await poll(), 0);

    // Undo and reset again before the next poll.
    await device.undo_meter_reset();
    assert.equal(device.values.meter_power, 10);
    await device.meter_reset();
    assert.equal(device.settings.totalOffset, 10);
    assert.equal(await poll(), 0);

    // The saved reset stands when Homey rejects the capability write, and a retry is safe.
    await device.undo_meter_reset();
    const write = device.setCapabilityValue;
    device.setCapabilityValue = async () => { throw new Error('Test write rejected'); };
    await device.meter_reset();
    await device.meter_reset();
    device.setCapabilityValue = write;
    assert.equal(device.settings.totalOffset, 10);
    assert.equal(await poll(), 0);

    f.saveError = new Error('Test settings rejected');
    await assert.rejects(device.meter_reset(), /Test settings rejected/);
    await assert.rejects(device.undo_meter_reset(), /Test settings rejected/);
    assert.equal(device.totalOffset, 10);
    f.saveError = null;
    await device.onInit();
    assert.equal(await poll(), 0);
    device.onDeleted();
  });
}

test('every model offered by the meter Flow cards handles them, without a meter as a no-op', async () => {
  for (const card of ['meter_reset', 'undo_meter_reset']) {
    const filter = manifest.flow.actions.find(action => action.id === card).args[0].filter;
    for (const id of filter.replace('driver_id=', '').split('|')) {
      const { device, writes } = fixture(id);
      const listeners = {};
      device.homey.flow.getActionCard = name => ({ registerRunListener: run => { listeners[name] = run; } });
      const unmetered = ['hs200', 'hs210', 'hs220'].includes(id);
      // An HS200 paired before the manifest change still has the empty capability.
      if (id === 'hs200') device.values.meter_power = null;
      else if (unmetered) delete device.values.meter_power;
      else device.meterTotal = 10;
      await device.onInit();
      writes.length = 0;
      await listeners[card]({ device });
      assert.equal(writes.length, unmetered ? 0 : 1, id);
      device.onDeleted();
    }
  }
});

test('HS200 lists no energy capabilities and ES20M is offered by the brightness Flow card', () => {
  assert.deepEqual(driverOf('hs200').capabilities, ['onoff', 'ledonoff']);
  assert.equal(JSON.stringify(driverOf('hs200')).includes('measure_'), false);
  const filter = manifest.flow.actions.find(card => card.id === 'set_brightness').args[0].filter;
  assert.deepEqual(filter.replace('driver_id=', '').split('|').sort(),
    manifest.drivers.filter(d => d.class === 'socket' && d.capabilities.includes('dim')).map(d => d.id).sort());
});

for (const { id, capabilities } of manifest.drivers.filter(driver => driver.class === 'light')) {
  test(`${id}: reports the bulb's own light mode`, async () => {
    const f = fixture(id);
    const { device } = f;
    if (!capabilities.includes('light_mode')) {
      delete device.values.light_mode;
      await device.getStatus();
      await flush();
      assert.equal('light_mode' in device.values, false);
      return;
    }
    const poll = async color_temp => {
      f.lightState = { color_temp };
      await device.getStatus();
      await flush();
      return device.values.light_mode;
    };
    device.values.light_mode = null;
    assert.equal(await poll(3000), 'temperature');
    assert.equal(await poll(0), 'color');
    assert.equal(await poll(undefined), 'color');
    assert.equal(await poll(3000), 'temperature');
    // Selecting a mode in Homey must not be undone while the bulb has not changed.
    await device.onCapabilitiesSet({ light_mode: 'color' });
    assert.equal(await poll(3000), 'color');
    await device.onCapabilitiesSet({ light_temperature: 0 });
    assert.equal(f.commands.at(-1).value.color_temp, ['lb120', 'kl120'].includes(id) ? 6500 : 9000);
    assert.equal(device.values.light_temperature, 0);
    assert.equal(device.values.light_mode, 'temperature');
    if (capabilities.includes('light_hue')) {
      await device.onCapabilitiesSet({ light_hue: 0.5 });
      assert.equal(device.values.light_mode, 'color');
    }
    // A mode that Homey failed to store is published again by the next poll.
    const write = device.setCapabilityValue;
    const before = device.values.light_mode;
    device.setCapabilityValue = async () => { throw new Error('Test write rejected'); };
    await poll(before === 'color' ? 3000 : 0);
    device.setCapabilityValue = write;
    assert.equal(await poll(before === 'color' ? 3000 : 0), before === 'color' ? 'temperature' : 'color');
    // After an app restart the first poll resynchronizes the mode.
    device.values.light_mode = 'color';
    device.reportedMode = undefined;
    assert.equal(await poll(3000), 'temperature');
    device.values.light_temperature = 0;
    f.error = new Error('Test device unreachable');
    await assert.rejects(device.onCapabilitiesSet({ light_temperature: 0.5 }), /unreachable/);
    assert.equal(device.values.light_temperature, 0);
  });
}

for (const driver of manifest.drivers.filter(d => !['hs107', 'p410m'].includes(d.id) && d.class !== 'light')) {
  test(`${driver.id}: a poll that overlaps a command never reverts the new state`, async () => {
    const f = fixture(driver.id);
    const { device } = f;
    // These drivers read their status through the client instead of the plug.
    const viaClient = ['ep40', 'hs300', 'kp200', 'kp303', 'kp400', 'ks200m'].includes(driver.id);
    const report = on => {
      f.sysInfo = { relay_state: on, device_on: on === 1, children: [{ id: 'child-1', state: on }] };
      f.lightState = { on_off: on };
    };
    report(0);
    await device.onInit();
    await device.getStatus();
    await flush();
    assert.equal(device.values.onoff, false);

    const client = device.client || f.clients[0];
    const writes = [];
    const write = device.setCapabilityValue;
    device.setCapabilityValue = async function (key, value) {
      if (key === 'onoff') writes.push(value);
      return write.call(this, key, value);
    };
    // Hold the status response, which still says "off", until the command has finished.
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const hold = object => {
      for (const method of ['getInfo', 'getSysInfo', 'sendSmartCommand']) {
        if (typeof object[method] !== 'function') continue;
        const original = object[method];
        object[method] = async (...args) => { const stale = await original.apply(object, args); await gate; return stale; };
      }
    };
    const { getPlug, getSysInfo } = client;
    device.plug = null;
    client.getPlug = options => { const plug = getPlug.call(client, options); hold(plug); return plug; };
    client.getSysInfo = async (...args) => { const stale = await getSysInfo.apply(client, args); if (viaClient) await gate; return stale; };
    const poll = device.getStatus();
    await flush();
    client.getPlug = getPlug;
    client.getSysInfo = getSysInfo;
    client.getPlug = options => Object.assign(getPlug.call(client, options), { sendCommand: async () => ({}) });
    device.plug = null;
    if (device.powerOn) await device.powerOn('192.0.2.10', 'child-1');
    else if (driver.id === 'ks240') await device.setPowerState(true);
    else await device.setPowerState('192.0.2.10', 'child-1', true);
    client.getPlug = getPlug;
    device.values.onoff = true;
    report(1);
    assert.deepEqual(writes.splice(0).filter(value => value === false), []);
    release();
    await poll;
    await flush();
    assert.equal(writes.includes(false), false, 'the outdated state must not be published');
    await device.getStatus();
    await flush();
    assert.equal(device.values.onoff, true);
    device.onDeleted();
  });
}

test('command tracking survives repeated initialization, failures and nested commands', async () => {
  const { trackCommands, commandMark, commandSince } = require('../lib/tplink-commands');
  let calls = 0;
  const device = { async powerOn() { calls++; throw new Error('rejected'); }, async setLevel() { return this.powerOn(); } };
  trackCommands(device);
  trackCommands(device);
  const mark = commandMark(device);
  assert.equal(commandSince(device, mark), false);
  const running = device.setLevel();
  assert.equal(commandSince(device, commandMark(device)), true);
  await assert.rejects(running, /rejected/);
  assert.equal(calls, 1);
  assert.equal(commandSince(device, mark), true);
  assert.equal(commandSince(device, commandMark(device)), false);
});

test('hs107: a poll that overlaps a command never reverts the new state', async () => {
  const { device } = fixture('hs107');
  let on = false;
  let release;
  let gate = null;
  device.getConnection = async () => ({
    childPlug: {
      getPowerState: async () => { const stale = on; if (gate) await gate; return stale; },
      setPowerState: async value => { on = value; },
    },
    parentPlug: { getLedState: async () => true },
  });
  device.startPolling = () => {};
  await device.onInit();
  await device.getStatus();
  assert.equal(device.values.onoff, false);
  gate = new Promise(resolve => { release = resolve; });
  const poll = device.getStatus();
  await flush();
  await device.onCapabilityOnoff(true);
  release();
  await poll;
  assert.equal(device.values.onoff, true);
  on = false;
  await device.getStatus();
  assert.equal(device.values.onoff, false);
});

for (const id of ['lb130', 'kl130', 'kl400', 'kl430']) {
  test(`${id}: a scene applies only the selected mode, in one command`, async () => {
    const f = fixture(id);
    const { device } = f;
    const run = async values => {
      f.commands.length = 0;
      await device.onCapabilitiesSet(values);
      assert.equal(f.commands.length, 1);
      return { ...f.commands[0].value };
    };
    const scene = { onoff: true, dim: 0.4, light_hue: 0.5, light_saturation: 1, light_temperature: 0 };
    // Homey stores temperature 0 while a bulb shows a color; it must not turn the bulb white.
    const color = { transition_period: 30, on_off: 1, brightness: 40, hue: 180, saturation: 100, color_temp: 0 };
    assert.deepEqual(await run({ ...scene, light_mode: 'color' }), color);
    assert.deepEqual(await run(scene), color);
    assert.equal(device.values.light_mode, 'color');
    assert.deepEqual(await run({ ...scene, light_mode: 'temperature', light_temperature: 1 }),
      { transition_period: 30, on_off: 1, brightness: 40, color_temp: 2500 });
    assert.equal(device.values.light_mode, 'temperature');
    // A scene that turns the bulb off must not turn it on through its stored brightness.
    assert.deepEqual(await run({ ...scene, onoff: false }), { transition_period: 1000, on_off: 0 });
    // Color changes alone must not turn the bulb on.
    assert.equal('on_off' in await run({ light_hue: 0.2 }), false);
    assert.deepEqual(await run({ light_saturation: 0.3 }), { transition_period: 30, saturation: 30 });
  });
}

for (const id of ['lb120', 'kl120']) {
  test(`${id}: a scene always keeps its color temperature`, async () => {
    const f = fixture(id);
    delete f.device.values.light_hue;
    await f.device.onCapabilitiesSet({ dim: 0.4, light_mode: 'color', light_saturation: 1, light_temperature: 1 });
    assert.deepEqual({ ...f.commands[0].value }, { transition_period: 30, brightness: 40, on_off: 1, color_temp: 2700 });
  });
}

for (const { id, capabilities } of manifest.drivers.filter(driver => driver.class === 'light')) {
  test(`${id}: a poll that overlaps an off command never turns the bulb back on in Homey`, async () => {
    const f = fixture(id);
    const { device } = f;
    await device.onInit();
    await device.getStatus();
    await flush();
    assert.equal(device.values.onoff, true);

    // Hold the light state, which still says "on", until the off command has finished.
    const [client] = f.clients;
    const { getBulb } = client;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    client.getBulb = options => {
      const bulb = getBulb.call(client, options);
      const read = bulb.lighting.getLightState;
      bulb.lighting.getLightState = async () => { const stale = await read(); await gate; return stale; };
      return bulb;
    };
    const poll = device.getStatus();
    await flush();
    client.getBulb = getBulb;
    await device.onCapabilitiesSet({ onoff: false });
    device.values.onoff = false;
    f.lightState = { on_off: 0 };
    release();
    await poll;
    await flush();
    assert.equal(device.values.onoff, false);
    await device.getStatus();
    await flush();
    assert.equal(device.values.onoff, false);
    assert.equal(device.values.dim, 0);
    device.onDeleted();
  });

  test(`${id}: selecting a mode turns the bulb on and a plain on command keeps its fade`, async () => {
    const f = fixture(id);
    const { device } = f;
    const run = async values => { f.commands.length = 0; await device.onCapabilitiesSet(values); return { ...f.commands[0].value }; };
    assert.deepEqual(await run({ onoff: true }), { transition_period: 300, on_off: 1 });
    if (!capabilities.includes('light_mode')) return;
    if (!capabilities.includes('light_hue')) delete device.values.light_hue;
    assert.deepEqual(await run({ light_mode: 'color' }), { transition_period: 300, on_off: 1 });
    assert.equal((await run({ light_mode: 'temperature', light_temperature: 0.5 })).on_off, 1);
    if (capabilities.includes('light_hue')) assert.equal((await run({ light_mode: 'color', light_hue: 0.5 })).on_off, 1);

    // Homey stores the requested mode itself after the command; the next poll must correct it.
    f.lightState = { on_off: 1, color_temp: 3000 };
    await device.onCapabilitiesSet({ light_temperature: 0.5 });
    const scenes = [{ onoff: false, light_mode: 'color' }];
    if (!capabilities.includes('light_hue')) scenes.push({ light_mode: 'color', light_temperature: 0.5 });
    for (const scene of scenes) {
      await device.onCapabilitiesSet(scene);
      device.values.light_mode = 'color';
      await device.getStatus();
      await flush();
      assert.equal(device.values.light_mode, 'temperature');
    }
  });
}

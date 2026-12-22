'use strict';

const { getSafeErrorMessage } = require('./tplink-credentials');

// SMART devices report the LED only through a separate request, so read it less
// often than the regular status poll.
const SMART_LED_INTERVAL_MS = 60000;

async function readLedState(device, sysInfo, plug, recovery) {
  if (plug && typeof plug.shouldUseSmartMethods === 'function' && plug.shouldUseSmartMethods()) {
    if (device._ledReadPlug === plug && Date.now() - device._ledReadAt < SMART_LED_INTERVAL_MS) return undefined;
    device._ledReadPlug = plug;
    device._ledReadAt = Date.now();
    await plug.negotiateSmartComponents();
    if (!plug.supportsSmartLed) {
      recovery.logChanged('ledSupported', false, 'Device does not report its LED state');
      return undefined;
    }
    return plug.getLedState();
  }
  if (sysInfo && (sysInfo.led_off === 0 || sysInfo.led_off === 1)) return sysInfo.led_off === 0;
  return undefined;
}

// Publishes the LED state reported by the device. A failed LED read never fails the status poll.
async function syncLedState(device, { sysInfo, plug, recovery, poll }) {
  if (!device.hasCapability('ledonoff')) return;
  try {
    const ledState = await readLedState(device, sysInfo, plug, recovery);
    if (ledState === undefined || !recovery.isCurrent(poll)) return;
    if (device.getCapabilityValue('ledonoff') !== ledState) {
      await device.setCapabilityValue('ledonoff', ledState);
      device.log('LED poll - LED is ' + (ledState ? 'on' : 'off'));
    }
    recovery.loggedValues.delete('ledError');
  } catch (error) {
    const message = getSafeErrorMessage(error, device.getSettings(), recovery.globalCredentials());
    recovery.logChanged('ledError', message, 'Unable to read LED state: ' + message);
  }
}

module.exports = { syncLedState };

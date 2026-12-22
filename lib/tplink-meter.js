'use strict';

// The device counter is never cleared. A reset stores the raw total from the last
// poll (device.meterTotal) as an offset, which polling subtracts from new totals.
async function publishTotal(device, value) {
  try {
    await device.setCapabilityValue('meter_power', value);
  } catch (error) {
    // The offset is already saved, so the next poll publishes the right total.
    device.log('Unable to publish meter total: ' + error.message);
  }
}

function hasMeter(device, metered) {
  if (metered && device.hasCapability('meter_power')) return true;
  // Kept as a no-op so existing Flows that include these models keep running.
  device.log('Meter action skipped: this model has no energy meter');
  return false;
}

async function resetMeter(device, { metered = true } = {}) {
  if (!hasMeter(device, metered)) return;
  const total = device.meterTotal;
  if (!Number.isFinite(total)) throw new Error('No energy reading is available yet');
  await device.setSettings({ totalOffset: total });
  device.totalOffset = total;
  device.log('Reset meter, totalOffset set to ' + total);
  await publishTotal(device, 0);
}

async function undoResetMeter(device, { metered = true } = {}) {
  if (!hasMeter(device, metered)) return;
  await device.setSettings({ totalOffset: 0 });
  device.totalOffset = 0;
  device.log('Undo reset meter, totalOffset set to 0');
  if (Number.isFinite(device.meterTotal)) await publishTotal(device, device.meterTotal);
}

module.exports = { resetMeter, undoResetMeter };

'use strict';

const Homey = require('homey');
const { createClient, isP410m, readTarget } = require('./connection');
const { getRecovery } = require('../../lib/tplink-recovery');
const { getSafeErrorMessage, isAuthenticationError } = require('../../lib/tplink-credentials');

function readDailyKwh(usage, field) {
  const milliwattHours = usage?.[`${field}_mwh`];
  if (Number.isFinite(milliwattHours) && milliwattHours >= 0) return milliwattHours / 1000000;
  const wattHours = usage?.[field];
  if (Number.isFinite(wattHours) && wattHours >= 0) return wattHours / 1000;
  return null;
}

class P410mDevice extends Homey.Device {
  async onInit() {
    getRecovery(this).initialize();
    this.active = true;
    this.pending ??= Promise.resolve();
    this.client = null;
    this.plug = null;
    this.registerCapabilityListener('onoff', value => this.setRelay(value));
    this.startPolling(this.getSettings().pollingInterval);
    this.log('P410M initialized for local SMART/KLAP polling');
  }

  startPolling(interval) {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    const seconds = Number.isInteger(interval) && interval >= 2 && interval <= 60 ? interval : 10;
    const poll = () => this.getStatus().catch(error => this.log(`P410M polling: ${this.safeError(error)}`));
    this.pollTimer = this.homey.setInterval(poll, seconds * 1000);
    void poll();
  }

  onDeleted() {
    this.active = false;
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    this.pollTimer = null;
    getRecovery(this).destroy();
    this.client = null;
    this.plug = null;
  }

  async onUninit() {
    this.onDeleted();
  }

  safeError(error, settings = this.getSettings()) {
    return getSafeErrorMessage(error, settings, this.homey.app.getGlobalCredentials());
  }

  getClient() {
    this.client ??= createClient(this.getSettings(), this.homey.app.getGlobalCredentials());
    return this.client;
  }

  getPlug(client, host, info) {
    if (this.plug?.host !== host || this.plug.client !== client) {
      this.plug = client.getPlug({ host, sysInfo: info });
    }
    return this.plug;
  }

  enqueue(work) {
    // Keep relay commands and status reads ordered on the same KLAP session.
    const result = this.pending.then(work);
    this.pending = result.catch(() => {});
    return result;
  }

  async setRelay(value) {
    try {
      if (!this.active) throw new Error('The device is no longer active.');
      const client = this.getClient();
      const host = this.getSettings().settingIPAddress;
      const recovery = getRecovery(this);
      const connection = { client, ip: host, generation: recovery.generation };
      const assertCurrent = () => {
        if (!recovery.isCurrent(connection)) throw new Error('The P410M connection changed. Try again.');
      };
      return await this.enqueue(async () => {
        assertCurrent();
        const info = await readTarget(client, host, this.getData().id);
        assertCurrent();
        await this.getPlug(client, host, info).setPowerState(value);
        assertCurrent();
      });
    } catch (error) {
      const message = this.safeError(error);
      this.log(`P410M relay command failed: ${message}`);
      throw new Error(message);
    }
  }

  async getStatus() {
    if (!this.active) return;
    const recovery = getRecovery(this);
    let client;
    try {
      client = this.getClient();
    } catch (error) {
      const message = this.safeError(error);
      recovery.logChanged('account-error', message, message);
      if (this.getAvailable()) await this.setUnavailable(message);
      return;
    }

    const poll = recovery.beginPoll();
    if (!poll) return;
    try {
      await this.enqueue(async () => {
        if (!recovery.isCurrent(poll)) return;
        const info = await readTarget(client, poll.ip, this.getData().id);
        if (!recovery.responded(poll)) return;
        await recovery.succeeded(poll);
        await this.updateReading(poll, 'onoff', info.device_on);
        if (recovery.isCurrent(poll)) {
          await this.updateEnergy(poll, this.getPlug(client, poll.ip, info));
        }
      });
    } catch (error) {
      await recovery.failed(poll, error);
      if (recovery.isCurrent(poll) && this.getAvailable() && !poll.responded) {
        if (isAuthenticationError(error) || this.unreachableCount === 0 || this.unreachableCount >= 3) {
          await this.setUnavailable(this.safeError(error));
        }
      }
    } finally {
      recovery.endPoll(poll);
    }
  }

  async updateEnergy(poll, plug) {
    const recovery = getRecovery(this);
    let usage;
    let power;
    try {
      // Some P410M units return malformed get_emeter_data responses.
      usage = await plug.sendSmartCommand('get_energy_usage');
      if (Number.isFinite(usage?.current_power)) power = usage.current_power / 1000;
    } catch (error) {
      const message = this.safeError(error);
      recovery.logChanged('energy-error', message, `P410M daily energy: ${message}`);
    }
    if (!recovery.isCurrent(poll)) return;
    if (power === undefined) {
      try {
        const reading = await plug.sendSmartCommand('get_current_power');
        if (Number.isFinite(reading?.current_power)) power = reading.current_power;
      } catch (error) {
        const message = this.safeError(error);
        recovery.logChanged('power-error', message, `P410M live power: ${message}`);
      }
    }
    if (power !== undefined) {
      recovery.logChanged('power-error', null, 'P410M live power available');
      await this.updateReading(poll, 'measure_power', power);
    }
    const imported = readDailyKwh(usage, 'today_energy');
    const exported = readDailyKwh(usage, 'today_charge_energy');
    if (imported !== null && exported !== null) {
      recovery.logChanged('energy-error', null, 'P410M daily energy available');
    }
    await this.updateReading(poll, 'p410m_daily_energy.imported', imported);
    await this.updateReading(poll, 'p410m_daily_energy.exported', exported);
  }

  async updateReading(poll, capability, value) {
    if (value == null || !getRecovery(this).isCurrent(poll) || this.getCapabilityValue(capability) === value) return;
    try {
      await this.setCapabilityValue(capability, value);
    } catch (error) {
      this.log(`P410M ${capability} update failed: ${this.safeError(error)}`);
    }
  }

  async onSettings({ newSettings, changedKeys }) {
    const recovery = getRecovery(this);
    await recovery.settingsChanged(changedKeys);
    const settings = { ...this.getSettings(), ...newSettings };
    const credentialsChanged = changedKeys.some(key => key === 'deviceUsername' || key === 'devicePassword');
    if (credentialsChanged || changedKeys.includes('settingIPAddress')) {
      try {
        const app = this.homey.app;
        const transition = credentialsChanged ? app.getManualDeviceCredentialTransition(settings) : null;
        const client = createClient({ ...settings, ...transition?.settings }, app.getGlobalCredentials());
        await readTarget(client, settings.settingIPAddress, this.getData().id);
        if (transition) await this.setSettings(transition.settings);
        recovery.cancel();
        this.client = client;
        this.plug = null;
        this.log('P410M connection settings validated');
      } catch (error) {
        const message = this.safeError(error, settings);
        this.log(`P410M settings rejected: ${message}`);
        throw new Error(message);
      }
    }
    if (changedKeys.includes('pollingInterval')) this.startPolling(settings.pollingInterval);
  }

  async refreshGlobalCredentials() {
    if (!this.active) return false;
    getRecovery(this).cancel();
    this.client = null;
    this.plug = null;
    return true;
  }

  discover() {
    return getRecovery(this).discover({
      createClient: settings => createClient(settings, this.homey.app.getGlobalCredentials()),
      resolveCandidate: async (plug, settings) => {
        if (!isP410m(plug.sysInfo)) return null;
        const info = await plug.getSysInfo();
        if (!isP410m(info) || info.deviceId !== settings.deviceId) return null;
        return { deviceId: info.deviceId, host: plug.host };
      },
    });
  }
}

module.exports = P410mDevice;

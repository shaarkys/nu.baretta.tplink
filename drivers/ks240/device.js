'use strict';

const Homey = require('homey');
const { getRecovery } = require('../../lib/tplink-recovery');
const { Client } = require('tplink-smarthome-api');
const {
  getTpLinkClientOptions,
  getKs240SysInfo,
  normalizeTpLinkCredentials,
} = require('../../lib/tplink-auth');
const {
  CREDENTIAL_SOURCES,
  getManualCredentialTransition,
  getSafeErrorMessage,
} = require('../../lib/tplink-credentials');

const DEFAULT_POLLING_INTERVAL = 10;
const FAN_MIN_LEVEL = 0;
const FAN_MAX_LEVEL = 4;
const CREDENTIAL_VALIDATION_TIMEOUT = 4000;

function getGlobalCredentials(device) {
  const app = device && device.homey && device.homey.app;
  return app && typeof app.getGlobalCredentials === 'function'
    ? app.getGlobalCredentials()
    : null;
}

function createClientFromSettings(device, settings, { timeout } = {}) {
  const options = getTpLinkClientOptions(
    'KS240',
    settings,
    getGlobalCredentials(device),
  );
  if (timeout) options.defaultSendOptions.timeout = timeout;
  return new Client({ ...options, logLevel: 'silent' });
}



class TPlinkKs240Device extends Homey.Device {
  async onInit() {
        getRecovery(this).initialize();
    this.log('KS240 device initialization');
    this.unreachableCount = 0;
    this.discoverCount = 0;
    this.plug = null;

    const settings = this.getSettings();
    const normalizedSettings = this.normalizeSettings(settings);
    await this.applySettingsDefaults(settings, normalizedSettings);
    this.client = createClientFromSettings(this, normalizedSettings);
    this.activeDiscovery = null;

    this.childId = this.getData().childId || normalizedSettings.childId;
    this.channelType = normalizedSettings.channelType || this.inferChannelType();

    this.log('Device ID: ', this.getData().id);
    this.log('Child ID: ', this.childId);
    this.log('Channel type: ', this.channelType);
    this.log('name: ', this.getName());
    this.log('class: ', this.getClass());
    this.log('settings IP address: ', normalizedSettings.settingIPAddress);
    this.log(
      'TP-Link account credentials configured: ' +
        (getTpLinkClientOptions('KS240', normalizedSettings, getGlobalCredentials(this)).credentials
          ? 'yes'
          : 'no')
    );

    await this.ensureDeviceShape();

    this.registerCapabilityListener('onoff', this.onCapabilityOnoff.bind(this));
    this.registerCapabilityListener('dim', this.onCapabilityDim.bind(this));


    await this.getStatus();
    this.pollDevice(normalizedSettings.pollingInterval);
  }

  onAdded() {
    this.log('Device added: ' + this.getData().id + ', Child ID: ' + this.childId);
  }

  onDeleted() {
        getRecovery(this).destroy();
    this.log('Device deleted: ' + this.getData().id + ', Child ID: ' + this.childId);
    clearInterval(this.pollingInterval);
    clearTimeout(this.pollStartTimer);
    this.stopActiveDiscovery();
  }

  async onCapabilityOnoff(value) {
    this.log('Capability called: onoff value:', value, 'for Child ID', this.childId);
    try {
      await this.setPowerState(Boolean(value));
      return null;
    } catch (error) {
      this.error(
        'Error in onCapabilityOnoff: ' +
          getSafeErrorMessage(error, this.getSettings(), getGlobalCredentials(this))
      );
      throw error;
    }
  }

  async onCapabilityDim(value) {
    this.log('Capability called: dim value:', value, 'for Child ID', this.childId);
    try {
      await this.setLevel(value);
      return null;
    } catch (error) {
      this.error(
        'Error in onCapabilityDim: ' +
          getSafeErrorMessage(error, this.getSettings(), getGlobalCredentials(this))
      );
      throw error;
    }
  }

  async onSettings({ oldSettings = {}, newSettings = {}, changedKeys = [] }) {
        await getRecovery(this).settingsChanged(changedKeys);
    let candidateSettings = {};
    try {
      const currentSettings = this.getSettings() || {};
      candidateSettings = { ...currentSettings, ...oldSettings, ...newSettings };
      const changed = Array.isArray(changedKeys) ? changedKeys : [];
      const credentialsChanged =
        changed.includes('deviceUsername') || changed.includes('devicePassword');
      let credentialConnectionUpdated = false;
      if (credentialsChanged) {
        const transition = this.getManualCredentialTransition(candidateSettings);
        if (!transition.credentials) {
          throw new Error(
            'Complete global TP-Link account credentials are required before clearing this device override.',
          );
        }
        const effectiveSettings = { ...candidateSettings, ...transition.settings };
        const normalizedCredentialSettings = this.normalizeSettings(effectiveSettings);
        const validated = await this.validateCredentialTransition(
          normalizedCredentialSettings,
        );
        await this.setSettings(transition.settings);
        this.client = validated.client;
        this.plug = validated.plug;
        credentialConnectionUpdated = true;
        this.log('TP-Link account credential source updated: ' + transition.source);
        candidateSettings = effectiveSettings;
      }

      const normalizedSettings = this.normalizeSettings(candidateSettings);
      await this.applySettingsDefaults(candidateSettings, normalizedSettings);

      for (const key of changed) {
        switch (key) {
          case 'settingIPAddress':
            this.log('IP address changed to ' + normalizedSettings.settingIPAddress);
            if (!normalizedSettings.dynamicIp && !credentialConnectionUpdated) {
              await this.reinitializeConnection(normalizedSettings.settingIPAddress);
            }
            break;
          case 'pollingInterval':
            this.log(
              'Polling interval changed to ' +
                normalizedSettings.pollingInterval +
                ' seconds'
            );
            this.pollDevice(normalizedSettings.pollingInterval);
            break;
          case 'dynamicIp':
            this.log('Dynamic IP setting changed to ' + normalizedSettings.dynamicIp);
            break;
          case 'deviceUsername':
          case 'devicePassword':
            break;
          default:
            this.log('Unhandled setting change detected for key:', key);
            break;
        }
      }
    } catch (error) {
      const message = getSafeErrorMessage(
        error,
        candidateSettings,
        getGlobalCredentials(this),
      );
      this.error('Failed to handle settings change: ' + message);
      throw new Error('Failed to update settings: ' + message);
    }
  }

  getManualCredentialTransition(settings) {
    const app = this.homey && this.homey.app;
    if (app && typeof app.getManualDeviceCredentialTransition === 'function') {
      return app.getManualDeviceCredentialTransition(settings);
    }
    return getManualCredentialTransition(settings);
  }

  async validateCredentialTransition(settings) {
    if (!settings.settingIPAddress) {
      throw new Error(
        'A device IP address is required to validate TP-Link account credentials.',
      );
    }

    const client = createClientFromSettings(this, settings, {
      timeout: CREDENTIAL_VALIDATION_TIMEOUT,
    });
    try {
      const sysInfo = await getKs240SysInfo(client, settings.settingIPAddress);
      return {
        client,
        plug: client.getPlug({
          host: settings.settingIPAddress,
          sysInfo,
        }),
      };
    } catch (error) {
      throw new Error(
        'Unable to validate TP-Link account credentials for this device: ' +
          getSafeErrorMessage(error, settings, getGlobalCredentials(this)),
      );
    }
  }

  normalizeSettings(settings) {
    const credentials = normalizeTpLinkCredentials(settings);
    return {
      settingIPAddress: settings.settingIPAddress,
      pollingInterval: this.normalizeInteger(
        settings.pollingInterval,
        DEFAULT_POLLING_INTERVAL,
        2,
        60
      ),
      dynamicIp:
        typeof settings.dynamicIp === 'boolean' ? settings.dynamicIp : false,
      deviceUsername: credentials.username,
      devicePassword: credentials.password,
      credentialSource: settings.credentialSource,
      deviceId: settings.deviceId,
      childId: settings.childId,
      channelType: settings.channelType,
      channelName: settings.channelName,
    };
  }

  normalizeInteger(value, fallback, min, max) {
    const parsed = parseInt(value, 10);
    if (Number.isNaN(parsed)) {
      return fallback;
    }

    return Math.min(max, Math.max(min, parsed));
  }

  async applySettingsDefaults(currentSettings, normalizedSettings) {
    const pending = {};

    Object.entries(normalizedSettings).forEach(([key, value]) => {
      if (value !== undefined && currentSettings[key] !== value) {
        pending[key] = value;
      }
    });

    if (Object.keys(pending).length > 0) {
      await this.setSettings(pending).catch(this.error);
    }
  }

  inferChannelType() {
    const channelName = (this.getName() || '').toLowerCase();
    return channelName.includes('fan') ? 'fan' : 'light';
  }

  async ensureDeviceShape() {
    const desiredClass = this.channelType === 'fan' ? 'fan' : 'light';

    if (this.getClass() !== desiredClass) {
      try {
        await this.setClass(desiredClass);
      } catch (error) {
        this.log(
          'Unable to set class to ' +
            desiredClass +
            ': ' +
            getSafeErrorMessage(error, this.getSettings(), getGlobalCredentials(this))
        );
      }
    }
    if (this.channelType === 'fan' && this.hasCapability('dim')) {
      try {
        const title = {
          en: require('../../locales/en.json').ks240.fanSpeed,
          nl: require('../../locales/nl.json').ks240.fanSpeed,
        };
        const options = this.getCapabilityOptions('dim') || {};
        if (!options.title || Object.keys(title).some(language => options.title[language] !== title[language])) {
          await this.setCapabilityOptions('dim', { ...options, title });
          this.log('Updated KS240 fan control title');
        }
      } catch (error) {
        this.log('Unable to update fan control title: ' + getSafeErrorMessage(error));
      }
    }
  }

  async reinitializeConnection(ipAddress, { settings = this.getSettings() } = {}) {
    try {
      await this.getPlug(ipAddress);
      this.log('Reinitialized connection to', ipAddress);
    } catch (error) {
      this.error(
        'Error reinitializing connection: ' +
          getSafeErrorMessage(error, settings, getGlobalCredentials(this))
      );
    }
  }

  async getPlug(device) {
    if (typeof this.childId !== 'string' || !this.childId.trim()) {
      throw new Error('The KS240 channel is missing its child ID.');
    }
    const client = this.client;
    if (this.plug && this.plug.client === client && this.plug.host === device) {
      return { sysInfo: this.plug.sysInfo, plug: this.plug };
    }
    const sysInfo = await getKs240SysInfo(client, device);
    // Parent SMART info has no child list. Route channel commands explicitly
    // instead of constructing a child Plug from incomplete parent metadata.
    const plug = client.getPlug({
      host: device,
      sysInfo,
    });
    if (client === this.client) this.plug = plug;
    return { sysInfo, plug };
  }

  async setPowerState(powerState) {
    const { plug } = await this.getPlug(this.getSettings().settingIPAddress);

    if (this.channelType === 'fan' && powerState) {
      const currentInfo = await plug.sendSmartCommand('get_device_info', undefined, this.childId);
      const currentLevel =
        typeof currentInfo.fan_speed_level === 'number'
          ? currentInfo.fan_speed_level
          : FAN_MIN_LEVEL;
      const nextLevel = currentLevel > FAN_MIN_LEVEL ? currentLevel : 1;
      await plug.sendSmartCommand(
        'set_device_info',
        { device_on: true, fan_speed_level: nextLevel },
        this.childId
      );
      await this.setCapabilityIfChanged('onoff', true);
      await this.setCapabilityIfChanged('dim', nextLevel / FAN_MAX_LEVEL);
      return true;
    }

    await plug.sendSmartCommand('set_device_info', { device_on: powerState }, this.childId);
    await this.setCapabilityIfChanged('onoff', powerState);

    if (!powerState) {
      await this.setCapabilityIfChanged('dim', 0);
    }

    return true;
  }

  async setLevel(level) {
    const { plug } = await this.getPlug(this.getSettings().settingIPAddress);
    const rawLevel = Number(level) || 0;
    const normalizedInput = rawLevel > 1 ? rawLevel / 100 : rawLevel;
    const normalized = Math.max(0, Math.min(1, normalizedInput));

    if (this.channelType === 'fan') {
      const fanLevel = Math.max(
        FAN_MIN_LEVEL,
        Math.min(FAN_MAX_LEVEL, Math.round(normalized * FAN_MAX_LEVEL))
      );

      await plug.sendSmartCommand(
        'set_device_info',
        fanLevel === 0
          ? { device_on: false, fan_speed_level: 0 }
          : { device_on: true, fan_speed_level: fanLevel },
        this.childId
      );

      await this.setCapabilityIfChanged('onoff', fanLevel > 0);
      await this.setCapabilityIfChanged('dim', fanLevel / FAN_MAX_LEVEL);
      return true;
    }

    const brightness = Math.round(normalized * 100);
    if (brightness <= 0) {
      return this.setPowerState(false);
    }

    await plug.sendSmartCommand(
      'set_device_info',
      { device_on: true, brightness },
      this.childId
    );
    await this.setCapabilityIfChanged('onoff', true);
    await this.setCapabilityIfChanged('dim', brightness / 100);
    return true;
  }

  async getStatus() {
        const recovery = getRecovery(this);
        const poll = recovery.beginPoll();
        if (!poll) return;

    const settings = this.getSettings();
    const device = settings.settingIPAddress;

    try {
      const { sysInfo, plug } = await this.getPlug(device);
            if (!recovery.isCurrent(poll)) return;
      const childInfo = await plug.sendSmartCommand('get_device_info', undefined, this.childId);
            if (!recovery.responded(poll)) return;
      const deviceId = settings.deviceId || sysInfo.deviceId || sysInfo.device_id;

      if (deviceId && settings.deviceId !== deviceId) {
        await this.syncSettingsIfChanged({ deviceId });
      }

      const isOn =
        childInfo.device_on === undefined
          ? childInfo.relay_state === 1
          : childInfo.device_on === true;
      await this.setCapabilityIfChanged('onoff', Boolean(isOn));

      if (this.channelType === 'fan') {
        // The channel can retain its last level while off; Homey shows the output level.
        const fanLevel =
          isOn && typeof childInfo.fan_speed_level === 'number'
            ? childInfo.fan_speed_level
            : 0;
        await this.setCapabilityIfChanged('dim', fanLevel / FAN_MAX_LEVEL);
      } else {
        const brightness =
          isOn && typeof childInfo.brightness === 'number' ? childInfo.brightness : 0;
        await this.setCapabilityIfChanged('dim', brightness / 100);
      }

            await recovery.succeeded(poll);
        } catch (error) {
            await recovery.failed(poll, error);
        } finally {
            recovery.endPoll(poll);
        }
    }

pollDevice(interval) {
  clearInterval(this.pollingInterval);
  clearTimeout(this.pollStartTimer);
  // Stagger the first poll within the interval so devices initialized
  // together do not all open connections in the same tick.
  const pollStatus = async () => {
    try {
        await this.getStatus();
    } catch (error) {
        this.log(
          'Error during polling: ' +
            getSafeErrorMessage(error, this.getSettings(), getGlobalCredentials(this))
        );
    }
  };
  this.pollStartTimer = setTimeout(() => {
    this.pollStartTimer = null;
    this.pollingInterval = setInterval(pollStatus, 1000 * interval);
    void pollStatus();
  }, Math.floor(Math.random() * 1000 * interval));
}

  stopActiveDiscovery() {
        getRecovery(this).cancel();
    }

  isConfiguredForGlobalCredentials() {
    return this.getSettings().credentialSource !== CREDENTIAL_SOURCES.OVERRIDE;
  }

  async refreshGlobalCredentials({ reason } = {}) {
    if (!this.isConfiguredForGlobalCredentials()) return false;

    this.stopActiveDiscovery();
    const refreshGeneration = (this.globalCredentialRefreshGeneration || 0) + 1;
    this.globalCredentialRefreshGeneration = refreshGeneration;
    const settings = this.normalizeSettings(this.getSettings());
    const client = createClientFromSettings(this, settings);
    this.client = client;
    this.plug = null;

    try {
      const sysInfo = await getKs240SysInfo(client, settings.settingIPAddress);
      const plug = client.getPlug({
        host: settings.settingIPAddress,
        sysInfo,
      });
      if (
        refreshGeneration !== this.globalCredentialRefreshGeneration ||
        client !== this.client
      ) return false;

      this.plug = plug;
      this.log('Refreshed global TP-Link credentials' + (reason ? ': ' + reason : ''));
      return true;
    } catch (error) {
      if (
        refreshGeneration === this.globalCredentialRefreshGeneration &&
        client === this.client
      ) {
        this.log('Unable to refresh global TP-Link credentials: ' + getSafeErrorMessage(error, settings, getGlobalCredentials(this)));
      }
      return false;
    }
  }

  async setCapabilityIfChanged(capabilityId, value) {
    if (!this.hasCapability(capabilityId)) {
      return;
    }

    if (this.getCapabilityValue(capabilityId) === value) {
      return;
    }

    await this.setCapabilityValue(capabilityId, value).catch(this.error);
  }

  async syncSettingsIfChanged(partialSettings) {
    const currentSettings = this.getSettings();
    const pending = {};

    Object.entries(partialSettings).forEach(([key, value]) => {
      if (value !== undefined && currentSettings[key] !== value) {
        pending[key] = value;
      }
    });

    if (Object.keys(pending).length > 0) {
      await this.setSettings(pending).catch(this.error);
    }
  }

  discover() {
        return getRecovery(this).discover({
            createClient: settings => createClientFromSettings(this, settings),
            type: 'plug',
            resolveCandidate: async (plug, settings) => {
                if (!String(plug.model || '').startsWith('KS240')) return null;
                const discoveryId = plug.deviceId;
                const info = await plug.getSysInfo();
                return { deviceId: discoveryId === settings.deviceId ? discoveryId : info.deviceId, host: plug.host };
            },
        });
    }
}

module.exports = TPlinkKs240Device;

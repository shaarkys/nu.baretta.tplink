'use strict';

const Homey = require('homey');
const { isIPv4 } = require('node:net');
const { createClient, isP410m, readTarget } = require('./connection');
const { getSafeErrorMessage } = require('../../lib/tplink-credentials');

class P410mDriver extends Homey.Driver {
  async onPair(session) {
    let closed = false;
    let stopDiscovery;
    let pairing = false;

    const close = () => {
      closed = true;
      stopDiscovery?.();
    };
    session.setHandler('disconnect', close);
    session.setHandler('get_credential_status', () => this.homey.app.getCredentialStatus());

    session.setHandler('discover', async input => {
      stopDiscovery?.();
      if (closed) return [];
      const { credentials } = this.homey.app.resolvePairingCredentials(input);
      const client = createClient(credentials);
      const paired = new Set(this.getDevices().map(device => device.getData().id));
      return new Promise((resolve, reject) => {
        const candidates = new Map();
        const validations = new Map();
        let validationError;
        const collect = plug => {
          const host = plug.host;
          if (!isIPv4(host) || validations.has(host)) return;
          const validation = readTarget(client, host).then(info => {
            if (paired.has(info.deviceId)) return;
            candidates.set(info.deviceId, {
              ip: host,
              deviceId: info.deviceId,
              name: info.alias || 'Tapo P410M',
            });
          }).catch(error => { validationError = error; });
          validations.set(host, validation);
        };
        const finish = error => {
          this.homey.clearTimeout(timer);
          client.stopDiscovery();
          client.removeAllListeners();
          stopDiscovery = null;
          void Promise.all(validations.values()).then(() => {
            const failure = error || (!candidates.size && validationError);
            if (closed) resolve([]);
            else if (failure) reject(new Error(getSafeErrorMessage(failure, credentials)));
            else resolve([...candidates.values()]);
          });
        };
        const timer = this.homey.setTimeout(finish, 5000);
        stopDiscovery = finish;
        client.on('plug-new', collect);
        client.on('plug-online', collect);
        client.on('error', finish);
        try {
          client.startDiscovery({
            deviceTypes: ['plug'],
            breakoutChildren: false,
            filterCallback: isP410m,
            discoveryInterval: 1500,
          });
        } catch (error) {
          finish(error);
        }
      });
    });

    session.setHandler('get_device', async ({ ip, deviceId, ...input }) => {
      if (closed || pairing) throw new Error('The pairing session is no longer ready.');
      stopDiscovery?.();
      pairing = true;
      let resolution;
      try {
        resolution = this.homey.app.resolvePairingCredentials(input);
        const info = await readTarget(createClient(resolution.credentials), ip, deviceId);
        if (closed) throw new Error('Pairing was cancelled.');
        if (this.getDevices().some(device => device.getData().id === info.deviceId)) {
          throw new Error('This Tapo P410M is already paired.');
        }
        const finalized = await this.homey.app.finalizePairingCredentials(resolution);
        return {
          data: { id: info.deviceId },
          name: info.alias || 'Tapo P410M',
          settings: { settingIPAddress: ip, deviceId: info.deviceId, ...finalized.settings },
        };
      } catch (error) {
        const reason = getSafeErrorMessage(error, input, resolution?.credentials);
        this.log(`P410M pairing failed: ${reason}`);
        throw new Error(reason);
      } finally {
        pairing = false;
      }
    });
  }
}

module.exports = P410mDriver;

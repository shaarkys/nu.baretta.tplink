'use strict';

const { isIPv4 } = require('node:net');
const { Client } = require('tplink-smarthome-api');
const { getTpLinkClientOptions } = require('../../lib/tplink-auth');

function createClient(settings, globalCredentials) {
  const options = getTpLinkClientOptions('P410M', settings, globalCredentials);
  if (!options.credentials) throw new Error('The TP-Link owner account is required for the P410M.');
  return new Client({
    ...options,
    logLevel: 'silent',
    defaultSendOptions: { ...options.defaultSendOptions, protocol: 'smart', timeout: 4000 },
  });
}

function isP410m(info) {
  return info?.type === 'SMART.TAPOPLUG' && /^P410M(?:$|[\s(])/i.test(info.model || '');
}

async function readTarget(client, host, expectedId) {
  if (!isIPv4(host)) throw new Error('Enter a valid IPv4 address for the P410M.');
  const info = await client.getSysInfo(host);
  if (!isP410m(info) || !info.deviceId || (expectedId && info.deviceId !== expectedId)) {
    throw new Error('The address did not return the expected Tapo P410M.');
  }
  return info;
}

module.exports = { createClient, isP410m, readTarget };

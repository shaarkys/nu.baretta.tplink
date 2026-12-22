'use strict';

// Methods that change device state, whether called by a capability listener or a Flow.
// P410M is not listed because it already queues its commands and polls.
const COMMANDS = [
  'powerOn', 'powerOff', 'setPowerState', 'setBrightness', 'setLevel', 'setLedState', 'ledOn', 'ledOff',
  'setLight', 'circadianModeOn', 'circadianModeOff', 'onTransition', 'offTransition',
];

// Counts commands so a poll can tell that its response may predate one. Safe to call on every onInit.
function trackCommands(device) {
  if (!device._commands) device._commands = { active: 0, changes: 0, tracked: new Set() };
  const state = device._commands;
  for (const name of COMMANDS) {
    if (typeof device[name] !== 'function' || state.tracked.has(name)) continue;
    const command = device[name];
    state.tracked.add(name);
    device[name] = async (...args) => {
      state.active++;
      state.changes++;
      try {
        return await command.apply(device, args);
      } finally {
        state.active--;
        state.changes++;
      }
    };
  }
}

function commandMark(device) {
  return device._commands ? device._commands.changes : 0;
}

// True when a command is running or has started or finished since the mark was taken.
function commandSince(device, mark) {
  const state = device._commands;
  return Boolean(state) && (state.active > 0 || state.changes !== mark);
}

module.exports = { trackCommands, commandMark, commandSince };

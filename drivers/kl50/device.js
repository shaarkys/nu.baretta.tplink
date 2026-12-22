'use strict';
const Homey = require('homey');
const { getRecovery } = require('../../lib/tplink-recovery');
const {
    Client
} = require('tplink-smarthome-api');
const client = new Client({ logLevel: 'silent' });

// mode: enum: color, temperature
const mode = {
    color: 'color',
    temperature: 'temperature'
}

// get driver name based on dirname
function getDriverName() {
    var parts = __dirname.replace(/\\/g, '/').split('/');
    return parts[parts.length - 1].split('.')[0];
}

var TPlinkModel = getDriverName().toUpperCase();

// Kelvin (LB/KL120:2700-6500 LB/KL130:2500-9000)
if ((TPlinkModel == "LB120") || (TPlinkModel == "KL120")) {
    var kelvinLow = 2700;
    var kelvinHigh = 6500
} else {
    var kelvinLow = 2500;
    var kelvinHigh = 9000
}

var options = {};

class TPlinkBulbDevice extends Homey.Device {

    async onInit() {
        getRecovery(this).initialize();


        this.log('device init');
        //        console.dir(this.getSettings()); // for debugging
        //        console.dir(this.getData()); // for debugging
        let settings = this.getSettings();
        let id = this.getData().id;
        this.log('id: ', id);
        this.log('name: ', this.getName());
        this.log('class: ', this.getClass());
        this.log('settings IP address: ', settings["settingIPAddress"])
        //this.log('settings totalOffset: ', settings["totalOffset"])
        //totalOffset = settings["totalOffset"];

        // in case the device was not paired with a version including the dynamicIp setting, set it to false
        if ((settings["dynamicIp"] != undefined) && (typeof (settings["dynamicIp"]) === 'boolean')) {
            this.log("dynamicIp is defined: " + settings["dynamicIp"])
        } else {
            this.setSettings({
                dynamicIp: false
            }).catch(this.error);
        }

        this.oldColorTemp = ""; 
        this.oldHue = ""; 
        this.oldSaturation = ""; 
        this.oldBrightness = ""; 
        this.unreachableCount = 0; 
        this.discoverCount = 0; 
        this.oldBulbState = this.getCapabilityValue('onoff') === true ? 1 : 0; 

        let interval;
        // Ensures that the pollingInterval is properly set during initialization
        if (typeof settings["pollingInterval"] === 'number') {
            this.log("Polling interval is set: " + settings["pollingInterval"] + " seconds");
            interval = parseInt(settings["pollingInterval"], 10); // Safely parse it to an integer
        } else {
            // Default value set if pollingInterval is not defined or is incorrectly set
            try {
                await this.setSettings({ pollingInterval: 10 }); // Use await to ensure settings are applied
                this.log("Polling interval was undefined, set to default: 10 seconds");
                interval = 10; // Set interval to default after ensuring settings are applied
            } catch (error) {
                this.error('Failed to set default polling interval:', error);
                interval = 10; // Optionally set a default even in case of error to ensure continuity
            }
        }

        this.pollDevice(interval);

        // Capabilities: "measure_power", "meter_power""
        //"onoff", "dim", "light_hue", "light_saturation","light_mode","light_temperature"
        // Scenes send these one by one in no fixed order, so handle them as one change.
        this.registerMultipleCapabilityListener(
            ['onoff', 'dim', 'light_hue', 'light_saturation', 'light_temperature', 'light_mode']
                .filter(capability => this.hasCapability(capability)),
            this.onCapabilitiesSet.bind(this), 250);

        // flow conditions

        // register flow card actions

        this.homey.flow.getActionCard('circadianModeOn').registerRunListener(async (args, state) => {
            return args.device.circadianModeOn(args.device.getSettings().settingIPAddress);
        });

        this.homey.flow.getActionCard('circadianModeOff').registerRunListener(async (args, state) => {
            return args.device.circadianModeOff(args.device.getSettings().settingIPAddress);
        });

        this.homey.flow.getActionCard('transitionOn').registerRunListener(async (args, state) => {
            var transition = args.transition * 1000;
            return args.device.onTransition(args.device.getSettings().settingIPAddress, transition);
        });

        this.homey.flow.getActionCard('transitionOff').registerRunListener(async (args, state) => {
            var transition = args.transition * 1000;
            return args.device.offTransition(args.device.getSettings().settingIPAddress, transition);
        });



    } // end onInit

    onAdded() {
        let id = this.getData().id;
        this.log("Device added: " + id);

        //this.pollDevice(interval);
    }

    // this method is called when the Device is deleted
    onDeleted() {
        getRecovery(this).destroy();
        let id = this.getData().id;
        this.log('device deleted: ', id);
        clearInterval(this.pollingInterval);
        clearTimeout(this.pollStartTimer);
    }

    // this method is called when Homey requests one or more light changes
    async onCapabilitiesSet(values) {
        this.log('Capabilities called: ' + JSON.stringify(values));
        const device = this.getSettings().settingIPAddress;
        const { onoff, dim, light_hue: hue, light_saturation: saturation, light_temperature: temperature } = values;

        // Off wins over any brightness or color stored in the same scene.
        if (onoff === false) {
            await this.powerOff(device);
            // Homey still stores the requested mode, so let the next poll publish the real one.
            if (values.light_mode !== undefined) this.reportedMode = undefined;
            return;
        }

        const percent = value => Math.max(0, Math.min(100, Math.round(value * 100)));
        const state = {};
        const applied = {};
        let selectedMode = values.light_mode;
        if (selectedMode === undefined) {
            if (hue !== undefined || saturation !== undefined) selectedMode = mode.color;
            else if (temperature !== undefined) selectedMode = mode.temperature;
        }

        // LB120 and KL120 have a light mode but cannot show colors.
        const hasColor = this.hasCapability('light_hue');
        if (!hasColor && temperature !== undefined) selectedMode = mode.temperature;
        // A scene can hold values of both modes. Only those of the selected mode apply.
        if (selectedMode === mode.temperature && temperature !== undefined) {
            const kelvin = Math.round((1 - temperature) * (kelvinHigh - kelvinLow) + kelvinLow);
            state.color_temp = Math.max(kelvinLow, Math.min(kelvinHigh, kelvin));
            applied.light_temperature = temperature;
        } else if (selectedMode === mode.color) {
            if (hue !== undefined) {
                state.hue = Math.max(0, Math.min(360, Math.round(hue * 360)));
                applied.light_hue = hue;
            }
            if (saturation !== undefined) {
                state.saturation = percent(saturation);
                applied.light_saturation = saturation;
            }
            // Saturation alone does not switch a white bulb to color, unless color mode is requested.
            if (hue !== undefined || (hasColor && saturation !== undefined && values.light_mode !== undefined)) state.color_temp = 0;
        }

        if (dim !== undefined) {
            // Zero selects the minimum level and leaves the bulb's on/off state alone.
            state.brightness = Math.max(5, percent(dim));
            if (dim > 0) applied.dim = state.brightness / 100;
        }
        // Homey shows 0% while the bulb is off, so raising the level also turns it on.
        // Selecting a mode turns the bulb on as well.
        if (onoff === true || dim > 0 || values.light_mode !== undefined) {
            state.on_off = 1;
            applied.onoff = true;
        }

        if (state.color_temp === undefined && values.light_mode !== undefined) applied.light_mode = values.light_mode;
        // Without other changes, powerOn keeps its slower fade.
        if (Object.keys(state).join() === 'on_off') await this.powerOn(device);
        else await this.setLight(device, state);

        for (const [capability, value] of Object.entries(applied)) {
            await this.setCapabilityValue(capability, value).catch(this.error);
        }
        if (state.color_temp !== undefined) {
            const newMode = state.color_temp === 0 ? mode.color : mode.temperature;
            await this.publishLightMode(newMode);
            // Homey stores the requested mode afterwards, so let the next poll correct a different one.
            if (values.light_mode !== undefined && values.light_mode !== newMode) this.reportedMode = undefined;
        }
    }

    // The mode the bulb is actually in, as confirmed by a command or a poll.
    async publishLightMode(value) {
        if (this.hasCapability('light_mode') && this.getCapabilityValue('light_mode') !== value) {
            try {
                await this.setCapabilityValue('light_mode', value);
                this.log('Light_mode changed: ' + value);
            } catch (err) {
                this.log('Unable to publish light mode: ', err.message);
                return; // The next poll tries again.
            }
        }
        this.reportedMode = value;
    }

async onSettings({ oldSettings, newSettings, changedKeys }) {
        await getRecovery(this).settingsChanged(changedKeys);
        try {
            for (const key of changedKeys) {
                switch (key) {
                    case 'settingIPAddress':
                        this.log('IP address changed to ' + newSettings.settingIPAddress);
                        // Re-initialize connection if IP address changes
                        if (!newSettings.dynamicIp) { // Only reconnect if dynamic IP is not used
                            await this.reinitializeConnection(newSettings.settingIPAddress);
                        }
                        break;
                    case 'pollingInterval':
                        const interval = parseInt(newSettings.pollingInterval, 10) || 10; // Ensure there's a fallback interval
                        this.log('Polling interval changed to ' + interval + ' seconds');
                        clearInterval(this.pollingInterval);
                        clearTimeout(this.pollStartTimer);
                        this.pollDevice(interval); // Start polling with the defined interval
                        break;
                    case 'dynamicIp':
                        this.log('Dynamic IP setting changed to ' + newSettings.dynamicIp);
                        break;
                    default:
                        this.log('Unhandled setting change detected for key:', key);
                        break;
                }
            }
        } catch (error) {
            this.error('Failed to handle settings change:', error);
            throw new Error('Failed to update settings: ' + error.message);
        }
    }

async reinitializeConnection(ipAddress) {
    // Implement the logic to reinitialize the connection
    // For example, update the plug instance
    try {
        const sysInfo = await client.getSysInfo(ipAddress);
        this.plug = client.getPlug({ host: ipAddress, sysInfo });
        this.log('Reinitialized connection to', ipAddress);
    } catch (err) {
        this.error('Error reinitializing connection:', err);
    }
}


    async powerOn(device) {
        try {
            const sysInfo = await client.getSysInfo(device);
            this.bulb = client.getBulb({ host: device, sysInfo: sysInfo });
            options = { "transition_period": 300, "on_off": 1 };
            await this.bulb.lighting.setLightState(options);
        } catch (err) {
            this.log('Error in powerOn method: ', err.message);
            throw err;
        }
    }

    async powerOff(device) {
        try {
            const sysInfo = await client.getSysInfo(device);
            this.bulb = client.getBulb({ host: device, sysInfo: sysInfo });
            options = { "transition_period": 1000, "on_off": 0 };
            await this.bulb.lighting.setLightState(options);
        } catch (err) {
            this.log('Error in powerOff method: ', err.message);
            throw err;
        }
    }

    async setLight(device, state) {
        try {
            const sysInfo = await client.getSysInfo(device);
            this.bulb = client.getBulb({ host: device, sysInfo: sysInfo });
            await this.bulb.lighting.setLightState({ "transition_period": 30, ...state });
        } catch (err) {
            this.log('Error in setLight method: ', err.message);
            throw err;
        }
    }

    getPower(device) {
        this.bulb = client.getBulb({
            host: device
        });
        this.bulb.getSysInfo().then((sysInfo) => {
            if (sysInfo.relay_state === 1) {
                Homey.log('TP Link smartbulb app - light is on ');
                return true;
            } else {
                Homey.log('TP Link smartbulb app - light is off ');
                return false;
            }
        });
    }

    // mode 'normal', 'circadian'
    async circadianModeOn(device) {
        try {
            const sysInfo = await client.getSysInfo(device);
            this.bulb = client.getBulb({ host: device, sysInfo: sysInfo });
            options = { "transition_period": 100, "mode": "circadian" };
            await this.bulb.lighting.setLightState(options);
        } catch (err) {
            this.log('Error in circadianModeOn method: ', err.message);
            throw err;
        }
    }


    async circadianModeOff(device) {
        try {
            const sysInfo = await client.getSysInfo(device);
            this.bulb = client.getBulb({ host: device, sysInfo: sysInfo });
            options = { "transition_period": 100, "mode": "normal", "brightness": 100 };
            await this.bulb.lighting.setLightState(options);
        } catch (err) {
            this.log('Error in circadianModeOff method: ', err.message);
            throw err;
        }
    }


    async onTransition(device, transition) {
        try {
            const sysInfo = await client.getSysInfo(device);
            this.bulb = client.getBulb({ host: device, sysInfo: sysInfo });
            options = { "transition_period": transition, "on_off": 1, "brightness": 100 };
            await this.bulb.lighting.setLightState(options);
        } catch (err) {
            this.log('Error in onTransition method: ', err.message);
            throw err;
        }
    }


    async offTransition(device, transition) {
        try {
            const sysInfo = await client.getSysInfo(device);
            this.bulb = client.getBulb({ host: device, sysInfo: sysInfo });
            options = { "transition_period": transition, "on_off": 0 };
            await this.bulb.lighting.setLightState(options);
        } catch (err) {
            this.log('Error in offTransition method: ', err.message);
            throw err;
        }
    }




    async getStatus() {
        const recovery = getRecovery(this);
        const poll = recovery.beginPoll();
        if (!poll) return;

        let settings = this.getSettings();
        let device = settings.settingIPAddress;
        let deviceId = settings.deviceId;
        //this.log("DeviceId device: " + deviceId);

        try {
            const sysInfo = await client.getSysInfo(device);
            if (!recovery.isCurrent(poll)) return;
            this.bulb = client.getBulb({
                host: device, sysInfo: sysInfo
            });

            if (settings.deviceId === undefined && sysInfo.deviceId) {
                await this.setSettings({ deviceId: sysInfo.deviceId });
            }

            this.oldColorTemp = this.getCapabilityValue('light_temperature');
            this.oldHue = this.getCapabilityValue('light_hue');
            this.oldSaturation = this.getCapabilityValue('light_saturation');
            this.oldBrightness = this.getCapabilityValue('dim');
            this.oldBulbState = this.getCapabilityValue('onoff') === true ? 1 : 0;

            await this.bulb.lighting.getLightState().then((bulbState) => {
                    if (!recovery.responded(poll)) return;

                    if (this.oldBulbState !== bulbState.on_off) {
                         this.log('getLightState after change: ' + JSON.stringify(bulbState));
                        if (bulbState.on_off === 1) {
                            this.log('Bulb poll state - on');
                            this.setCapabilityValue('onoff', true)
                                .catch(this.error);
                        } else if (bulbState.on_off === 0) {
                            this.log('Bulb poll state - off ');
                            this.setCapabilityValue('onoff', false)
                                .catch(this.error);
                        } else {
                        //    this.log("BulbState.on_off undefined");
                        }
                        this.oldBulbState = bulbState.on_off; 
                    } else {
                        //    this.log("Bulb state unchanged.");
                    }

               if (bulbState.on_off === 1) {
                    //this.log('Bulb poll state - on');
                    this.setCapabilityValue('onoff', true)
                        .catch(this.error);

                    // bulbState mode: circadian or normal. Only for models with a color temperature.
                    if (this.hasCapability('light_temperature')) {
                        if (bulbState.mode == "normal") {
                            recovery.logChanged('bulbMode', bulbState.mode, 'Bulb state: normal');
                        } else if (bulbState.mode == "circadian") {
                            recovery.logChanged('bulbMode', bulbState.mode, 'Bulb state: circadian');
                        }

                        if (Number.isFinite(bulbState.color_temp)) {
                            const ratio = 1 - ((bulbState.color_temp - kelvinLow) / (kelvinHigh - kelvinLow));
                            const newTemperature = bulbState.color_temp === 0 ? 0 : this.round(Math.max(0, Math.min(1, ratio)), 2);
                            if (this.oldColorTemp !== newTemperature) {
                                this.log('ColorTemp changed: ' + newTemperature);
                                this.setCapabilityValue('light_temperature', newTemperature)
                                    .catch(this.error);
                            }
                        }
                    }

                    if (this.hasCapability('light_saturation') && Number.isFinite(bulbState.saturation) &&
                        this.oldSaturation !== bulbState.saturation / 100) {
                        this.log('Saturation changed: ' + bulbState.saturation);
                        this.setCapabilityValue('light_saturation', bulbState.saturation / 100)
                            .catch(this.error);
                    }

                    if (this.hasCapability('light_hue') && Number.isFinite(bulbState.hue)) {
                        const newHue = this.round(bulbState.hue / 360, 2);
                        if (this.oldHue !== newHue) {
                            this.log('Hue changed: ' + newHue);
                            this.setCapabilityValue('light_hue', newHue)
                                .catch(this.error);
                        }
                    }

                    if (typeof bulbState.brightness === 'number') {
                        recovery.loggedValues.delete('brightnessAvailable');
                        let newBrightness = bulbState.brightness / 100;
                        if (this.oldBrightness !== newBrightness) {
                            this.log('Brightness changed: ' + newBrightness);
                            this.setCapabilityValue('dim', newBrightness)
                                .catch(this.error);
                        }
                    } else {
                        recovery.logChanged('brightnessAvailable', false, 'Brightness data not available.');
                    }

                    // Publish on the first poll after a start and when the bulb itself changes mode,
                    // so a mode selected in Homey is not undone by every poll.
                    if (Number.isFinite(bulbState.color_temp)) {
                        const reportedMode = bulbState.color_temp === 0 ? mode.color : mode.temperature;
                        if (this.reportedMode !== reportedMode) void this.publishLightMode(reportedMode);
                    }

                } else if (bulbState.on_off === 0 && this.oldBrightness !== 0) {
                    // The bulb retains its last brightness while off; Homey shows the output level.
                    this.setCapabilityValue('dim', 0)
                        .catch(this.error);
                }
            });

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
            } catch (err) {
                this.log("Error during polling: " + err.message);
                // Optionally, handle reconnection or retry logic here
            }
        };
        this.pollStartTimer = setTimeout(() => {
            this.pollStartTimer = null;
            this.pollingInterval = setInterval(pollStatus, 1000 * interval);
            void pollStatus();
        }, Math.floor(Math.random() * 1000 * interval));
    }


    round(value, decimals) {
        return Number(Math.round(value + 'e' + decimals) + 'e-' + decimals);
    }

    discover() {
        return getRecovery(this).discover({
            createClient: () => new Client({ logLevel: 'silent' }),
            type: 'bulb',
        });
    }

}

module.exports = TPlinkBulbDevice;
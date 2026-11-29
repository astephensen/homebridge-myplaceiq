'use strict';

/**
 * Represents one "aircon" system from MyPlaceIQ (body.aircons[id]) as:
 *  - a Thermostat service for Off / Heat / Cool + target temperature
 *  - a "Dry" switch and a "Fan" switch, since HomeKit's thermostat has no
 *    native dry/fan-only mode (same trick homebridge-myplace uses for the
 *    older MyAir/MyPlace API).
 */
class SystemAccessory {
  constructor(platform, accessory, airconId) {
    this.platform = platform;
    this.accessory = accessory;
    this.airconId = airconId;
    this.log = platform.log;

    const { Service, Characteristic } = platform;
    this.Service = Service;
    this.Characteristic = Characteristic;
    this.name = accessory.displayName;
    this.latestAircon = null;

    const infoService = accessory.getService(Service.AccessoryInformation)
      || accessory.addService(Service.AccessoryInformation);
    infoService
      .setCharacteristic(Characteristic.Manufacturer, 'Advantage Air')
      .setCharacteristic(Characteristic.Model, 'MyPlaceIQ Q-Hub')
      .setCharacteristic(Characteristic.SerialNumber, `aircon-${airconId}`)
      .setCharacteristic(Characteristic.FirmwareRevision, require('../package.json').version);

    this.thermostat = accessory.getService(Service.Thermostat)
      || accessory.addService(Service.Thermostat, this.name);

    this.thermostat.setCharacteristic(
      Characteristic.TemperatureDisplayUnits,
      Characteristic.TemperatureDisplayUnits.CELSIUS,
    );

    this.thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          Characteristic.TargetHeatingCoolingState.OFF,
          Characteristic.TargetHeatingCoolingState.HEAT,
          Characteristic.TargetHeatingCoolingState.COOL,
        ],
      })
      .onSet(this.handleSetTargetHeatingCoolingState.bind(this));

    this.thermostat.getCharacteristic(Characteristic.TargetTemperature)
      .setProps({ minValue: 16, maxValue: 30, minStep: 0.5 })
      .onSet(this.handleSetTargetTemperature.bind(this));

    // Off by default: keeps Dry/Fan control. Set to true in config to remove
    // these two switches from HomeKit entirely (no Siri/automation access to
    // Dry or Fan mode either - there's no dial slot to fall back to).
    this.hideDryFanSwitches = !!(platform.config && platform.config.hideDryFanSwitches);

    if (this.hideDryFanSwitches) {
      this.dryModeService = null;
      this.fanModeService = null;
      // Clean up switches/services left over from a previous run/version, if any.
      const staleDry = accessory.getServiceById(Service.Switch, 'dry');
      if (staleDry) accessory.removeService(staleDry);
      const staleFanSwitch = accessory.getServiceById(Service.Switch, 'fan');
      if (staleFanSwitch) accessory.removeService(staleFanSwitch);
      const staleFanv2 = accessory.getServiceById(Service.Fanv2, 'fan');
      if (staleFanv2) accessory.removeService(staleFanv2);
    } else {
      this.dryModeService = accessory.getServiceById(Service.Switch, 'dry')
        || accessory.addService(Service.Switch, `${this.name} Dry Mode`, 'dry');
      this.labelService(this.dryModeService, 'Dry Mode');
      this.dryModeService.getCharacteristic(Characteristic.On)
        .onSet((value) => this.handleSetModeSwitch('dry', value));

      // Fan-only mode is a Fanv2 tile by default (fan icon). With
      // fanModeAsSwitch it's a plain "Fan Mode" switch instead, so it isn't
      // confused with the Fan Speed tile. Whichever isn't in use is removed
      // (it may be left over from a previous run or version).
      this.fanModeIsSwitch = !!(platform.config && platform.config.fanModeAsSwitch);
      if (this.fanModeIsSwitch) {
        const staleFanv2 = accessory.getServiceById(Service.Fanv2, 'fan');
        if (staleFanv2) accessory.removeService(staleFanv2);
        this.fanModeService = accessory.getServiceById(Service.Switch, 'fan')
          || accessory.addService(Service.Switch, `${this.name} Fan Mode`, 'fan');
        // 'Fan Only' was this switch's label in an earlier build: replace it.
        this.labelService(this.fanModeService, 'Fan Mode', ['Fan Only']);
        this.fanModeService.getCharacteristic(Characteristic.On)
          .onSet((value) => this.handleSetModeSwitch('fan', !!value));
      } else {
        const staleFanSwitch = accessory.getServiceById(Service.Switch, 'fan');
        if (staleFanSwitch) accessory.removeService(staleFanSwitch);
        this.fanModeService = accessory.getServiceById(Service.Fanv2, 'fan')
          || accessory.addService(Service.Fanv2, `${this.name} Fan Mode`, 'fan');
        this.labelService(this.fanModeService, 'Fan Mode');
        this.fanModeService.getCharacteristic(Characteristic.Active)
          .onSet((value) => this.handleSetModeSwitch('fan', value === Characteristic.Active.ACTIVE));
      }
    }

    // Fan speed: a separate Fanv2 tile whose slider is the aircon's fan
    // speed (1..allowedFanSpeeds, spread across 0-100%) and whose Auto/Manual
    // toggle is the hub's "MyFan" auto setting. Fan speed is a whole-system
    // setting stored separately for heating and cooling (fan-only mode
    // shares the cooling values), so this always reflects/sets the values
    // for whatever mode the system is in right now. Dry mode has no fan
    // speed control on the hub, so changes are ignored there.
    this.hideFanSpeed = !!(platform.config && platform.config.hideFanSpeed);
    this.fanSpeeds = 3; // replaced by the hub's allowedFanSpeeds on first update
    if (this.hideFanSpeed) {
      this.fanSpeedService = null;
      const stale = accessory.getServiceById(Service.Fanv2, 'fanspeed');
      if (stale) accessory.removeService(stale);
    } else {
      this.fanSpeedService = accessory.getServiceById(Service.Fanv2, 'fanspeed')
        || accessory.addService(Service.Fanv2, `${this.name} Fan Speed`, 'fanspeed');
      this.labelService(this.fanSpeedService, 'Fan Speed');
      this.fanSpeedService.getCharacteristic(Characteristic.Active)
        .onSet(this.handleSetFanSpeedActive.bind(this));
      this.fanSpeedService.getCharacteristic(Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
        .onSet(this.handleSetRotationSpeed.bind(this));
      this.fanSpeedService.getCharacteristic(Characteristic.TargetFanState)
        .onSet(this.handleSetTargetFanState.bind(this));
    }
  }

  /** Give a secondary service its own label in the Home app. Recent iOS
   *  versions show only the accessory's name ("Aircon") on every service
   *  unless the service has a ConfiguredName. Only set when empty (or still
   *  one of the plugin's own old labels), so a name you change in the Home
   *  app isn't overwritten on restart. */
  labelService(service, label, oldLabels = []) {
    const { Characteristic } = this;
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    const current = service.getCharacteristic(Characteristic.ConfiguredName).value;
    if (!current || oldLabels.includes(current)) {
      service.setCharacteristic(Characteristic.ConfiguredName, label);
    }
  }

  /** Which set of fan settings applies: cool/fan share the cooling ones. */
  fanSide(mode) {
    return mode === 'cool' || mode === 'fan' ? 'cool' : 'heat';
  }

  speedToPercent(speed) {
    return Math.round((speed / this.fanSpeeds) * 100);
  }

  percentToSpeed(percent) {
    const speed = Math.ceil((percent / 100) * this.fanSpeeds);
    return Math.min(this.fanSpeeds, Math.max(1, speed));
  }

  /** Refresh all HomeKit characteristics from a fresh getFullData() body. */
  updateFromData(data) {
    const aircon = (data.aircons || {})[this.airconId];
    if (!aircon) return;
    this.latestAircon = aircon;

    const { Characteristic } = this;
    const isOn = !!aircon.isOn;
    const mode = aircon.mode; // 'heat' | 'cool' | 'dry' | 'fan'

    const targetState = !isOn
      ? Characteristic.TargetHeatingCoolingState.OFF
      : mode === 'cool'
        ? Characteristic.TargetHeatingCoolingState.COOL
        : mode === 'heat'
          ? Characteristic.TargetHeatingCoolingState.HEAT
          // dry/fan have no thermostat equivalent; shown via the switches below
          : Characteristic.TargetHeatingCoolingState.OFF;

    const currentState = !isOn
      ? Characteristic.CurrentHeatingCoolingState.OFF
      : mode === 'cool'
        ? Characteristic.CurrentHeatingCoolingState.COOL
        : mode === 'heat'
          ? Characteristic.CurrentHeatingCoolingState.HEAT
          : Characteristic.CurrentHeatingCoolingState.OFF;

    this.thermostat.updateCharacteristic(Characteristic.TargetHeatingCoolingState, targetState);
    this.thermostat.updateCharacteristic(Characteristic.CurrentHeatingCoolingState, currentState);

    if (typeof aircon.actualTemperature === 'number') {
      this.thermostat.updateCharacteristic(
        Characteristic.CurrentTemperature,
        aircon.actualTemperature,
      );
    }

    const targetTemp = mode === 'cool' ? aircon.targetTemperatureCool : aircon.targetTemperatureHeat;
    if (typeof targetTemp === 'number') {
      this.thermostat.updateCharacteristic(Characteristic.TargetTemperature, targetTemp);
    }

    if (this.dryModeService) {
      this.dryModeService.updateCharacteristic(Characteristic.On, isOn && mode === 'dry');
    }
    if (this.fanModeService) {
      const fanActive = isOn && mode === 'fan';
      if (this.fanModeIsSwitch) {
        this.fanModeService.updateCharacteristic(Characteristic.On, fanActive);
      } else {
        this.fanModeService.updateCharacteristic(
          Characteristic.Active,
          fanActive ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
        );
      }
    }

    if (this.fanSpeedService) {
      if (Number.isInteger(aircon.allowedFanSpeeds) && aircon.allowedFanSpeeds > 0) {
        this.fanSpeeds = aircon.allowedFanSpeeds;
      }
      const side = this.fanSide(mode);
      const speed = side === 'cool' ? aircon.fanSpeedCool : aircon.fanSpeedHeat;
      const myFan = side === 'cool' ? aircon.isMyFanCoolingEnabled : aircon.isMyFanHeatingEnabled;

      this.fanSpeedService.updateCharacteristic(
        Characteristic.Active,
        isOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
      );
      this.fanSpeedService.updateCharacteristic(
        Characteristic.CurrentFanState,
        isOn ? Characteristic.CurrentFanState.BLOWING_AIR : Characteristic.CurrentFanState.INACTIVE,
      );
      this.fanSpeedService.updateCharacteristic(
        Characteristic.TargetFanState,
        myFan ? Characteristic.TargetFanState.AUTO : Characteristic.TargetFanState.MANUAL,
      );
      if (typeof speed === 'number' && speed > 0) {
        this.fanSpeedService.updateCharacteristic(
          Characteristic.RotationSpeed,
          this.speedToPercent(Math.min(speed, this.fanSpeeds)),
        );
      }
    }
  }

  /** The Fan Speed tile's on/off is the system's on/off (in its current mode). */
  async handleSetFanSpeedActive(value) {
    const on = value === this.Characteristic.Active.ACTIVE;
    const isOn = !!(this.latestAircon && this.latestAircon.isOn);
    if (on === isOn) return; // HomeKit re-sends Active alongside slider moves
    await this.sendAndRefresh(
      [{ __type: 'SetAirconOnOff', airconId: this.airconId, isOn: on }],
      on ? 'set On' : 'set Off',
    );
  }

  async handleSetRotationSpeed(value) {
    if (value <= 0) return; // dragging to 0 also sends Active=0, handled above
    const mode = this.latestAircon && this.latestAircon.mode;
    if (mode === 'dry') {
      this.log.info(`[MyPlaceIQ] "${this.name}": fan speed can't be changed in dry mode.`);
      this.platform.refreshSoon(0);
      return;
    }
    const side = this.fanSide(mode);
    const speed = this.percentToSpeed(value);
    const prefix = side === 'cool' ? 'Cool' : 'Heat';
    const myFanType = side === 'cool' ? 'SetMyFanCoolingEnabled' : 'SetMyFanHeatingEnabled';
    // Sent as two separate requests, in this order, as the reference
    // integration does: turn MyFan (auto) off, then set the manual speed.
    await this.sendSequence([
      [{ __type: myFanType, airconId: this.airconId, isEnabled: false }],
      [{ __type: `SetAircon${prefix}FanSpeed`, airconId: this.airconId, fanSpeed: speed }],
    ], `set ${side} fan speed ${speed}/${this.fanSpeeds}`);
  }

  async handleSetTargetFanState(value) {
    const mode = this.latestAircon && this.latestAircon.mode;
    if (mode === 'dry') {
      this.log.info(`[MyPlaceIQ] "${this.name}": fan speed can't be changed in dry mode.`);
      this.platform.refreshSoon(0);
      return;
    }
    const side = this.fanSide(mode);
    const auto = value === this.Characteristic.TargetFanState.AUTO;
    const type = side === 'cool' ? 'SetMyFanCoolingEnabled' : 'SetMyFanHeatingEnabled';
    await this.sendAndRefresh(
      [{ __type: type, airconId: this.airconId, isEnabled: auto }],
      `set ${side} fan ${auto ? 'auto (MyFan)' : 'manual'}`,
    );
  }

  async sendSequence(commandGroups, description) {
    this.platform.changeLog.command(this.name, description);
    try {
      for (const commands of commandGroups) {
        await this.platform.client.sendCommand({ commands });
      }
    } catch (err) {
      this.platform.changeLog.commandFailed(this.name, err.message);
      this.log.error(`[MyPlaceIQ] command failed for "${this.name}": ${err.message}`);
    }
    this.platform.refreshSoon();
  }

  async handleSetTargetHeatingCoolingState(value) {
    const { Characteristic } = this;
    let commands;
    let description;
    if (value === Characteristic.TargetHeatingCoolingState.OFF) {
      commands = [{ __type: 'SetAirconOnOff', airconId: this.airconId, isOn: false }];
      description = 'set Off';
    } else {
      const mode = value === Characteristic.TargetHeatingCoolingState.COOL ? 'cool' : 'heat';
      commands = [
        { __type: 'SetAirconOnOff', airconId: this.airconId, isOn: true },
        { __type: 'SetAirconMode', airconId: this.airconId, mode },
      ];
      description = `set ${mode} mode`;
    }
    await this.sendAndRefresh(commands, description);
  }

  async handleSetTargetTemperature(value) {
    const mode = this.latestAircon && this.latestAircon.mode === 'cool' ? 'cool' : 'heat';
    const type = mode === 'cool' ? 'SetAirconCoolTemperature' : 'SetAirconHeatTemperature';
    const temperature = Math.round(value * 2) / 2;
    await this.sendAndRefresh(
      [{ __type: type, airconId: this.airconId, temperature }],
      `set ${mode} target ${temperature}°C`,
    );
  }

  async handleSetModeSwitch(mode, on) {
    const commands = on
      ? [
        { __type: 'SetAirconOnOff', airconId: this.airconId, isOn: true },
        { __type: 'SetAirconMode', airconId: this.airconId, mode },
      ]
      : [{ __type: 'SetAirconOnOff', airconId: this.airconId, isOn: false }];
    await this.sendAndRefresh(commands, on ? `set ${mode} mode` : 'set Off');
  }

  async sendAndRefresh(commands, description) {
    this.platform.changeLog.command(this.name, description);
    try {
      await this.platform.client.sendCommand({ commands });
    } catch (err) {
      this.platform.changeLog.commandFailed(this.name, err.message);
      this.log.error(`[MyPlaceIQ] command failed for "${this.name}": ${err.message}`);
    }
    this.platform.refreshSoon();
  }
}

module.exports = { SystemAccessory };

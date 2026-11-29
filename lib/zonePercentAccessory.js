'use strict';

// Hub command for setting a percentage zone's open %, per side (Cool/Heat).
// SetZoneCoolPercentage was captured from the official app's traffic; the
// heat variant is assumed by symmetry (as with SetZoneCool/HeatTemperature).
const PERCENT_COMMAND = {
  cool: { type: 'SetZoneCoolPercentage', field: 'percent' },
  heat: { type: 'SetZoneHeatPercentage', field: 'percent' },
};
const PERCENT_STEP = 5;

/**
 * Represents a zone whose hub zoneType is "percentage" (it's set to a fixed
 * open %, rather than controlled by a temperature target) as a Fanv2 tile:
 *  - Active        = zone open / closed (SetZoneOpenClose)
 *  - RotationSpeed = the zone's target open %, for the system's current mode
 *
 * The hub stores a separate % for heating and cooling (targetPercentHeat /
 * targetPercentCool). Like fan speed, fan-only and dry modes use the cooling
 * value. No temperature control is offered.
 */
class ZonePercentAccessory {
  constructor(platform, accessory, zoneId, airconId) {
    this.platform = platform;
    this.accessory = accessory;
    this.zoneId = zoneId;
    this.airconId = airconId;
    this.log = platform.log;

    const { Service, Characteristic } = platform;
    this.Service = Service;
    this.Characteristic = Characteristic;
    this.name = accessory.displayName;
    this.latestZone = null;
    this.latestAircon = null;

    const infoService = accessory.getService(Service.AccessoryInformation)
      || accessory.addService(Service.AccessoryInformation);
    infoService
      .setCharacteristic(Characteristic.Manufacturer, 'Advantage Air')
      .setCharacteristic(Characteristic.Model, 'MyPlaceIQ Zone')
      .setCharacteristic(Characteristic.SerialNumber, `zone-${zoneId}`)
      .setCharacteristic(Characteristic.FirmwareRevision, require('../package.json').version);

    // This accessory may have been a temperature (Thermostat) zone in an
    // earlier version of the plugin: remove those services.
    const staleThermostat = accessory.getService(Service.Thermostat);
    if (staleThermostat) accessory.removeService(staleThermostat);
    const stalePriority = accessory.getServiceById(Service.Switch, 'priority');
    if (stalePriority) accessory.removeService(stalePriority);

    this.fan = accessory.getServiceById(Service.Fanv2, 'zonepercent')
      || accessory.addService(Service.Fanv2, this.name, 'zonepercent');
    this.fan.getCharacteristic(Characteristic.Active)
      .onSet(this.handleSetActive.bind(this));
    this.fan.getCharacteristic(Characteristic.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: PERCENT_STEP })
      .onSet(this.handleSetPercent.bind(this));
  }

  side() {
    return this.latestAircon && this.latestAircon.mode === 'heat' ? 'heat' : 'cool';
  }

  updateFromData(data) {
    const zone = (data.zones || {})[this.zoneId];
    const aircon = (data.aircons || {})[this.airconId];
    if (!zone || !aircon) return;
    this.latestZone = zone;
    this.latestAircon = aircon;

    const { Characteristic } = this;
    this.fan.updateCharacteristic(
      Characteristic.Active,
      zone.isOn ? Characteristic.Active.ACTIVE : Characteristic.Active.INACTIVE,
    );
    const percent = this.side() === 'heat' ? zone.targetPercentHeat : zone.targetPercentCool;
    if (typeof percent === 'number' && percent > 0) {
      this.fan.updateCharacteristic(Characteristic.RotationSpeed, Math.min(100, percent));
    }
  }

  async handleSetActive(value) {
    const isOpen = value === this.Characteristic.Active.ACTIVE;
    if (this.latestZone && !!this.latestZone.isOn === isOpen) return; // re-sent with slider moves
    await this.sendAndRefresh(
      [{ __type: 'SetZoneOpenClose', zoneId: this.zoneId, isOpen }],
      `set ${isOpen ? 'open' : 'closed'}`,
    );
  }

  async handleSetPercent(value) {
    if (value <= 0) return; // dragging to 0 also sends Active=0, handled above
    const percent = Math.min(100, Math.max(PERCENT_STEP, Math.round(value / PERCENT_STEP) * PERCENT_STEP));
    const side = this.side();
    const { type, field } = PERCENT_COMMAND[side];
    await this.sendAndRefresh(
      [{ __type: type, zoneId: this.zoneId, [field]: percent }],
      `set ${side} open ${percent}%`,
    );
  }

  async sendAndRefresh(commands, description) {
    this.platform.changeLog.command(this.name, description);
    try {
      await this.platform.client.sendCommand({ commands });
    } catch (err) {
      this.platform.changeLog.commandFailed(this.name, err.message);
      this.log.error(`[MyPlaceIQ] command failed for zone "${this.name}": ${err.message}`);
    }
    this.platform.refreshSoon();
  }
}

module.exports = { ZonePercentAccessory, PERCENT_COMMAND };

'use strict';

const { MyPlaceIQClient } = require('./client');
const { SystemAccessory } = require('./systemAccessory');
const { ZoneAccessory } = require('./zoneAccessory');
const { ZonePercentAccessory, PERCENT_COMMAND } = require('./zonePercentAccessory');
const { planZoneChange } = require('./zoneBalance');
const { ChangeLog } = require('./changeLog');

const PLUGIN_NAME = 'homebridge-myplaceiq';
const PLATFORM_NAME = 'MyPlaceIQ';

class MyPlaceIQPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    // uuid -> cached PlatformAccessory (restored by Homebridge on restart)
    this.accessories = new Map();
    // active accessory handler instances (SystemAccessory / ZoneAccessory)
    this.handlers = [];
    this.pollTimer = null;

    if (!this.config.host || !this.config.clientId || !this.config.clientSecret) {
      this.log.error(
        '[MyPlaceIQ] Missing required config (host, clientId, clientSecret). Plugin will not start.',
      );
      return;
    }

    this.client = new MyPlaceIQClient({
      host: this.config.host,
      port: this.config.port || 8086,
      clientId: this.config.clientId,
      clientSecret: this.config.clientSecret,
      log: this.log,
    });

    this.pollIntervalMs = (this.config.pollInterval || 30) * 1000;

    this.changeLog = new ChangeLog({
      storagePath: api.user.storagePath(),
      log: this.log,
      toConsole: this.config.logChangesToConsole,
      retentionDays: this.config.changeLogRetentionDays,
    });

    this.api.on('didFinishLaunching', () => {
      this.discoverDevices();
    });

    this.api.on('shutdown', () => {
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this._refreshTimer) clearTimeout(this._refreshTimer);
      if (this.changeLog) this.changeLog.stop();
    });
  }

  /** Called by Homebridge for every cached accessory it restores from disk. */
  configureAccessory(accessory) {
    this.log.debug?.(`[MyPlaceIQ] Restoring cached accessory: ${accessory.displayName}`);
    this.accessories.set(accessory.UUID, accessory);
  }

  async discoverDevices() {
    try {
      const data = await this._guardedFetch();
      if (data) {
        this.changeLog.diff(data); // first call just sets the baseline
        this.latestData = data;
        this.registerFromData(data);
        this.log.info(`[MyPlaceIQ] Connected to hub at ${this.config.host}:${this.config.port || 8086}`);
      }
    } catch (err) {
      this.log.error(`[MyPlaceIQ] Initial connection failed: ${err.message}. Will keep retrying on the poll interval.`);
    }
    this.startPolling();
  }

  registerFromData(data) {
    const aircons = data.aircons || {};
    const zones = data.zones || {};
    const seenUUIDs = new Set();
    const newHandlers = [];

    // Whether to fold the whole-system control into a "primary" zone that
    // can't be independently closed (isClickable === false - e.g. a zone
    // named "Family" that always stays open), instead of also creating a
    // separate generic system accessory. Defaults on, since a non-closable
    // zone effectively *is* the system from the occupant's point of view.
    const useZoneAsSystem = !this.config || this.config.primaryZoneControlsSystem !== false;

    for (const [airconId, airconData] of Object.entries(aircons)) {
      const zoneOrder = airconData.zoneOrder || [];

      let primaryZoneId = null;
      if (useZoneAsSystem) {
        primaryZoneId = zoneOrder.find((zoneId) => {
          const z = zones[zoneId];
          return z && z.isVisible && z.isClickable === false;
        }) || null;
      }

      if (primaryZoneId) {
        // Represent the whole system through the non-closable zone's own
        // accessory: full Off/Heat/Cool thermostat + Dry/Fan switches, named
        // after the zone (e.g. "Family") rather than a separate accessory.
        const zoneData = zones[primaryZoneId];
        const uuid = this.api.hap.uuid.generate(`myplaceiq-zone-${primaryZoneId}`);
        seenUUIDs.add(uuid);
        const accessory = this.getOrCreateAccessory(uuid, zoneData.name || 'System');
        accessory.context.zoneId = primaryZoneId;
        accessory.context.airconId = airconId;
        accessory.context.isPrimaryZone = true;
        const handler = new SystemAccessory(this, accessory, airconId);
        handler.updateFromData(data);
        newHandlers.push(handler);
      } else {
        // No non-closable zone found (or the feature is disabled) - fall
        // back to a standalone system accessory, as before.
        const uuid = this.api.hap.uuid.generate(`myplaceiq-aircon-${airconId}`);
        seenUUIDs.add(uuid);
        const accessory = this.getOrCreateAccessory(uuid, airconData.name || 'Aircon');
        accessory.context.airconId = airconId;
        const handler = new SystemAccessory(this, accessory, airconId);
        handler.updateFromData(data);
        newHandlers.push(handler);
      }

      for (const zoneId of zoneOrder) {
        if (zoneId === primaryZoneId) continue; // already handled above
        const zoneData = zones[zoneId];
        if (!zoneData || !zoneData.isVisible) continue;

        const zUuid = this.api.hap.uuid.generate(`myplaceiq-zone-${zoneId}`);
        seenUUIDs.add(zUuid);
        const zAccessory = this.getOrCreateAccessory(zUuid, zoneData.name || 'Zone');
        zAccessory.context.zoneId = zoneId;
        zAccessory.context.airconId = airconId;
        const ZoneClass = this.usePercentZone(zoneData) ? ZonePercentAccessory : ZoneAccessory;
        const zHandler = new ZoneClass(this, zAccessory, zoneId, airconId);
        zHandler.updateFromData(data);
        newHandlers.push(zHandler);
      }
    }

    this.handlers = newHandlers;

    // Unregister any accessory from a previous run that no longer appears
    // in the hub's data (e.g. a zone was removed/hidden).
    const stale = [];
    for (const [uuid, accessory] of this.accessories.entries()) {
      if (!seenUUIDs.has(uuid)) {
        stale.push(accessory);
        this.accessories.delete(uuid);
      }
    }
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      this.log.info(`[MyPlaceIQ] Removed ${stale.length} stale accessory(ies).`);
    }
  }

  /** Whether a zone gets the open-% fan tile instead of a thermostat.
   *  config.zoneControl: "auto" (default) follows the hub - zones it reports
   *  as zoneType "percentage" (set to an open % rather than a temperature
   *  target) get the fan tile; "fan" or "temperature" forces every zone. */
  usePercentZone(zoneData) {
    const mode = this.config.zoneControl || 'auto';
    if (mode === 'fan') return true;
    if (mode === 'temperature') return false;
    return zoneData.zoneType === 'percentage';
  }

  /** The hub commands for turning a zone tile on or off, or null if there's
   *  nothing to do. A zone tile only ever opens or closes its zone - it never
   *  turns the aircon on or off, matching the MyPlaceIQ app. */
  zoneOnOffCommands(zoneId, zone, wantOn) {
    if (zone && !!zone.isOn === wantOn) return null; // already that way
    return {
      commands: [{ __type: 'SetZoneOpenClose', zoneId, isOpen: wantOn }],
      description: wantOn ? 'open' : 'close',
    };
  }

  /** Which of a zone's percentages is in use: heat in heat mode, otherwise
   *  cool (fan-only and dry share the cooling values). */
  percentSide(airconId) {
    const aircon = ((this.latestData && this.latestData.aircons) || {})[airconId];
    return aircon && aircon.mode === 'heat' ? 'heat' : 'cool';
  }

  percentCommand(side, zoneId, percent) {
    const { type, field } = PERCENT_COMMAND[side];
    return { __type: type, zoneId, [field]: percent };
  }

  /**
   * Apply a HomeKit change to a zone: { open: bool } or { percent: n }.
   * With config.balanceZones, other open percentage zones are raised first
   * when needed so the open ones still add up to at least 100%, and closing
   * the last open zone is refused. Only HomeKit changes are balanced;
   * changes made in the MyPlaceIQ app or on a wall panel are left alone.
   *
   * Commands go to the hub one at a time, raises first, so airflow never
   * dips below the target while they're applied.
   * @returns {Promise<boolean>} false if the change was refused (the caller
   *          should put its tile back), true otherwise.
   */
  async applyZoneChange(handler, change) {
    const { zoneId, airconId, name } = handler;
    const data = this.latestData || {};
    const zone = (data.zones || {})[zoneId] || handler.latestZone;
    const side = this.percentSide(airconId);
    const steps = []; // [{ name, description, commands }]

    let own = [];
    let ownDescription;
    if (change.open !== undefined) {
      const action = this.zoneOnOffCommands(zoneId, zone, change.open);
      if (!action) return true;
      own = action.commands;
      ownDescription = action.description;
    } else {
      own = [this.percentCommand(side, zoneId, change.percent)];
      ownDescription = `set ${side} open ${change.percent}%`;
    }

    const aircon = (data.aircons || {})[airconId] || {};
    const airconName = aircon.name || 'Aircon';
    let turnAirconOn = false;
    if (this.config.zonesControlAircon && change.open !== undefined) {
      const othersOpen = (aircon.zoneOrder || []).some((id) => {
        const z = (data.zones || {})[id];
        return id !== zoneId && z && z.isVisible && z.isOn;
      });
      if (change.open === false && !othersOpen) {
        // Closing the last open zone: turn the aircon off first (if it's on),
        // then close the zone. Nothing is blowing by then, so balancing
        // doesn't apply - this replaces balanceZones' "last open zone" refusal.
        if (aircon.isOn) {
          steps.push({
            name: airconName,
            description: `turned off - last open zone "${name}" closed (zonesControlAircon)`,
            commands: [{ __type: 'SetAirconOnOff', airconId, isOn: false }],
          });
        }
        steps.push({ name, description: ownDescription, commands: own });
        return this._sendZoneSteps(name, steps);
      }
      // Opening a zone while the aircon is off: open it (after any balancing
      // raises), then turn the aircon on in its last mode.
      turnAirconOn = change.open === true && aircon.isOn === false;
    }

    if (this.config.balanceZones) {
      const zones = (aircon.zoneOrder || [])
        .map((id) => data.zones[id])
        .filter((z) => z && z.isVisible)
        .map((z) => ({
          id: z.id,
          name: z.name,
          isOn: !!z.isOn,
          isPercentage: z.zoneType === 'percentage',
          percent: side === 'heat' ? z.targetPercentHeat : z.targetPercentCool,
        }));
      const plan = planZoneChange({ zones, zoneId, ...change });
      if (plan.refuse) {
        this.log.warn(`[MyPlaceIQ] Not closing "${name}": ${plan.refuse} (balanceZones is on).`);
        this.changeLog.command(name, `close refused - ${plan.refuse}`);
        return false;
      }
      for (const r of plan.raises) {
        steps.push({
          name: r.name,
          description: `raised ${side} open ${r.from}% -> ${r.to}% to keep the total at 100% (balanceZones)`,
          commands: [this.percentCommand(side, r.id, r.to)],
        });
      }
      if (change.percent !== undefined && plan.percent !== change.percent) {
        own = [this.percentCommand(side, zoneId, plan.percent)];
        ownDescription = `set ${side} open ${plan.percent}% (asked for ${change.percent}%, raised to keep the total at 100%)`;
      } else if (change.open !== undefined && plan.percent !== undefined) {
        own = [...own, this.percentCommand(side, zoneId, plan.percent)];
        ownDescription += ` and set ${side} open ${plan.percent}% to keep the total at 100%`;
      }
    }
    steps.push({ name, description: ownDescription, commands: own });
    if (turnAirconOn) {
      steps.push({
        name: airconName,
        description: `turned on - zone "${name}" opened while off (zonesControlAircon)`,
        commands: [{ __type: 'SetAirconOnOff', airconId, isOn: true }],
      });
    }
    return this._sendZoneSteps(name, steps);
  }

  /** Log, then send, each step's commands one at a time, in order. */
  async _sendZoneSteps(name, steps) {
    for (const step of steps) {
      this.changeLog.command(step.name, step.description);
    }
    try {
      for (const step of steps) {
        for (const command of step.commands) {
          await this.client.sendCommand({ commands: [command] });
          this._applyLocally(command);
        }
      }
    } catch (err) {
      this.changeLog.commandFailed(name, err.message);
      this.log.error(`[MyPlaceIQ] command failed for zone "${name}": ${err.message}`);
    }
    // Show the effect on the other tiles now, not at the next poll.
    if (this.latestData) {
      for (const h of this.handlers) h.updateFromData(this.latestData);
    }
    this.refreshSoon();
    return true;
  }

  /** Reflect a sent zone command in latestData straight away, so another
   *  HomeKit change made before the next poll is balanced against it. */
  _applyLocally(command) {
    if (command.__type === 'SetAirconOnOff') {
      const aircon = ((this.latestData && this.latestData.aircons) || {})[command.airconId];
      if (aircon) aircon.isOn = command.isOn;
      return;
    }
    const zone = ((this.latestData && this.latestData.zones) || {})[command.zoneId];
    if (!zone) return;
    if (command.__type === 'SetZoneOpenClose') zone.isOn = command.isOpen;
    if (command.__type === PERCENT_COMMAND.cool.type) zone.targetPercentCool = command.percent;
    if (command.__type === PERCENT_COMMAND.heat.type) zone.targetPercentHeat = command.percent;
  }

  getOrCreateAccessory(uuid, displayName) {
    let accessory = this.accessories.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(displayName, uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.set(uuid, accessory);
      this.log.info(`[MyPlaceIQ] Added new accessory: ${displayName}`);
    } else if (accessory.displayName !== displayName) {
      // Name changed on the hub side - Homebridge doesn't let us rename
      // in place, but we can at least keep context/services in sync.
      accessory.displayName = displayName;
    }
    return accessory;
  }

  startPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => this.pollOnce(), this.pollIntervalMs);
  }

  /** Runs client.getFullData() with a mutex so at most one request to the
   *  hub is ever in flight at a time, regardless of caller (startup
   *  discovery, the regular poll timer, or a post-command refresh). Returns
   *  null if a request was already in flight and this call was skipped.
   */
  async _guardedFetch() {
    if (this._pollInFlight) {
      this.log.debug?.('[MyPlaceIQ] Skipping fetch - one is already in flight.');
      return null;
    }
    this._pollInFlight = true;
    try {
      return await this.client.getFullData();
    } finally {
      this._pollInFlight = false;
    }
  }

  async pollOnce() {
    // The hub is a small embedded device and doesn't appear to handle
    // multiple concurrent WebSocket requests gracefully (seen as timeouts /
    // incomplete responses under real-world load), so every fetch - startup
    // discovery, this regular poll, and post-command refreshes - goes
    // through the same mutex in _guardedFetch() rather than opening
    // simultaneous connections to the hub.
    try {
      const data = await this._guardedFetch();
      if (!data) return; // another fetch was already in flight - skip this round
      this.changeLog.diff(data);
      this.latestData = data;
      for (const handler of this.handlers) {
        handler.updateFromData(data);
      }
    } catch (err) {
      this.log.warn(`[MyPlaceIQ] Poll failed: ${err.message}`);
    }
  }

  /** Called by accessory handlers after sending a command, to resync state
   *  a couple of seconds later (the hub needs a moment to reflect changes,
   *  mirroring the 2s delay used by the reference Home Assistant integration).
   *  Multiple calls within the delay window collapse into a single poll,
   *  rather than each command scheduling its own independent one - avoids
   *  piling up simultaneous requests to the hub when several commands land
   *  close together (e.g. HomeKit re-syncing several accessories at once).
   */
  refreshSoon(delayMs = 2000) {
    if (this._refreshTimer) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this.pollOnce();
    }, delayMs);
  }
}

module.exports = { MyPlaceIQPlatform, PLUGIN_NAME, PLATFORM_NAME };

'use strict';

/**
 * Zone balancing (config.balanceZones). Works out what to change so that,
 * after a HomeKit change to one zone, the open percentage zones of that
 * aircon still add up to at least 100%, and the last open zone isn't closed.
 *
 * Pure function - no hub access - so it can be reasoned about and tested on
 * its own. Only the percentage for the aircon's current mode (heat or cool)
 * is considered, since that's the one the dampers are following.
 *
 * Zones that aren't percentage zones (temperature-controlled) are counted
 * as open/closed for the "last open zone" rule, but contribute nothing to the
 * 100% total: the hub moves their dampers itself, so the plugin can't rely on
 * them staying open. That errs on the side of more airflow.
 *
 * @param {object} args
 * @param {Array<{id, name, isOn, isPercentage, percent}>} args.zones
 *        Every visible zone of the aircon, as the hub last reported them.
 * @param {string} args.zoneId   The zone being changed from HomeKit.
 * @param {number} [args.percent] New open % for that zone (a slider move).
 * @param {boolean} [args.open]   Open (true) or close (false) that zone.
 * @param {number} [args.step]    % granularity; raises are rounded up to it.
 * @returns {{ refuse: string|null, percent: number|undefined,
 *             raises: Array<{id, name, from, to}> }}
 *   refuse  - why the change must not be made (nothing should be sent)
 *   percent - the % to set on the changed zone (may be higher than asked,
 *             if the other zones couldn't make up the shortfall)
 *   raises  - other zones to open further, to send *before* the change itself
 */
function planZoneChange({ zones, zoneId, percent, open, step = 5 }) {
  const state = zones.map((z) => ({ ...z, percent: typeof z.percent === 'number' ? z.percent : 0 }));
  const target = state.find((z) => z.id === zoneId);
  const result = { refuse: null, percent, raises: [] };
  if (!target) return result;

  if (open === false) {
    if (!state.some((z) => z.id !== zoneId && z.isOn)) {
      result.refuse = 'it is the only open zone';
      return result;
    }
    target.isOn = false;
  } else if (open === true) {
    target.isOn = true;
  }
  if (typeof percent === 'number') target.percent = percent;

  const openPct = state.filter((z) => z.isOn && z.isPercentage);
  if (!openPct.length) return result;
  const ceilStep = (x) => Math.ceil(x / step) * step;
  let deficit = 100 - openPct.reduce((sum, z) => sum + z.percent, 0);
  if (deficit <= 0) return result;

  // Raise the other open percentage zones first, evenly, so the zone that
  // was just changed keeps the setting that was asked for if possible.
  const before = new Map(state.map((z) => [z.id, z.percent]));
  const others = openPct.filter((z) => z.id !== zoneId);
  while (deficit > 0) {
    const room = others.filter((z) => z.percent < 100);
    if (!room.length) break;
    const share = ceilStep(deficit / room.length);
    for (const z of room) {
      const add = Math.min(share, 100 - z.percent, ceilStep(deficit));
      z.percent += add;
      deficit -= add;
      if (deficit <= 0) break;
    }
  }
  result.raises = others
    .filter((z) => z.percent !== before.get(z.id))
    .map((z) => ({ id: z.id, name: z.name, from: before.get(z.id), to: z.percent }));

  // Still short (the others are all at 100%): raise the changed zone too.
  if (deficit > 0 && target.isOn && target.isPercentage) {
    target.percent = Math.min(100, target.percent + ceilStep(deficit));
    if (typeof percent === 'number' || target.percent !== before.get(zoneId)) {
      result.percent = target.percent;
    }
  }
  return result;
}

module.exports = { planZoneChange };

# homebridge-myplaceiq (unofficial)

<p align="center">
  <img src="branding/logo.png" alt="MyPlaceIQ" width="130">
</p>

<p align="center">
  <a href="https://www.buymeacoffee.com/BenBurt">
    <img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-support-yellow?logo=buy-me-a-coffee&logoColor=white" alt="Buy Me A Coffee">
  </a>
</p>

An unofficial Homebridge plugin for the **Advantage Air MyPlaceIQ** system (the
"Q-Hub" generation — WebSocket API on port 8086, not the older MyPlace/MyAir
tablet system on port 2025).

> **Not affiliated with or endorsed by Advantage Air.** This is a
> community-built integration based on reverse-engineered protocol details.
> Use at your own risk — see [Disclaimer](#disclaimer).

## Acknowledgements

This plugin exists because [**@anwickes**](https://github.com/anwickes)
reverse-engineered the MyPlaceIQ Q-Hub's WebSocket protocol and published it
as [anwickes/myplaceiq](https://github.com/anwickes/myplaceiq), a Home
Assistant integration. The authentication handshake, command set, and data
model in `lib/client.js` here are a direct port of that work to
Homebridge/HomeKit. If you find this plugin useful, that project (and its
author) did the actual hard part — please consider starring it too.

## What you get in HomeKit

- One **Thermostat** per zone — **Auto** (zone open) or **Off** (zone closed). Zones only
  open or close a duct; heat/cool/dry/fan is chosen on the primary zone or the
  aircon unit, never per zone. The dial's current-state ring still shows
  whether the zone is actually heating or cooling right now. Each zone also has
  current and target temperature. Just the one tile per zone — no extra switch — unless
  you turn on `showPriorityZoneSwitch` (see below).
- Zones the hub reports as **percentage** zones (`"zoneType": "percentage"`,
  set to a fixed open % in the app instead of a temperature) are a single
  **fan tile** instead: on/off opens or closes the zone, and the slider sets
  how far open it is (5% steps). The hub keeps separate % values for heating
  and cooling; the tile shows and sets the one for the current mode (cool, fan
  and dry use the cooling value). No temperature control is shown for these zones.
- Like the MyPlaceIQ app, a zone tile shows whether the zone is open or
  closed, and by default only opens or closes that zone (and sets its %); it
  doesn't turn the aircon on or off unless `zonesControlAircon` is on (below).
- Optional **zones control the aircon** (`"zonesControlAircon": true`):
  closing the last open zone from HomeKit turns the aircon off (then closes
  the zone), and opening a zone from HomeKit while the aircon is off turns
  the aircon back on in its last mode (after opening the zone). Zones that
  were left open when the aircon was turned off some other way still show as
  open; close and reopen one to start the aircon from a zone.
- Optional **zone balancing** (`"balanceZones": true`), to avoid choking the
  system by closing too much of it off. When a zone is turned down or closed
  from HomeKit and the open percentage zones would add up to less than 100%,
  the other open zones are raised evenly to make up the difference, before
  the change is sent. The zone you changed keeps the % you asked for unless
  the others are already at 100%, in which case it's raised too. HomeKit also
  can't close the last open zone (the tile flips back to on) - unless
  `zonesControlAircon` is on, in which case closing it turns the aircon off.
  For example, with TV Room at 30%, setting Master Bedroom to 20% raises TV
  Room to 80%.
  Only changes made from HomeKit are balanced - the MyPlaceIQ app and wall
  panel are left alone - and only the current mode's % (heat or cool) is
  checked. Temperature zones count as open zones but not towards the 100%,
  since the hub moves their dampers itself. This is an extra safeguard, not a
  replacement for the system's own spill/dump protection. Each raise is
  written to the change log.
  Set `"zoneControl"` to `"fan"` or `"temperature"` to use one style for every
  zone regardless of what the hub reports (default `"auto"`).
- **Non-closable zones become the system control.** If a zone can't be
  independently turned off (the hub reports `isClickable: false` — typically
  a zone like "Family" that always stays open), that zone's accessory is
  upgraded to a full **Thermostat** with Off/Heat/Cool + target temperature,
  plus a **"Dry Mode"** switch and a **"Fan Mode"** fan tile (HomeKit's
  thermostat has no
  native dry/fan-only mode, so — like the equivalent `homebridge-myplace`
  plugin for the older MyAir/MyPlace API — those are exposed as separate
  switches). In this case there's **no separate generic system accessory** —
  the non-closable zone *is* the system control, which matches how it
  actually behaves on the hub. Turn this off with
  `"primaryZoneControlsSystem": false` if you'd rather have both a plain
  Off/Auto zone tile and a standalone system accessory.
- Set `"hideDryFanSwitches": true` to remove the Dry Mode / Fan Mode switches
  from HomeKit entirely, if you'd rather have just the plain Off/Heat/Cool
  thermostat and don't need Dry/Fan reachable from HomeKit at all. **Trade-off:**
  since there's no dial slot for Dry/Fan, hiding these switches means those two
  modes become fully inaccessible via HomeKit - no Siri, no automations, no
  tile anywhere - and if the system is actually running in Dry or Fan mode,
  the thermostat dial will simply show "Off" (there's nothing else for it to
  show). You'd fall back to the official MyPlaceIQ app for those two modes.
- If none of a system's zones are non-closable (or the option above is
  disabled), you instead get one plain **Thermostat** accessory for the whole
  aircon system (Off/Heat/Cool + target temperature) plus its own Dry/Fan
  switches, and every zone is a normal Off/Auto Thermostat.
- A **"Fan Speed"** fan tile on the system accessory. The slider sets the
  aircon's fan speed (low / medium / high, or however many speeds your unit
  reports in `allowedFanSpeeds`), and its Auto/Manual toggle turns the hub's
  MyFan auto speed on or off. The hub keeps separate fan settings for heating
  and cooling (fan-only mode uses the cooling ones), so the tile shows and sets
  whichever applies to the current mode. Fan speed can't be changed in Dry
  mode. Turning this tile off or on turns the whole system off or on. Set
  `"hideFanSpeed": true` to remove it.
- Set `"fanModeAsSwitch": true` to show fan-only mode as a plain **"Fan Mode"**
  switch (next to Dry Mode) instead of a fan tile, so the only fan tile is Fan
  Speed.
- An optional **"Priority"** switch per zone (only for zones where the hub
  reports `isPriorityZoneAllowed`), off by default — enable with
  `"showPriorityZoneSwitch": true` if you want it back as a second tile.

The plugin polls the hub on an interval (default 30s) rather than holding a
live connection open, because the hub's own API is designed around
short-lived, one-shot WebSocket requests (see [How it talks to the
hub](#how-it-talks-to-the-hub) below).

## Installation

**Option 1 (recommended): via Homebridge Config UI X**

1. Open the Homebridge UI and go to the **Plugins** tab
2. Search for `MyPlaceIQ`
3. Click **Install** on `homebridge-myplaceiq`
4. Once installed, click **Settings** on the plugin card and fill in your hub's details (see [Configuration](#configuration) below) — the UI gives you a proper form generated from `config.schema.json`, no manual JSON editing needed
5. Restart Homebridge when prompted

**Option 2: via npm CLI**

```bash
npm install -g homebridge-myplaceiq
```
Then add the platform block to your Homebridge `config.json` by hand (see [Configuration](#configuration)), and restart Homebridge.

**Option 3: from source (for development, or to try an unreleased change)**

1. Clone or download this repo onto your Homebridge machine
2. From inside that folder:
   ```bash
   npm install
   npm install -g .
   ```
   Make sure this lands in whatever `node_modules` path your specific
   Homebridge install actually resolves plugins from — this varies between a
   manually-run Homebridge, `hb-service`-managed installs, and Docker images.
   If in doubt, run `homebridge -D` and check the plugin search paths it logs
   on startup.
3. Add the platform block to `config.json` and restart Homebridge.

## Configuration

If you installed via Config UI X (Option 1 above), use its **Settings** form
instead of editing JSON by hand — the fields below map directly to it. For
Options 2/3, add a platform block to your Homebridge `config.json` directly:

```json
{
  "platforms": [
    {
      "platform": "MyPlaceIQ",
      "name": "MyPlaceIQ",
      "host": "192.168.1.171",
      "port": 8086,
      "clientId": "YOUR_CLIENT_ID",
      "clientSecret": "YOUR_CLIENT_SECRET",
      "pollInterval": 30
    }
  ]
}
```

| Field          | Required | Default | Notes                                             |
|----------------|----------|---------|----------------------------------------------------|
| `host`         | yes      | —       | Static IP of your Q-Hub (mDNS/hostnames won't work) |
| `port`         | yes      | `8086`  | The hub's WebSocket port                            |
| `clientId`     | yes      | —       | See [Getting your Client ID and Client Secret](#getting-your-client-id-and-client-secret) |
| `clientSecret` | yes      | —       | Same as above                                       |
| `pollInterval` | no       | `30`    | Seconds between polls (10–300)                      |
| `primaryZoneControlsSystem` | no | `true` | Fold whole-system control into a non-closable zone instead of a separate system accessory |
| `zoneControl` | no | `auto` | `auto` (per zone, from the hub), `fan` (open % slider) or `temperature` (thermostat) for all zones |
| `zonesControlAircon` | no | `false` | Closing the last open zone turns the aircon off; opening a zone while it's off turns it on |
| `balanceZones` | no | `false` | Keep open percentage zones adding up to at least 100% after HomeKit changes, and don't let HomeKit close the last open zone |
| `showPriorityZoneSwitch` | no | `false` | Show an extra Priority switch tile on eligible zones |
| `fanModeAsSwitch` | no | `false` | Show fan-only mode as a "Fan Mode" switch instead of a fan tile |
| `hideFanSpeed` | no | `false` | Remove the Fan Speed tile from the system accessory |
| `hideDryFanSwitches` | no | `false` | Remove the Dry/Fan switches from HomeKit entirely (loses HomeKit access to those modes - see note above) |
| `logChangesToConsole` | no | `false` | Also print each change in the Homebridge log (changes are always written to the change log files - see below) |
| `changeLogRetentionDays` | no | `30` | How long change log files are kept (1-365 days) |

### Change log

Every change is recorded in daily files in your Homebridge storage folder
(on hb-service installs: `/var/lib/homebridge/myplaceiq-logs/changes-YYYY-MM-DD.log`).
Files older than `changeLogRetentionDays` (default 30) are deleted
automatically. Example:

```
2026-10-22 10:20:41 +11:00 | HomeKit | Bedroom 2: set Off (closed)
2026-10-22 10:20:45 +11:00 | hub (confirmed) | Bedroom 2: power on -> off
2026-10-22 14:02:10 +11:00 | hub (changed outside HomeKit) | Family: mode cool -> heat
```

- **HomeKit** lines are commands sent because of a Home app, Siri or automation action.
- **hub (confirmed)** lines are changes the hub reported shortly after such a command.
- **hub (changed outside HomeKit)** lines are changes seen between polls that did not follow a HomeKit command: the MyPlaceIQ app, a wall panel, or the system itself (for example closing a zone that got too hot or cold).

HomeKit does not tell a plugin *who* made a change, so the person is not
recorded, and changes are detected at the poll interval, so very quick
back-and-forth changes between polls can be missed. Turn on
`logChangesToConsole` to see the same lines in the Homebridge log.

### Getting your Client ID and Client Secret

Advantage Air doesn't publish these. The app sends them in plain text to the
hub every time it connects (as `client_id` and `password` headers on the
WebSocket handshake, where `password` is your client secret), so you can read
them from a packet capture of the app talking to the hub. Pick whichever
option suits your devices.

#### Option A: iPhone or iPad, with a Mac

Uses `rvictl`, which ships with Xcode and its command line tools, to watch
the iOS device's traffic over USB. Nothing needs installing on the phone, and
the app doesn't need to be paired again.

1. Connect the iPhone/iPad to the Mac by USB, unlock it and tap **Trust** if
   asked. Make sure it's on the same Wi-Fi as the hub (not mobile data), with
   the MyPlaceIQ app already set up.
2. Start the virtual interface, using the device's UDID from
   `xcrun xctrace list devices`:
   ```
   rvictl -s <UDID>
   ```
3. Run this, with your hub's IP address:
   ```
   sudo tcpdump -i rvi0 -l -A -s0 'host <HUB-IP> and tcp port 8086' | grep --line-buffered -aiE 'client_id|password'
   ```
4. Fully close the MyPlaceIQ app and open it again. The `client_id` and
   `password` lines appear as it connects - the `password` value is your
   client secret. Press Ctrl-C, then remove the virtual interface with
   `rvictl -x <UDID>`.
5. Use those two values in the config above.

#### Option B: Android emulator, with Wireshark

The same method as for the Home Assistant integration:

1. Install [Wireshark](https://www.wireshark.org/download.html) and an
   Android emulator (e.g. BlueStacks) on the same machine.
2. Start a Wireshark capture filtered to your hub's IP: `ip.addr==x.x.x.x`.
3. Install the MyPlaceIQ app in the emulator and pair it with your hub as normal.
4. Once paired, stop the capture and look for an HTTP `GET /ws` packet sent
   from the emulator to the hub. Its headers contain `client_id` and
   `password` (this `password` is your client secret) issued to your app
   instance.
5. Use those two values in the config above.

Treat this pair like a credential — anyone on your LAN with it can control
your aircon via the hub's API.

Make sure **Hub Remote Access** is turned on under Settings → Hub Settings on
the hub itself, or you'll intermittently lose sync with the app.

## How it talks to the hub

Ported directly from the reference integration's `myplaceiq.py`:

- Connects to `ws://<host>:<port>/ws`.
- Authenticates via `client_id` / `password` **HTTP headers on the WebSocket
  handshake** — there's no in-band login message.
- Every request opens its own short-lived connection: connect → send one
  `{ uuid, body }` envelope → optionally wait for one JSON reply → disconnect.
  There is no persistent/streaming connection, so state changes made from the
  physical hub or the official app only show up in HomeKit on the next poll
  (or the follow-up poll this plugin runs ~2s after any command it sends).
- To read full state: `{ commands: [{ "__type": "GetFullDataEvent" }] }`,
  which returns a JSON body with `aircons` and `zones` maps.
- To act: `{ commands: [{ "__type": "SetAirconOnOff", "airconId": "...", "isOn": true }] }`
  and similar `__type`s (`SetAirconMode`, `SetAirconHeatTemperature`,
  `SetAirconCoolTemperature`, `SetZoneOpenClose`, `SetZoneHeatTemperature`,
  `SetZoneCoolTemperature`, `SetPriorityZone`, `SetAirconHeatFanSpeed`,
  `SetAirconCoolFanSpeed`, `SetMyFanHeatingEnabled`, `SetMyFanCoolingEnabled`).
- Percentage zones use `SetZoneCoolPercentage` / `SetZoneHeatPercentage`
  (`{ zoneId, percent }`). The cool one was captured from the official app;
  the heat one is assumed to follow the same pattern.

## Project layout

```
homebridge-myplaceiq/
├── index.js                     # registers the platform with Homebridge
├── config.schema.json           # Homebridge UI settings form
├── package.json
└── lib/
    ├── client.js                # WebSocket protocol client (auth, retries, GetFullDataEvent)
    ├── platform.js              # discovery, polling, accessory lifecycle
    ├── changeLog.js             # daily change log files
    ├── systemAccessory.js       # Thermostat + Dry/Fan switches + Fan Speed for the aircon system
    ├── zoneAccessory.js         # Thermostat + Priority switch for a temperature zone
    ├── zoneBalance.js           # balanceZones: keep open zones adding up to 100%
    └── zonePercentAccessory.js  # open-% fan tile for a percentage zone
```

## Known limitations / things to sanity-check on your hub

- The `aircons` dict in the sample data seen during development had a single
  system keyed by an id like `"019469"`. If your hub reports **multiple**
  aircon systems, each becomes its own Thermostat + Dry/Fan switches (or
  primary-zone-as-system, if applicable) — this hasn't been tested against a
  genuinely multi-system install.
- Zone fan speed isn't in the reverse-engineered command set at all (the
  reference integration doesn't expose it either), so it isn't in this
  plugin. If your hub does support it, the actual field/command names would
  need to be captured from the app's traffic the same way the credentials were.
- If you see `"Poll failed"` warnings in the Homebridge log, double check
  `host`, `port`, and that the client ID/secret pair hasn't been rotated by
  the app (re-pairing the official app can potentially issue new credentials).

## Contributing

Issues and PRs welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

This is an independent, community-built plugin. It is not affiliated with,
endorsed by, or supported by Advantage Air. It communicates with your hub
over your local network using credentials you extract yourself; you are
responsible for how you use it and for keeping those credentials secure.
Provided "as is", with no warranty — see [LICENSE](LICENSE).

## License

[MIT](LICENSE)

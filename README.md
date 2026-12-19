# ctrlPi Matter Bridge

[![Platform: Cross-Platform](https://img.shields.io/badge/platform-Cross--Platform-006400.svg)](#install)
[![Version 0.9.71](https://img.shields.io/badge/version-0.9.71-blue.svg)](https://github.com/ctrlpi/ctrlpi-matter/tags)
[![Node 20+](https://img.shields.io/badge/node-20%2B-blue.svg)](https://nodejs.org/)
[![Auth: Api-Key](https://img.shields.io/badge/auth-Api--Key-orange.svg)](#authentication)
[![Agents: Pi, Pico & ESP32](https://img.shields.io/badge/agents-Pi%2C%20Pico%20%26%20ESP32-006400.svg)](#install)
[![License: MIT](https://img.shields.io/badge/license-MIT-188038.svg)](LICENSE)
![Status: Beta](https://img.shields.io/badge/status-Beta-red.svg)
[![Build Status](https://github.com/ctrlpi/ctrlpi-matter/actions/workflows/ci.yml/badge.svg)](https://github.com/ctrlpi/ctrlpi-matter/actions)

A Matter bridge that brings Raspberry Pi, Pico W, and ESP32 GPIO into Apple Home, Google Home, Amazon Alexa and Home Assistant, by driving one or more GPIO agents over their REST API.

Runs on macOS, Windows, Linux or Raspberry Pi OS, secured with API key authentication, configured from one JSON file that reloads by itself.

> Looking for the GPIO servers themselves, AI-agent control, a Homebridge plugin or development support tools, see the [Related projects](#related-projects) below.

This bridge holds **no GPIO logic of its own**. It does not have to run on the Pi: every pin is read and driven over HTTP against a [`pi-gpio-api`](https://github.com/ctrlpi/pi-gpio-api) Pi, a [`pico-gpio-api`](https://github.com/ctrlpi/pico-gpio-api) Pico W, or an [`esp32-gpio-api`](https://github.com/ctrlpi/esp32-gpio-api) ESP32, so one bridge can front every board in the house. Its devices are the [`homebridge-ctrlpi`](https://github.com/ctrlpi/homebridge-ctrlpi) plugin's: the same device types and fields, each behaving the same way on the closest Matter device type.

```
Apple Home · Google Home · Alexa · Home Assistant
        │  Matter
        ▼
  ctrlpi-matter  ◄── pin events (:8317)
        │  REST + Api-Key
        ▼
  Pi · Pico W · ESP32 agents (:8314)
```

## Install

Node.js 20 or newer and at least one GPIO agent on your LAN.

### Option 1: run it, nothing to install

```bash
npx -y ctrlpi-matter
```

### Option 2: install it

```bash
npm install ctrlpi-matter
cd node_modules/ctrlpi-matter
npm start
```

An installed copy can be upgraded with `npm install ctrlpi-matter@latest` in the same folder. The config and the pairing live outside it (see [Files](#files)), so a reinstall keeps both.

To keep it running, start it under [PM2](https://pm2.keymetrics.io) from that folder:

```bash
pm2 start ctrlpi-matter.js && pm2 save
```

If you need to install PM2, use:

```bash
npm install -g pm2 && pm2 startup
```

## Quick Start

1. Start the bridge once. It creates `~/.ctrlpi/matter-config.json` (named `Matter`, no devices), finds the agents on your network, and prints a pairing code and a QR code.
2. Add your devices to `devices` in `~/.ctrlpi/matter-config.json`. Each names the agent it lives on, a unique `name`, its `device` type and its `gpio`:

   ```json
   {
     "name": "Matter",
     "devices": [
       { "agent": "pi5", "name": "Porch Light", "device": "lightbulb", "gpio": 17 },
       { "agent": "pi5", "name": "Front Door", "device": "contact", "gpio": 5 },
       { "agent": "shed", "name": "Shed Temp", "device": "temperature", "script": "cpu-temp.py" }
     ]
   }
   ```

3. Save. The bridge restarts by itself about 20 seconds after the last change.
4. In your Matter app, add a device and scan the QR code or type the pairing code (see [Pairing](#pairing)).

The devices appear in your app, each one individually automatable.

Nothing has to be configured on the agent first. On every start the bridge pushes each pin's configuration to its agent and registers its own callback, so the agent is set up from this file rather than alongside it.

**Unassigned entries.** On every start the bridge also adds each **named** pin and each sensor it finds on the agents that the file does not mention yet, with its agent but no `device`:

```json
{ "name": "Shed Heater", "gpio": 23, "agent": "shed" }
```

Such an entry builds nothing and is listed under *Unassigned* at startup: give it a `device` to publish it. Unnamed pins and `vcc`/`gnd` are not added, nor any pin or sensor a device already uses (its close pin, a zone, the sensor its script creates), and a deleted entry comes back on the next start while the pin is still named on the agent.

## Configure with Claude

When [`ctrlpi-mcp`](https://github.com/ctrlpi/ctrlpi-mcp) runs on the same machine as this bridge, Claude can read and edit `matter-config.json` for you. In Claude Desktop, open **Plugins** in the sidebar, choose **Add > Add marketplace** and enter:

```
ctrlpi/claude-plugins
```

Install `ctrlpi-mcp` from the **ctrlpi** marketplace, and ask in plain language: *"Add a garage door on GPIO 25 of the pi5 agent, with a close sensor on GPIO 23"*, *"Rename the porch light"* or *"What is the Matter pairing code?"*. Claude reads the config with every key masked, writes it back keeping a `.bak` copy, and the bridge reloads by itself about 20 seconds later.

## Agents

An agent is known by its `name` (what it answers on `GET /hello`). Agents are found on your network automatically, see [Agent discovery](#agent-discovery).

A device with no `agent` uses the only agent when there is one, else the agent marked `"default": true` in the agent list, else the first. With more than one agent, name the agent on every device.

**Filter.** `agents` narrows the list this bridge drives, without deleting anything from the shared list:

```json
"agents": { "whitelist": ["pi5", "shed"], "blacklist": ["shed"] }
```

A whitelist keeps only those agents, a blacklist drops those, both means the whitelist minus the blacklist. Names are matched exactly.

## Devices

| `device` | Matter device type | Backed by |
|---|---|---|
| **Output Devices** | | |
| `fan` | Fan (off or full speed) | an output pin |
| `lightbulb` | On/Off Light | an output pin |
| `outlet` | On/Off Plug-in Unit | an output pin |
| `switch` | On/Off Plug-in Unit (Matter has no plain switch) | an output pin |
| **Input Devices** | | |
| `button` | Generic Switch | an input pin, single / double / long press. Also `onoff`, `touch` |
| `contact` | Contact Sensor | an input pin |
| `dioxide` | Air Quality Sensor (Matter has no CO2 alarm) | an input pin |
| `indicator` | On/Off Light, read-only | an input pin, shows its state as a light; commands are ignored |
| `leak` | Water Leak Detector | an input pin |
| `monoxide` | Smoke CO Alarm (CO) | an input pin |
| `motion` | Occupancy Sensor (PIR) | an input pin |
| `occupancy` | Occupancy Sensor | an input pin |
| `smoke` | Smoke CO Alarm (smoke) | an input pin |
| `rain` | Rain Sensor | an input pin. **Matter only** |
| `freeze` | Water Freeze Detector | an input pin. **Matter only** |
| **Combined Devices** | | |
| `garagedoor` | Window Covering (Matter has no garage door) | a relay pin, optional open and close sensors |
| `irrigation` | Water Valve, one per zone | one relay pin per zone |
| `lock` | Door Lock | one or two relay pins, optional door and bolt sensors |
| `shades` | Window Covering | an up and a down relay, optional limit sensors |
| `valve` | Water Valve | one or two relay pins, optional position sensor |
| **Environment Sensors** | | |
| `humidity` | Humidity Sensor | an agent **script** or **sensor**, polled |
| `lux` | Light Sensor | an agent **script** or **sensor**, polled |
| `temperature` | Temperature Sensor | an agent **script** or **sensor**, polled. Also `cpu_temp` |
| `pressure` | Pressure Sensor | an agent **script** or **sensor**, polled, in hPa. **Matter only** |
| **System** | | |
| `node_reset` | On/Off Plug-in Unit | restarts this bridge, no agent |
| `sys_reboot` | On/Off Plug-in Unit | reboots the machine this bridge runs on (`sudo reboot`, so its user needs passwordless sudo), no agent |

**Matter only** means the device type exists here and in no other ctrlPi bridge: Matter defines it, HomeKit does not. Not every Matter app shows it yet, so check yours first.

### Config fields

| Field | Applies to | Description |
|---|---|---|
| `name` | all | The device's name in your app, and its identity: it is pushed to the agent as that pin's name and seeds the device's Matter id, so it must be unique across the bridge. |
| `agent` | all | The name of the agent this device is wired to, see [Agents](#agents). |
| `device` | all | One of the types above. An entry with no `device` builds nothing (see Unassigned entries). |
| `gpio` | pin-backed | The BCM pin on a Pi, the GP pin on a Pico, the GPIO number on an ESP32. |
| `reversed` | pin-backed | Invert the pin, for an active-low relay or a sensor that pulls low when triggered. Applied by the agent. |
| `pullup` | inputs | Agent-side pull resistor, `"up"`, `"down"` or `"none"` (default `"up"`). On a combined device it applies to all its sensors. |
| `pulse` | outputs, `shades` | Pulse: the agent drives the pin for `duration` and reverts it itself rather than latching. |
| `duration` | pulsed outputs | Pulse length in seconds (default `2` for outputs, garage doors and shades; `3` for locks; `23` for latching valves). |
| `tooLong` | outputs | Log a warning when the output has been on this many minutes. |
| `closeSensor` / `openSensor` | `garagedoor`, `shades` | Input pins reporting fully closed / fully open. |
| `closeSensorReversed` / `openSensorReversed` | `garagedoor`, `shades` | Invert either sensor. |
| `timeToOpen` / `timeToClose` | `garagedoor`, `shades` | Travel time in seconds (default `18`). |
| `closeGpio` | latching `valve`, motorized `lock`, `shades` | The second relay. Optional for shades with `pulse: true`. |
| `closeReversed` | latching `valve`, motorized `lock`, `shades` | Invert the second relay (defaults to `reversed`). |
| `inUseGpio` / `inUseReversed` | `valve` | Input confirming the valve really is open, and whether to invert it. Ignored on an `outlet` (Matter has no outlet in-use). |
| `valveType` | `valve` | Wiring, see [Valves](#valves). |
| `valveDuration` | `valve` | Run time in minutes before the valve closes itself (default `20`, `0` for no limit). |
| `displayType` | `valve` | Checked (`0` to `3`) and not used: Matter has one water valve. |
| `lockType` | `lock` | Wiring, see [Locks](#locks). |
| `doorSensor` / `doorSensorReversed` | `lock` | Input reporting the door shut. Locking fails while it reads open. |
| `lockedSensor` / `lockedSensorReversed` | `lock` | Input confirming the bolt is thrown. |
| `zones` | `irrigation` | `[{ name, gpio, duration, reversed }]`, see [Irrigation](#irrigation). |
| `script` | measured | The script the agent runs for this reading: `"<file> [args...]"`, a bare filename in the agent's `scripts/` folder. Use `script` or `sensor`. |
| `script` | pin-backed | Optional (agent 0.9.50 or later). A script in the agent's scripts folder to run when the pin changes. Use `on:` or `off:` to run it only when the pin goes on or off; with no prefix it runs on both and gets `1` or `0` as its last argument. |
| `sensor` | measured, inputs | Read a sensor that already exists on the agent instead of a script or a pin: `"<name>"`, or `"<name>.<field>"` for one field of a multi-field reading. On an input, `1`, `true`, `on` or `open` counts as detected. |
| `field` | measured, with `script` | Only when the script returns several fields: which one to read. |
| `interval` | measured, `sensor` | How often the reading is taken, in seconds (default `sensor-interval`, else `900`, 15 minutes). `0` reads once at start and never again. |

### Sensors

Input pins show up as these devices. **High** is a pin value of 1 as the agent reports it, after `reversed` is applied.

| `device` | Matter device type | High | Low |
|---|---|---|---|
| `contact` | Contact Sensor | Open | Closed |
| `motion` | Occupancy Sensor | Motion detected | No motion |
| `occupancy` | Occupancy Sensor | Occupied | Unoccupied |
| `smoke` | Smoke CO Alarm | Smoke detected | No smoke |
| `monoxide` | Smoke CO Alarm | Carbon monoxide detected | No carbon monoxide |
| `dioxide` | Air Quality Sensor | Poor | Good |
| `leak` | Water Leak Detector | Leak detected | No leak |
| `rain` | Rain Sensor | Rain detected | Dry |
| `freeze` | Water Freeze Detector | Freezing | No freeze |
| `indicator` | On/Off Light (read-only) | On | Off |

With a reed switch wired the usual way, a closed door is low; set `reversed` if yours is the other way round. An `indicator` looks like a light but ignores commands, scenes and voice assistants, and snaps back to the pin's real state.

A `button` press is decided within 3 seconds of the pin going high: a second press in that time is a double press, a release after 1.5 seconds a long press, anything else a single press. With an ESP32 or Pico agent a quick tap may reach the bridge as a release alone, which still counts as a single press; two quick taps less than 2 seconds apart then count as one.

**Polled sensors.** `temperature`, `humidity`, `lux` and `pressure` are backed by a script the agent runs, and **the bridge configures that sensor itself**. You give it the script; you do not have to create the sensor on the agent first.

```json
{ "agent": "pi5", "name": "Attic", "device": "temperature", "script": "dht22.sh 4", "field": "temp" }
```

On every start the bridge sends that script to the agent under a sensor named after the device (`Attic Temp` becomes `attic-temp`). `script` is `"<file> [args...]"` where the file is a bare filename in the agent's `scripts/` folder and the arguments are letters and digits only: the agent validates that and will only ever run a script from that one folder. The bridge never reads files or runs commands on its own host.

`field` is only needed when the script returns several values at once. A script printing `{"temp": 21.5, "humidity": 55}` needs `"field": "temp"`; one printing a bare number needs no `field`. To read a sensor the agent already has, use `"sensor": "pi_stats.cpu"` instead of `script`: one agent sensor can feed several devices.

Readings are taken as degrees Celsius, percent, lux and hPa. Polling defaults to **15 minutes** (`interval`, in seconds), since each reading makes the agent run a script.

### Garage doors

A garage opener has one button: every pulse means "next action", and a pulse while the door is moving **stops** it. So if you press mid-travel, the bridge sends that single pulse and shows the door stopped. Matter has no garage door, so it shows as a covering that is open, closed, or part way once stopped.

```json
{ "agent": "pi5", "name": "Garage Door", "device": "garagedoor", "gpio": 25, "reversed": true, "closeSensor": 23, "openSensor": 24 }
```

**Use at least one sensor.** Without a sensor the bridge cannot see the door, so it only guesses its state from `timeToOpen` and `timeToClose`. With a sensor it knows when the door has really finished, and when someone uses the wall button, your app shows the door moving. The travel time plus 5 seconds is then only a safety net that logs an obstruction.

### Valves

Three valve types are supported, chosen with `valveType`:

| `valveType` | Wiring |
|---|---|
| `0` | normally closed, single control: energised means open (default) |
| `1` | normally open, single control: energised means closed |
| `2` | latching / pulsed, two controls: a pulse on `gpio` opens, a pulse on `closeGpio` closes |

A latching valve holds position with no power, so the relay state afterwards says nothing about where the valve is. Add `inUseGpio` for real feedback.

`valveDuration` is the valve's default open duration, and it closes itself when that runs out. An app may ask for its own duration when it opens the valve.

### Locks

Three lock types are supported, chosen with `lockType`:

| `lockType` | Wiring |
|---|---|
| `0` | fail-secure strike: a pulse on `gpio` unlocks, and it relocks by itself when the pulse ends (default) |
| `1` | fail-safe maglock: `gpio` held on locks, off unlocks |
| `2` | motorized, two relays: a pulse on `gpio` unlocks, a pulse on `closeGpio` locks |

```json
{ "agent": "pi5", "name": "Front Door Lock", "device": "lock", "gpio": 18, "reversed": true, "duration": 3, "doorSensor": 20, "lockedSensor": 21 }
```

With a `lockedSensor` the lock state follows the bolt, including when the lock is turned by hand. With a `doorSensor` a lock command fails while the door reads open.

### Shades

Shades use one relay to open (`gpio`) and one to close (`closeGpio`). There are two ways to drive them, chosen with `pulse`:

- **`pulse: true` (default):** the relay gives a short pulse, like pressing a remote button. Use this for controllers that start on a press and stop on the next press. `closeGpio` is optional: with a single input, every move and stop is a pulse on `gpio`.
- **`pulse: false`:** the relay stays on while the shade moves, for up to its travel time. Use this for motors that run only while powered.

The shade's position is estimated from `timeToOpen` and `timeToClose`, and stopping part way sends a stop. Add a `closeSensor` and an `openSensor` to correct the position at each end.

### Irrigation

Matter has no irrigation system, so each zone of an `irrigation` device is its own water valve, named after the device and the zone (`Garden Lawn`):

```json
{ "agent": "garden", "name": "Garden", "device": "irrigation", "zones": [ { "name": "Lawn", "gpio": 12, "duration": 15 }, { "name": "Beds", "gpio": 13 } ] }
```

Each zone's `duration` is its default run time in minutes (default `20`, at most `60`), timed by the agent.

### Validation

Every device is checked when the bridge starts: a device that breaks a rule is skipped, with an error in the log naming it and the rule, and every other device loads.

- `name` must be unique across the bridge, and `device` one of the types above (an entry that says `type` or `accessory` instead is skipped, with a note to rename the key). Pin-backed devices need `gpio`, measured sensors one of `script` or `sensor`, and shades with `pulse: false`, motorized locks and latching valves `closeGpio`.
- Pins accept non-negative integers or digit strings, including `0`.
- Pulse and travel times are in seconds (at least `0.001`), `interval` in whole seconds, `tooLong` in whole minutes, `valveDuration` in whole minutes up to `60`.
- An irrigation zone needs a GPIO; without a name it is called `GPIO <pin>`. A zone with a GPIO already used by another zone, or a `duration` outside `1` to `60`, is skipped and the rest of the system stays.

## Top-level fields

| Field | Default | Description |
|---|---|---|
| `name` | `Matter` | The bridge's name in your app. It seeds the bridge's Matter id, so set it before pairing: renaming a paired bridge makes every app see a new one. |
| `devices` | `[]` | The devices, see [Devices](#devices). |
| `agents` | no filter | `{ whitelist, blacklist }`, see [Agents](#agents). |
| `rescan` | `60` | Background discovery interval in minutes, `0` to disable. |
| `api-key` | `your-secret-key` | The key for an agent that has no `api_key` of its own. |
| `sensor-interval` | `900` | Seconds between readings for a polled device with no `interval`. |
| `pin-check` | `10` | Minutes between reads of every watched pin, so a change whose event was missed still shows. `0` to disable, up to `1440`. |
| `webhook-port` | `8317` | Port of the bridge's event listener. |
| `webhook-host` | this machine's LAN address | The address the agents send their events to. |

**Saved changes load by themselves.** The bridge checks `matter-config.json` every 5 seconds, and once a change has been left alone for 20 seconds it restarts with it, but only if the file is valid JSON and really differs from what is running (reformatting does not count). A file that does not parse is logged and ignored until the next save. Under PM2 the bridge exits and the supervisor starts it again; run by hand, it starts a new copy of itself. The pairing stays. When a start adds, removes, renames or retypes a device, the bridge restarts once more 30 seconds later: Google Home shows a device it has just met as offline until the bridge starts again.

## Pairing

On every start the bridge prints its pairing code and QR code, and saves both in `~/.ctrlpi/matter.json`:

```
-------------------------------------------------------
Matter Online!
Raspberry Pi: Yes
Model: Raspberry Pi 5 Model B Rev 1.0
Pairing code: 3497-982-1653
QR code: MT:...
```

In Apple Home, Google Home, Alexa or Home Assistant, add a new Matter device and scan the QR code or type the pairing code. The bridge identifies as an uncertified test device, so your app asks you to confirm adding it (in Apple Home, **Add Anyway**). Google Home pairs one only once it is set up as a test device in the Google Home Developer Console.

To add the bridge to a second app, turn on pairing mode for it in the first app and use the code that app gives you.

To pair from scratch (a new code, every app removed), start the bridge once with `-c`. That clears Matter's own pairing store, `~/.matter`.

The bridge listens on UDP port `5540`. A second Matter bridge on the same machine, or a copy of this one still running, holds that port and stops this one from starting.

## Requirements

- Node.js 20 or newer.
- macOS, Windows, Linux or Raspberry Pi OS.
- At least one GPIO agent on your LAN.

## Options

| Flag | Effect |
|---|---|
| _(none)_ | Runs the bridge with `~/.ctrlpi/matter-config.json`. |
| `-c` | Clears the pairing before starting: every app has to pair again. |
| `--config <path>` | Keep the config files elsewhere: a folder holds both, a `.json` path is this bridge's own file (the shared agent list is read from the same folder). |
| `--no-scan` | No network sweeps for this run, as `rescan: 0`. Agents without an address are still looked up by name. |

With `npm start`, pass flags after `--`: `npm start -- -c`.

## Authentication

Two independent keys are in play, and they are never the same one:

| Key | Where it lives | What it does |
|---|---|---|
| the agent's `api_key` | the shared agent list (see [Agent discovery](#agent-discovery)) | Each **agent's** own key, sent as an `Api-Key` header on every REST call the bridge makes. |
| the callback key | generated, never configured | Gates **this bridge's** event listener. Regenerated on every start and pushed to each agent. |

On every start the bridge generates a fresh 12-character key per agent and pushes it alongside the callback URL, into that agent's `bridges.matter` and `bridges.matter_key` fields. The agent presents it as an `Api-Key` header on each event, and anything arriving without it is refused with a `401` and logged as a `[SECURITY]` error. A stale key from a previous run therefore stops working the moment the bridge restarts.

The bridge reads the agent's config back after the push, and only counts the agent as registered once it echoes both the URL **and** the key.

An agent that is offline when the bridge starts is tried again every 2 minutes. If it comes back still holding the key from a previous run, its first event is refused and sets it up at once; the agent retries the delivery, and by then it has the new key.

> **No TLS.** The agents' REST API and this bridge's listener both speak plain HTTP, so keys travel as plaintext. That is fine on a trusted LAN, but do not expose port 8317 or an agent's 8314 to the internet. Until the bridge is paired, anyone on your network with its pairing code can pair it, so keep `matter.json` private.

## Agent discovery

The bridge builds its agent list from three places:

1. **The shared list**, `~/.ctrlpi/agents-config.json`, kept by every ctrlPi tool. Everything the bridge learns is written here, one agent at a time, so another tool's entries and settings stay as they are.
2. **The Homebridge plugin's list**, `/var/lib/homebridge/ctrlpi-agents-config.json`, when it exists and can be read. Read only.
3. **Every agent a device names**, added by name and located on the network.

Where both files hold the same agent, the newer entry wins. An agent's `api_key` comes from those files; with none, the bridge uses the top-level `api-key`, else the default `your-secret-key`.

At startup, before any agent is contacted, and every `rescan` minutes (default `60`) the bridge sweeps the local /24 networks for agents answering `/hello`, adds the ones it has not seen, and follows an agent that moves to a new address. An agent still without an address when a device needs it is looked up by name (and `<name>.local`). Set `rescan` to `0` to turn sweeps off. An agent with an `ip` is taken at its word, which is how you reach one on another subnet.

When two boards answer to the same name, the bridge logs a `[SECURITY]` error, then renames each extra board that still accepts the default key to `<name>-<last octet>` and gives it a fresh random key.

## How it works

**Nothing is polled except sensors.** At startup the bridge configures each pin it needs events for with `watched: true` and registers its own callback. From then on the agent POSTs a small JSON body whenever a pin changes, including changes the bridge did not cause, so a wall switch or a physical button shows up in your app immediately. Only sensor readings are polled, because a sensor is a script the agent runs on demand.

**A restart leaves your outputs alone.** On every start the bridge compares each pin's wanted config with what the agent already stores, and only sends the ones that differ. Re-sending an unchanged output would make the agent re-claim the pin, which can glitch a relay, so a bridge restart never touches a light, a relay or a maglock that is already set up. Nothing is written to an output at startup: its state is read. What an output does when the **agent** itself reboots is the agent's `init` setting, set on the agent rather than here.

**Pulses are timed by the agent.** A momentary output sends `duration` with the write, and the pin's `max` caps how long it may stay driven, so the agent reverts it itself. If the bridge restarts mid-pulse the relay still releases, which a bridge-side timer cannot promise.

**A failed command shows as failed.** When the agent cannot carry out a command, the Matter command fails, so your app shows an error instead of a state that never happened.

**Devices are keyed by name.** A device's Matter id comes from its `name`, so moving it to another pin or agent keeps its room, scenes and automations, while renaming it creates a new device.

## Files

Each file is created when first needed, so there is nothing to set up by hand.

| File | Contents |
|---|---|
| `~/.ctrlpi/matter-config.json` | This bridge's own settings, see [Top-level fields](#top-level-fields). |
| `~/.ctrlpi/agents-config.json` | The shared agent list: `{name, ip, port, api_key, updated_at}` per agent. Read by every ctrlPi tool, updated by discovery. |
| `~/.ctrlpi/matter.json` | The pairing code and QR code, and the published devices, written on every start. |
| `~/.matter/` | Matter's own pairing store (`MATTER_STORAGE_PATH` moves it). `-c` clears it. |
| `/var/lib/homebridge/ctrlpi-agents-config.json` | The Homebridge plugin's agent list. Read only: the bridge never writes it. |

## Tests

Run the test suite with:

```bash
npm install
npm test
```

`npm test` starts the bridge against a stand-in ctrlPi agent (Python 3) in a temporary folder, pairs it through a Matter controller and drives every device type, checking each command through the Matter state and the pin on the agent, with no hardware and no LAN scan. It also covers pin scripts, the config reload and restarts under PM2, systemd and nothing, and agent discovery: sweeps, moved agents, duplicate names and lookups by name.

## Related projects

- **[`pi-gpio-api`](https://github.com/ctrlpi/pi-gpio-api)**: Raspberry Pi GPIO REST server that reads inputs and drives outputs (and named sensors) over an HTTP API.
- **[`pico-gpio-api`](https://github.com/ctrlpi/pico-gpio-api)**: Raspberry Pi Pico W port of the GPIO REST server, with the same endpoints, wire format, and auth.
- **[`esp32-gpio-api`](https://github.com/ctrlpi/esp32-gpio-api)**: ESP32 port of the GPIO REST server for MicroPython, with the same endpoints, wire format, and auth.
- **[`ctrlpi-mcp`](https://github.com/ctrlpi/ctrlpi-mcp)**: MCP server that exposes GPIO control as tools for AI agents (e.g. Claude), executing them over the agents' REST API.
- **[`homebridge-ctrlpi`](https://github.com/ctrlpi/homebridge-ctrlpi)**: A Homebridge plugin that brings Raspberry Pi, Pico W, and ESP32 GPIO into Apple Home, by driving one or more GPIO agents over their REST API.
- **[`ctrlpi-cli`](https://github.com/ctrlpi/ctrlpi-cli)**: Command-line interface for interacting with ctrlPi agents, with shared agent configuration.
- **[`ctrlpi-lab`](https://github.com/ctrlpi/ctrlpi-lab)**: A local browser dashboard for your ctrlPi setup. Test GPIO and sensor endpoints, watch webhook events, and tail agent logs.
- **[`pico-bay`](https://github.com/ctrlpi/pico-bay)**: Web app and MCP server for managing MicroPython and CircuitPython boards, such as the Raspberry Pi Pico and ESP32, over USB.
- **[`pi-bay`](https://github.com/ctrlpi/pi-bay)**: A local web app and MCP server for Raspberry Pi boards over the network. Edit files, open a remote terminal, and manage your Pi remotely.

## License

[MIT](LICENSE)

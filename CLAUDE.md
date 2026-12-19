# CLAUDE.md - ctrlpi-matter

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Running

```bash
npm start               # start the bridge (flags after --)
node ctrlpi-matter.js          # start the Matter bridge
node ctrlpi-matter.js -c       # start with cleared Matter pairing state (re-pair required)
```

Matter pairing state persists in `~/.matter` (`@matter/main`'s own default storage root, not
this folder). Delete it, or run with `-c`, to get a fresh pairing code.

## Where the config files live

Everything lives in **`~/.ctrlpi/`**, never next to `ctrlpi-matter.js`. An `npx` run has no checkout to
keep a config in (the code sits in the throwaway `~/.npm/_npx/<hash>/` cache), a global install has
no writable one, and a config next to the code is wiped by the next `npm install`. Two files, flat
in that one directory:

| File | Owner | Contents |
|---|---|---|
| `~/.ctrlpi/agents-config.json` | shared, every ctrlpi project | `agents[]` - `{name, ip, port, api_key, updated_at}` per agent. Read by all of them, updatable by any of them. |
| `~/.ctrlpi/matter-config.json` | this bridge | `name`, `devices[]`, `webhook-port`, `rescan` (minutes between sweeps, default 60), `api-key` (default agent key), and the optional `agents` whitelist/blacklist |

When reading `agents-config.json`, `ctrlpi-matter` also checks if `/var/lib/homebridge/ctrlpi-agents-config.json` exists; if so, it reads it (read-only) and reconciles agents whose `updated_at` date/time is newer. It never writes to the Homebridge path.

**`--config <path>`** overrides: a `.json` path is this bridge's own file (the shared `agents-config.json`
is then read from the same folder), a directory holds both. `resolveConfigFile()` at the top of
`ctrlpi-matter.js` is the one place the location is decided.

`matter.json` (the pairing codes) follows the config into `~/.ctrlpi/`. Matter's **own** pairing
storage is separate and unchanged: `@matter/main` keeps it in `~/.matter` (set `MATTER_STORAGE_PATH`
to move it).

### Agent whitelist/blacklist

The shared `agents-config.json` is the only place agents are defined. This bridge's own file may narrow
that list, by agent **name**, matched exactly:

```json
{ "agents": { "whitelist": ["pi5", "z2w"], "blacklist": ["z2w"] } }
```

A whitelist alone keeps only those agents, a blacklist alone drops those, both means whitelist
minus blacklist, and neither (or no `agents` key) means every agent in the shared file. A
whitelisted name that isn't in the shared file is logged as a warning. `selectAgents()` in
`ctrlpi-matter.js` is the one place this is decided, and it runs **after** discovery: the sweep repairs
and saves the full shared list (that list serves every project), and only then is it narrowed for
this bridge - so a whitelist here can never delete another project's agents.

## Architecture

Single-process Node.js app (`"type": "module"`, all files ESM), built on **`@matter/main`**
(matter.js): a `ServerNode` with an `AggregatorEndpoint`, one bridged endpoint per device.

**Its devices are `homebridge-ctrlpi`'s devices**, ported the same way `ctrlpi-homekit` ported
them. The device types, the device fields and the way every device behaves come from the
Homebridge plugin, so the same wiring behaves the same in all three. `accessories.js` follows
`ctrlpi-homekit/accessories.js` class by class (same names, same logic, Matter clusters in place of
HAP services), and `validation.js` is a copy of `ctrlpi-homekit/validation.js` (itself the
plugin's `src/validation.ts`) plus the Matter-only types below: change the two together. `homebridge-ctrlpi` and `ctrlpi-homekit` are
never edited from this project. What is deliberately this bridge's own:

- **The config key is `device`**, not the plugin's `accessory` (see below), and the config is a
  JSON file, not a settings form.
- **Endpoint identity**: the endpoint id is the device `name` with anything outside
  `[a-zA-Z0-9_$-]` folded to `_`, and the bridged `uniqueId` is `<bridge>-<id>`, hashed down to 32
  characters when longer (Matter's limit). Names are unique across the whole bridge, not per agent.
- **Agent fallback**: a device with no `agent` lands on the only agent, the `default: true` one,
  or the first (`resolveAgent()` in `agent-api.js`). The plugin requires `agent`.
- **Matter-only device types**: `pressure`, `rain` and `freeze` exist in Matter and not in HomeKit,
  so they are this bridge's alone. They are the one place `validation.js` differs from
  ctrlpi-homekit's copy, and they are never added to ctrlpi-homekit or homebridge-ctrlpi, nor
  mentioned there.
- **Extras the plugin does not have**: `node_reset` / `sys_reboot`, `cpu_temp` (an alias for
  `temperature`), `sensor` (read an agent sensor that already exists, with a dotted field), on/off
  devices fed by an agent sensor, the top-level `sensor-interval`, and the startup import.

```
matter-config.json → ctrlpi-matter.js ── validation.js    per-device rules: a bad device is logged and skipped
                             ├──── accessories.js   one class per device type
                             └──── agent-api.js     REST calls to the agents, webhook listener
                             ↓
                  @matter/main (Matter protocol stack)
```

This bridge holds **no local GPIO**. Every pin is driven by calling the REST API of a
`pi-gpio-api` (Pi), `pico-gpio-api` (Pico W) or `esp32-gpio-api` (ESP32) **agent**, the same wire
format for all.

**`ctrlpi-matter.js`** is the only entry point. It:
1. Loads `matter-config.json` and the shared agent list, runs discovery, `gpio.init()` (agent
   map, baselines, listener) and the startup import
2. Splits `config.devices` into unassigned entries (no `device`) and candidates, runs
   `validateConfiguration()` over the candidates, builds one handler per valid device with
   `buildDevice()`, and adds each of its `definitions()` to the aggregator (one endpoint, or one
   per irrigation zone), registering the handler's `watchedPins()` with `gpio.watchPin()`
3. Sets up every agent that owns a device (`setUpAgent()`, in parallel), then brings the node
   online and writes the pairing codes and the endpoint list to `matter.json`

**A second start after a device change.** Google Home shows an endpoint it meets for the first
time (a new or renamed device) as offline for the whole run, even after it subscribes again
from scratch, and brings it online on the bridge's next start. So `matter.json` keeps
`endpoints` (`"<endpoint id> <device>"`, sorted), and when this start's list differs from it
and the node is paired, `ctrlpi-matter.js` calls `restartBridge()` once more after
`DEVICES_CHANGED_RESTART` (30 s). That start finds the same list, so it never loops. Just
before that restart, `followUp` (the time, in ms) is added to `matter.json`, and a start that
finds a `followUp` under 5 minutes old skips its startup sweep (the last one ran 30 s ago);
its own `matter.json` write drops the field. A start that schedules the follow-up also writes
`followUpDue: true`, which the follow-up's own write drops: when another restart (a config
save within the 30 s) cuts the wait short, the next start finds it and schedules the
follow-up again, even with an unchanged list. A `matter.json` without the list (the first
start, an older version) counts as unchanged.
(Skipping the saved subscriptions with `subscriptions.persistenceEnabled: false` was tried on
b4 with Google Home and did not help.)

### Device classes (`accessories.js`)

Every class implements the same hooks: `deviceType()` and `initialState()` (the endpoint it is
published as), `watchedPins()`, `configureAgent()` (runs when its agent is set up, and again when
the agent comes back) and `onEvent()` (a watched pin changed).

**Commands go through behavior subclasses bound to the handler.** Each `deviceType()` returns its
device type `.with()` a server subclass whose commands (`on`, `lockDoor`, `open`,
`goToLiftPercentage`, ...) call the handler, which does the agent call and then publishes the new
state with `push()`. `push()` is `endpoint.set()`, fire and forget, and is **never awaited inside a
command**: the command still holds the endpoint's transaction, and the update applies once the
command returns. A fan has no commands: its server reacts to `fanMode` and
`percentSetting` writes instead, and ignores its own pushes coming back.

| config `device` | Class | Matter device type |
|---|---|---|
| `switch` / `outlet` / `lightbulb` / `fan` | SwitchLike | On/Off Plug-in Unit (Matter has no plain switch) / On/Off Light / Fan (off or full speed) |
| `button` (`onoff`, `touch`) | Button | Generic Switch (momentary, release, long press, multi press) |
| `contact` / `leak` | Sensor | Contact Sensor / Water Leak Detector (BooleanState; a contact reports `true` when closed) |
| `motion` / `occupancy` | Sensor | Occupancy Sensor, PIR / physical contact |
| `smoke` / `monoxide` | Sensor | Smoke CO Alarm with the SmokeAlarm / CoAlarm feature |
| `dioxide` | Sensor | Air Quality Sensor, Poor while detected (Matter has no CO2 alarm) |
| `indicator` | Sensor | On/Off Light whose commands are ignored and put back |
| `garagedoor` | GarageDoor | Window Covering: open (0), closed (10000), part way (5000) once stopped |
| `valve` | Valve | Water Valve: `targetState` is the command, `currentState` the position (`inUseGpio`) |
| `lock` | Lock | Door Lock, `lockType` from the wiring |
| `shades` | Shades | Window Covering, Lift + PositionAwareLift |
| `irrigation` | Irrigation | One Water Valve per zone, labelled `<device> <zone>` (Matter has no irrigation system) |
| `temperature` (`cpu_temp`) / `humidity` / `lux` | Measured | Temperature / Humidity / Light sensor, in Matter's units |
| `rain` / `freeze` | Sensor | **Matter only.** Rain Sensor / Water Freeze Detector (BooleanState, `true` when detected) |
| `pressure` | Measured | **Matter only.** Pressure Sensor, the reading taken as hPa (Matter's tenths of a kPa) |
| `node_reset` / `sys_reboot` | System | On/Off Plug-in Unit, no agent |

Behaviour worth knowing before touching a class (all of it from the plugin, through ctrlpi-homekit):

- **Values on the wire are logical.** `reversed` is pushed to the agent for inputs **and**
  outputs, and the agent applies it; writes, reads and webhook values are all logical. An input
  reads 1 as detected (a contact sensor: 1 = open).
- **Outputs are `watched`**, so a pin switched from anywhere else reaches the controller. Matter
  has no read-through, so the state is read once at setup and then follows events.
- **Pulses are timed by the agent**: `writePin(..., durationMs)` sends `duration`, and the pin's
  `max` caps it, so a bridge crash mid-pulse cannot leave a relay on. `writePin()` takes
  milliseconds and sends seconds.
- **A failed agent call fails the command** with `StatusResponseError(Failure)` (`wrap()`), so the
  controller shows an error instead of a state that never happened.
- **Garage door**: one relay, every pulse is "next action", a press (or `stopMotion`) while moving
  stops it; open and close sensors decide when travel ends, the travel timer logs an obstruction
  5 s later (Matter has nowhere to show one).
- **Lock**: `lockType` 0 fail-secure (pulse to unlock, relocks itself after `duration` + 0.5 s),
  1 fail-safe (held), 2 motorized (`closeGpio` locks). `doorSensor` fails a lock command while the
  door is open, `lockedSensor` drives the lock state. A fail-safe lock with no `lockedSensor` takes its
  state from its own pin: read at setup (1 locked, 0 unlocked; locked if the read fails) and
  `watched`, so a write from another client, or the agent's restart, is followed.
- **Shades**: position timed from `timeToOpen` / `timeToClose`, 0 (closed) to 100 (open)
  internally as in the plugin; Matter's lift is `(100 - position) * 100`. A part-way target sends a
  stop, and so does `stopMotion`. Pulse mode (default) can use one input; `pulse: false` needs
  `closeGpio`.
- **Valve**: `valveDuration` (minutes) is the `defaultOpenDuration`; an `open` command's own
  `openDuration` wins. `displayType` is validated and ignored. The run time goes to the agent as the write's `duration`, so the valve
  still closes if the bridge restarts mid-run; the bridge's own timer stays as a backup. The agent
  restores the level from before the write, so an open valve given a new run is closed first (one
  write of the closed level), and the run's revert ends closed. A latching
  valve (`valveType` 2) with `inUseGpio` takes `active` from that sensor, at setup and on every
  event, so a valve moved by hand shows where it is.
- **Button**: a press is decided within 3 s of its 1: a second 1 is a double press, a 0 after
  1.5 s a long press, otherwise a single press. The decided press is replayed on the Switch
  cluster's `rawPosition` (`longPressDelay` 500 ms, `multiPressDelay` 300 ms), and matter.js's
  `SwitchServer` turns that into Matter's press events.
  An ESP32 or Pico agent sends a pin's value when the webhook goes out, so a quick tap can
  arrive as a lone 0, often repeated about 1.3 s later: a 0 that follows another 0 by more
  than 2 s (`LONE_TAP_GAP`) opens a press already released, a 0 sooner is the repeat, and a
  0 after a 1 is only its release (so a Pi agent's events behave as before). Two taps under
  2 s apart from those agents make one press. Tests: `test/button.test.js` (fake clock).
- **Not carried over**: an outlet's `inUseGpio` (Matter has no outlet in-use; logged at startup)
  and the irrigation system's own Active switch (only the zones exist here).

### A restart must not touch outputs

Re-sending an unchanged `/gpio/config` makes the agent re-claim the pin (the Pi closes and reopens
the gpiozero device), which can glitch a relay. So `configurePin()` compares the wanted config
with the agent's stored `gpios` (the baseline from `init()`, refreshed by every `pushCallback()`)
and only POSTs a pin that differs, comparing the way the agents store fields (`watched` only as
true, `max` only when nonzero, `pullup` only on inputs). Never send a field the agents do not
know: it would never match, so that pin would be reconfigured on every start. Nothing is written
to an output at startup: its state is read. A pulsed pin (one with a `max`: a `pulse` switch,
the garage relay, a latching valve's two relays, the shades relays, the irrigation zones, a
`lockType` 0 or 2 lock) also carries `init: 0`, so every claim of it (a config change, the
agent's own restart) starts it at rest. Without it a re-claim can leave a reversed pin at 1 (on
the Pi 5 the line comes back low), and the agent's `max` then puts every pulse back to that 1,
since it restores the level from before the write. A held switch-like pin (a switch, outlet,
light or fan not in `pulse` mode) and a fail-safe lock's pin carry `init: "last"`: the agent saves
the level on every write and restores it when it starts, so a light that was on, or a maglock that
was locked, comes back as it was after the agent reboots. A valve's held pin gets no `init`, so it
comes back closed: an agent reboot mid-run would otherwise reopen it with no `duration` running.
On the first start after this changed, each of those pins is reconfigured once to add the `init`.

- **Pin script** (`script` on a device with a `gpio`; on a measured device `script` stays the sensor script): validated and stored in the agents' canonical form by `pinScriptError()` / `canonicalPinScript()` in `validation.js` (`[on:|off:]<file> [args]`, no space after the prefix). `BaseAccessory.configurePin()` adds it to the push for the device's own `gpio` only, through `pinScriptToPush()` in `agent-api.js`: the device's script, or `""` to clear one the agent still has on that pin (read from the baseline), or nothing, so an agent older than 0.9.50 never gets the field. `pinMatches()` compares `script` as `(have || "") === (value || "")`. Tests: `test/pin-script.test.js` and the rig's Test Relay (`testRelayPinScript`).

### `agent-api.js`

The same file as `ctrlpi-homekit/agent-api.js` with `CALLBACK_FIELD = "matter"` and port `8317`:
change the two together. A thin REST client (built-in `fetch`, no GPIO libraries). Pins are
addressed by **number**, as the plugin does: `configurePin(agent, gpio, cfg)`,
`readPin(agent, gpio)`, `writePin(agent, gpio, value, durationMs)`, all throwing on failure.
Sensors: `configureSensor(agent, name, script)` and `readSensor(agent, sensor, field[])`, which
unwraps the reading nested under the sensor's own name and drills into `field` (returns `null` and
logs on failure). `watchPin(agent, gpio, cb)` registers an event handler.

- **Callback** - `pushCallback(agent)` points the agent's `bridges.matter` field
  (`CALLBACK_FIELD`) at this process's listener with a fresh 12-character key in
  `bridges.matter_key` (`newBridgeKey()`, new on every start, held only in `agentKeys`), nested so
  the agent merges it key by key and never disturbs another bridge's slot. It then reads the
  config back: the agent counts as configured only once it echoes both, and that read also
  refreshes the baseline. It throws when the agent is unreachable and returns false (with an
  upgrade error) when the agent ignored the fields.
- **Setup and retry** - `setUpAgent()` in `ctrlpi-matter.js` runs `pushCallback()` and then
  `configureAgent()` on every device of that agent. An agent that could not be reached is
  tried again every 2 minutes (`SETUP_RETRY`).
- **Reachability** - each agent's reachability is tracked here: a request that gets no answer
  is a miss, two in a row (`MISSES_TO_DOWN`) mark the agent unreachable, and any answer or
  authenticated event marks it reachable again. `startHealthChecks()` asks every agent with
  devices for `/hello` each minute, and an agent that could not be set up is `markUnreachable()`
  at once. `onReachability()` listeners hear the changes: going down, every endpoint of its devices gets `bridgedDeviceBasicInformation.reachable: false` (`setReachable()`; matter.js sends `reachableChanged` itself, so Apple Home shows No Response and Google Home Offline); coming back,
  `setUpAgent()` runs again (callback, pins, a fresh read of every device) and they are shown
  reachable once it is done. Tests: `test/reachability.test.js`.
- **Pin check** - every `pin-check` minutes (top level; default 10, 0 off, at most 1440,
  `pinCheckMinutes()`) `startPinChecks()` reads all pins of each agent that is set up and reachable,
  one `GET /gpio/read` per agent. `lastValues` holds the last value seen of each watched pin, from
  `rememberPins()` after setup and from every authenticated event. A pin whose value differs goes
  to its handlers as if its event had arrived, and is logged as missed. `watchPin(..., { checked:
  false })` leaves a pin out (buttons: a value is not a press). Tests: `test/pin-check.test.js`.
- **Callback host** - `callbackHost()` gives `webhook-host`, or the LAN address looked up on every
  `pushCallback()` (`detectLanIp()`, which returns null rather than `127.0.0.1`). With neither the
  push throws, so the agent is retried later instead of being sent a loopback URL.
- **Self-healing** - an event from an agent in the map that has no key (it was offline at
  startup, still posting with an old key) is refused with 401 and triggers `setUpAgent()` for it
  (`onUnconfiguredAgent()`); the agent's own retry 20 s later lands.
- **Callback authentication** - the listener checks the `Api-Key` header against the key issued
  to that agent **before** it touches the payload. Anything else gets 401 and a
  `[SECURITY] Cyber attack: ...` line naming the source IP. Only a wrong key, or a name that is not
  in the agent map, is logged as an attack. For `KEY_GRACE` (60 s) after a push, the agent's
  previous key and the new one are both accepted (`allowFor()`, `acceptsKey()`; a timer deletes
  each): an event queued with the old key, and its retries, or one sent with the new key before
  the bridge read it back, would otherwise be refused. Tests: `test/key-grace.test.js`.

**Webhook listener:** one HTTP server (port `webhook-port`, default `8317`; the homekit bridge
uses `8316` and the homebridge-ctrlpi plugin `8318`, so all can run on one host; host
`webhook-host` or the LAN IP, see Callback host above), bound in `init()` before any device registers, so the
port is open from the start. Each agent's `bridges.matter` is `.../webhook?agent=<name>`; an
event is routed to its handlers by `(agent, gpio)`, the agent name taken from the URL (falling
back to the payload's `agent`). The agent must be able to reach this process inbound.

**Agent resolution & addressing:** a device's `agent` is looked up by name (an agent named only by a
device is added to the list at startup, so it is found). A device with no `agent` uses the only agent
if there's one, else the agent with `default:true`, else the first listed; a named agent the filter
dropped leaves the device with no agent, and validation skips it. `validateConfiguration()` writes
the resolved name into the device. An agent's key falls back to the top-level `api-key`, then
`your-secret-key`.

**Sensor-backed devices** are the only polled ones. `script` (environmental sensors) makes the
bridge `POST /sensor/config/{name}` on every setup, the name being the device name slugified
(`Attic Temp` -> `attic-temp`), with `field` taking one value from a multi-field reading.
`sensor: "<name>[.<field>...]"` reads a sensor that already exists, and also feeds on/off devices
(`1`/`true`/`on`/`open` count as detected). The poll period is `interval`, else top-level
`sensor-interval`, else **900 s** (each reading runs a script on the agent); `0` reads once.
Matter carries temperature and humidity in hundredths and illuminance as `10000·log10(lux)+1`.

### `device`, and entries without one

The config field is **`device`**, not `type`: `type` on the agent side means a pin's
`input`/`output`, and one word for two unrelated things was a standing source of confusion.
There is **no fallback** - an entry still spelling it `type` (or the plugin's `accessory`) is
skipped, with a log line naming it and saying what to rename. That is deliberate: silently
treating an unknown device as the default (an Outlet) would be a wrong answer rather than a loud one.

An entry with **no `device` at all** is inert by design: it stays in the config, is listed
under *Unassigned* at startup, and builds nothing. That is what the startup import produces.

### Startup import

After `gpio.init()` captures each agent's baseline, `importAgentEntries()` appends every
**named** pin and every named sensor the agents have that the config does not already
mention - carrying its `gpio`/`sensor`, its `agent`, and `pullup`/`reversed` where the agent
has them - each with no `device`. So a pin you name on the agent shows up here by itself,
ready to be turned into a device by adding one field, and nothing appears in the ecosystem
until you do.

Unnamed pins and `vcc`/`gnd` are skipped: wiring, not devices, and importing all 26 header
pins would bury the handful that matter. Matching is on (resolved agent, pin or sensor), and
`entryKeys()` counts everything an entry uses: every pin field (`gpio`, `closeGpio`,
`inUseGpio`, `closeSensor`, `openSensor`, `lockedSensor`, `doorSensor`) and irrigation zone,
the sensor it reads (the part before the first `.`), and the sensor a measured device's
`script` creates (its name slugified). So the pins and sensors the bridge itself names on the
agent (`<name> close`, a zone, `attic-temp`) never come back as inert entries. An entry with
no `agent` key resolves through the same fallback chain a device does, so it is not
re-imported as a duplicate. Deleting an imported entry is **not** sticky - the pin still
exists on the agent, and nothing here can tell "I removed this" from "I have not seen this
yet", so it returns on the next start.

### Config reload and restarts (`reload.js`)

`reload.js` is the same file as `ctrlpi-homekit/reload.js` (change the two together), and so is `test/reload.test.js`.

- **`watchConfig()`** checks `matter-config.json` with `fs.watchFile` every 5 s (a stat, the file is not read, and it survives editors and `rsync` replacing the file). Every change resets a 20 s timer (`QUIET_MS`; `CTRLPI_RELOAD_QUIET_MS` overrides it for the tests only). When the timer fires the file must parse as a JSON object and differ from the running config, compared as `JSON.stringify` of the parsed file (`configText()`), so reformatting never restarts. A file that does not parse is logged and the bridge keeps running. `ctrlpi-matter.js` takes the running text before it changes `config`, and again after its own startup-import write, so that write never counts. `agents-config.json` is not watched: discovery and every other project write it.
- **`restartBridge()`** is the one restart path, used by the reload and by `node_reset`. Under pm2 (`pm_id` set) it only exits, so pm2 starts the one new copy: the old detached respawn under pm2 left a growing pile of bridges on the same ports. Under systemd (`INVOCATION_ID` set) it exits 1, so `Restart=on-failure` starts it again. With neither it starts a detached copy of itself without `-c` / `--storage-clear`, then exits. Under a supervisor that would pass `-c` again it refuses and logs why, since that restart would clear the pairing.

## Key Config Behaviors

- Device types and fields are the plugin's: `lightbulb`, `outlet`, `smoke`, `leak`, `button`,
  `pullup`, `closeGpio`, camelCase throughout. An unknown `device` is skipped; there is no
  migration from older names (`light`, `plug`, `smokeco`, `waterleak`, `relay`, `pull`,
  `close_gpio` are gone)
- `switch` is an output (a plug-in unit); the programmable button is `button` (`onoff` and
  `touch` are aliases)
- `pulse: true` makes a switch-like output momentary for `duration` seconds (default 2), timed by
  the agent; shades default to `pulse: true`
- Units: `duration`, `timeToOpen`, `timeToClose` and `interval` are seconds; `valveDuration`, a
  zone's `duration` and `tooLong` are minutes
- `device: "node_reset"` restarts this bridge process; `device: "sys_reboot"` runs `sudo reboot`
- `api-key` (top-level) is the default gpio-api key for agents that don't carry their own

There is no `id`. **`name` is the whole identity**: it labels the device, it is pushed to the
agent as that pin's name, and it seeds the Matter endpoint id, so it must be unique and stable;
renaming a device makes every ecosystem see a new device. (ctrlpi-homekit needs no folding -
there the name only ever seeds a UUID hash.)

## Config file layout

Two files in `~/.ctrlpi/`, with no overlap at all between them (see "Where the config files live"
above for the full table):

- `agents-config.json` - the shared agent list, `agents[]`, in the `{name, ip, port, api_key, updated_at}` shape every
  ctrlpi project uses. `ctrlpi-mcp`, `ctrlpi-lab` and `ctrlpi-studio` read and write this same file,
  so an agent added or repaired anywhere is available everywhere. Agent entries may spell the key
  `api-key` (this project's convention) or `api_key` (the shared one) - both are read.
- `matter-config.json` - what only this bridge owns: `name`, `devices[]`, `webhook-port`, `rescan`, a
  top-level `api-key` default, and the optional `agents` whitelist/blacklist.

Writes from this bridge touch exactly one of the two: imported entries (see Startup import) and the first-run
default go to `matter-config.json`, discovered/repaired agents go to `agents-config.json`'s `agents`
key and nothing else in that file is disturbed.

## Agent discovery

The same model as `homebridge-ctrlpi`'s `src/discovery.ts`: `discovery.js` (`createDiscovery()`), the same
file in ctrlpi-matter and ctrlpi-homekit (change the two together).

- **The list.** The shared `agents-config.json`, merged with Homebridge's list (newer `updated_at` wins),
  plus every agent a device names that is not on file: added with the default key `your-secret-key`,
  no address (a dotted-IPv4 name is its own address). An agent's key is its `api_key` (or `api-key`),
  else the top-level `api-key`, else the default. Discovery works on this whole list, before the
  whitelist/blacklist narrows it.
- **Sweeps.** `sweep()` asks every address on the local /24 networks (`localSubnets()`: the UDP-socket
  address first, then the other interfaces, no 169.254) for `/hello` on 8314, 48 at a time. A name
  answering from one address is added, or moved there; one already at that address is left alone.
  Concurrent callers share one sweep. The first runs in `main()` and is awaited **before**
  `gpio.init()`, so no agent is contacted at a stale address; `start()` repeats it every `rescan`
  minutes (own config, default 60) and hands the moved agents to `gpio.updateAgents()`. `rescan: 0`
  or `--no-scan` turns sweeps off.
- **Lookup on demand.** `agent-api.js` keeps `{name, ip, port, key}` per agent. An agent with no `ip`
  is located on its first call (`agentFetch()` -> `locate()`): a sweep if one is due (2 minutes after
  the last, 30 after 3 empty ones in a row), then its name and `<name>.local` as a hostname, kept only
  when that address answers `/hello` with the same name. An address found this way is dropped when a
  request cannot reach it, so the next call looks again. An agent with an `ip` is used as it is.
- **Duplicates.** A name answering from two or more addresses is a `[SECURITY]` error. The known address
  (else the first) is kept; every other board that still accepts the default key is renamed
  `<name>-<last octet>` and given a random key, with the new identity saved before each change to the
  board (and the default kept on file if the key change fails while the board still accepts it).
- **Saving.** `saveSharedAgent()` in `ctrlpi-matter.js` writes one agent into `agents-config.json`, read fresh,
  so every other agent and key in the file is kept.

Flags: `-c`, `--config <path>`, `--no-scan`. Nothing else.

`test/discovery.test.js` covers it with a fake network (`createDiscovery({ network })`): adds, moves,
duplicates on and off the default key, hostname lookups, the sweep backoff and shared sweeps.

## Testing

`npm test` runs `test/ctrlpi-matter.test.js` with `node:test`, no hardware needed. It starts `mock_agent.py` on `127.0.0.1:12315`, writes a temporary config folder from the rig in `bridge-config.json` (the same rig as ctrlpi-homekit's), and starts `ctrlpi-matter.js --config <tmpdir> --no-scan` with `MATTER_STORAGE_PATH` in that folder too, then reads the pairing code from the `matter.json` it writes and commissions it through `matter-controller.js`. Everything is removed afterwards. Each actuation is checked through the Matter attribute and, where the mock allows, the raw pin on the agent. The 6 → 13 loopback drives the input path end to end (REST write, agent webhook, bridge, BooleanState). mDNS runs on loopback, on Windows on the first active IPv4 adapter (its loopback has no multicast), and the controller pairs at that interface's address. mDNS on macOS loopback is unreliable, so the suite is most dependable in CI (Linux on Node 22, 24 and 26, macOS and Windows on 22) or on a Pi. `@matter/nodejs` must stay exactly pinned: duplicate copies of its singletons crash with "Storage is unavailable".

Rig rules (as in ctrlpi-homekit):
- **Every device has its own pin.** Outputs are watched, so devices sharing a pin would receive each other's events. Only Contact and Leak share pin 13, both inputs on the loopback.
- **Timed devices have short times** (`timeToOpen`/`timeToClose` 1-2 s, lock `duration` 1 s) so the timed paths run in seconds.
- **`Test Unknown`** has a `device` no class knows: validation must skip it, so the endpoint-set test fails if it appears.
- **The irrigation device is published per zone**, so the rig's `Test Sprinkler` shows up as `Test Sprinkler Lawn`.
- **The mock does not apply `reversed`** for writes by number, and its webhooks carry the physical level. So the reversed outlet is checked by reading `reversed: true` back from the agent's pin config, not from the pin.

`test/reload.test.js` runs `reload.js` in a small stand-in script with a 600 ms quiet period: a changed config restarts only after the quiet period since the last save, reformatting, invalid JSON and a non-object never restart, and a restart under pm2, systemd and nothing behaves as described above.

`mock_agent.py` is a stand-in for a ctrlPi agent (Python standard library only): it answers the agents' REST API from memory on loopback, takes `--port 0` for a free port, wires pin 6 to pin 13 like the test rig, and fires the bridge's webhook with its key on every pin change. ctrlpi-cli, ctrlpi-lab, ctrlpi-mcp, ctrlpi-homekit and ctrlpi-matter keep identical copies of it: change them all together.

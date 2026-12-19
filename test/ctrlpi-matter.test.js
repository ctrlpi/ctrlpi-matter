// Fixed integration suite for a running ctrlpi-matter bridge.
//
// The bridge must run the canonical rig config (bridge-config.json in the project root).
// Every device has its own pin, since outputs are watched and a shared pin would route one
// device's events to another:
//   GPIO 26, 19, 20-25 - output pins, one per output device
//   GPIO 13            - input, wired to GPIO 6 (the tester's drive pin)
//   GPIO 5             - input nobody drives, moved only by keyed events
//
// Every actuation is verified twice where the mock agent allows it: the Matter attribute
// AND an independent raw-pin read straight from the agent's REST API. The GPIO 6 → 13
// loopback drives the input path end to end (REST write → wire → agent webhook → bridge
// → Matter BooleanState).

import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join, resolve } from "path";
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import os from 'node:os';


import {
    OnOff, DoorLock, WindowCovering, ValveConfigurationAndControl,
    BooleanState, SmokeCoAlarm, TemperatureMeasurement, RelativeHumidityMeasurement,
    IlluminanceMeasurement, PressureMeasurement, BridgedDeviceBasicInformation,
} from "@matter/types/clusters";
import { Environment, Logger, LogLevel } from "@matter/general";
import "@matter/nodejs";
import { MatterController } from "../matter-controller.js";
import { AgentClient, expectedRaw } from "../gpio-check.js";

Logger.level = LogLevel.ERROR;
// The test controller and the bridge share one mDNS interface: loopback, so the tests stay off the
// LAN. Windows loopback has no multicast, so there it is the first active IPv4 adapter.
// The controller pairs with the bridge at that interface's IPv4 address, the one mDNS reports.
const [mdnsInterface, mdnsIp] = Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) => addresses
    .filter(address => address.family === "IPv4" && address.internal === (process.platform !== "win32"))
    .map(address => [name, address.address]))[0] ?? [];
Environment.default.vars.set("mdns.networkInterface", mdnsInterface);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = resolve(__dirname, "..");
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The fixed rig (must match bridge-config.json). "Test Unknown" is in the rig too, with a
// device type no class knows: validation must skip it, so it is not expected here. The
// irrigation device is published as one valve per zone, named after the device and the zone.
const EXPECTED_LABELS = [
    "Test Light", "Test Relay", "Test Switch", "Test Lock", "Test Valve", "Test Shades",
    "Test Garage", "Test Sprinkler Lawn", "Test Contact", "Test Leak", "Test CO",
    "Test Temp", "Test Humidity", "Test Lux", "Test Attic",
    "Test Rain", "Test Freeze", "Test Pressure",
];
const PIN_LIGHT = 26;
const PIN_RELAY = 19;
const PIN_SWITCH = 20;
const PIN_LOCK = 21;
const PIN_VALVE = 22;
const PIN_GARAGE = 24;
const PIN_ZONE = 25;
const PIN_DRIVE = 6;    // tester-driven output, wired to...
const PIN_CONTACT = 13; // ...the bridge's contact and leak input
const PIN_CO = 5;
const PIN_RAIN = 16;    // inputs nobody drives, like PIN_CO
const PIN_FREEZE = 17;

// ---- args / config ----
const agent = new AgentClient({ ip: "127.0.0.1", port: 12315, key: "your-secret-key" });

// ---- runner ----




class SkipTest extends Error { }

async function runTest(num, name, fn) {
    process.stdout.write(`  ${num}. ${name}... `);
    try {
        await fn();
        passed++;
        console.log("\x1b[32mPASSED ✓\x1b[0m");
    } catch (e) {
        if (e instanceof SkipTest) {
            skipped++;
            console.log(`\x1b[33mSKIPPED (${e.message})\x1b[0m`);
        } else {
            failed++;
            console.log(`\x1b[31mFAILED ✗\x1b[0m\n     ${e.message}`);
        }
    }
}


// ---- suite state ----
let controller;
let endpointsByLabel = new Map(); // nodeLabel -> endpoint
let agentOnline = false;
let agentBackup = null;
let canaryFailed = false;

function requireAgent() {
    if (!agentOnline) throw new SkipTest("gpio-api agent unreachable");
}

function ep(label) {
    const e = endpointsByLabel.get(label);
    assert.ok(e, `endpoint '${label}' not found on bridge`);
    return e;
}

function cluster(label, clusterDef) {
    const c = ep(label).getClusterClient(clusterDef.Cluster);
    assert.ok(c, `'${label}' has no ${clusterDef.Cluster.name} cluster`);
    return c;
}

async function rawPin(gpio) {
    const v = await agent.readPin(gpio);
    assert.ok(v !== null, `could not read raw GPIO ${gpio} from agent`);
    return v;
}

async function assertRaw(gpio, logical, device = {}) {
    requireAgent();
    await sleep(200); // let the bridge's REST write land
    const want = expectedRaw(logical, device);
    const got = await rawPin(gpio);
    assert.ok(got === want, `raw GPIO ${gpio}: expected ${want}, read ${got}`);
}

async function pollFor(fn, timeoutMs, intervalMs = 300) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await fn();
        if (last.ok) return;
        await sleep(intervalMs);
    }
    throw new Error(last?.msg || "condition not met in time");
}

// ---- the fixed tests ----

async function testEndpointSet() {
    const labels = new Set(endpointsByLabel.keys());
    const expected = new Set(EXPECTED_LABELS);
    const missing = EXPECTED_LABELS.filter(l => !labels.has(l));
    const extra = [...labels].filter(l => !expected.has(l));
    assert.ok(missing.length === 0 && extra.length === 0,
        `endpoint set mismatch - missing: [${missing}], unexpected: [${extra}] ` +
        `(is bridge-config.json loaded on the bridge?)`);
}

async function testEndpointsSaved() {
    // matter.json keeps "<endpoint id> <device>" for each endpoint: the next start compares it
    // to decide whether the controllers' saved subscriptions may be resumed.
    const saved = JSON.parse(readFileSync(join(TEST_DIR, 'matter.json'), 'utf8')).endpoints;
    assert.ok(Array.isArray(saved), "matter.json has no endpoints list");
    const ids = saved.map(e => e.split(" ")[0]).sort();
    const want = EXPECTED_LABELS.map(l => l.replace(/[^a-zA-Z0-9_$-]/g, "_")).sort();
    assert.deepStrictEqual(ids, want);
}

async function testImportSkipsUsed() {
    // before() named zone pin 25 "Lawn" and created the sensors labtemp and test-attic on the
    // mock, as a previous start would have. A rig device uses each of them (a zone, a dotted
    // sensor, a measured device's script), so the startup import must not add an entry for any.
    const devices = JSON.parse(readFileSync(join(TEST_DIR, 'matter-config.json'), 'utf8')).devices;
    const inert = devices.filter(d => !d.device).map(d => d.name);
    for (const name of ["Lawn", "labtemp", "test-attic"]) {
        assert.ok(!inert.includes(name), `the startup import added "${name}", which a rig device already uses`);
    }
}

async function testUnknownDevice() {
    // The error path: looking up a device that doesn't exist must fail cleanly.
    const e = await controller.endpointByLabel("No Such Device xyz");
    assert.ok(e === undefined, "lookup of a nonexistent label returned an endpoint");
}

async function onOffTo(label, on) {
    const c = cluster(label, OnOff);
    await (on ? c.on() : c.off());
    await sleep(400);
    const v = await c.getOnOffAttribute(true);
    assert.ok(v === on, `onOff: expected ${on} after ${on ? "on()" : "off()"}, read ${v}`);
}

const testLightOn = () => onOffTo("Test Light", true);
const testLightOnRaw = () => assertRaw(PIN_LIGHT, 1);
const testLightOff = () => onOffTo("Test Light", false);
const testLightOffRaw = () => assertRaw(PIN_LIGHT, 0);

// An output changed by someone else (here the tester, straight on the agent) reaches
// Matter, because outputs are configured `watched`.
async function testLightExternal() {
    requireAgent();
    const c = cluster("Test Light", OnOff);
    for (const value of [1, 0]) {
        await agent.writePin(PIN_LIGHT, value);
        await pollFor(async () => {
            const v = await c.getOnOffAttribute(true);
            return { ok: v === (value === 1), msg: `onOff: expected ${value === 1} after an outside write to GPIO ${PIN_LIGHT}, read ${v}` };
        }, 4000);
    }
}

const testRelayOn = () => onOffTo("Test Relay", true);
const testRelayOff = () => onOffTo("Test Relay", false);

// The agent owns the inversion: the bridge pushes `reversed` with the pin's config and
// writes logical values. The mock agent does not invert, so check what was pushed.
async function testRelayReversed() {
    requireAgent();
    const pin = ((await agent.readConfig()).gpios || {})[String(PIN_RELAY)] || {};
    assert.ok(pin.reversed === true, `GPIO ${PIN_RELAY} config: expected reversed true, got ${JSON.stringify(pin)}`);
}

// A device's `script` is pushed with its GPIO in the agent's own form (no space after the prefix),
// and a device without one leaves the pin without.
async function testRelayPinScript() {
    requireAgent();
    const gpios = (await agent.readConfig()).gpios || {};
    assert.equal((gpios[String(PIN_RELAY)] || {}).script, "on:test_pin.sh fast",
        `GPIO ${PIN_RELAY} config: ${JSON.stringify(gpios[String(PIN_RELAY)])}`);
    assert.ok(!("script" in (gpios[String(PIN_LIGHT)] || {})), `GPIO ${PIN_LIGHT} should have no script: ${JSON.stringify(gpios[String(PIN_LIGHT)])}`);
}

// A pulsed switch: the agent reverts the pin after `duration` (1 s in the rig) and its
// webhook brings the switch back off in Matter.
async function testSwitchPulse() {
    const c = cluster("Test Switch", OnOff);
    await c.on();
    await assertRaw(PIN_SWITCH, 1);
    await pollFor(async () => {
        const v = await c.getOnOffAttribute(true);
        return { ok: v === false, msg: `onOff: expected false once the agent ended the pulse, read ${v}` };
    }, 4000);
    await assertRaw(PIN_SWITCH, 0);
}

// Fail-secure lock (type 0): unlocking pulses the pin, and the lock follows the strike
// back to locked when the pulse ends.
// A pulsed pin carries init 0, so the agent claims it at rest (reversed or not); a held
// switch-like pin (light, outlet) carries init "last", so it comes back as it was when the
// agent restarts; a valve gets no init.
async function testPulsedPinsInitZero() {
    const gpios = (await agent.readConfig()).gpios || {};
    for (const pin of [PIN_SWITCH, PIN_LOCK, PIN_GARAGE, PIN_ZONE]) {
        const cfg = gpios[String(pin)];
        assert.ok(cfg && cfg.init === 0, `GPIO ${pin} config: expected init 0, read ${JSON.stringify(cfg)}`);
    }
    // Held switch-like pins come back as they were when the agent restarts; a valve gets no init.
    for (const pin of [PIN_LIGHT, PIN_RELAY]) {
        const cfg = gpios[String(pin)];
        assert.ok(cfg && cfg.init === "last", `GPIO ${pin} config: expected init "last", read ${JSON.stringify(cfg)}`);
    }
    const valve = gpios[String(PIN_VALVE)];
    assert.ok(valve && !("init" in valve), `GPIO ${PIN_VALVE} config: expected no init, read ${JSON.stringify(valve)}`);
}

async function testLockUnlock() {
    const c = cluster("Test Lock", DoorLock);
    await c.unlockDoor({});
    await sleep(300);
    const state = await c.getLockStateAttribute(true);
    assert.ok(state === DoorLock.LockState.Unlocked, `lockState: expected Unlocked(2), read ${state}`);
    const during = await rawPin(PIN_LOCK);
    assert.ok(during === 1, `raw GPIO ${PIN_LOCK}: expected 1 during the unlock pulse, read ${during}`);
}

async function testLockRelocks() {
    const c = cluster("Test Lock", DoorLock);
    await pollFor(async () => {
        const v = await c.getLockStateAttribute(true);
        return { ok: v === DoorLock.LockState.Locked, msg: `lockState: expected Locked(1) after the pulse, read ${v}` };
    }, 4000);
    const after = await rawPin(PIN_LOCK);
    assert.ok(after === 0, `raw GPIO ${PIN_LOCK}: expected 0 after the pulse, read ${after}`);
}

async function testLockLock() {
    const c = cluster("Test Lock", DoorLock);
    await c.lockDoor({});
    await sleep(300);
    const state = await c.getLockStateAttribute(true);
    assert.ok(state === DoorLock.LockState.Locked, `lockState: expected Locked(1), read ${state}`);
    const pin = await rawPin(PIN_LOCK);
    assert.ok(pin === 0, `raw GPIO ${PIN_LOCK}: a fail-secure lock drives nothing to lock, read ${pin}`);
}

async function testValveOpen() {
    const c = cluster("Test Valve", ValveConfigurationAndControl);
    await c.open({});
    await sleep(300);
    const state = await c.getCurrentStateAttribute(true);
    assert.ok(state === 1, `currentState: expected Open(1) after open(), read ${state}`);
    const left = await c.getRemainingDurationAttribute(true);
    assert.ok(left > 0, `remainingDuration: expected the default run counting down, read ${left}`);
}
const testValveOpenRaw = () => assertRaw(PIN_VALVE, 1);

async function testValveClose() {
    const c = cluster("Test Valve", ValveConfigurationAndControl);
    await c.close();
    await sleep(300);
    const state = await c.getCurrentStateAttribute(true);
    assert.ok(state === 0, `currentState: expected Closed(0) after close(), read ${state}`);
}
const testValveCloseRaw = () => assertRaw(PIN_VALVE, 0);

// Shades are timed: 2 s for a full travel in the rig, from closed (no limit sensors).
// Matter's lift runs 0 (open) to 10000 (closed).
async function shadesTo(target, timeoutMs) {
    const c = cluster("Test Shades", WindowCovering);
    await c.goToLiftPercentage({ liftPercent100thsValue: target });
    await pollFor(async () => {
        const v = await c.getCurrentPositionLiftPercent100thsAttribute(true);
        return { ok: v === target, msg: `currentPositionLiftPercent100ths: expected ${target}, read ${v}` };
    }, timeoutMs);
}
const testShadesOpen = () => shadesTo(0, 5000);
const testShadesHalf = () => shadesTo(5000, 5000);
const testShadesClose = () => shadesTo(10000, 5000);

// No sensors, so the travel time (1 s in the rig) is the state: moving, then there.
async function garageTo(open) {
    const c = cluster("Test Garage", WindowCovering);
    await (open ? c.upOrOpen() : c.downOrClose());
    await sleep(200);
    const status = await c.getOperationalStatusAttribute(true);
    const moving = open ? WindowCovering.MovementStatus.Opening : WindowCovering.MovementStatus.Closing;
    assert.ok(status.global === moving, `operationalStatus.global: expected ${open ? "Opening(1)" : "Closing(2)"}, read ${status.global}`);
    const pulse = await rawPin(PIN_GARAGE);
    assert.ok(pulse === 1, `raw GPIO ${PIN_GARAGE}: expected 1 during the relay pulse, read ${pulse}`);
    const want = open ? 0 : 10000;
    await pollFor(async () => {
        const v = await c.getCurrentPositionLiftPercent100thsAttribute(true);
        return { ok: v === want, msg: `currentPositionLiftPercent100ths: expected ${want}, read ${v}` };
    }, 4000);
}
const testGarageOpen = () => garageTo(true);
const testGarageClose = () => garageTo(false);

async function testZoneOn() {
    const c = cluster("Test Sprinkler Lawn", ValveConfigurationAndControl);
    await c.open({});
    await sleep(300);
    const state = await c.getCurrentStateAttribute(true);
    assert.ok(state === 1, `zone currentState: expected Open(1) after open(), read ${state}`);
    const left = await c.getRemainingDurationAttribute(true);
    assert.ok(left > 0 && left <= 60, `zone remainingDuration: expected up to 60 s (duration 1 minute), read ${left}`);
    await assertRaw(PIN_ZONE, 1);
}

async function testZoneOff() {
    const c = cluster("Test Sprinkler Lawn", ValveConfigurationAndControl);
    await c.close();
    await sleep(300);
    const state = await c.getCurrentStateAttribute(true);
    assert.ok(state === 0, `zone currentState: expected Closed(0) after close(), read ${state}`);
    await assertRaw(PIN_ZONE, 0);
}

// Loopback canaries: verify GPIO 13 floats freely and
// the 6→13 jumper is present before trusting the wired input tests.
async function testCanaryFloat() {
    requireAgent();
    canaryFailed = true; // cleared on success
    await agent.configPin(PIN_DRIVE, { type: "input", pullup: "none" }); // release the drive pin
    await sleep(200);
    const v = await rawPin(PIN_CONTACT);
    assert.ok(v === 1, `GPIO ${PIN_CONTACT} should float high via its pull-up with ${PIN_DRIVE} released, read ${v} ` +
        `(is ${PIN_CONTACT} wired to something else?)`);
    canaryFailed = false;
}

async function testCanaryWire() {
    requireAgent();
    if (canaryFailed) throw new SkipTest("float canary failed");
    canaryFailed = true;
    await agent.configPin(PIN_DRIVE, { type: "output", init: 1 });
    await sleep(200);
    assert.ok(await rawPin(PIN_CONTACT) === 1, `GPIO ${PIN_CONTACT} did not follow ${PIN_DRIVE} high`);
    await agent.writePin(PIN_DRIVE, 0);
    await sleep(200);
    assert.ok(await rawPin(PIN_CONTACT) === 0, `GPIO ${PIN_CONTACT} did not follow ${PIN_DRIVE} low - is the ${PIN_DRIVE}→${PIN_CONTACT} wire present?`);
    await agent.writePin(PIN_DRIVE, 1); // leave the contact open (high)
    await sleep(200);
    canaryFailed = false;
}

// The real input path: REST write → wire → agent webhook → bridge → Matter. Pin low is a
// closed contact, which Matter's BooleanState reports as true.
async function testContactActive() {
    requireAgent();
    if (canaryFailed) throw new SkipTest("6→13 rig canary failed");
    const c = cluster("Test Contact", BooleanState);
    await agent.writePin(PIN_DRIVE, 0); // pull the contact pin low → closed
    await pollFor(async () => {
        const v = await c.getStateValueAttribute(true);
        return { ok: v === true, msg: `BooleanState.stateValue: expected true (closed), read ${v}` };
    }, 6000);
}

async function testContactClear() {
    requireAgent();
    if (canaryFailed) throw new SkipTest("6→13 rig canary failed");
    const c = cluster("Test Contact", BooleanState);
    await agent.writePin(PIN_DRIVE, 1); // release high → open
    await pollFor(async () => {
        const v = await c.getStateValueAttribute(true);
        return { ok: v === false, msg: `BooleanState.stateValue: expected false (open), read ${v}` };
    }, 6000);
}

// ---- webhook authentication ----
//
// The bridge generates a random 12-character key per agent on every start and pushes
// it into the agent's bridges.matter_key field; the agent sends it back as the Api-Key
// header on every event. These tests read that key straight off the agent and then
// forge events at the bridge's own listener: without the key (or with the wrong one)
// the bridge must refuse to move, with it the same POST must land. Without the last
// test the first two would also pass on a bridge that simply ignores every event.
// Key inside the agent's nested `bridges` object that this bridge owns.
const CALLBACK_FIELD = "matter";
const CALLBACK_KEY_FIELD = CALLBACK_FIELD + "_key";
let bridgeCallback = null;   // { url, key } read from the agent's config

async function forgeEvent(key, value, gpio = PIN_CONTACT) {
    const headers = { "Content-Type": "application/json" };
    if (key !== null) headers["Api-Key"] = key;
    const res = await fetch(bridgeCallback.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ agent: "forged", gpio, value, type: "input" }),
        signal: AbortSignal.timeout(5000),
    });
    return res.status;
}

// The contact must still read `want` a moment after a forged event was refused.
async function assertContactUnmoved(want) {
    await sleep(1500);
    const v = await cluster("Test Contact", BooleanState).getStateValueAttribute(true);
    assert.ok(v === want, `forged event moved BooleanState.stateValue to ${v} - the bridge accepted it`);
}

async function testBridgeKeyIssued() {
    requireAgent();
    const cfg = await agent.readConfig();
    const bridges = cfg.bridges || {};
    const url = bridges[CALLBACK_FIELD], key = bridges[CALLBACK_KEY_FIELD];
    assert.ok(url, `agent has no bridges.${CALLBACK_FIELD} - is the bridge running against this agent?`);
    assert.ok(/^[A-Za-z0-9]{12}$/.test(key || ""),
        `bridges.${CALLBACK_KEY_FIELD} should be 12 letters/digits issued by the bridge, got ${JSON.stringify(key)}`);
    bridgeCallback = { url, key };
}

function requireCallback() {
    if (!bridgeCallback) throw new SkipTest("bridge callback key unknown");
}

async function testForgedEventNoKey() {
    requireCallback();
    const status = await forgeEvent(null, 0);   // 0 would mean "contact closed"
    assert.ok(status === 401, `unauthenticated event got HTTP ${status}, expected 401`);
    await assertContactUnmoved(false);
}

async function testForgedEventWrongKey() {
    requireCallback();
    const status = await forgeEvent("wrongkey1234", 0);
    assert.ok(status === 401, `wrong-key event got HTTP ${status}, expected 401`);
    await assertContactUnmoved(false);
}

async function testForgedEventGoodKey() {
    requireCallback();
    const status = await forgeEvent(bridgeCallback.key, 0);
    assert.ok(status === 200, `correctly-keyed event got HTTP ${status}, expected 200`);
    const c = cluster("Test Contact", BooleanState);
    await pollFor(async () => {
        const v = await c.getStateValueAttribute(true);
        return { ok: v === true, msg: `keyed event was not delivered: stateValue read ${v}, expected true` };
    }, 6000);
    // Put the bridge back in step with the wire: a forged value left it out of sync.
    await agent.writePin(PIN_DRIVE, 0);
    await sleep(500);
    await agent.writePin(PIN_DRIVE, 1);
}

// GPIO 5 is wired to nothing, so a keyed event is the only thing that moves the CO alarm:
// pin high (1) means detected, a Critical coState.
async function testMonoxide() {
    requireCallback();
    const c = cluster("Test CO", SmokeCoAlarm);
    for (const [value, want] of [[1, SmokeCoAlarm.AlarmState.Critical], [0, SmokeCoAlarm.AlarmState.Normal]]) {
        const status = await forgeEvent(bridgeCallback.key, value, PIN_CO);
        assert.ok(status === 200, `keyed event got HTTP ${status}, expected 200`);
        await pollFor(async () => {
            const v = await c.getCoStateAttribute(true);
            return { ok: v === want, msg: `coState: expected ${want} after a keyed ${value}, read ${v}` };
        }, 4000);
    }
}

// Matter-only binary inputs, moved only by keyed events: pin high (1) means detected,
// which BooleanState reports as true.
async function keyedBoolean(label, gpio) {
    requireCallback();
    const c = cluster(label, BooleanState);
    for (const value of [1, 0]) {
        const status = await forgeEvent(bridgeCallback.key, value, gpio);
        assert.ok(status === 200, `keyed event got HTTP ${status}, expected 200`);
        await pollFor(async () => {
            const v = await c.getStateValueAttribute(true);
            return { ok: v === (value === 1), msg: `stateValue: expected ${value === 1} after a keyed ${value}, read ${v}` };
        }, 4000);
    }
}
const testRain = () => keyedBoolean("Test Rain", PIN_RAIN);
const testFreeze = () => keyedBoolean("Test Freeze", PIN_FREEZE);

// ---- sensor-backed devices ----
//
// These devices are driven by named agent sensors rather than a GPIO pin: the bridge
// polls /sensor/read/{name} every `interval` seconds (2 in the rig) and pushes the
// reading into the matching cluster. Each test points the agent's sensor at one of the
// fixture scripts, so the reading is a known constant, then polls the cluster until the
// expected scaled value lands.
//
// An agent nests every reading under the sensor's own name, and drops the field key of a
// single-field JSON object, so those fixtures arrive as {"<name>": <scalar>} and the bridge
// unwraps the named key. A multi-field object nests whole instead, and the rig's Test Temp
// device names the field it wants with a dot (`"sensor": "labtemp.cpu"`), which is what
// exercises the bridge's field drill-down:
//
//   sensor-value.sh -> 42    (not JSON, wrapped)                 -> 42
//   sensor-json.sh  -> 1013  ({"pressure": 1013}, key dropped)   -> 1013
//   sensor-multi.sh -> {"cpu": 12, "mem": 48} (nested whole)     -> 12 via labtemp.cpu
//
// The fixtures must already be staged in the agent's scripts/ folder. Without
// that staging these fail with "script not found", which is the honest result.
const SENSOR_SETTLE_MS = 8000;   // 2s poll interval + REST latency + margin

async function setSensor(name, fixture) {
    requireAgent();
    await agent.configSensor(name, fixture);
}

async function measured(label, clusterDef, want, msg) {
    const c = cluster(label, clusterDef);
    await pollFor(async () => {
        const v = await c.getMeasuredValueAttribute(true);
        return { ok: v === want, msg: `measuredValue: expected ${want} (${msg}), read ${v}` };
    }, SENSOR_SETTLE_MS);
}

async function testTempSensor() {
    // Multi-field fixture: the agent answers {"labtemp": {"cpu": 12, "mem": 48}} and the rig's
    // device asks for `labtemp.cpu`, so only the drilled-out 12 may reach the cluster.
    await setSensor("labtemp", "sensor-multi.sh");
    // Matter carries temperature in hundredths of a degree.
    await measured("Test Temp", TemperatureMeasurement, 1200, "12.00 C, labtemp.cpu");
}

async function testHumiditySensor() {
    await setSensor("labhum", "sensor-value.sh");    // -> 42
    // Matter carries relative humidity in hundredths of a percent.
    await measured("Test Humidity", RelativeHumidityMeasurement, 4200, "42.00 %");
}

async function testLuxSensor() {
    await setSensor("lablux", "sensor-json.sh");     // -> 1013
    // Matter illuminance is 10000*log10(lux)+1; 1013 lux -> 30057.
    await measured("Test Lux", IlluminanceMeasurement, Math.round(10000 * Math.log10(1013) + 1), "1013 lux");
}

// Matter carries pressure in tenths of a kPa, which is hPa, so 1013 hPa stays 1013.
async function testPressureSensor() {
    await setSensor("labpres", "sensor-json.sh");    // -> 1013
    await measured("Test Pressure", PressureMeasurement, 1013, "1013 hPa");
}

// A `script` device: the bridge creates the sensor on the agent itself, named after the
// device slugified ("Test Attic" -> "test-attic"), then polls it.
async function testScriptSensor() {
    requireAgent();
    const sensors = (await agent.readConfig()).sensors || {};
    assert.ok(sensors["test-attic"]?.script === "sensor-value.sh",
        `agent sensor test-attic: expected script sensor-value.sh, got ${JSON.stringify(sensors["test-attic"])}`);
    await measured("Test Attic", TemperatureMeasurement, 4200, "42.00 C from the script sensor");
}

// Pin high means a leak.
async function leakTo(level) {
    requireAgent();
    if (canaryFailed) throw new SkipTest("6->13 rig canary failed");
    const c = cluster("Test Leak", BooleanState);
    await agent.writePin(PIN_DRIVE, level);
    await pollFor(async () => {
        const v = await c.getStateValueAttribute(true);
        return { ok: v === (level === 1), msg: `stateValue: expected ${level === 1} (${level ? "leak" : "clear"}), read ${v}` };
    }, 6000);
}
const testLeakSensorActive = () => leakTo(1);
async function testLeakSensorClear() {
    await leakTo(0);
    await agent.writePin(PIN_DRIVE, 1); // leave the rig as the canaries found it
}

const TESTS = [
    ["bridge exposes exactly the expected devices", testEndpointSet],
    ["matter.json lists the published endpoints", testEndpointsSaved],
    ["unknown device label resolves to no endpoint", testUnknownDevice],
    ["startup import skips a zone pin, a dotted sensor and a script sensor already in use", testImportSkipsUsed],
    ["lightbulb: on() → onOff true", testLightOn],
    [`lightbulb: raw GPIO ${PIN_LIGHT} = 1`, testLightOnRaw],
    ["lightbulb: off() → onOff false", testLightOff],
    [`lightbulb: raw GPIO ${PIN_LIGHT} = 0`, testLightOffRaw],
    [`lightbulb: an outside write to GPIO ${PIN_LIGHT} reaches Matter (watched output)`, testLightExternal],
    ["reversed outlet: on() → onOff true", testRelayOn],
    [`reversed outlet: agent holds reversed true on GPIO ${PIN_RELAY}`, testRelayReversed],
    [`pin script: the outlet's script is pushed canonical to GPIO ${PIN_RELAY}, none on GPIO ${PIN_LIGHT}`, testRelayPinScript],
    ["reversed outlet: off() → onOff false", testRelayOff],
    ["pulsed switch: on, agent reverts, Matter follows back to off", testSwitchPulse],
    ["pulsed pins (switch, lock, garage, zone) get init 0, held switch-like pins init last, a valve none", testPulsedPinsInitZero],
    ["lock: unlockDoor() → Unlocked, unlock pin pulsed", testLockUnlock],
    ["lock: fail-secure relocks when the pulse ends", testLockRelocks],
    ["lock: lockDoor() → Locked, nothing driven", testLockLock],
    ["valve: open() → currentState Open, remainingDuration counting", testValveOpen],
    [`valve: raw GPIO ${PIN_VALVE} = 1`, testValveOpenRaw],
    ["valve: close() → currentState Closed", testValveClose],
    [`valve: raw GPIO ${PIN_VALVE} = 0`, testValveCloseRaw],
    ["shades: lift 0 → open (timed)", testShadesOpen],
    ["shades: lift 5000 → stopped half way", testShadesHalf],
    ["shades: lift 10000 → closed", testShadesClose],
    ["garage door: upOrOpen() → Opening, pulse, open", testGarageOpen],
    ["garage door: downOrClose() → Closing, pulse, closed", testGarageClose],
    ["irrigation: zone open() → Open, raw pin 1", testZoneOn],
    ["irrigation: zone close() → Closed, raw pin 0", testZoneOff],
    [`loopback canary: GPIO ${PIN_CONTACT} floats high`, testCanaryFloat],
    [`loopback canary: ${PIN_DRIVE}→${PIN_CONTACT} wire present`, testCanaryWire],
    [`contact: drive ${PIN_DRIVE} low → BooleanState true, closed (webhook path)`, testContactActive],
    [`contact: drive ${PIN_DRIVE} high → BooleanState false, open (webhook path)`, testContactClear],
    [`webhook auth: agent holds a 12-char bridges.${CALLBACK_KEY_FIELD}`, testBridgeKeyIssued],
    ["webhook auth: forged event with no key → 401, no state change", testForgedEventNoKey],
    ["webhook auth: forged event with wrong key → 401, no state change", testForgedEventWrongKey],
    ["webhook auth: event with the issued key → 200, delivered", testForgedEventGoodKey],
    ["carbon monoxide alarm: keyed events 1 then 0 → Critical, then Normal", testMonoxide],
    ["rain sensor (Matter only): keyed events 1 then 0 → stateValue true, then false", testRain],
    ["freeze sensor (Matter only): keyed events 1 then 0 → stateValue true, then false", testFreeze],
    ["temperature sensor: labtemp.cpu 12 C → measuredValue 1200", testTempSensor],
    ["humidity sensor: 42 % → measuredValue 4200", testHumiditySensor],
    ["lux sensor: 1013 lux → measuredValue 30057", testLuxSensor],
    ["pressure sensor (Matter only): 1013 hPa → measuredValue 1013", testPressureSensor],
    ["script sensor: bridge creates test-attic on the agent, 42 → measuredValue 4200", testScriptSensor],
    ["leak sensor: drive high → stateValue true", testLeakSensorActive],
    ["leak sensor: drive low → stateValue false", testLeakSensorClear],
];


let mockProcess;
let bridgeProcess;
const TEST_DIR = mkdtempSync(join(os.tmpdir(), 'ctrlpi-matter-test-'));

before(async () => {
    try {
        const rig = JSON.parse(readFileSync(join(PROJECT_DIR, 'bridge-config.json'), 'utf8'));
        const { agents, ...bridgeConfig } = rig;
        agents[0].port = 12315;
        writeFileSync(join(TEST_DIR, 'agents-config.json'), JSON.stringify({ agents }));
        writeFileSync(join(TEST_DIR, 'matter-config.json'), JSON.stringify({
            ...bridgeConfig, 'webhook-host': '127.0.0.1',
        }));
        // matter.json holds the state, we don't pre-create it, it generates on start

        mockProcess = spawn(process.env.PYTHON || 'python3', ['mock_agent.py', '--port', '12315', '--name', 'local'], { cwd: PROJECT_DIR, stdio: 'inherit', env: { ...process.env, MOCK_PORT: '12315' } });
        await sleep(500);

        await pollFor(async () => {
            try {
                await agent.readConfig();
                agentOnline = true;
                return { ok: true };
            } catch { return { ok: false, msg: "Mock agent did not start" }; }
        }, 5000);

        // What a previous start leaves on the agent: a named zone pin and two sensors in use
        // by rig devices (testImportSkipsUsed checks none of them is imported again).
        await agent.configPin(PIN_ZONE, { name: "Lawn", type: "output" });
        await agent.configSensor("labtemp", "sensor-multi.sh");
        await agent.configSensor("test-attic", "sensor-value.sh");


        bridgeProcess = spawn(process.execPath, ['ctrlpi-matter.js', '--config', TEST_DIR, '--no-scan'], { cwd: PROJECT_DIR, stdio: 'inherit', env: { ...process.env, MOCK_PORT: '12315', MATTER_STORAGE_PATH: join(TEST_DIR, 'storage'), MATTER_MDNS_NETWORKINTERFACE: mdnsInterface } });

        // Wait for matter.json to be written by the bridge
        let matterConfig;
        for (let i = 0; i < 50; i++) {
            try {
                matterConfig = JSON.parse(readFileSync(join(TEST_DIR, 'matter.json'), 'utf8'));
                if (matterConfig.manualPairingCode) break;
            } catch { /* wait */ }
            await sleep(200);
        }
        if (!matterConfig || !matterConfig.manualPairingCode) throw new Error("Bridge did not write matter.json");

        controller = new MatterController();
        await controller.start();
        await sleep(3000);
        await controller.commission(matterConfig.manualPairingCode, { knownAddress: { type: "udp", ip: mdnsIp, port: 5540 } });


        for (const e of controller.bridgedEndpoints()) {
            const basic = e.getClusterClient(BridgedDeviceBasicInformation.Cluster);
            try { endpointsByLabel.set(await basic.getNodeLabelAttribute(), e); } catch { }
        }
    } catch (error) { console.error("Test setup failed:", error); throw error; }
});

after(async () => {
    await controller?.close();
    // Reap children before removing their state; Matter handles SIGTERM asynchronously.
    for (const child of [bridgeProcess, mockProcess]) {
        if (!child || child.exitCode !== null || child.signalCode !== null) continue;
        await new Promise(resolve => {
            child.once('exit', resolve);
            child.kill('SIGKILL');
        });
    }
    rmSync(TEST_DIR, { recursive: true, force: true });
});

for (const [name, fn] of TESTS) {
    test(name, async (t) => {
        try {
            await fn();
        } catch (e) {
            if (e.name === "SkipTest") t.skip(e.message);
            else throw e;
        }
    });
}

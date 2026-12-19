// One class per kind of device, ported from homebridge-ctrlpi so a device behaves the same in
// both. Every class implements the same hooks: deviceType() and initialState() (the Matter
// endpoint it is published as), watchedPins(), configureAgent()
// (runs when its agent is set up, and again after the agent comes back) and onEvent() (a
// watched pin changed on the agent). Values on the wire are logical: the agent applies
// `reversed`, so 1 means on / detected / triggered whatever the pin's physical level.
//
// Matter commands land in a behavior subclass bound to the handler, which does the agent
// call and then publishes the new state with push(). push() is never awaited inside a
// command: the command still holds the endpoint, and the update applies once it returns.
import { execSync } from "child_process";
import { restartBridge } from "./reload.js";
import { StatusResponseError, StatusCode } from "@matter/main/types";
import {
    OnOffLightDevice, OnOffPlugInUnitDevice, FanDevice, GenericSwitchDevice, ContactSensorDevice,
    OccupancySensorDevice, SmokeCoAlarmDevice, AirQualitySensorDevice, WaterLeakDetectorDevice,
    WindowCoveringDevice, WaterValveDevice, DoorLockDevice, TemperatureSensorDevice,
    HumiditySensorDevice, LightSensorDevice, PressureSensorDevice, RainSensorDevice, WaterFreezeDetectorDevice,
    OnOffLightRequirements, OnOffPlugInUnitRequirements,
} from "@matter/main/devices";
import { BridgedDeviceBasicInformationServer } from "@matter/main/behaviors/bridged-device-basic-information";
import { FanControlServer } from "@matter/main/behaviors/fan-control";
import { SwitchServer } from "@matter/main/behaviors/switch";
import { BooleanStateServer } from "@matter/main/behaviors/boolean-state";
import { OccupancySensingServer } from "@matter/main/behaviors/occupancy-sensing";
import { SmokeCoAlarmServer } from "@matter/main/behaviors/smoke-co-alarm";
import { AirQualityServer } from "@matter/main/behaviors/air-quality";
import { WindowCoveringServer } from "@matter/main/behaviors/window-covering";
import { ValveConfigurationAndControlServer } from "@matter/main/behaviors/valve-configuration-and-control";
import { DoorLockServer } from "@matter/main/behaviors/door-lock";
import { TemperatureMeasurementServer } from "@matter/main/behaviors/temperature-measurement";
import { RelativeHumidityMeasurementServer } from "@matter/main/behaviors/relative-humidity-measurement";
import { IlluminanceMeasurementServer } from "@matter/main/behaviors/illuminance-measurement";
import { PressureMeasurementServer } from "@matter/main/behaviors/pressure-measurement";
import { FanControl, Switch, SmokeCoAlarm, AirQuality, WindowCovering, ValveConfigurationAndControl, DoorLock } from "@matter/main/clusters";
import * as gpio from "./agent-api.js";

// How a device type is named in the log.
const LABEL = {
    switch: "Switch", fan: "Fan", lightbulb: "Light bulb", outlet: "Outlet", button: "Button",
    indicator: "Indicator", contact: "Contact sensor", motion: "Motion sensor",
    occupancy: "Occupancy sensor", smoke: "Smoke sensor", monoxide: "Carbon monoxide sensor",
    dioxide: "Carbon dioxide sensor", leak: "Leak sensor", garagedoor: "Garage door", valve: "Valve",
    lock: "Lock", shades: "Shades", irrigation: "Irrigation system", temperature: "Temperature sensor",
    humidity: "Humidity sensor", lux: "Light sensor", pressure: "Pressure sensor", rain: "Rain sensor",
    freeze: "Freeze sensor", node_reset: "Restart switch", sys_reboot: "Reboot switch",
};

// The truthy readings of an agent sensor feeding an on/off device.
const isActive = (value) => {
    const s = String(value).toLowerCase();
    return value === 1 || value === true || s === "1" || s === "on" || s === "true" || s === "open";
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// The OnOff server of a light or a plug-in unit, with its commands handed to the handler.
const onOffServer = (base, handler) => class extends base {
    async on() { await handler.setOn(true); }
    async off() { await handler.setOn(false); }
    async toggle() { await handler.setOn(!handler.on); }
};

class CtrlPiDevice {
    endpoints = {};

    constructor(device, options) {
        this.device = device;
        this.options = options;
        this.agentName = device.agent;
    }

    init() {
        return this;
    }

    get name() {
        return this.device.name;
    }

    // Device type and name for log lines: Contact sensor 'Right'.
    get tag() {
        return `${LABEL[this.device.device] ?? this.device.device} '${this.device.name}'`;
    }

    // Where the device lives for log lines: on pi16 GPIO 5 (no GPIO for sensor-backed devices).
    get where() {
        const pin = this.device.gpio === undefined ? "" : ` GPIO ${this.device.gpio}`;
        return `on ${this.agentName}${pin}`;
    }

    log(message) {
        console.log(`${this.tag} ${this.where} - ${message}`);
    }

    warn(message) {
        console.warn(`${this.tag} ${this.where} - ${message}`);
    }

    // Agent name plus the pin, or the name for a sensor-backed device. Display only: the
    // endpoint's identity is its id, made from the device name.
    serial() {
        const bound = this.device.gpio !== undefined ? `gpio${this.device.gpio}` : this.device.name;
        return this.device.agent ? `${this.device.agent}:${bound}` : bound;
    }

    // The endpoints this device is published as: one, except for irrigation (one per zone).
    definitions() {
        return [{ key: "main", label: this.device.name, type: this.deviceType(), state: this.initialState() }];
    }

    attach(key, endpoint) {
        this.endpoints[key] = endpoint;
    }

    get endpoint() {
        return this.endpoints.main;
    }

    initialState() {
        return {};
    }

    // Shown as reachable or not in the controllers (Apple Home: No Response, Google Home:
    // Offline). matter.js sends the reachableChanged event itself.
    setReachable(up) {
        for (const endpoint of Object.values(this.endpoints)) {
            this.push({ bridgedDeviceBasicInformation: { reachable: up } }, endpoint);
        }
    }

    // Publish new state. Never awaited by a command (see the top of the file).
    push(state, endpoint = this.endpoint) {
        if (!endpoint) return;
        endpoint.set(state).catch(e => console.error(`${this.tag} ${this.where} - could not update Matter state: ${e.message}`));
    }

    // A failed agent call fails the Matter command, so the controller shows an error instead
    // of a state that never happened.
    async wrap(work) {
        try {
            return await work();
        } catch (e) {
            if (e instanceof StatusResponseError) throw e;
            console.error(`${this.tag} ${this.where} - communication failed: ${e.message}`);
            throw new StatusResponseError(`agent '${this.agentName}' did not answer: ${e.message}`, StatusCode.Failure);
        }
    }

    // The device's own GPIO also carries its pin script (a device without one clears the agent's);
    // other pins of the device (closeGpio, sensors, zones) are never given one.
    configurePin(pin, cfg) {
        if (pin === this.device.gpio) {
            const stored = gpio.agentBaselines().get(this.agentName)?.gpios?.[String(pin)];
            const script = gpio.pinScriptToPush(this.device.script, stored);
            if (script !== undefined) cfg = { ...cfg, script };
        }
        return gpio.configurePin(this.agentName, pin, cfg);
    }

    readPin(pin) {
        return gpio.readPin(this.agentName, pin);
    }

    writePin(pin, value, durationMs) {
        return gpio.writePin(this.agentName, pin, value, durationMs);
    }

    // Read now and then every `interval` seconds (else the top-level `sensor-interval`, else
    // 15 minutes: each reading runs a script on the agent). 0 reads once only.
    async startPolling(read) {
        clearInterval(this.pollTimer);
        this.pollTimer = undefined;
        await read();
        const seconds = this.device.interval ?? this.options.sensorInterval ?? 900;
        if (seconds === 0) return;
        this.pollTimer = setInterval(() => read().catch(e => this.warn(`poll failed: ${e.message}`)), seconds * 1000);
        this.pollTimer.unref();
    }

    // The agent sensor behind a `sensor` device: "<name>" or "<name>.<field>[.<field>...]".
    sensorSpec() {
        const [sensor, ...field] = String(this.device.sensor).split(".");
        return { sensor, field };
    }

    watchedPins() {
        return [];
    }

    async configureAgent() { }

    onEvent() { }
}

// A GPIO output shown as a plug-in unit (`switch`, `outlet`: Matter has no plain switch), a
// light or a fan. The pin is configured `watched`, so the agent POSTs a callback whenever it
// changes, including changes this bridge did not cause.
class SwitchLikeDevice extends CtrlPiDevice {
    on = false;

    init() {
        if (this.device.inUseGpio !== undefined) this.warn("inUseGpio has no Matter counterpart, ignored");
        return this;
    }

    deviceType() {
        const handler = this;
        if (this.device.device === "fan") {
            // A fan is driven through its FanControl attributes: any mode but Off, or any speed
            // above 0, is on. Our own pushes come back through here too and are ignored.
            return FanDevice.with(BridgedDeviceBasicInformationServer, class extends FanControlServer {
                initialize() {
                    super.initialize();
                    this.reactTo(this.events.fanMode$Changed, (mode) => handler.request(mode !== FanControl.FanMode.Off));
                    this.reactTo(this.events.percentSetting$Changed, (percent) => {
                        if (percent !== null) handler.request(percent > 0);
                    });
                }
            });
        }
        if (this.device.device === "lightbulb") {
            return OnOffLightDevice.with(BridgedDeviceBasicInformationServer, onOffServer(OnOffLightRequirements.OnOffServer, handler));
        }
        return OnOffPlugInUnitDevice.with(BridgedDeviceBasicInformationServer, onOffServer(OnOffPlugInUnitRequirements.OnOffServer, handler));
    }

    initialState() {
        return this.state(false);
    }

    state(on) {
        if (this.device.device !== "fan") return { onOff: { onOff: on } };
        return {
            fanControl: {
                fanMode: on ? FanControl.FanMode.High : FanControl.FanMode.Off,
                fanModeSequence: FanControl.FanModeSequence.OffHigh,
                percentSetting: on ? 100 : 0,
                percentCurrent: on ? 100 : 0,
            },
        };
    }

    watchedPins() {
        return [this.device.gpio];
    }

    async configureAgent() {
        await this.configurePin(this.device.gpio, {
            name: this.device.name,
            type: "output",
            reversed: this.device.reversed ?? false,
            watched: true,
            // A pulse is timed by the AGENT: `max` caps how long the pin may stay driven,
            // so a bridge restart mid-pulse cannot leave the pin latched on.
            max: this.device.pulse ? (this.device.duration ?? 2) : 0,
            // A held pin (no pulse) carries `init: "last"`: the agent saves its level on every write and restores it when it starts, so a light that was on is still on after the agent reboots.
            init: this.device.pulse ? 0 : "last",
        });
        // Read, never write: a restart must not touch an output.
        const pin = await this.readPin(this.device.gpio);
        this.on = pin.value === 1;
        this.push(this.state(this.on));
    }

    async setOn(value) {
        await this.wrap(async () => {
            const want = value === true || value === 1;
            const durationMs = this.device.pulse ? (this.device.duration ?? 2) * 1000 : undefined;
            this.log(`setting to ${want ? "on" : "off"}`);
            await this.writePin(this.device.gpio, want ? 1 : 0, want ? durationMs : undefined);
            this.on = want;
            this.trackTooLong(want);
        });
        this.push(this.state(this.on));
    }

    // A fan attribute written by a controller: apply it, and put the real state back if the
    // agent could not be reached.
    request(want) {
        if (want === this.on) return;
        this.setOn(want).catch(() => this.push(this.state(this.on)));
    }

    onEvent(event) {
        const value = event.value === 1;
        if (value !== this.on) {
            this.log(`changed to ${value ? "on" : "off"}`);
            this.on = value;
            this.push(this.state(value));
            this.trackTooLong(value);
        }
    }

    // Warn when an output has been left on longer than `tooLong` minutes.
    trackTooLong(on) {
        clearTimeout(this.tooLongTimer);
        if (!on || !this.device.tooLong) return;
        this.tooLongTimer = setTimeout(() => this.warn(`has been on for ${this.device.tooLong} minutes`), this.device.tooLong * 60_000);
        this.tooLongTimer.unref();
    }
}

// Matter's device type, its state for detected / not detected, and the wording for a high
// pin and a low pin, per sensor type. A contact sensor's BooleanState is true when the
// contact is closed, while the agent's 1 means open.
const SENSOR = {
    indicator: [() => OnOffLightDevice, (d) => ({ onOff: { onOff: d } }), "On", "Off"],
    contact: [() => ContactSensorDevice.with(BooleanStateServer), (d) => ({ booleanState: { stateValue: !d } }), "Open", "Closed"],
    motion: [() => OccupancySensorDevice.with(OccupancySensingServer.with("PassiveInfrared")),
        (d) => ({ occupancySensing: { occupancy: { occupied: d } } }), "Motion detected", "No motion"],
    occupancy: [() => OccupancySensorDevice.with(OccupancySensingServer.with("PhysicalContact")),
        (d) => ({ occupancySensing: { occupancy: { occupied: d } } }), "Occupancy detected", "No occupancy"],
    smoke: [() => SmokeCoAlarmDevice.with(SmokeCoAlarmServer.with("SmokeAlarm")), (d) => ({
        smokeCoAlarm: {
            smokeState: d ? SmokeCoAlarm.AlarmState.Critical : SmokeCoAlarm.AlarmState.Normal,
            expressedState: d ? SmokeCoAlarm.ExpressedState.SmokeAlarm : SmokeCoAlarm.ExpressedState.Normal,
        },
    }), "Smoke detected", "No smoke"],
    monoxide: [() => SmokeCoAlarmDevice.with(SmokeCoAlarmServer.with("CoAlarm")), (d) => ({
        smokeCoAlarm: {
            coState: d ? SmokeCoAlarm.AlarmState.Critical : SmokeCoAlarm.AlarmState.Normal,
            expressedState: d ? SmokeCoAlarm.ExpressedState.CoAlarm : SmokeCoAlarm.ExpressedState.Normal,
        },
    }), "Carbon monoxide detected", "No carbon monoxide"],
    // Matter has no carbon dioxide alarm: an air quality sensor, Poor while detected.
    dioxide: [() => AirQualitySensorDevice.with(AirQualityServer),
        (d) => ({ airQuality: { airQuality: d ? AirQuality.AirQualityEnum.Poor : AirQuality.AirQualityEnum.Good } }),
        "Carbon dioxide detected", "No carbon dioxide"],
    leak: [() => WaterLeakDetectorDevice.with(BooleanStateServer), (d) => ({ booleanState: { stateValue: d } }), "Leak detected", "No leak"],
    // Matter only: neither HomeKit nor the Homebridge plugin has these two.
    rain: [() => RainSensorDevice.with(BooleanStateServer), (d) => ({ booleanState: { stateValue: d } }), "Rain detected", "No rain"],
    freeze: [() => WaterFreezeDetectorDevice.with(BooleanStateServer), (d) => ({ booleanState: { stateValue: d } }), "Freeze detected", "No freeze"],
};

// A GPIO input shown as one of Matter's sensors, or as an `indicator`: a read-only light.
// The pin is `watched`, so the agent pushes each change. With `sensor` instead of `gpio`,
// the state comes from polling that agent sensor.
class SensorDevice extends CtrlPiDevice {
    detected = false;

    deviceType() {
        const type = SENSOR[this.device.device][0]().with(BridgedDeviceBasicInformationServer);
        if (this.device.device !== "indicator") return type;
        // Read-only: accept the command and put the real state back.
        const handler = this;
        return type.with(class extends OnOffLightRequirements.OnOffServer {
            on() { handler.ignoreWrite(true); }
            off() { handler.ignoreWrite(false); }
            toggle() { handler.ignoreWrite(!handler.detected); }
        });
    }

    initialState() {
        return SENSOR[this.device.device][1](false);
    }

    watchedPins() {
        return this.device.gpio === undefined ? [] : [this.device.gpio];
    }

    async configureAgent() {
        if (this.device.gpio === undefined) {
            const { sensor, field } = this.sensorSpec();
            await this.startPolling(async () => {
                const value = await gpio.readSensor(this.agentName, sensor, field);
                if (value !== null && value !== undefined) this.update(isActive(value));
            });
            return;
        }
        await this.configurePin(this.device.gpio, {
            name: this.device.name,
            type: "input",
            pullup: this.device.pullup ?? "up",
            reversed: this.device.reversed ?? false,
            watched: true,
        });
        const pin = await this.readPin(this.device.gpio);
        this.detected = pin.value === 1;
        this.push(SENSOR[this.device.device][1](this.detected));
    }

    ignoreWrite(value) {
        this.log(`read-only, ignoring ${value ? "on" : "off"}`);
        setTimeout(() => this.push(SENSOR.indicator[1](this.detected)), 100).unref();
    }

    update(detected) {
        if (detected === this.detected) return;
        this.detected = detected;
        const [, state, high, low] = SENSOR[this.device.device];
        this.log(`is now ${detected ? "high" : "low"}${this.device.reversed ? " (reversed)" : ""} - ${detected ? high : low}`);
        this.push(state(detected));
    }

    onEvent(event) {
        this.update(event.value === 1);
    }
}

// A release later than this is a long press.
const LONG_PRESS_DELAY = 1500;
// The window a press is decided in, measured from its 1.
const PRESS_WINDOW = 3000;
// A 0 this long after another 0 is a new tap, not the agent repeating the last one.
const LONE_TAP_GAP = 2000;
// The Switch cluster's own timings, used to replay a decided press to Matter.
const SWITCH_LONG_PRESS = 500;
const SWITCH_MULTI_PRESS = 300;

// A momentary button on a GPIO input, as a Generic Switch.
//
// The agents send at most one webhook per pin every 200 ms, so a quick tap's release
// may go unreported. A press is decided from its 1, within 3 s:
// - a second 1 is a double press
// - a 0 after 1.5 s is a long press
// - otherwise (a 0 before 1.5 s, or no 0 at all) a single press, at 3 s
// The decided press is then replayed on the Switch cluster's rawPosition, whose server
// turns it into Matter's press events.
//
// The ESP32 and Pico agents send a pin's value as it is when the webhook goes out, not as
// it was at the edge, so a quick tap can arrive as a lone 0 (its 1 never seen), often sent
// twice about 1.3 s apart. A 0 that follows another 0 by more than LONE_TAP_GAP counts as a
// tap: a press already released. A 0 sooner than that is taken for the repeat, so two taps
// under 2 s apart from those agents make one press; a 0 after a 1 is that 1's release.
class ButtonDevice extends CtrlPiDevice {
    pressedAt = undefined;
    released = false;
    lastPressed = false;
    lastEdgeAt = 0;
    last = false;

    deviceType() {
        return GenericSwitchDevice.with(BridgedDeviceBasicInformationServer, SwitchServer.with(
            Switch.Feature.MomentarySwitch,
            Switch.Feature.MomentarySwitchRelease,
            Switch.Feature.MomentarySwitchLongPress,
            Switch.Feature.MomentarySwitchMultiPress,
        ));
    }

    initialState() {
        return {
            switch: {
                numberOfPositions: 2,
                currentPosition: 0,
                multiPressMax: 2,
                longPressDelay: SWITCH_LONG_PRESS,
                multiPressDelay: SWITCH_MULTI_PRESS,
            },
        };
    }

    watchedPins() {
        return this.device.gpio === undefined ? [] : [this.device.gpio];
    }

    async configureAgent() {
        if (this.device.gpio === undefined) {
            // Polled: only a change of reading is an edge.
            const { sensor, field } = this.sensorSpec();
            await this.startPolling(async () => {
                const value = await gpio.readSensor(this.agentName, sensor, field);
                if (value === null || value === undefined) return;
                const pressed = isActive(value);
                if (pressed !== this.last) this.edge(pressed);
                this.last = pressed;
            });
            return;
        }
        await this.configurePin(this.device.gpio, {
            name: this.device.name,
            type: "input",
            pullup: this.device.pullup ?? "up",
            reversed: this.device.reversed ?? false,
            watched: true,
        });
    }

    onEvent(event) {
        this.edge(event.value === 1);
    }

    edge(pressed) {
        const now = Date.now();
        const loneTap = !pressed && !this.lastPressed && now - this.lastEdgeAt > LONE_TAP_GAP;
        this.lastPressed = pressed;
        this.lastEdgeAt = now;
        if (pressed || loneTap) {
            if (this.pressedAt !== undefined) {
                this.done([[1, 50], [0, 50], [1, 50], [0, 0]], "double press");
                return;
            }
            this.pressedAt = now;
            this.released = loneTap;   // a lone tap's 0 is its release
            this.windowTimer = setTimeout(() => this.done([[1, 50], [0, 0]], "single press"), PRESS_WINDOW);
            this.windowTimer.unref();
            return;
        }
        if (this.pressedAt === undefined || this.released) return;   // no press open, or its release already seen
        if (Date.now() - this.pressedAt < LONG_PRESS_DELAY) {
            this.released = true;   // short: the window timer fires the single press
            return;
        }
        this.done([[1, SWITCH_LONG_PRESS + 300], [0, 0]], "long press");
    }

    // `steps` is [rawPosition, then wait ms] pairs.
    done(steps, label) {
        clearTimeout(this.windowTimer);
        this.windowTimer = undefined;
        this.pressedAt = undefined;
        this.log(label);
        (async () => {
            for (const [position, wait] of steps) {
                await this.endpoint.set({ switch: { rawPosition: position } });
                if (wait) await sleep(wait);
            }
        })().catch(e => console.error(`${this.tag} ${this.where} - could not report the press: ${e.message}`));
    }
}

const DOOR = { OPEN: 0, CLOSED: 1, OPENING: 2, CLOSING: 3, STOPPED: 4 };
const DOOR_STATE = { 0: "open", 1: "closed", 2: "opening", 3: "closing", 4: "stopped" };

// Matter's lift position: 0 is open, 10000 closed.
const OPEN = 0;
const CLOSED = 10000;
const MOVEMENT = WindowCovering.MovementStatus;

// The window covering server of a garage door or shades, with its commands handed to the
// handler and none of the server's own movement logic.
const coveringServer = (handler) => class extends WindowCoveringServer.with("Lift", "PositionAwareLift") {
    async upOrOpen() { await handler.command(OPEN); }
    async downOrClose() { await handler.command(CLOSED); }
    async goToLiftPercentage({ liftPercent100thsValue }) { await handler.command(liftPercent100thsValue); }
    async stopMotion() { await handler.stop(); }
};

const coveringState = (type, closed) => ({
    windowCovering: {
        type,
        configStatus: { operational: true, onlineReserved: true, liftPositionAware: true, liftEncoderControlled: false },
        operationalStatus: { global: MOVEMENT.Stopped, lift: MOVEMENT.Stopped, tilt: MOVEMENT.Stopped },
        endProductType: WindowCovering.EndProductType.RollerShade,
        mode: { motorDirectionReversed: false, calibrationMode: false, maintenanceMode: false, ledFeedback: false },
        currentPositionLiftPercent100ths: closed ? CLOSED : OPEN,
        targetPositionLiftPercent100ths: closed ? CLOSED : OPEN,
    },
});

// A garage door driven by one relay pulse, with optional open and close sensors. Matter has
// no garage door, so it is a window covering that is only ever open (0) or closed (10000),
// part way (5000) when stopped.
//
// The opener has no notion of "open" or "close": every pulse means "next action",
// which is stop while the door is moving. So a press while the door is in motion
// sends one pulse and shows the door stopped.
class GarageDoorDevice extends CtrlPiDevice {
    current = DOOR.CLOSED;
    target = DOOR.CLOSED;
    obstruction = false;

    deviceType() {
        return WindowCoveringDevice.with(BridgedDeviceBasicInformationServer, coveringServer(this));
    }

    initialState() {
        return coveringState(WindowCovering.WindowCoveringType.Shutter, true);
    }

    watchedPins() {
        return [this.device.closeSensor, this.device.openSensor].filter(pin => pin !== undefined);
    }

    async configureAgent() {
        const pulseMs = (this.device.duration ?? 2) * 1000;
        await this.configurePin(this.device.gpio, {
            name: this.device.name,
            type: "output",
            reversed: this.device.reversed ?? false,
            // The agent times the pulse and caps it, so a bridge crash mid-pulse cannot
            // leave the relay energised and the opener running.
            max: pulseMs / 1000,
            init: 0,
            watched: false,
        });
        for (const [pin, suffix, reversed] of [
            [this.device.closeSensor, "closed", this.device.closeSensorReversed],
            [this.device.openSensor, "open", this.device.openSensorReversed],
        ]) {
            if (pin === undefined) continue;
            await this.configurePin(pin, {
                name: `${this.device.name} ${suffix}`,
                type: "input",
                pullup: this.device.pullup ?? "up",
                reversed: reversed ?? false,
                watched: true,
            });
        }

        // Believe the sensors over any remembered state.
        const closed = await this.readSensor(this.device.closeSensor);
        const open = await this.readSensor(this.device.openSensor);
        if (closed && open) {
            this.warn("both sensors report triggered, which cannot be true, check the wiring");
        } else if (open) {
            this.setState(DOOR.OPEN, DOOR.OPEN);
        } else if (closed) {
            this.setState(DOOR.CLOSED, DOOR.CLOSED);
        } else {
            // Nothing is triggered, so the state is inferred rather than read. A close sensor
            // that is not triggered is positive evidence the door is not shut, so believe it -
            // that covers a close sensor on its own and the both-sensors case where the door is
            // part way. With only an open sensor, or no sensors at all, there is no such
            // evidence, and closed is the safer assumption to show for a door.
            const assumeOpen = this.device.closeSensor !== undefined;
            this.setState(assumeOpen ? DOOR.OPEN : DOOR.CLOSED, assumeOpen ? DOOR.OPEN : DOOR.CLOSED);
        }
    }

    async readSensor(pin) {
        if (pin === undefined) return false;
        try {
            return (await this.readPin(pin)).value === 1;
        } catch (e) {
            this.warn(`could not read sensor on gpio ${pin}: ${e.message}`);
            return false;
        }
    }

    // A lift target: anything short of fully closed opens the door.
    command(percent100ths) {
        return this.setTarget(percent100ths < CLOSED ? DOOR.OPEN : DOOR.CLOSED);
    }

    async stop() {
        if (this.current === DOOR.OPENING || this.current === DOOR.CLOSING) await this.setTarget(this.target);
    }

    async setTarget(value) {
        await this.wrap(async () => {
            const wantOpen = value === DOOR.OPEN;
            this.target = value;
            const moving = this.current === DOOR.OPENING || this.current === DOOR.CLOSING;
            if (moving) {
                // A pulse while moving stops the door; send exactly one.
                this.log("pressed while moving, sending one pulse to stop");
                await this.pulse();
                clearTimeout(this.travelTimer);
                this.setState(DOOR.STOPPED, this.target);
                return;
            }
            await this.pulse();
            this.setState(wantOpen ? DOOR.OPENING : DOOR.CLOSING, this.target);
            this.startTravelTimer(wantOpen);
        });
    }

    pulse() {
        return this.writePin(this.device.gpio, 1, (this.device.duration ?? 2) * 1000);
    }

    // When a position sensor exists it decides when travel is over; the timer is only
    // the backstop that flags an obstruction. With no sensor the timer IS the state.
    startTravelTimer(opening) {
        const hasSensor = (opening ? this.device.openSensor : this.device.closeSensor) !== undefined;
        const travel = ((opening ? this.device.timeToOpen : this.device.timeToClose) ?? 18) * 1000;
        const buffer = 5000;
        clearTimeout(this.travelTimer);
        this.travelTimer = setTimeout(() => {
            if (this.current !== (opening ? DOOR.OPENING : DOOR.CLOSING)) return;
            if (hasSensor) {
                this.warn(`sensor never confirmed ${opening ? "open" : "closed"}, flagging obstruction`);
                this.obstruction = true;
                this.setState(DOOR.STOPPED, this.target);
            } else {
                this.setState(opening ? DOOR.OPEN : DOOR.CLOSED, this.target);
            }
        }, hasSensor ? travel + buffer : travel);
        this.travelTimer.unref();
    }

    onEvent(event) {
        const triggered = event.value === 1;
        if (event.gpio === this.device.closeSensor) {
            if (triggered) {
                clearTimeout(this.travelTimer);
                this.obstruction = false;
                this.setState(DOOR.CLOSED, DOOR.CLOSED);
            } else if (this.current === DOOR.CLOSED) {
                // Left the closed position without us asking: someone used the wall button.
                this.setState(DOOR.OPENING, DOOR.OPEN);
                this.startTravelTimer(true);
            }
            return;
        }
        if (event.gpio === this.device.openSensor) {
            if (triggered) {
                clearTimeout(this.travelTimer);
                this.obstruction = false;
                this.setState(DOOR.OPEN, DOOR.OPEN);
            } else if (this.current === DOOR.OPEN) {
                this.setState(DOOR.CLOSING, DOOR.CLOSED);
                this.startTravelTimer(false);
            }
        }
    }

    setState(current, target) {
        this.current = current;
        this.target = target;
        const goal = target === DOOR.OPEN ? OPEN : CLOSED;
        const at = { [DOOR.OPEN]: OPEN, [DOOR.CLOSED]: CLOSED, [DOOR.STOPPED]: 5000 }[current];
        const lift = current === DOOR.OPENING ? MOVEMENT.Opening : current === DOOR.CLOSING ? MOVEMENT.Closing : MOVEMENT.Stopped;
        const windowCovering = {
            targetPositionLiftPercent100ths: at ?? goal,
            operationalStatus: { global: lift, lift, tilt: MOVEMENT.Stopped },
        };
        // While moving, the position stays where the door started.
        if (at !== undefined) windowCovering.currentPositionLiftPercent100ths = at;
        this.push({ windowCovering });
        this.log(DOOR_STATE[current] ?? String(current));
    }
}

// A valve, in three wirings:
//
//   0  normally closed, one relay - energised means open
//   1  normally open,   one relay - energised means closed
//   2  latching / pulsed, two relays - a pulse on one relay opens, on the other closes
//
// Type 2 is a latching valve: it holds its position with no power, so both relays
// are pulsed rather than held, and the pin state afterwards says nothing about
// where the valve actually is. That is why an `inUseGpio` position sensor is the
// only reliable feedback for it. Matter's targetState is the command, currentState
// the valve's position (`inUseGpio` when there is one).
class ValveDevice extends CtrlPiDevice {
    active = false;
    inUse = false;
    remainingUntil = 0;

    get wiring() {
        return this.device.valveType ?? 0;
    }

    // valveDuration is minutes in the config; Matter's defaultOpenDuration is seconds.
    get defaultSeconds() {
        return this.device.valveDuration !== undefined ? this.device.valveDuration * 60 : 1200;
    }

    deviceType() {
        const handler = this;
        return WaterValveDevice.with(BridgedDeviceBasicInformationServer, class extends ValveConfigurationAndControlServer {
            async open({ openDuration } = {}) {
                await handler.setActive(true, openDuration ?? this.state.defaultOpenDuration);
            }
            async close() {
                await handler.setActive(false);
            }
        });
    }

    initialState() {
        return {
            valveConfigurationAndControl: {
                currentState: ValveConfigurationAndControl.ValveState.Closed,
                targetState: ValveConfigurationAndControl.ValveState.Closed,
                openDuration: null,
                defaultOpenDuration: this.defaultSeconds || null,
                remainingDuration: null,
            },
        };
    }

    remaining() {
        if (!this.remainingUntil) return null;
        return Math.max(0, Math.round((this.remainingUntil - Date.now()) / 1000));
    }

    watchedPins() {
        const pins = [];
        if (this.wiring !== 2) pins.push(this.device.gpio);
        if (this.device.inUseGpio !== undefined) pins.push(this.device.inUseGpio);
        return pins;
    }

    async configureAgent() {
        const pulseSeconds = this.device.duration ?? 23;
        await this.configurePin(this.device.gpio, {
            name: this.wiring === 2 ? `${this.device.name} open` : this.device.name,
            type: "output",
            reversed: this.device.reversed ?? false,
            watched: this.wiring !== 2,
            max: this.wiring === 2 ? pulseSeconds : 0,
            ...(this.wiring === 2 ? { init: 0 } : {}),
        });
        if (this.wiring === 2) {
            await this.configurePin(this.device.closeGpio, {
                name: `${this.device.name} close`,
                type: "output",
                reversed: this.device.closeReversed ?? this.device.reversed ?? false,
                max: pulseSeconds,
                init: 0,
                watched: false,
            });
        }
        if (this.device.inUseGpio !== undefined) {
            await this.configurePin(this.device.inUseGpio, {
                name: `${this.device.name} position`,
                type: "input",
                reversed: this.device.inUseReversed ?? false,
                pullup: this.device.pullup ?? "up",
                watched: true,
            });
            this.inUse = (await this.readPin(this.device.inUseGpio)).value === 1;
            // A latching valve's relays say nothing about where it is: its position sensor does.
            if (this.wiring === 2) this.active = this.inUse;
        }
        if (this.wiring !== 2) {
            const pin = await this.readPin(this.device.gpio);
            this.active = this.energisedMeansOpen(pin.value === 1);
            if (this.device.inUseGpio === undefined) this.inUse = this.active;
        }
        this.publish();
    }

    // Wiring 1 is normally open, so an energised relay means the valve is shut.
    energisedMeansOpen(energised) {
        return this.wiring === 1 ? !energised : energised;
    }

    // `seconds` is how long to stay open, null or 0 for no limit.
    async setActive(open, seconds) {
        this.log(`setting to ${open ? "open" : "closed"}`);
        await this.wrap(async () => {
            if (this.wiring === 2) {
                // Latching: pulse the relay for the direction we want.
                const pin = open ? this.device.gpio : this.device.closeGpio;
                await this.writePin(pin, 1, (this.device.duration ?? 23) * 1000);
            } else {
                // Normally-open wiring energises the relay to SHUT the valve.
                const level = this.wiring === 1 ? (open ? 0 : 1) : (open ? 1 : 0);
                // The run time goes to the agent as `duration`, so the valve still closes when the
                // bridge restarts mid-run. The timer below stays as a backup.
                const runSeconds = open ? (seconds || 0) : 0;
                if (runSeconds > 0 && this.active) {
                    // An open valve given a new run is closed first: the agent's `duration` restores the
                    // level from before the write, so without it the valve would stay open when the run ends.
                    await this.writePin(this.device.gpio, 1 - level);
                }
                await this.writePin(this.device.gpio, level, runSeconds > 0 ? runSeconds * 1000 : undefined);
            }
        });
        this.active = open;
        if (this.device.inUseGpio === undefined) this.inUse = open;
        this.scheduleAutoClose(open, seconds);
        this.publish();
    }

    // Matter's open duration: run for N seconds, then shut the valve.
    scheduleAutoClose(open, seconds) {
        clearTimeout(this.closeTimer);
        if (!open || !seconds) {
            this.remainingUntil = 0;
            this.openSeconds = null;
            return;
        }
        this.remainingUntil = Date.now() + seconds * 1000;
        this.openSeconds = seconds;
        this.closeTimer = setTimeout(() => {
            this.log(`${seconds}s duration elapsed, closing`);
            this.setActive(false).catch(e => console.error(`${this.tag} ${this.where} - could not close: ${e.message}`));
        }, seconds * 1000);
        this.closeTimer.unref();
    }

    onEvent(event) {
        if (event.gpio === this.device.inUseGpio) {
            this.inUse = event.value === 1;
            this.log(`in use changed to ${this.inUse}`);
            if (this.wiring === 2) {
                // A latching valve's position sensor is its state, including when it is moved by hand.
                this.active = this.inUse;
                if (!this.active) this.scheduleAutoClose(false);
            }
            this.publish();
            return;
        }
        if (this.wiring !== 2 && event.gpio === this.device.gpio) {
            this.active = this.energisedMeansOpen(event.value === 1);
            this.log(`changed to ${this.active ? "open" : "closed"}`);
            if (this.device.inUseGpio === undefined) this.inUse = this.active;
            if (!this.active) this.scheduleAutoClose(false);
            this.publish();
        }
    }

    publish() {
        const { Open, Closed } = ValveConfigurationAndControl.ValveState;
        this.push({
            valveConfigurationAndControl: {
                targetState: this.active ? Open : Closed,
                currentState: this.inUse ? Open : Closed,
                openDuration: this.active ? (this.openSeconds ?? null) : null,
                remainingDuration: this.active ? this.remaining() : null,
            },
        });
    }
}

const LOCK = { UNSECURED: 0, SECURED: 1 };
// The Matter lock type that fits each wiring.
const LOCK_TYPE = { 0: DoorLock.LockType.Other, 1: DoorLock.LockType.Magnetic, 2: DoorLock.LockType.DeadBolt };

// A door lock, in three electrical wiring modes:
//
//   0  Fail-secure strike/solenoid: pulse to unlock, snaps locked when power is lost.
//   1  Fail-safe maglock: continuous power to lock, cut power to unlock.
//   2  Motorized (latching): pulse one relay to lock, pulse another to unlock.
class LockDevice extends CtrlPiDevice {
    lockCurrentState = LOCK.SECURED;   // shown as locked until a sensor or a command says otherwise
    doorClosed = true;

    get wiring() {
        return this.device.lockType ?? 0;
    }

    get pulseMs() {
        return (this.device.duration ?? 3) * 1000;
    }

    deviceType() {
        const handler = this;
        return DoorLockDevice.with(BridgedDeviceBasicInformationServer, class extends DoorLockServer {
            async lockDoor() { await handler.setTargetState(LOCK.SECURED); }
            async unlockDoor() { await handler.setTargetState(LOCK.UNSECURED); }
        });
    }

    initialState() {
        return {
            doorLock: {
                lockState: DoorLock.LockState.Locked,
                lockType: LOCK_TYPE[this.wiring],
                actuatorEnabled: true,
                operatingMode: DoorLock.OperatingMode.Normal,
            },
        };
    }

    watchedPins() {
        return [this.device.lockedSensor, this.device.doorSensor, this.followsPin ? this.device.gpio : undefined]
            .filter(pin => pin !== undefined);
    }

    // A fail-safe lock (type 1) with no locked sensor: its held pin is its state, so the pin is
    // watched and every change to it (a write from elsewhere, the agent's restart) is followed.
    get followsPin() {
        return this.wiring === 1 && this.device.lockedSensor === undefined;
    }

    async configureAgent() {
        // With a door sensor installed, the locking relay waits for its first reading.
        this.doorClosed = this.device.doorSensor === undefined;

        // A pulsed lock's relays rest at 0, so their pins carry `init: 0`: every time the agent
        // claims one (this config, a later change, the agent's own restart) it starts at rest,
        // reversed or not. Without it a re-claim can leave a reversed pin at 1 (a relay held on),
        // and the agent's `max` then puts every pulse back to that 1.
        if (this.wiring === 2) {
            await this.configurePin(this.device.closeGpio, {
                name: `${this.device.name} lock`,
                type: "output",
                reversed: this.device.closeReversed ?? this.device.reversed ?? false,
                init: 0,
            });
        }
        await this.configurePin(this.device.gpio, {
            name: this.wiring === 2 ? `${this.device.name} unlock` : this.device.name,
            type: "output",
            reversed: this.device.reversed ?? false,
            // Type 0 is pulse-to-unlock (momentary), type 2 pulsed, type 1 hold-to-lock.
            // For the pulsed types the agent caps the pin at the pulse length; type 1 has no cap.
            max: this.wiring === 1 ? 0 : (this.device.duration ?? 3),
            // A fail-safe lock's held pin carries `init: "last"`, so it comes back locked or unlocked as it was when the agent reboots.
            init: this.wiring === 1 ? "last" : 0,
            ...(this.followsPin ? { watched: true } : {}),
        });

        if (this.device.doorSensor !== undefined) {
            await this.configurePin(this.device.doorSensor, {
                name: `${this.device.name} door`,
                type: "input",
                reversed: this.device.doorSensorReversed ?? false,
                pullup: this.device.pullup ?? "up",
                watched: true,
            });
            try {
                this.doorClosed = (await this.readPin(this.device.doorSensor)).value === 1;
            } catch (e) {
                this.warn(`could not read door sensor, locking is blocked until feedback arrives: ${e.message}`);
            }
        }

        if (this.device.lockedSensor !== undefined) {
            await this.configurePin(this.device.lockedSensor, {
                name: `${this.device.name} locked sensor`,
                type: "input",
                reversed: this.device.lockedSensorReversed ?? false,
                pullup: this.device.pullup ?? "up",
                watched: true,
            });
            try {
                const pin = await this.readPin(this.device.lockedSensor);
                this.onEvent({ ...pin, gpio: this.device.lockedSensor });
                return;
            } catch (e) {
                this.warn(`could not read lock sensor, assuming locked: ${e.message}`);
            }
        }
        // A fail-safe maglock with no locked sensor: its held pin is its state (1 = powered = locked).
        if (this.device.lockedSensor === undefined && this.wiring === 1) {
            try {
                const pin = await this.readPin(this.device.gpio);
                this.setCurrent(pin.value === 1 ? LOCK.SECURED : LOCK.UNSECURED);
                return;
            } catch (e) {
                this.warn(`could not read the lock pin, assuming locked: ${e.message}`);
            }
        }
        // No locked sensor (or it could not be read): assume locked at startup.
        this.setCurrent(LOCK.SECURED);
    }

    setCurrent(state) {
        this.lockCurrentState = state;
        this.push({ doorLock: { lockState: state === LOCK.SECURED ? DoorLock.LockState.Locked : DoorLock.LockState.Unlocked } });
    }

    async setTargetState(target) {
        if (target === LOCK.SECURED) {
            if (this.device.doorSensor !== undefined && !this.doorClosed) {
                this.warn("cannot lock, the door is open");
                throw new StatusResponseError("the door is open", StatusCode.Failure);
            }
            await this.wrap(async () => {
                this.log("locking");
                if (this.wiring === 1) {
                    await this.writePin(this.device.gpio, 1);   // fail-safe: power on to lock
                } else if (this.wiring === 2) {
                    await this.writePin(this.device.closeGpio, 1, this.pulseMs);   // motorized: pulse the lock relay
                }
                // Fail-secure relocks by itself when the unlock pulse ends, so there is nothing to drive.
                if (this.device.lockedSensor === undefined) this.setCurrent(LOCK.SECURED);
            });
            return;
        }

        await this.wrap(async () => {
            this.log("unlocking");
            if (this.wiring === 1) {
                await this.writePin(this.device.gpio, 0);   // fail-safe: power off to unlock
            } else {
                await this.writePin(this.device.gpio, 1, this.pulseMs);   // pulse the unlock relay
            }
            if (this.wiring === 0) {
                // Fail-secure physically relocks when the pulse ends; follow it.
                clearTimeout(this.lockTimer);
                this.lockTimer = setTimeout(() => {
                    if (this.device.lockedSensor === undefined) {
                        this.setCurrent(LOCK.SECURED);
                        this.log("relocked");
                    }
                }, this.pulseMs + 500);
                this.lockTimer.unref();
            }
            if (this.device.lockedSensor === undefined) this.setCurrent(LOCK.UNSECURED);
        });
    }

    onEvent(event) {
        if (event.gpio === this.device.doorSensor) {
            // 1 = door closed (`doorSensorReversed` flips it).
            this.doorClosed = event.value === 1;
            return;
        }
        if (event.gpio === this.device.lockedSensor || (this.followsPin && event.gpio === this.device.gpio)) {
            // 1 = bolt thrown (`lockedSensorReversed` flips it), or a fail-safe lock's pin held on. Follow the bolt, including when it was moved by hand.
            this.setCurrent(event.value === 1 ? LOCK.SECURED : LOCK.UNSECURED);
        }
    }
}

const POSITION = { DECREASING: 0, INCREASING: 1, STOPPED: 2 };

// A window covering on two relays: `gpio` opens, `closeGpio` closes. A momentary (`pulse`)
// controller may have a single input: with no `closeGpio`, `gpio` drives every move and stop.
// Position is timed from `timeToOpen` / `timeToClose`, and optional limit sensors correct it
// at either end. Positions here run 0 (closed) to 100 (open), as in homebridge-ctrlpi;
// Matter's lift runs the other way, in hundredths (0 open, 10000 closed).
class ShadesDevice extends CtrlPiDevice {
    currentPosition = 0;
    targetPosition = 0;
    positionState = POSITION.STOPPED;
    travelStartMs = 0;
    startPosition = 0;

    deviceType() {
        return WindowCoveringDevice.with(BridgedDeviceBasicInformationServer, coveringServer(this));
    }

    initialState() {
        return coveringState(WindowCovering.WindowCoveringType.Rollershade, true);
    }

    get pulseMs() {
        return (this.device.duration ?? 2) * 1000;
    }

    travelMs(opening) {
        return ((opening ? this.device.timeToOpen : this.device.timeToClose) ?? 18) * 1000;
    }

    watchedPins() {
        return [this.device.closeSensor, this.device.openSensor].filter(pin => pin !== undefined);
    }

    async configureAgent() {
        // Continuous relays must be allowed to run for a full traversal. Pulse
        // controllers only energise their input for the configured pulse length.
        const continuous = this.device.pulse === false;
        await this.configurePin(this.device.gpio, {
            name: `${this.device.name} up`,
            type: "output",
            reversed: this.device.reversed ?? false,
            max: continuous ? (this.device.timeToOpen ?? 18) : (this.device.duration ?? 2),
            init: 0,
            watched: false,
        });
        if (this.device.closeGpio !== undefined) {
            await this.configurePin(this.device.closeGpio, {
                name: `${this.device.name} down`,
                type: "output",
                reversed: this.device.closeReversed ?? this.device.reversed ?? false,
                max: continuous ? (this.device.timeToClose ?? 18) : (this.device.duration ?? 2),
                init: 0,
                watched: false,
            });
        }
        for (const [pin, suffix, reversed] of [
            [this.device.closeSensor, "closed limit", this.device.closeSensorReversed],
            [this.device.openSensor, "open limit", this.device.openSensorReversed],
        ]) {
            if (pin === undefined) continue;
            await this.configurePin(pin, {
                name: `${this.device.name} ${suffix}`,
                type: "input",
                pullup: this.device.pullup ?? "up",
                reversed: reversed ?? false,
                watched: true,
            });
        }

        const closed = await this.readSensor(this.device.closeSensor);
        const open = await this.readSensor(this.device.openSensor);
        if (closed && open) {
            this.warn("both limit sensors triggered, check wiring");
        } else if (open) {
            this.setPosition(100, 100, POSITION.STOPPED);
        } else if (closed) {
            this.setPosition(0, 0, POSITION.STOPPED);
        } else {
            const start = this.device.closeSensor !== undefined ? 100 : 0;
            this.setPosition(start, start, POSITION.STOPPED);
        }
    }

    async readSensor(pin) {
        if (pin === undefined) return false;
        try {
            return (await this.readPin(pin)).value === 1;
        } catch {
            return false;
        }
    }

    command(percent100ths) {
        return this.setTarget(100 - Math.round(percent100ths / 100));
    }

    // Where a moving shade is now, estimated from how long it has been travelling.
    estimate() {
        const wasOpening = this.positionState === POSITION.INCREASING;
        const percentMoved = Math.floor(((Date.now() - this.travelStartMs) / this.travelMs(wasOpening)) * 100);
        return wasOpening
            ? Math.min(100, this.startPosition + percentMoved)
            : Math.max(0, this.startPosition - percentMoved);
    }

    async stop() {
        if (this.positionState === POSITION.STOPPED) return;
        await this.wrap(async () => {
            const wasOpening = this.positionState === POSITION.INCREASING;
            this.currentPosition = this.estimate();
            clearTimeout(this.travelTimer);
            this.travelTimer = undefined;
            await this.stopMovement(wasOpening);
            this.setPosition(this.currentPosition, this.currentPosition, POSITION.STOPPED);
        });
    }

    async setTarget(value) {
        await this.wrap(async () => {
            const wantPosition = value;

            // If we are currently moving, estimate our actual current position.
            if (this.positionState !== POSITION.STOPPED) {
                const wasOpening = this.positionState === POSITION.INCREASING;
                this.currentPosition = this.estimate();
                clearTimeout(this.travelTimer);
                this.travelTimer = undefined;
                await this.stopMovement(wasOpening);
                if (this.device.pulse !== false) {
                    // Allow the stop pulse to release before starting a new movement.
                    await sleep(this.pulseMs + 100);
                }
            }

            if (wantPosition === this.currentPosition) {
                this.setPosition(this.currentPosition, wantPosition, POSITION.STOPPED);
                return;
            }

            const opening = wantPosition > this.currentPosition;
            this.targetPosition = wantPosition;
            const runTime = Math.floor((Math.abs(wantPosition - this.currentPosition) / 100) * this.travelMs(opening));
            this.startPosition = this.currentPosition;
            this.travelStartMs = Date.now();

            const relay = opening ? this.device.gpio : (this.device.closeGpio ?? this.device.gpio);
            await this.writePin(relay, 1, this.device.pulse !== false ? this.pulseMs : runTime);

            this.setPosition(this.currentPosition, wantPosition, opening ? POSITION.INCREASING : POSITION.DECREASING);
            this.startTravelTimer(opening, runTime);
        });
    }

    async stopMovement(opening) {
        const pin = opening ? this.device.gpio : (this.device.closeGpio ?? this.device.gpio);
        // Release an unfinished start pulse (or the running relay).
        await this.writePin(pin, 0);
        if (this.device.pulse !== false) {
            // Supported pulse controllers stop on a second pulse of the active input.
            await this.writePin(pin, 1, this.pulseMs);
        }
    }

    startTravelTimer(opening, runTime) {
        clearTimeout(this.travelTimer);
        const target = this.targetPosition;
        const timer = setTimeout(() => {
            // Full travel in pulse mode ends at the controller's own limit. Sending a
            // pulse there could start it again; intermediate positions require a stop.
            const stop = this.device.pulse === false || (target > 0 && target < 100)
                ? this.stopMovement(opening) : Promise.resolve();
            stop.then(() => {
                if (this.travelTimer === timer) this.setPosition(target, target, POSITION.STOPPED);
            }).catch(e => console.error(`${this.tag} ${this.where} - could not stop: ${e.message}`));
        }, runTime);
        this.travelTimer = timer;
        timer.unref();
    }

    onEvent(event) {
        const triggered = event.value === 1;
        const moving = this.positionState !== POSITION.STOPPED;
        const opening = this.positionState === POSITION.INCREASING;
        const atLimit = triggered && (event.gpio === this.device.closeSensor || event.gpio === this.device.openSensor);
        if (atLimit && moving && this.device.pulse === false) {
            this.stopMovement(opening).catch(e => console.error(`${this.tag} ${this.where} - could not stop at its limit: ${e.message}`));
        }
        if (event.gpio === this.device.closeSensor && triggered) {
            clearTimeout(this.travelTimer);
            this.travelTimer = undefined;
            this.setPosition(0, 0, POSITION.STOPPED);
        } else if (event.gpio === this.device.openSensor && triggered) {
            clearTimeout(this.travelTimer);
            this.travelTimer = undefined;
            this.setPosition(100, 100, POSITION.STOPPED);
        }
    }

    setPosition(current, target, state) {
        this.currentPosition = current;
        this.targetPosition = target;
        this.positionState = state;
        const lift = state === POSITION.STOPPED ? MOVEMENT.Stopped : (state === POSITION.INCREASING ? MOVEMENT.Opening : MOVEMENT.Closing);
        this.push({
            windowCovering: {
                currentPositionLiftPercent100ths: (100 - current) * 100,
                targetPositionLiftPercent100ths: (100 - target) * 100,
                operationalStatus: { global: lift, lift, tilt: MOVEMENT.Stopped },
            },
        });
        const name = state === POSITION.STOPPED ? "stopped" : (state === POSITION.INCREASING ? "opening" : "closing");
        this.log(`${current}% (target ${target}%, ${name})`);
    }
}

// The longest run a zone allows; the agent's `max` caps every run at it.
const MAX_RUN = 3600;

// An irrigation system: Matter has none, so each zone is its own water valve, named after
// the device and the zone ("Garden Lawn"). A zone's run is timed by the agent (`duration`
// on the write), and the bridge only brings Matter in step when it ends.
class IrrigationDevice extends CtrlPiDevice {
    zones = new Map();

    definitions() {
        return (this.device.zones ?? []).map(zone => {
            const handler = this;
            const state = { zone, active: false, endAt: 0, duration: zone.duration ? zone.duration * 60 : 1200 };
            this.zones.set(zone.gpio, state);
            return {
                key: String(zone.gpio),
                label: `${this.device.name} ${zone.name}`,
                type: WaterValveDevice.with(BridgedDeviceBasicInformationServer, class extends ValveConfigurationAndControlServer {
                    async open({ openDuration } = {}) {
                        await handler.setZoneActive(zone.gpio, true, openDuration ?? this.state.defaultOpenDuration);
                    }
                    async close() {
                        await handler.setZoneActive(zone.gpio, false);
                    }
                }),
                state: {
                    valveConfigurationAndControl: {
                        currentState: ValveConfigurationAndControl.ValveState.Closed,
                        targetState: ValveConfigurationAndControl.ValveState.Closed,
                        openDuration: null,
                        defaultOpenDuration: state.duration,
                        remainingDuration: null,
                    },
                },
            };
        });
    }

    // Zone pins are not watched, so no pin events arrive.
    async configureAgent() {
        for (const zone of this.device.zones ?? []) {
            await this.configurePin(zone.gpio, {
                name: zone.name || `${this.device.name} zone ${zone.gpio}`,
                type: "output",
                reversed: zone.reversed ?? false,
                max: MAX_RUN,
                init: 0,
                watched: false,
            });
        }
    }

    async setZoneActive(pin, on, seconds) {
        const state = this.zones.get(pin);
        if (!state) return;
        await this.wrap(async () => {
            clearTimeout(state.timer);
            state.timer = undefined;
            if (on) {
                const run = Math.min(MAX_RUN, seconds || state.duration);
                await this.writePin(pin, 1, run * 1000);
                state.active = true;
                state.endAt = Date.now() + run * 1000;
                state.run = run;
                // The agent turns the relay off by itself after `run`; this only brings
                // Matter in step. A failure must be caught here, not left unhandled.
                state.timer = setTimeout(() => {
                    state.timer = undefined;
                    this.setZoneActive(pin, false).catch(() => undefined);
                }, run * 1000);
                state.timer.unref();
                this.log(`zone on GPIO ${pin} running for ${run}s`);
            } else {
                await this.writePin(pin, 0);
                state.active = false;
                state.endAt = 0;
                this.log(`zone on GPIO ${pin} off`);
            }
        });
        const { Open, Closed } = ValveConfigurationAndControl.ValveState;
        this.push({
            valveConfigurationAndControl: {
                targetState: state.active ? Open : Closed,
                currentState: state.active ? Open : Closed,
                openDuration: state.active ? state.run : null,
                remainingDuration: state.active ? Math.max(0, Math.round((state.endAt - Date.now()) / 1000)) : null,
            },
        }, this.endpoints[String(pin)]);
    }
}

// A reading from one of the agent's named sensors: temperature, humidity or light. These are
// polled: a sensor is a script the agent runs on demand, not a pin it can watch.
//
// `script` makes the bridge create the sensor on the agent itself, named after the device
// slugified (`Attic Temp` -> `attic-temp`), with `field` picking one value out of a
// multi-field reading. `sensor` instead reads a sensor that already exists on the agent,
// `"<name>"` or `"<name>.<field>"`.
//
// Matter carries temperature and humidity in hundredths, light as 10000·log10(lux)+1, and
// pressure in tenths of a kPa, which is hPa: the reading is taken as hPa (a BME280 prints that).
const MEASURED = {
    temperature: [() => TemperatureSensorDevice.with(TemperatureMeasurementServer), "temperatureMeasurement",
        (n) => Math.round(n * 100), { minMeasuredValue: -5000, maxMeasuredValue: 15000 }],
    humidity: [() => HumiditySensorDevice.with(RelativeHumidityMeasurementServer), "relativeHumidityMeasurement",
        (n) => Math.round(Math.max(0, Math.min(100, n)) * 100), { minMeasuredValue: 0, maxMeasuredValue: 10000 }],
    lux: [() => LightSensorDevice.with(IlluminanceMeasurementServer), "illuminanceMeasurement",
        (n) => Math.round(10000 * Math.log10(Math.max(n, 1)) + 1), { minMeasuredValue: 1, maxMeasuredValue: 0xfffe }],
    // Matter only, like rain and freeze.
    pressure: [() => PressureSensorDevice.with(PressureMeasurementServer), "pressureMeasurement",
        (n) => Math.round(n), { minMeasuredValue: 300, maxMeasuredValue: 1100 }],
};

class MeasuredDevice extends CtrlPiDevice {
    value = undefined;

    deviceType() {
        return MEASURED[this.device.device][0]().with(BridgedDeviceBasicInformationServer);
    }

    initialState() {
        const [, cluster, , range] = MEASURED[this.device.device];
        return { [cluster]: { measuredValue: null, ...range } };
    }

    // The sensor's name on the agent, derived from the device name rather than configured.
    get sensorName() {
        return this.device.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    }

    async configureAgent() {
        let spec;
        if (this.device.script) {
            // Configure it first: the sensor need not exist on the agent beforehand, and a
            // changed script is pushed on every start, so the config here stays the truth.
            await gpio.configureSensor(this.agentName, this.sensorName, this.device.script);
            this.log(`runs ${this.device.script}`);
            spec = { sensor: this.sensorName, field: this.device.field ? [this.device.field] : [] };
        } else {
            spec = this.sensorSpec();
        }
        await this.startPolling(() => this.poll(spec));
    }

    async poll({ sensor, field }) {
        const reading = await gpio.readSensor(this.agentName, sensor, field);
        if (reading === null || reading === undefined) return;
        const next = Number(reading);
        if (!Number.isFinite(next)) {
            this.warn(`gave a non-numeric reading: ${JSON.stringify(reading)}`);
            return;
        }
        if (next !== this.value) {
            this.log(`changed to ${next}`);
            this.value = next;
            const [, cluster, scale] = MEASURED[this.device.device];
            this.push({ [cluster]: { measuredValue: scale(next) } });
        }
    }
}

// `node_reset` restarts this bridge process, `sys_reboot` reboots the host. Neither drives a pin.
class SystemDevice extends CtrlPiDevice {
    on = false;

    get where() {
        return "on this host";
    }

    deviceType() {
        return OnOffPlugInUnitDevice.with(BridgedDeviceBasicInformationServer, onOffServer(OnOffPlugInUnitRequirements.OnOffServer, this));
    }

    initialState() {
        return { onOff: { onOff: false } };
    }

    async setOn(value) {
        if (!value) return;
        this.push({ onOff: { onOff: true } });
        setTimeout(() => {
            this.push({ onOff: { onOff: false } });
            if (this.device.device === "node_reset") {
                restartBridge(`${this.device.name} was switched on`, gpio.cleanup);
            } else {
                this.log("rebooting");
                try { execSync("sudo reboot"); } catch (e) { }
            }
        }, 1000);
    }
}

const CLASSES = {
    switch: SwitchLikeDevice, fan: SwitchLikeDevice, lightbulb: SwitchLikeDevice, outlet: SwitchLikeDevice,
    button: ButtonDevice,
    indicator: SensorDevice, contact: SensorDevice, motion: SensorDevice, occupancy: SensorDevice,
    smoke: SensorDevice, monoxide: SensorDevice, dioxide: SensorDevice, leak: SensorDevice,
    rain: SensorDevice, freeze: SensorDevice,
    garagedoor: GarageDoorDevice, valve: ValveDevice, lock: LockDevice, shades: ShadesDevice,
    irrigation: IrrigationDevice,
    temperature: MeasuredDevice, humidity: MeasuredDevice, lux: MeasuredDevice, pressure: MeasuredDevice,
    node_reset: SystemDevice, sys_reboot: SystemDevice,
};

// Build the handler for a validated device.
// options: { version, sensorInterval }
export function buildDevice(device, options) {
    return new CLASSES[device.device](device, options).init();
}

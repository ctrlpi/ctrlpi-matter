// Per-device rules, the same ones homebridge-ctrlpi applies to its settings form. A device
// that breaks one is logged with the reason and left out, rather than built half-working.

export const DEVICES = [
    "switch", "fan", "lightbulb", "outlet", "button", "indicator",
    "contact", "motion", "occupancy", "smoke", "monoxide", "dioxide", "leak",
    "garagedoor", "valve", "lock", "shades", "irrigation",
    "temperature", "humidity", "lux",
    "node_reset", "sys_reboot",
    // Matter only: neither HomeKit nor the Homebridge plugin has these.
    "pressure", "rain", "freeze",
];
const MEASURED = ["temperature", "humidity", "lux", "pressure"];
const SYSTEM = ["node_reset", "sys_reboot"];
// Binary inputs that may read an agent sensor instead of a pin.
const SENSOR_BACKED = ["button", "indicator", "contact", "motion", "occupancy", "smoke", "monoxide", "dioxide", "leak", "rain", "freeze"];
const PINS = ["gpio", "closeGpio", "inUseGpio", "closeSensor", "openSensor", "lockedSensor", "doorSensor"];

// Spellings this bridge accepts for a device type.
const ALIASES = { onoff: "button", touch: "button", cpu_temp: "temperature" };

// Longest timer Node accepts, in seconds, and the same in minutes.
const MAX_SECONDS = 2147478;
const MAX_POLL_SECONDS = 2147483;
const MAX_MINUTES = 35791;

const blank = (value) => value === undefined || value === null || (typeof value === "string" && value.trim() === "");
const isText = (value) => typeof value === "string" && value.trim() !== "";
const isWhole = (value, min, max) => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
const isSeconds = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0.001 && value <= MAX_SECONDS;

// A pin script is what the agents take on a pin: "[on:|off:]<file> [args]", a bare filename from the
// agent's scripts/ folder. `on:` runs it only when the pin goes to 1, `off:` only when it goes to 0
// (no value is passed), and with no prefix it runs on both and gets 1 or 0 as its last argument.
// A space after the prefix is accepted; the stored form has none.
function splitPinScript(script) {
    let text = String(script ?? "").trim();
    let mode = "";
    const prefix = /^(on|off)\s*:\s*/i.exec(text);
    if (prefix) {
        mode = prefix[1].toLowerCase();
        text = text.slice(prefix[0].length);
    }
    return { mode, parts: text.split(/\s+/).filter(Boolean) };
}

// The reason a pin script is not usable, or undefined (an empty one is fine: no script).
export function pinScriptError(script) {
    const { parts } = splitPinScript(script);
    if (parts.length === 0) return String(script ?? "").trim() === "" ? undefined : "script needs a filename after on: or off:";
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(parts[0])) return "script must be a bare filename in the agent's scripts folder";
    if (parts[0].length > 32) return "script name is over 32 characters";
    if (parts.slice(1).some(arg => !/^[A-Za-z0-9]+$/.test(arg))) return "script arguments must be letters and digits only";
    return undefined;
}

// The form the agents store (no space after the prefix, single spaces), or "" for no script.
export function canonicalPinScript(script) {
    const { mode, parts } = splitPinScript(script);
    return parts.length === 0 ? "" : (mode ? `${mode}:` : "") + parts.join(" ");
}

// A pin as a number from a non-negative integer or a digit string, or undefined when it is not one.
function toPin(value) {
    if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value);
    return isWhole(value, 0, Number.MAX_SAFE_INTEGER) ? value : undefined;
}

// The first rule a device breaks, or undefined. Pins are converted to numbers in place.
function problem(device) {
    const type = device.device;
    if (!DEVICES.includes(type)) return `unknown device '${type}'`;

    for (const key of PINS) {
        if (blank(device[key])) {
            delete device[key];
            continue;
        }
        const pin = toPin(device[key]);
        if (pin === undefined) return `${key} must be a whole number of 0 or more`;
        device[key] = pin;
    }

    const measured = MEASURED.includes(type);
    const sensorBacked = SENSOR_BACKED.includes(type) && isText(device.sensor);
    if (device.gpio === undefined && type !== "irrigation" && !measured && !sensorBacked && !SYSTEM.includes(type)) {
        return "gpio is required";
    }
    const needsClose = (type === "shades" && device.pulse === false)
        || (type === "valve" && device.valveType === 2)
        || (type === "lock" && device.lockType === 2);
    if (needsClose && device.closeGpio === undefined) return "closeGpio is required";

    if (measured) {
        if (isText(device.script) === isText(device.sensor)) return "needs one of script or sensor";
    }
    if (device.interval !== undefined && !isWhole(device.interval, 0, MAX_POLL_SECONDS)) {
        return "interval must be whole seconds, 0 to poll once at start only";
    }

    for (const key of ["duration", "timeToOpen", "timeToClose"]) {
        if (device[key] !== undefined && !isSeconds(device[key])) return `${key} must be seconds from 0.001 to ${MAX_SECONDS}`;
    }
    if (device.valveDuration !== undefined && !isWhole(device.valveDuration, 0, 60)) {
        return "valveDuration must be whole minutes from 0 to 60";
    }
    if (device.tooLong !== undefined && !isWhole(device.tooLong, 0, MAX_MINUTES)) {
        return `tooLong must be whole minutes from 0 to ${MAX_MINUTES}`;
    }
    for (const [key, max] of [["valveType", 2], ["lockType", 2], ["displayType", 3]]) {
        if (device[key] !== undefined && !isWhole(device[key], 0, max)) return `${key} must be 0 to ${max}`;
    }
    if (device.pullup !== undefined && !["up", "down", "none"].includes(device.pullup)) {
        return "pullup must be 'up', 'down' or 'none'";
    }
    // On a device with a GPIO, `script` is a pin script for that GPIO (on a measured device it is the
    // sensor script, checked above). A device with none of its own pin ignores it, with a note.
    if (!measured && device.script !== undefined) {
        if (typeof device.script !== "string" && typeof device.script !== "number") return "script must be text";
        const error = pinScriptError(device.script);
        if (error) return error;
        const canonical = canonicalPinScript(device.script);
        if (canonical && device.gpio !== undefined) {
            device.script = canonical;
        } else {
            if (canonical) console.error(`[CONFIG] '${device.name}': script ignored, a pin script runs on the device's own gpio`);
            delete device.script;
        }
    }
    return undefined;
}

// The usable zones of an irrigation device. A zone without a name is called "GPIO <pin>".
function cleanZones(device, label) {
    const zones = [];
    for (const raw of Array.isArray(device.zones) ? device.zones : []) {
        const named = isText(raw?.name);
        if (!named && blank(raw?.gpio)) continue;
        const gpio = toPin(raw.gpio);
        if (gpio === undefined) {
            console.error(`[CONFIG] ${label}: zone '${named ? raw.name : ""}' skipped, gpio must be a whole number of 0 or more`);
        } else if (raw.duration !== undefined && !isWhole(raw.duration, 1, 60)) {
            console.error(`[CONFIG] ${label}: zone on GPIO ${gpio} skipped, duration must be whole minutes from 1 to 60`);
        } else if (zones.some(zone => zone.gpio === gpio)) {
            console.error(`[CONFIG] ${label}: zone on GPIO ${gpio} skipped, the GPIO is already a zone`);
        } else {
            zones.push({ ...raw, name: named ? raw.name : `GPIO ${gpio}`, gpio });
        }
    }
    return zones;
}

// The devices that pass their rules, as copies: aliases resolved, pins as numbers, and
// `agent` set to the agent the device actually lands on (resolveAgentName, the fallback
// chain in agent-api.js). Every entry here has a `name` and a `device`.
export function validateConfiguration(entries, resolveAgentName) {
    const devices = [];
    const seen = new Set();
    for (const input of entries) {
        const device = structuredClone(input);
        const label = `'${device.name}'`;
        device.device = ALIASES[device.device] ?? device.device;
        const agent = SYSTEM.includes(device.device) ? device.agent : resolveAgentName(device.agent);
        const reason = seen.has(device.name) ? "name is already used"
            : !SYSTEM.includes(device.device) && !agent ? "no agent to run it on"
                : problem(device);
        if (reason) {
            console.error(`[CONFIG] ${label} skipped: ${reason}`);
            continue;
        }
        seen.add(device.name);
        device.agent = agent;
        if (device.device === "irrigation") device.zones = cleanZones(device, label);
        devices.push(device);
    }
    return devices;
}

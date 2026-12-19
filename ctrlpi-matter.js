#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { hostname, homedir } from "os";
import { createHash } from "crypto";
import path from "path";
import { fileURLToPath } from "url";
import * as gpio from "./agent-api.js";
import { createDiscovery, DEFAULT_AGENT_KEY, DEFAULT_PORT } from "./discovery.js";
import { buildDevice } from "./accessories.js";
import { validateConfiguration } from "./validation.js";
import { watchConfig, configText, restartBridge } from "./reload.js";
import { ServerNode, Logger, LogLevel } from "@matter/main";
import { AggregatorEndpoint } from "@matter/main/endpoints";
import { QrCode } from "@matter/main/types";

Logger.level = LogLevel.WARN;

// --- Where the config files live ---------------------------------------------------
// Both files are in ~/.ctrlpi/, so an npm install or an npx run never touches them:
//
//   agents-config.json  the agent list shared by every ctrlPi project (name, ip, port, api_key)
//   matter-config.json  this bridge's own settings: name, devices[], webhook-port, rescan and
//                       an optional agents whitelist/blacklist (see selectAgents below)
//
// --config <path> moves them: a `.json` path is this bridge's own file (the shared one is read
// from the same folder), a folder holds both. Matter's pairing storage is ~/.matter
// (MATTER_STORAGE_PATH moves it).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Shown as the bridge's and every device's software version.
const VERSION = JSON.parse(readFileSync(path.join(__dirname, "package.json"), "utf-8")).version;
// Matter's softwareVersion is a number: 0.9.52 is 9052.
const SOFTWARE_VERSION = VERSION.split(".").slice(0, 3).reduce((n, part) => n * 1000 + (parseInt(part, 10) || 0), 0);
// How often an agent that could not be set up (offline at startup, say) is tried again.
const SETUP_RETRY = 2 * 60_000;
// After a start whose endpoints changed, the second start that brings them online in Google Home.
const DEVICES_CHANGED_RESTART = 30_000;

function resolveConfigFile(fileName) {
    const args = process.argv.slice(2);
    const i = args.indexOf("--config");
    let file = path.join(homedir(), ".ctrlpi", fileName);
    if (i >= 0 && args[i + 1] && !args[i + 1].startsWith("--")) {
        const p = path.resolve(args[i + 1]);
        file = p.toLowerCase().endsWith(".json") ? p : path.join(p, fileName);
    }
    try { mkdirSync(path.dirname(file), { recursive: true }); } catch (e) {
        console.error(`[CONFIG] Could not create ${path.dirname(file)}: ${e.message}`);
    }
    return file;
}

const CONFIG_FILE = resolveConfigFile("matter-config.json");
const SHARED_FILE = path.join(path.dirname(CONFIG_FILE), "agents-config.json");
const HOMEBRIDGE_SHARED_FILE = "/var/lib/homebridge/ctrlpi-agents-config.json";
const STATE_DIR   = path.dirname(CONFIG_FILE);
const MATTER_FILE = path.join(STATE_DIR, "matter.json");

// The shared agents-config.json is the only place agents are defined. This bridge's own file may
// narrow that list with `agents: { whitelist, blacklist }` - agent names, matched exactly:
// a whitelist alone keeps only those, a blacklist alone drops those, both means whitelist
// minus blacklist, and neither (or an empty object) means every agent in the shared file.
function selectAgents(all, filter) {
    const list = Array.isArray(all) ? all : [];
    if (!filter || Array.isArray(filter) || typeof filter !== "object") return list;
    const names = (v) => (Array.isArray(v) ? v : []).map(String);
    const white = names(filter.whitelist), black = names(filter.blacklist);
    let out = white.length ? list.filter((a) => white.includes(a.name)) : list;
    if (black.length) out = out.filter((a) => !black.includes(a.name));
    const missing = white.filter((n) => !list.some((a) => a.name === n));
    if (missing.length) console.warn(`[CONFIG] Whitelisted agent(s) not in ${SHARED_FILE}: ${missing.join(", ")}`);
    if (out.length !== list.length) {
        console.log(`[CONFIG] Agent filter: using ${out.length} of ${list.length} (${out.map((a) => a.name).join(", ") || "none"})`);
    }
    return out;
}

function reconcileAgentList(baseAgents, overlayAgents) {
    const list = Array.isArray(baseAgents) ? [...baseAgents] : [];
    if (!Array.isArray(overlayAgents)) return list;
    for (const overlay of overlayAgents) {
        if (!overlay || !overlay.name) continue;
        const idx = list.findIndex((a) => a && a.name === overlay.name);
        if (idx === -1) {
            list.push({ ...overlay });
        } else {
            const existing = list[idx];
            const overlayDate = overlay.updated_at || "";
            const existingDate = existing.updated_at || "";
            if (overlayDate > existingDate) {
                list[idx] = { ...existing, ...overlay };
            }
        }
    }
    return list;
}

// Writes one agent into the shared file, read fresh so every other agent and key in it is kept.
function saveSharedAgent(agent) {
    let shared = {};
    try { shared = JSON.parse(readFileSync(SHARED_FILE, "utf-8")) || {}; } catch { /* a new file */ }
    if (!Array.isArray(shared.agents)) shared.agents = [];
    const entry = { name: agent.name, ip: agent.ip, port: agent.port || DEFAULT_PORT };
    for (const k of ["api_key", "api-key", "key_set", "updated_at"]) if (agent[k] !== undefined) entry[k] = agent[k];
    const i = shared.agents.findIndex((a) => a && a.name === agent.name);
    if (i >= 0) shared.agents[i] = { ...shared.agents[i], ...entry };
    else shared.agents.push(entry);
    writeFileSync(SHARED_FILE, JSON.stringify(shared, null, 4));
}

// The minutes between sweeps: `rescan` in this bridge's file (default 60), 0 with --no-scan.
function rescanMinutes(config, args) {
    if (args.includes("--no-scan")) return 0;
    if (config.rescan === undefined) return 60;
    const n = Number(config.rescan);
    if (Number.isFinite(n) && n >= 0) return n;
    console.warn(`[CONFIG] "rescan" must be a number of minutes, 0 or more: using 60.`);
    return 60;
}

// Every named pin and named sensor on the agents that this config does not mention yet becomes
// an entry with its data and its agent but no `device`, so it is listed at startup and published
// to no fabric until a `device` is set. Unnamed pins and vcc/gnd are skipped. A deleted entry
// comes back on the next start while the pin is still named on the agent.
// A pin or sensor an entry already uses is never imported: every pin field and irrigation zone,
// the sensor it reads (before the first "."), and the sensor a measured device's script creates
// (its name slugified, as the device classes name it).
const ENTRY_PINS = ["gpio", "closeGpio", "inUseGpio", "closeSensor", "openSensor", "lockedSensor", "doorSensor"];
const MEASURED = ["temperature", "cpu_temp", "humidity", "lux", "pressure"];
const slug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function entryKeys(agentName, d) {
    const keys = [];
    const zones = Array.isArray(d.zones) ? d.zones.map((zone) => zone?.gpio) : [];
    for (const pin of [...ENTRY_PINS.map((field) => d[field]), ...zones]) {
        if (pin !== undefined && pin !== null && pin !== "") keys.push(`${agentName}|g:${Number(pin)}`);
    }
    if (d.sensor !== undefined && d.sensor !== "") keys.push(`${agentName}|s:${String(d.sensor).split(".")[0]}`);
    if (d.script && d.name && MEASURED.includes(d.device)) keys.push(`${agentName}|s:${slug(d.name)}`);
    return keys;
}

function importAgentEntries(config) {
    const added = [];
    const have = new Set(config.devices.flatMap((d) => entryKeys(gpio.resolveAgentName(d.agent), d)));

    for (const [agentName, base] of gpio.agentBaselines()) {
        for (const [num, pin] of Object.entries(base.gpios || {})) {
            if (!pin || !pin.name) continue;
            if (pin.type !== "input" && pin.type !== "output") continue;
            const gpioNum = pin.gpio ?? Number(num);
            if (have.has(`${agentName}|g:${gpioNum}`)) continue;
            const entry = { name: pin.name, gpio: gpioNum, agent: agentName };
            if (pin.pullup) entry.pullup = pin.pullup;
            if (pin.reversed) entry.reversed = true;
            config.devices.push(entry);
            added.push(`${pin.name} (gpio ${gpioNum}) @${agentName}`);
        }
        for (const sensorName of Object.keys(base.sensors || {})) {
            if (have.has(`${agentName}|s:${sensorName}`)) continue;
            config.devices.push({ name: sensorName, sensor: sensorName, agent: agentName });
            added.push(`${sensorName} (sensor) @${agentName}`);
        }
    }
    return added;
}

async function main() {
    // 0. Command-line flags
    const args = process.argv.slice(2);
    // -c clears the pairing: matter.js's own --storage-clear.
    if (args.includes("-c")) process.argv.push("--storage-clear");

    // 1. Configuration: this bridge's own file and the shared agent list. `agents` in the own
    // file is the whitelist/blacklist filter.
    const readJson = (file) => {
        try {
            return JSON.parse(readFileSync(file, "utf-8"));
        } catch (e) {
            console.error(`[ERROR] Failed to parse ${file}: ${e.message}`);
            process.exit(1);
        }
    };

    let config = {};
    if (!existsSync(CONFIG_FILE)) {
        // The bridge's name seeds its node id, so it is set only here: renaming a commissioned
        // bridge makes every ecosystem see a new node.
        config = { name: "Matter", devices: [] };
        writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 4));
        console.log(`[CONFIG] Created default config with name: ${config.name} (${CONFIG_FILE})`);
    } else {
        config = readJson(CONFIG_FILE);
        console.log(`[CONFIG] Loaded ${CONFIG_FILE}`);
    }
    // A saved change to this file restarts the bridge (see reload.js). Taken before `config`
    // is changed below, and updated after this bridge's own write, so that write never counts.
    let runningConfig = configText(config);
    watchConfig(CONFIG_FILE, () => runningConfig, gpio.cleanup);
    const agentFilter = config.agents;
    const rescan = rescanMinutes(config, args);
    const shared = existsSync(SHARED_FILE) ? readJson(SHARED_FILE) : {};
    let agentList = Array.isArray(shared.agents) ? shared.agents : [];
    // Homebridge's own list is optional: skip it when missing or unreadable (it is
    // usually owned by the homebridge user with mode 600).
    let hb = {};
    try { hb = JSON.parse(readFileSync(HOMEBRIDGE_SHARED_FILE, "utf-8")) || {}; } catch { /* skip */ }
    if (Array.isArray(hb.agents)) {
        agentList = reconcileAgentList(agentList, hb.agents);
    }
    config.agents = agentList;
    console.log(`[CONFIG] Loaded ${config.agents.length} agent(s) from ${SHARED_FILE}`);
    if (!Array.isArray(config.devices)) config.devices = [];

    // An agent a device names that is not on file is added by name, with the default key: a
    // dotted IPv4 name is its address, any other is found by discovery.
    for (const name of new Set(config.devices.map((d) => d && d.agent).filter((n) => typeof n === "string" && n))) {
        if (config.agents.some((a) => a.name === name)) continue;
        const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(name) ? name : null;
        config.agents.push({ name, ip, port: DEFAULT_PORT, api_key: DEFAULT_AGENT_KEY });
    }

    const bridgeName = config.name ?? hostname().replace(/\.local$/, "");
    const uId = bridgeName.replace(/[^a-zA-Z0-9]/g, "_");

    // 2. Create the Main Bridge Node
    const manufacturer = "ctrlPi";

    const node = await ServerNode.create({
        id: `ctrlPi-${uId}`,
        productDescription: {
            name: bridgeName,
            deviceType: AggregatorEndpoint.deviceType
        },
        basicInformation: {
            uniqueId: uId,
            nodeLabel: bridgeName,
            productName: "ctrlPi Matter Bridge",
            vendorName: manufacturer,
            serialNumber: ("SN-" + uId).substring(0, 32),
            vendorId: 0xFFF1,
            productId: 0x8000,
            hardwareVersion: 1,
            softwareVersion: SOFTWARE_VERSION,
            softwareVersionString: VERSION
        }
    });

    // 3. Add the Aggregator
    const aggregator = await node.add(AggregatorEndpoint, {
        id: "aggregator"
    });

    // 4. Dynamically Add Devices from Config
    config.devices.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));

    // Discovery works on the whole shared list, before the whitelist/blacklist narrows it, so
    // the list stays current for every project. The first sweep finishes before any agent is
    // contacted; later ones move the agents in use (rescan 0: none, agents with no address are
    // looked up by hostname).
    const discovery = createDiscovery({ agents: config.agents, save: saveSharedAgent, rescan });
    // matter.json from the last start: its endpoint list, and `followUp` when that start
    // restarted the bridge itself 30 s after its own sweep (see below), so this start skips it.
    let last = {};
    try { last = JSON.parse(readFileSync(MATTER_FILE, "utf-8")) || {}; } catch { /* first start */ }
    const followUp = typeof last.followUp === "number" && Date.now() - last.followUp < 5 * 60_000;
    if (rescan > 0 && !followUp) await discovery.sweep();
    discovery.start((changed) => gpio.updateAgents(changed));

    config.agents = selectAgents(config.agents, agentFilter);

    // The agent map, and each agent's config as a baseline, before any pin is configured.
    await gpio.init(config, { locate: discovery.locate });

    // Needs the baselines, so it runs after init() - and before the loop below, so anything
    // imported is listed as unassigned in this same run rather than only the next one.
    const imported = importAgentEntries(config);
    if (imported.length) {
        // Only `devices` is written, into this bridge's own file.
        const own = existsSync(CONFIG_FILE) ? readJson(CONFIG_FILE) : {};
        own.devices = config.devices;
        writeFileSync(CONFIG_FILE, JSON.stringify(own, null, 4));
        runningConfig = configText(own);
        console.log(`[CONFIG] Imported ${imported.length} entr${imported.length === 1 ? "y" : "ies"} ` +
            `from the agents into ${CONFIG_FILE}. Each has no "device" yet, so none of them ` +
            `are published until you set one:`);
        for (const line of imported) console.log(`  ${line}`);
    }

    // Entries imported from an agent but not assigned a `device` yet - listed at the end so
    // it is obvious what is available to turn into a device.
    const pending = [];
    const candidates = [];
    for (const entry of config.devices) {
        // `name` is the whole identity: it labels the device, it is pushed to the agent as
        // the pin's name, and it seeds the endpoint id below. There is no separate `id`.
        if (!entry.name) {
            console.warn(`[CONFIG] Skipping an entry with no "name": ${JSON.stringify(entry)}`);
            continue;
        }
        // No `device` key means "known, but not assigned yet". The startup import writes
        // every named pin and sensor it finds without one, on purpose, so nothing is
        // published to the fabric until someone says what it actually is.
        if (!entry.device) {
            const old = entry.accessory !== undefined ? "accessory" : entry.type !== undefined ? "type" : null;
            if (old) {
                console.warn(`[CONFIG] "${entry.name}" uses "${old}" - rename that key to "device". ` +
                    `It is named so it is not confused with the agent's own input/output pin type. Skipped until then.`);
            } else {
                pending.push(entry.name);
            }
            continue;
        }
        candidates.push(entry);
    }

    // Each device that passes its rules becomes one bridged endpoint (an irrigation device
    // one per zone). A device that breaks one is logged with the reason and skipped.
    const devices = validateConfiguration(candidates, gpio.resolveAgentName);
    const options = { version: VERSION, sensorInterval: config["sensor-interval"] };
    const handlers = [];
    const endpoints = [];
    for (const device of devices) {
        const handler = buildDevice(device, options);
        for (const def of handler.definitions()) {
            // A Matter endpoint id allows only [a-zA-Z0-9_$-]: anything else in the name is
            // folded to "_".
            const endpointId = def.label.replace(/[^a-zA-Z0-9_$-]/g, "_");
            // Matter caps uniqueId at 32 characters: a longer one is hashed down, so it
            // stays unique and stable.
            let uniqueId = `${uId}-${endpointId}`;
            if (uniqueId.length > 32) uniqueId = createHash("sha256").update(uniqueId).digest("hex").slice(0, 32);
            const endpoint = await aggregator.add(def.type, {
                id: endpointId,
                bridgedDeviceBasicInformation: {
                    uniqueId,
                    nodeLabel: def.label,
                    productName: `ctrlPi ${device.device}`.substring(0, 32),
                    productLabel: (device.agent ? `${device.device} via ${device.agent}` : device.device).substring(0, 64),
                    vendorName: manufacturer,
                    serialNumber: handler.serial().substring(0, 32),
                    vendorId: 0xFFF1,
                    productId: 0x8000,
                    hardwareVersion: 1,
                    hardwareVersionString: "1.0",
                    softwareVersion: SOFTWARE_VERSION,
                    softwareVersionString: VERSION,
                    reachable: true
                },
                ...def.state,
            });
            handler.attach(def.key, endpoint);
            endpoints.push(`${endpointId} ${device.device}`);
        }
        handlers.push(handler);
        for (const pin of handler.watchedPins()) {
            gpio.watchPin(device.agent, pin, (event) => handler.onEvent(event), { checked: device.device !== "button" });
        }
    }

    // Setting an agent up pushes our callback URL and a fresh key, then lets every device on it
    // configure its pins and read its starting state. An agent that cannot be reached is tried
    // again every 2 minutes (SETUP_RETRY), or as soon as it sends an event.
    const setUp = new Set(), settingUp = new Set(), unreachable = new Set();
    // Every device of an agent is shown as reachable or not, following the agent.
    const showReachable = (name, up) => {
        for (const handler of handlers.filter(h => h.agentName === name)) handler.setReachable(up);
    };
    const setUpAgent = async (name) => {
        if (settingUp.has(name)) return;
        settingUp.add(name);
        try {
            try {
                await gpio.pushCallback(name);
            } catch (e) {
                const say = unreachable.has(name) ? () => {} : console.warn;
                unreachable.add(name);
                say(`[GPIO] Could not reach agent '${name}' to set it up: ${e.message}. Retrying every ${SETUP_RETRY / 60_000} minutes.`);
                gpio.markUnreachable(name);
                showReachable(name, false);
                return;
            }
            unreachable.delete(name);
            setUp.add(name);
            for (const handler of handlers.filter(h => h.agentName === name)) {
                try {
                    await handler.configureAgent();
                } catch (e) {
                    console.error(`[CONFIG] Could not configure '${handler.name}' on agent '${name}': ${e.message}`);
                }
            }
            await gpio.rememberPins(name);
            showReachable(name, true);
        } finally {
            settingUp.delete(name);
        }
    };
    gpio.onUnconfiguredAgent((name) => {
        setUpAgent(name).catch(e => console.error(`[GPIO] Could not set up agent '${name}': ${e.message}`));
    });
    const agentNames = [...new Set(handlers.map(h => h.agentName).filter(Boolean))];
    // An agent that stops answering is shown unreachable; one that comes back is set up again
    // (callback, pins and a fresh read of every device) and shown reachable once that is done.
    gpio.onReachability((name, up) => {
        if (!agentNames.includes(name)) return;   // an agent no device uses is never set up
        if (!up) showReachable(name, false);
        else setUpAgent(name).catch(e => console.error(`[GPIO] Could not set up agent '${name}': ${e.message}`));
    });
    await Promise.all(agentNames.map(setUpAgent));
    gpio.startHealthChecks(agentNames);
    const pinCheck = gpio.pinCheckMinutes(config);
    if (pinCheck > 0) gpio.startPinChecks(agentNames, pinCheck, (name) => setUp.has(name));
    setInterval(() => {
        for (const name of agentNames) {
            if (!setUp.has(name)) setUpAgent(name).catch(e => console.error(`[GPIO] Could not set up agent '${name}': ${e.message}`));
        }
    }, SETUP_RETRY).unref();

    // Google Home shows an endpoint it first sees as offline until the bridge starts again,
    // so when the endpoints differ from the last start (kept in matter.json), the bridge
    // restarts once more 30 s later. That start finds the same list and stays up.
    // `followUpDue` keeps a follow-up that another restart cut short due for the next start.
    endpoints.sort();
    const changed = last.followUpDue === true ||
        (Array.isArray(last.endpoints) && JSON.stringify(last.endpoints) !== JSON.stringify(endpoints));

    await node.bringOnline();

    const { manualPairingCode, qrPairingCode } = node.state.commissioning.pairingCodes;

    const due = changed && node.lifecycle.isCommissioned;
    const data = {
        manualPairingCode: manualPairingCode,
        qrPairingCode: qrPairingCode,
        endpoints
    }
    writeFileSync(MATTER_FILE, JSON.stringify(due ? { ...data, followUpDue: true } : data, null, 4));
    if (due) {
        console.log(`[MATTER] The devices changed since the last start: restarting once more in ${DEVICES_CHANGED_RESTART / 1000} s, so the paired apps bring the new ones online.`);
        setTimeout(() => {
            writeFileSync(MATTER_FILE, JSON.stringify({ ...data, followUp: Date.now() }, null, 4));
            restartBridge("the devices changed", gpio.cleanup);
        }, DEVICES_CHANGED_RESTART).unref();
    }


    console.log("-------------------------------------------------------");
    console.log(`${bridgeName} Online!`);
    console.log(`Raspberry Pi: ${gpio.isRaspberryPi() ? "Yes" : "No"}`);
    if (gpio.isRaspberryPi()) {
        console.log(`Model: ${gpio.getHwModel()}`);
    } else {
        console.log(`Host: ${gpio.getHwModel()}`);
    }
    console.log(`Pairing code: ${manualPairingCode}`);
    console.log(`QR code: ${qrPairingCode}`);
    console.log(QrCode.get(qrPairingCode));
    console.log("----------------------Devices--------------------------");
    for (const handler of handlers) {
        const device = handler.device;
        const src = device.script !== undefined ? `script ${device.script}`
            : device.sensor !== undefined ? `sensor ${device.sensor}`
                : device.gpio !== undefined ? `GPIO ${device.gpio}`
                    : device.zones ? `${device.zones.length} zone(s)` : "this host";
        console.log(`${device.name} (${device.device}) on ${src}${device.agent ? ` @${device.agent}` : ""} ${handler.watchedPins().length ? "(watch)" : ""}`);
    }
    if (pending.length) {
        console.log("--------------Unassigned (set \"device\")----------------");
        for (const name of pending) console.log(name);
    }
    console.log("-------------------------------------------------------");

    await node.run();
}

// matter.js takes the node offline on SIGINT and SIGTERM, and node.run() then returns. The event
// listener closes alongside it, and the process exits once main() is done.
main().then(() => {
    gpio.cleanup();
    process.exit(0);
}).catch((e) => {
    console.error(`[ERROR] ${e.stack || e.message}`);
    gpio.cleanup();
    process.exit(1);
});

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => gpio.cleanup());

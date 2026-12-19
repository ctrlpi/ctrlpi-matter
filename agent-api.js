import { readFileSync, existsSync } from "fs";
import { createServer } from "http";
import { createSocket } from "dgram";
import { networkInterfaces, platform } from "os";
import { randomInt } from "crypto";
import { DEFAULT_AGENT_KEY, DEFAULT_PORT } from "./discovery.js";

// ── The host, for the startup banner ────────────────────────────────
let piModel = null;
try {
    if (existsSync("/proc/device-tree/model")) {
        const model = readFileSync("/proc/device-tree/model", "utf8").replace(/\0/g, "").trim();
        if (model.includes("Raspberry Pi")) piModel = model;
    }
} catch { /* not a Pi */ }

export function isRaspberryPi() {
    return piModel !== null;
}

// The Pi model, else the operating system.
export function getHwModel() {
    return piModel ?? ({ darwin: "macOS", linux: "Linux", win32: "Windows" }[platform()] || platform());
}

// ── Agent registry, baselines, and the shared webhook listener ───────
const agentMap = new Map();        // name -> { name, ip, port, key, found }
let defaultAgent = null;
const baselines = new Map();       // name -> agent's /config/read result
const watchRegistry = new Map();   // "agentName:gpio" -> [callback(event)]
// Finds the address of an agent that has none (discovery's locate()).
let locateAgent = async () => undefined;
// This bridge's callback slot in the agent's `bridges` object. Each bridge writes only its
// own pair of fields; `webhook_url` belongs to the user and is never touched here.
const CALLBACK_FIELD = "matter";
const CALLBACK_KEY_FIELD = CALLBACK_FIELD + "_key";
// The key issued to each agent, set only once the agent has echoed the callback URL and key
// back. An agent missing here is set up again the next time it sends an event.
const agentKeys = new Map();       // agent name -> the key this process issued it
// While a new key is pushed, an agent may still send the old one (an event queued earlier, and
// its retries) or already send the new one before the bridge has read it back. Both are
// accepted for KEY_GRACE after the push, then forgotten: a timer deletes each one.
const KEY_GRACE = 60_000;
const graceKeys = new Map();       // agent name -> Set of keys accepted for now

export function allowFor(agentName, key, ms = KEY_GRACE) {
    if (!key) return;
    if (!graceKeys.has(agentName)) graceKeys.set(agentName, new Set());
    graceKeys.get(agentName).add(key);
    setTimeout(() => graceKeys.get(agentName)?.delete(key), ms).unref();
}

export function acceptsKey(agentName, key, expected = agentKeys.get(agentName)) {
    return !!key && (key === expected || !!graceKeys.get(agentName)?.has(key));
}
let listener = null;
let webhookHost = null;            // `webhook-host` from the config, else looked up on every push
let webhookPort = 8317;

// ── REST client to an agent (Pi, Pico or ESP32, same wire format) ───
// An agent with no address is located first. One found that way drops its address when a
// request cannot reach it, so the next call looks for it again.
async function agentFetch(agent, path, { method = "GET", body } = {}) {
    if (!agent.ip) {
        const ip = await locateAgent(agent.name, agent.port);
        if (!ip) {
            noteMiss(agent.name);
            throw new Error(`agent '${agent.name}' was not found on the network`);
        }
        agent.ip = ip;
        agent.found = true;
    }
    const headers = { "Api-Key": agent.key };
    const opts = { method, headers, signal: AbortSignal.timeout(8000) };
    if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
    }
    let res;
    try {
        res = await fetch(`http://${agent.ip}:${agent.port}${path}`, opts);
    } catch (e) {
        if (agent.found) agent.ip = null;
        noteMiss(agent.name);
        throw e;
    }
    noteAnswer(agent.name);   // any status is an answer
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`${res.status} ${path} ${text}`.trim());
    }
    return res.json().catch(() => ({}));
}

// ── Reachability ─────────────────────────────────────────────────────
// Whether each agent answers. A request that gets no answer (the periodic /hello included) is a
// miss, and MISSES_TO_DOWN in a row mark the agent unreachable, so one lost packet changes
// nothing. Any answer, or an event carrying its key, marks it reachable again. Listeners hear
// only the changes.
const MISSES_TO_DOWN = 2;
const HEALTH_INTERVAL = 60_000;
const reach = new Map();             // agent name -> { up, misses }
const reachListeners = [];

export function onReachability(fn) {
    reachListeners.push(fn);
}

export function isReachable(name) {
    return reach.get(name)?.up !== false;
}

function reachOf(name) {
    if (!reach.has(name)) reach.set(name, { up: true, misses: 0 });
    return reach.get(name);
}

function changeReach(name, up) {
    const r = reachOf(name);
    if (r.up === up) return;
    r.up = up;
    console.log(`[GPIO] Agent '${name}' is ${up ? "reachable again" : "unreachable"}`);
    for (const fn of reachListeners) fn(name, up);
}

function noteAnswer(name) {
    reachOf(name).misses = 0;
    changeReach(name, true);
}

function noteMiss(name) {
    if (++reachOf(name).misses >= MISSES_TO_DOWN) changeReach(name, false);
}

// An agent that could not be set up counts as unreachable at once.
export function markUnreachable(name) {
    reachOf(name).misses = MISSES_TO_DOWN;
    changeReach(name, false);
}

// Asks each named agent for /hello every `intervalMs`, so one that stops answering (or comes
// back) is noticed without waiting for a command.
export function startHealthChecks(names, intervalMs = HEALTH_INTERVAL) {
    const timer = setInterval(() => {
        for (const name of names) {
            const agent = agentMap.get(name);
            if (agent) agentFetch(agent, "/hello").catch(() => {});
        }
    }, intervalMs);
    timer.unref();
    return timer;
}

// A fresh 12-character key per agent, generated on every start and held only in memory. The
// agent sends it back as the Api-Key header on every event, so the listener can tell a real
// event from a forged one.
const KEY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function newBridgeKey() {
    let out = "";
    for (let i = 0; i < 12; i++) out += KEY_ALPHABET[randomInt(KEY_ALPHABET.length)];
    return out;
}

function detectLanIp() {
    return new Promise((resolve) => {
        const fallback = () => {
            try {
                for (const list of Object.values(networkInterfaces())) {
                    for (const i of list || []) {
                        if (i.family === "IPv4" && !i.internal && i.address && !i.address.startsWith("127.")) return resolve(i.address);
                    }
                }
            } catch { /* ignore */ }
            resolve(null);   // no LAN address (yet): never 127.0.0.1, an agent would post to itself
        };

        const s = createSocket("udp4");
        const timer = setTimeout(() => {
            try { s.close(); } catch { /* ignore */ }
            fallback();
        }, 500);

        s.once("error", () => {
            clearTimeout(timer);
            try { s.close(); } catch { /* ignore */ }
            fallback();
        });

        try {
            s.connect(80, "8.8.8.8", () => {
                clearTimeout(timer);
                try {
                    const ip = s.address().address;
                    s.close();
                    if (ip && ip !== "0.0.0.0" && !ip.startsWith("127.")) return resolve(ip);
                } catch {
                    try { s.close(); } catch { /* ignore */ }
                }
                fallback();
            });
        } catch {
            clearTimeout(timer);
            try { s.close(); } catch { /* ignore */ }
            fallback();
        }
    });
}

// The key for an agent entry: its own (`api_key`, or `api-key`), else the config's top-level
// `api-key`, else the agents' default key.
const keyOf = (a, topKey) => a["api_key"] || a["api-key"] || topKey || DEFAULT_AGENT_KEY;

// Builds the agent map and reads each agent's config as a baseline. Runs once, before any pin
// is configured. `locate` finds an agent that has no address yet.
export async function init(config, { locate } = {}) {
    const agents = Array.isArray(config.agents) ? config.agents : [];
    const topKey = config["api-key"] || config["api_key"] || "";
    if (locate) locateAgent = locate;

    for (const a of agents) {
        if (!a.name) continue;
        const entry = { name: a.name, ip: a.ip || null, port: a.port || DEFAULT_PORT, key: keyOf(a, topKey), found: false };
        agentMap.set(a.name, entry);
        if (a.default && !defaultAgent) defaultAgent = entry;
    }
    if (!defaultAgent && agentMap.size) defaultAgent = agentMap.values().next().value;

    webhookPort = config["webhook-port"] || 8317;
    webhookHost = config["webhook-host"] || null;
    // The listener is bound before any device registers a watched pin, so its port is open
    // from the start.
    ensureListener();

    for (const entry of agentMap.values()) {
        try {
            baselines.set(entry.name, await agentFetch(entry, "/config/read") || {});
            console.log(`[GPIO] Read baseline config from ${entry.name} (${entry.ip}:${entry.port})`);
        } catch (e) {
            console.warn(`[GPIO] Could not read baseline from ${entry.name}: ${e.message}`);
            baselines.set(entry.name, {});
        }
    }
}

// The `/config/read` captured from each agent at startup, keyed by agent name. ctrlpi-matter.js's
// startup import walks it to find pins and sensors the config does not mention yet.
export function agentBaselines() {
    return baselines;
}

// The name of the agent a device lands on (see resolveAgent), or "" when there is none.
export function resolveAgentName(name) {
    const a = resolveAgent(name);
    return a ? a.name : "";
}

// A named agent, or for a device with no `agent`: the only agent, else the `default: true`
// one, else the first.
function resolveAgent(name) {
    if (name) return agentMap.get(name) || null;
    if (agentMap.size === 1) return agentMap.values().next().value;
    return defaultAgent;
}

function agentOrThrow(agentName) {
    const agent = agentMap.get(agentName);
    if (!agent) throw new Error(`agent '${agentName}' is not configured`);
    return agent;
}

// True when a pin's stored config already says what `want` asks for. Compared the way
// the agents store it: `watched` only ever as true, `max` only when nonzero, `pullup`
// only on inputs, so an unchanged pin is recognised as unchanged.
function pinMatches(stored, want) {
    if (!stored) return false;
    return Object.entries(want).every(([key, value]) => {
        const have = stored[key];
        switch (key) {
            case "watched": return (have === true) === (value === true);
            case "reversed": return (have === true) === (value === true);
            case "max": return Number(have || 0) === Number(value || 0);
            case "script": return (have || "") === (value || "");
            case "pullup": return want.type !== "input" || (have ?? "up") === value;
            default: return have === value;
        }
    });
}

// The `script` to push with a device's own GPIO: the device's script (already canonical), or an
// empty one to clear what the agent still has when the device has none. Nothing at all when
// neither applies, so an agent older than pin scripts never receives the field.
export function pinScriptToPush(wanted, stored) {
    if (wanted) return wanted;
    return stored && stored.script ? "" : undefined;
}

// Configure a pin by NUMBER, and only when the agent's stored config differs: re-sending an
// unchanged /gpio/config makes the agent re-claim the pin (the Pi closes and reopens the
// gpiozero device), which can glitch a relay, so a restart must not touch a pin that is
// already right. The stored config is the baseline from init(), refreshed by pushCallback().
// `reversed` is pushed for inputs and outputs alike: the agent owns the inversion, and the
// values on the wire (writes, reads, webhooks) are always logical.
export async function configurePin(agentName, gpioNumber, cfg) {
    const agent = agentOrThrow(agentName);
    const base = baselines.get(agentName) || {};
    if (!base.gpios) base.gpios = {};
    baselines.set(agentName, base);
    const stored = base.gpios[String(gpioNumber)];
    if (pinMatches(stored, cfg)) return stored;
    const result = await agentFetch(agent, `/gpio/config/${gpioNumber}`, { method: "POST", body: cfg });
    base.gpios[String(gpioNumber)] = { ...cfg, ...result };
    return result;
}

export async function readPin(agentName, gpioNumber) {
    const agent = agentOrThrow(agentName);
    return agentFetch(agent, `/gpio/read/${gpioNumber}`);
}

// Write a pin. `durationMs` asks the AGENT to revert the pin itself after that long, so a
// pulse survives this bridge restarting mid-pulse. The agent takes seconds.
export async function writePin(agentName, gpioNumber, value, durationMs) {
    const agent = agentOrThrow(agentName);
    const body = { value };
    if (durationMs && durationMs > 0) body.duration = durationMs / 1000;
    return agentFetch(agent, `/gpio/write/${gpioNumber}`, { method: "POST", body });
}

// ── Sensors (script readings over /sensor/read) ─────────────────────
// A sensor is a named reading the agent computes by running a script. It carries a value (a
// temperature, a humidity), so it is polled rather than sent as an event.

// Creates or updates a named sensor. `script` is "<file> [args...]", a bare filename in the
// agent's scripts/ folder; the agent validates it and runs it only from there.
export async function configureSensor(agentName, name, script) {
    const agent = agentOrThrow(agentName);
    return agentFetch(agent, `/sensor/config/${encodeURIComponent(name)}`, { method: "POST", body: { script } });
}

// Reads one sensor and returns its value, or null. /sensor/read/{name} nests the reading under
// the sensor's name, and the `field` path picks one value out of a multi-field reading. A
// reading not nested under the name is read as it is.
export async function readSensor(agentName, sensor, field = []) {
    const agent = agentMap.get(agentName);
    if (!agent) return null;
    try {
        const res = await agentFetch(agent, `/sensor/read/${encodeURIComponent(sensor)}`);
        let value = res;
        if (value && typeof value === "object") {
            if (sensor in value) value = value[sensor];
            else if (!field.length) value = Object.values(value)[0];
        }
        for (const f of field) value = (value && typeof value === "object") ? value[f] : undefined;
        if (value === undefined && field.length) {
            console.error(`[SENSOR] read ${sensor}.${field.join(".")}@${agentName} failed: no such field in the reading`);
            return null;
        }
        return value;
    } catch (e) {
        console.error(`[SENSOR] read ${sensor}@${agentName} failed: ${e.message}`);
        return null;
    }
}

// ── Events ───────────────────────────────────────────────────────────
// Watched pins have no push channel of their own: the agent POSTs every change to the
// URL in its `bridges.matter` field. Register the handler for one (agent, gpio).
// `checked: false` leaves the pin out of the pin check (a button: a value is not a press).
export function watchPin(agentName, gpioNumber, callback, { checked = true } = {}) {
    const key = `${agentName}:${gpioNumber}`;
    if (!watchRegistry.has(key)) watchRegistry.set(key, []);
    watchRegistry.get(key).push(callback);
    if (checked) {
        if (!checkRegistry.has(key)) checkRegistry.set(key, []);
        checkRegistry.get(key).push(callback);
    }
}

// ── Pin check ────────────────────────────────────────────────────────
// Every `pin-check` minutes one read of all pins per agent that is set up and reachable. A
// watched pin whose value differs from the last one seen (from an event, the read after setup or
// an earlier check) goes to its handlers as if its event had arrived: that event was missed.
const checkRegistry = new Map();   // "agent:gpio" -> callbacks the check feeds
const lastValues = new Map();      // "agent:gpio" -> last value seen

// The minutes between reads of every watched pin: `pin-check` (default 10, 0 = off, at most 1440).
export function pinCheckMinutes(config) {
    if (config["pin-check"] === undefined) return 10;
    const n = config["pin-check"];
    if (Number.isInteger(n) && n >= 0 && n <= 1440) return n;
    console.warn(`[CONFIG] "pin-check" must be whole minutes from 0 to 1440: using 10.`);
    return 10;
}

export async function readAllPins(agentName) {
    return agentFetch(agentOrThrow(agentName), "/gpio/read");
}

// The value of every checked pin as setup left it, the starting point for the checks.
export async function rememberPins(agentName) {
    try {
        for (const [gpio, pin] of Object.entries(await readAllPins(agentName) || {})) {
            const key = `${agentName}:${gpio}`;
            if (checkRegistry.has(key)) lastValues.set(key, Number(pin.value));
        }
    } catch {
        // the next setup or check fills it in
    }
}

export async function checkPins(agentName) {
    let pins;
    try {
        pins = await readAllPins(agentName) || {};
    } catch {
        return;   // a miss: reachability counts it
    }
    for (const [gpio, pin] of Object.entries(pins)) {
        const key = `${agentName}:${gpio}`;
        const cbs = checkRegistry.get(key);
        if (!cbs) continue;
        const value = Number(pin.value);
        const last = lastValues.get(key);
        lastValues.set(key, value);
        if (last === undefined || last === value) continue;
        console.log(`[GPIO] Pin check: ${agentName} GPIO ${gpio} is now ${value} (its event was missed)`);
        const event = { ...pin, agent: agentName, gpio: Number(gpio), value };
        for (const cb of cbs) {
            try { cb(event); } catch (e) { console.error(`[GPIO] Error handling a pin check: ${e.message}`); }
        }
    }
}

// Runs checkPins() every `minutes` for each named agent `ready(name)` allows and that is reachable.
export function startPinChecks(names, minutes, ready) {
    const timer = setInterval(() => {
        for (const name of names) {
            if (ready(name) && isReachable(name)) checkPins(name);
        }
    }, minutes * 60_000);
    timer.unref();
    return timer;
}

// Called with an agent's name when an event arrives from one of ours that never took our
// URL and key: ctrlpi-matter.js sets it up again (callback and pins).
let needsSetup = () => {};
export function onUnconfiguredAgent(fn) {
    needsSetup = fn;
}

// The host agents post events to: `webhook-host`, else this machine's LAN address now. Looked up on
// every push, so a bridge that started before the network came up gets its address by the next
// setup (every 2 minutes). With no address it throws, and the agent counts as not set up yet.
export async function callbackHost(lookup = detectLanIp) {
    const host = webhookHost || await lookup();
    if (!host) throw new Error("this host has no LAN address yet, so the agent would have nowhere to send events");
    return host;
}

// Points the agent's `bridges.matter` callback at our listener with a fresh key, then reads
// the config back: the agent counts as set up only when it echoes both (an agent older than
// 0.9.9 answers 200 and keeps neither). The read also refreshes the baseline its pins are
// compared against. Throws when the agent cannot be reached; returns false when it ignored
// the fields.
export async function pushCallback(agentName) {
    const agent = agentOrThrow(agentName);
    const url = `http://${await callbackHost()}:${webhookPort}/webhook?agent=${encodeURIComponent(agentName)}`;
    const bridgeKey = newBridgeKey();
    allowFor(agentName, bridgeKey);
    allowFor(agentName, agentKeys.get(agentName));
    await agentFetch(agent, "/config/update", {
        method: "POST",
        body: { bridges: { [CALLBACK_FIELD]: url, [CALLBACK_KEY_FIELD]: bridgeKey } },
    });
    const cfg = await agentFetch(agent, "/config/read") || {};
    baselines.set(agentName, cfg);
    if (cfg.bridges && cfg.bridges[CALLBACK_FIELD] === url && cfg.bridges[CALLBACK_KEY_FIELD] === bridgeKey) {
        agentKeys.set(agentName, bridgeKey);   // only now is it configured
        console.log(`[GPIO] ${agentName} ${CALLBACK_FIELD} → ${url} (keyed)`);
        return true;
    }
    console.error(`[GPIO] ${agentName} ignored ${CALLBACK_FIELD}/${CALLBACK_KEY_FIELD} (agent ${cfg.agent && cfg.agent.version ? `v${cfg.agent.version}` : "version unknown"}). ` +
                  `Input events will not arrive - upgrade the agent to 0.9.9 or newer.`);
    return false;
}

function ensureListener() {
    if (listener) return;
    listener = createServer((req, res) => {
        if (req.method !== "POST" || !req.url.startsWith("/webhook")) {
            res.writeHead(404); res.end(); return;
        }
        let raw = "";
        req.on("data", c => { raw += c; if (raw.length > 1e5) req.destroy(); });
        req.on("end", () => {
            let agentName = null, body = {};
            try {
                const u = new URL(req.url, "http://localhost");
                body = raw ? JSON.parse(raw) : {};
                agentName = u.searchParams.get("agent") || body.agent; // URL wins; body is fallback
            } catch (e) {
                console.error(`[GPIO] webhook parse error: ${e.message}`);
            }
            // An event is used only when it carries the key this process issued that agent.
            const expected = agentName ? agentKeys.get(agentName) : undefined;
            const given = req.headers["api-key"] || "";
            if (!acceptsKey(agentName, given, expected)) {
                if (!expected && agentMap.has(agentName)) {
                    // A known agent that has not taken our URL and key yet: refuse this event
                    // and set the agent up now. Its retry carries the new key.
                    console.warn(`[GPIO] Event from unconfigured agent '${agentName}' - configuring it now; its retry will land.`);
                    needsSetup(agentName);
                } else {
                    console.error(`[SECURITY] Cyber attack: rejected webhook POST from ${req.socket.remoteAddress || "unknown"} ` +
                                  `for agent '${agentName || "?"}' - ${given ? "wrong" : "no"} ${CALLBACK_KEY_FIELD}.`);
                }
                res.writeHead(401, { "Content-Type": "application/json" });
                res.end(`{"error":"unauthorized"}`);
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end("{}");
            noteAnswer(agentName);
            if (body.gpio == null) return;
            const event = { ...body, gpio: Number(body.gpio), value: Number(body.value) };
            lastValues.set(`${agentName}:${event.gpio}`, event.value);

            const cbs = watchRegistry.get(`${agentName}:${event.gpio}`);
            if (cbs) {
                for (const cb of cbs) cb(event);
            }
        });
    });
    listener.on("error", e => console.error(`[GPIO] webhook listener error: ${e.message}`));
    listener.listen(webhookPort, () => console.log(`[GPIO] Webhook listener on port ${webhookPort}`));
}

export function cleanup() {
    if (listener) {
        try { listener.close(); } catch { /* already closed */ }
    }
}

// Moves the agents in use to the addresses discovery found.
export function updateAgents(agents) {
    for (const a of agents) {
        const entry = agentMap.get(a.name);
        if (!entry || !a.ip) continue;
        entry.ip = a.ip;
        entry.port = a.port || entry.port;
        entry.found = false;
        if (a["api_key"] || a["api-key"]) entry.key = a["api_key"] || a["api-key"];
    }
}

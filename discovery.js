// Agent discovery.
//
// A sweep asks every address on the local /24 networks for its unauthenticated /hello (port
// 8314). It runs at startup and every `rescan` minutes: an agent answering from one address is
// added to the shared agent list, or moved there when it already has another address. An agent
// a device names that no sweep has found is looked up on demand: a sweep if one is due, then its
// name and <name>.local as a hostname. Two boards answering to one name are a [SECURITY] error:
// each extra board still on the default key is renamed <name>-<last octet> and given a random key.

import os from "os";
import dgram from "dgram";
import dns from "dns/promises";
import { randomUUID } from "crypto";

export const DEFAULT_PORT = 8314;
export const DEFAULT_AGENT_KEY = "your-secret-key";
// After an empty lookup, the next sweep waits MIN_SEARCH_INTERVAL; after FAILURES_BEFORE_BACKOFF
// empty sweeps in a row, LONG_SEARCH_INTERVAL.
export const MIN_SEARCH_INTERVAL = 2 * 60_000;
export const FAILURES_BEFORE_BACKOFF = 3;
export const LONG_SEARCH_INTERVAL = 30 * 60_000;
// A Zero 2 W or a Pico can take more than a second to answer /hello.
const SCAN_TIMEOUT = 1500;
// Hosts probed at once: a Pico serves one connection at a time.
const SCAN_BATCH = 48;

const nowStamp = () => new Date().toISOString().slice(0, 19).replace("T", " ");
const randomKey = () => randomUUID().replace(/-/g, "").slice(0, 24);
const isIPv4 = (s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s);

// This machine's LAN address: the one a UDP socket "connected" to 8.8.8.8 would use (no packet
// is sent), else the first active non-loopback IPv4 interface.
function primaryIp() {
    return new Promise((resolve) => {
        const s = dgram.createSocket("udp4");
        const done = (ip) => { try { s.close(); } catch { /* closed */ } resolve(ip); };
        const timer = setTimeout(() => done(null), 500);
        s.once("error", () => { clearTimeout(timer); done(null); });
        try {
            s.connect(80, "8.8.8.8", () => {
                clearTimeout(timer);
                let ip = null;
                try { ip = s.address().address; } catch { /* no route */ }
                done(ip && ip !== "0.0.0.0" && !ip.startsWith("127.") ? ip : null);
            });
        } catch {
            clearTimeout(timer);
            done(null);
        }
    });
}

// The /24 prefixes of this machine's networks, the primary one first.
async function localSubnets() {
    const prefix = (ip) => ip.split(".").slice(0, 3).join(".");
    const out = [];
    const primary = await primaryIp();
    if (primary) out.push(prefix(primary));
    for (const list of Object.values(os.networkInterfaces())) {
        for (const i of list || []) {
            if ((i.family === "IPv4" || i.family === 4) && !i.internal && i.address && !i.address.startsWith("127.") &&
                !i.address.startsWith("169.254.")) {
                if (!out.includes(prefix(i.address))) out.push(prefix(i.address));
            }
        }
    }
    return out;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = SCAN_TIMEOUT) {
    return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

// The name an address answers on /hello, or undefined.
async function hello(ip, port) {
    try {
        const r = await fetchWithTimeout(`http://${ip}:${port}/hello`);
        if (r.status !== 200) return undefined;
        const body = await r.json();
        return typeof body.name === "string" && body.name ? body.name : undefined;
    } catch {
        return undefined;
    }
}

async function acceptsKey(ip, port, key) {
    try {
        const r = await fetchWithTimeout(`http://${ip}:${port}/config/read`, { headers: { "Api-Key": key } }, 3000);
        return r.status === 200;
    } catch {
        return false;
    }
}

async function postConfig(ip, port, key, body) {
    const r = await fetchWithTimeout(`http://${ip}:${port}/config/update`, {
        method: "POST",
        headers: { "Api-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify(body),
    }, 5000);
    if (r.status !== 200) throw new Error(`/config/update returned ${r.status}`);
}

async function setKey(ip, port, currentKey, newKey) {
    await postConfig(ip, port, currentKey, { api_key: newKey });
    if (!(await acceptsKey(ip, port, newKey))) throw new Error("the new key was not accepted afterwards");
}

// The IPv4 addresses a hostname resolves to (DNS, or mDNS for a .local name).
async function lookup(host) {
    try {
        return (await dns.lookup(host, { family: 4, all: true })).map((r) => r.address);
    } catch {
        return [];
    }
}

const NETWORK = {
    subnets: localSubnets,
    hello,
    acceptsKey,
    rename: (ip, port, key, name) => postConfig(ip, port, key, { name }),
    setKey,
    lookup,
};

/**
 * Discovery for one bridge process. `agents` is the full shared agent list, changed in place;
 * `save(entry)` writes one agent to the shared file; `rescan` is the sweep interval in minutes,
 * 0 for none (hostname lookups still run). `network` replaces the network calls in the tests.
 */
export function createDiscovery({ agents, save, rescan = 60, network = {} }) {
    const net = { ...NETWORK, ...network };
    let lastSweep = 0;
    let failures = 0;
    let inFlight = null;
    let timer = null;

    const find = (name) => agents.find((a) => a.name === name);

    // Adds or updates one agent in the list and saves it.
    function record(entry) {
        let agent = find(entry.name);
        if (agent) Object.assign(agent, entry);
        else agents.push(agent = { ...entry });
        agent.updated_at = nowStamp();
        try {
            save(agent);
        } catch (e) {
            console.error(`[DISCOVERY] Could not save agent '${agent.name}': ${e.message}`);
        }
        return agent;
    }

    // Every board but the one to keep that still accepts the default key is renamed
    // <name>-<last octet> and re-keyed. The new identity is saved before the board is touched.
    async function resolveDuplicate(name, ips, port) {
        console.error(`[SECURITY] '${name}' is claimed by ${ips.length} addresses (${ips.join(", ")}) - possible cyber attack.`);
        const knownIp = find(name)?.ip;
        const keep = ips.includes(knownIp) ? knownIp : ips[0];
        for (const ip of ips.filter((a) => a !== keep)) {
            if (!(await net.acceptsKey(ip, port, DEFAULT_AGENT_KEY))) {
                console.error(`  ${ip} does not accept the default key - cannot rename it, leaving it as '${name}'.`);
                continue;
            }
            const newName = `${name}-${ip.split(".").pop()}`;
            try {
                record({ name: newName, ip, port, api_key: DEFAULT_AGENT_KEY });
                await net.rename(ip, port, DEFAULT_AGENT_KEY, newName);
                console.error(`  Renamed ${ip} to '${newName}'.`);
            } catch (e) {
                console.error(`  Could not rename ${ip} (${e.message}).`);
                continue;
            }
            const key = randomKey();
            try {
                record({ name: newName, ip, port, api_key: key });
                await net.setKey(ip, port, DEFAULT_AGENT_KEY, key);
                console.error(`  Rotated the key on ${ip}.`);
            } catch (e) {
                // A lost answer can mean the key did change: keep the default on file only if
                // the board still accepts it.
                if (await net.acceptsKey(ip, port, DEFAULT_AGENT_KEY)) record({ name: newName, ip, port, api_key: DEFAULT_AGENT_KEY });
                console.error(`  Could not rotate the key on ${ip} (${e.message}).`);
            }
        }
    }

    // Asks every address on the local /24 networks for /hello and applies the answers. Returns
    // the agents that were added or moved. Callers during a sweep share it.
    async function sweep(port = DEFAULT_PORT) {
        if (inFlight) return inFlight;
        inFlight = (async () => {
            const found = new Map();
            const subnets = await net.subnets();
            if (!subnets.length) console.warn("[DISCOVERY] No local network found to sweep.");
            for (const prefix of subnets) {
                for (let start = 1; start <= 254; start += SCAN_BATCH) {
                    const batch = [];
                    for (let i = start; i < start + SCAN_BATCH && i <= 254; i++) {
                        const ip = `${prefix}.${i}`;
                        batch.push(net.hello(ip, port).then((name) => {
                            if (name) found.set(name, [...(found.get(name) || []), ip]);
                        }));
                    }
                    await Promise.all(batch);
                }
            }
            lastSweep = Date.now();
            failures = found.size ? 0 : failures + 1;

            const changed = [];
            for (const [name, ips] of found) {
                if (ips.length > 1) {
                    await resolveDuplicate(name, ips, port);
                    continue;
                }
                const ip = ips[0];
                const known = find(name);
                if (known && known.ip === ip) continue;
                console.log(known?.ip
                    ? `[DISCOVERY] '${name}' moved ${known.ip} -> ${ip}.`
                    : `[DISCOVERY] Found '${name}' at ${ip}.`);
                changed.push(record(known ? { name, ip } : { name, ip, port }));
            }
            return changed;
        })().finally(() => { inFlight = null; });
        return inFlight;
    }

    // The name as a hostname (and <name>.local), kept only when that address answers /hello
    // with the same name.
    async function resolveHostname(name, port) {
        if (isIPv4(name)) return name;
        for (const host of [name, `${name}.local`]) {
            for (const ip of await net.lookup(host)) {
                if ((await net.hello(ip, port)) === name) {
                    record({ name, ip, port });
                    return ip;
                }
            }
        }
        return undefined;
    }

    // The address of an agent that has none on file, or undefined.
    async function locate(name, port = DEFAULT_PORT) {
        if (rescan > 0) {
            const wait = failures >= FAILURES_BEFORE_BACKOFF ? LONG_SEARCH_INTERVAL : MIN_SEARCH_INTERVAL;
            if (inFlight || lastSweep === 0 || Date.now() - lastSweep >= wait) await sweep(port);
            const ip = find(name)?.ip;
            if (ip) return ip;
        }
        const ip = await resolveHostname(name, port);
        if (!ip) {
            console.error(`[DISCOVERY] Agent '${name}' was not found on the network` +
                (rescan > 0 ? "." : " (sweeps are off, rescan is 0)."));
        }
        return ip;
    }

    // Sweeps every `rescan` minutes and passes what changed to `onChange`.
    function start(onChange) {
        if (rescan <= 0 || timer) return;
        timer = setInterval(() => {
            sweep()
                .then((changed) => { if (changed.length) onChange(changed); })
                .catch((e) => console.error(`[DISCOVERY] Sweep failed: ${e.message}`));
        }, rescan * 60_000);
        timer.unref();
    }

    return { sweep, locate, start };
}

// discovery.js with a fake network: sweeps, moves, duplicates and lookups by hostname.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDiscovery, DEFAULT_AGENT_KEY } from "../discovery.js";

// A fake network on 10.0.0.0/24: `boards` maps an address to { name, key }.
function fakeNetwork(boards, hosts = {}) {
    const calls = { sweeps: 0, renamed: [], keyed: [] };
    const net = {
        subnets: async () => { calls.sweeps++; return ["10.0.0"]; },
        hello: async (ip) => boards[ip]?.name,
        acceptsKey: async (ip, port, key) => boards[ip]?.key === key,
        rename: async (ip, port, key, name) => { calls.renamed.push([ip, name]); boards[ip].name = name; },
        setKey: async (ip, port, current, key) => { calls.keyed.push(ip); boards[ip].key = key; },
        lookup: async (host) => hosts[host] || [],
    };
    return { net, calls };
}

function setup({ agents = [], boards = {}, hosts = {}, rescan = 60 } = {}) {
    const saved = [];
    const { net, calls } = fakeNetwork(boards, hosts);
    const d = createDiscovery({ agents, save: (a) => saved.push({ ...a }), rescan, network: net });
    return { d, agents, saved, calls, boards };
}

test("a sweep adds an agent it finds and saves it", async () => {
    const { d, agents, saved } = setup({ boards: { "10.0.0.5": { name: "pi5", key: "k" } } });
    const changed = await d.sweep();
    assert.equal(changed.length, 1);
    assert.deepEqual([agents[0].name, agents[0].ip, agents[0].port], ["pi5", "10.0.0.5", 8314]);
    assert.equal(saved.length, 1);
    assert.match(saved[0].updated_at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
});

test("a sweep moves an agent that changed address and keeps its key", async () => {
    const { d, agents } = setup({
        agents: [{ name: "pico", ip: "10.0.0.9", port: 8314, api_key: "mine" }],
        boards: { "10.0.0.20": { name: "pico", key: "mine" } },
    });
    const changed = await d.sweep();
    assert.equal(changed.length, 1);
    assert.equal(agents[0].ip, "10.0.0.20");
    assert.equal(agents[0].api_key, "mine");
});

test("an agent already at its address is not saved again", async () => {
    const { d, saved } = setup({
        agents: [{ name: "pi5", ip: "10.0.0.5", port: 8314 }],
        boards: { "10.0.0.5": { name: "pi5", key: "k" } },
    });
    assert.equal((await d.sweep()).length, 0);
    assert.equal(saved.length, 0);
});

test("a duplicate on the default key is renamed <name>-<octet> and re-keyed; the known one stays", async () => {
    const { d, agents, calls, boards } = setup({
        agents: [{ name: "pi5", ip: "10.0.0.5", port: 8314, api_key: "mine" }],
        boards: {
            "10.0.0.5": { name: "pi5", key: "mine" },
            "10.0.0.7": { name: "pi5", key: DEFAULT_AGENT_KEY },
        },
    });
    await d.sweep();
    assert.deepEqual(calls.renamed, [["10.0.0.7", "pi5-7"]]);
    assert.deepEqual(calls.keyed, ["10.0.0.7"]);
    const extra = agents.find((a) => a.name === "pi5-7");
    assert.equal(extra.ip, "10.0.0.7");
    assert.equal(extra.api_key, boards["10.0.0.7"].key);
    assert.notEqual(extra.api_key, DEFAULT_AGENT_KEY);
    assert.equal(agents.find((a) => a.name === "pi5").ip, "10.0.0.5");
});

test("a duplicate not on the default key is left alone", async () => {
    const { d, agents, calls } = setup({
        agents: [{ name: "pi5", ip: "10.0.0.5", port: 8314 }],
        boards: {
            "10.0.0.5": { name: "pi5", key: "a" },
            "10.0.0.7": { name: "pi5", key: "b" },
        },
    });
    await d.sweep();
    assert.equal(calls.renamed.length, 0);
    assert.equal(agents.length, 1);
});

test("with sweeps off, locate finds an agent by <name>.local only when /hello gives the same name", async () => {
    const { d, agents, calls } = setup({
        rescan: 0,
        agents: [{ name: "pico", ip: null, port: 8314 }],
        boards: { "10.0.0.30": { name: "pico", key: "k" }, "10.0.0.31": { name: "other", key: "k" } },
        hosts: { "pico.local": ["10.0.0.30"], "ghost.local": ["10.0.0.31"] },
    });
    assert.equal(await d.locate("pico"), "10.0.0.30");
    assert.equal(agents[0].ip, "10.0.0.30");
    assert.equal(await d.locate("ghost"), undefined);
    assert.equal(calls.sweeps, 0);
});

test("a dotted IPv4 name is its own address", async () => {
    const { d } = setup({ rescan: 0 });
    assert.equal(await d.locate("10.0.0.40"), "10.0.0.40");
});

test("locate sweeps once, then waits before sweeping again", async () => {
    const { d, calls } = setup({ boards: { "10.0.0.5": { name: "pi5", key: "k" } } });
    assert.equal(await d.locate("pi5"), "10.0.0.5");
    assert.equal(await d.locate("missing"), undefined);
    assert.equal(calls.sweeps, 1);
});

test("callers during a sweep share it", async () => {
    const { d, calls } = setup({ boards: { "10.0.0.5": { name: "pi5", key: "k" } } });
    await Promise.all([d.sweep(), d.sweep(), d.locate("pi5")]);
    assert.equal(calls.sweeps, 1);
});

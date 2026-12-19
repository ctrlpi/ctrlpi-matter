// Reachability (agent-api.js): misses, answers and the periodic /hello; the reachable flag each
// endpoint shows (accessories.js setReachable).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as gpio from "../agent-api.js";

const freePort = () => new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const waitFor = async (ok, ms = 3000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 10))) if (ok()) return;
    throw new Error("timed out");
};

test("an agent that stops answering is unreachable after two misses, and reachable again when it answers", async () => {
    const agentPort = await freePort(), hookPort = await freePort();
    await gpio.init({ agents: [{ name: "pi9", ip: "127.0.0.1", port: agentPort }], "webhook-port": hookPort });
    const changes = [];
    gpio.onReachability((name, up) => changes.push([name, up]));
    const timer = gpio.startHealthChecks(["pi9"], 30);
    await waitFor(() => changes.length === 1);
    assert.deepEqual(changes, [["pi9", false]]);
    assert.equal(gpio.isReachable("pi9"), false);
    const agent = createServer((req, res) => res.end("{\"name\":\"pi9\"}")).listen(agentPort, "127.0.0.1");
    await waitFor(() => changes.length === 2);
    assert.deepEqual(changes[1], ["pi9", true]);
    clearInterval(timer);
    agent.close();
    gpio.cleanup();
});

test("an agent that could not be set up is unreachable at once", () => {
    gpio.markUnreachable("pi8");
    assert.equal(gpio.isReachable("pi8"), false);
});

test("setReachable sets the reachable flag on every endpoint of a device", async () => {
    const { buildDevice } = await import("../accessories.js");
    const lawn = buildDevice({ name: "Lawn", device: "irrigation", agent: "local", zones: [{ gpio: 4 }, { gpio: 5 }] }, {});
    const pushed = [];
    lawn.endpoints = { a: "A", b: "B" };
    lawn.push = (state, endpoint) => pushed.push([endpoint, state.bridgedDeviceBasicInformation.reachable]);
    lawn.setReachable(false);
    assert.deepEqual(pushed, [["A", false], ["B", false]]);
});

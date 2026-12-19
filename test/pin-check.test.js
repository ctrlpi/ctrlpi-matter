// The pin check (agent-api.js): every `pin-check` minutes one read of all pins per agent, and a
// watched pin whose value changed since the last one seen goes to its handlers (its event was
// missed). Buttons are left out, an unchanged pin does nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as gpio from "../agent-api.js";

const freePort = () => new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

test("a changed pin goes to its handlers once, an unchanged pin and a button never", async () => {
    const pins = { 5: 0, 6: 0, 7: 1 };
    const agentPort = await freePort(), hookPort = await freePort();
    const agent = createServer((req, res) => {
        const all = Object.fromEntries(Object.entries(pins).map(([g, v]) => [g, { gpio: Number(g), value: v, type: "input" }]));
        res.end(JSON.stringify(all));
    }).listen(agentPort, "127.0.0.1");
    await gpio.init({ agents: [{ name: "pi5", ip: "127.0.0.1", port: agentPort }], "webhook-port": hookPort });
    const seen = [];
    gpio.watchPin("pi5", 5, (e) => seen.push(["contact", e.gpio, e.value]));
    gpio.watchPin("pi5", 6, (e) => seen.push(["button", e.gpio, e.value]), { checked: false });
    gpio.watchPin("pi5", 7, (e) => seen.push(["switch", e.gpio, e.value]));
    await gpio.rememberPins("pi5");
    await gpio.checkPins("pi5");
    assert.deepEqual(seen, [], "nothing changed since setup");
    pins[5] = 1; pins[6] = 1;
    await gpio.checkPins("pi5");
    assert.deepEqual(seen, [["contact", 5, 1]], "the changed pin, not the button");
    await gpio.checkPins("pi5");
    assert.equal(seen.length, 1, "a value is reported once");
    agent.close();
    gpio.cleanup();
});

test("pin-check is whole minutes from 0 to 1440, default 10", () => {
    assert.equal(gpio.pinCheckMinutes({}), 10);
    assert.equal(gpio.pinCheckMinutes({ "pin-check": 0 }), 0);
    assert.equal(gpio.pinCheckMinutes({ "pin-check": 30 }), 30);
    assert.equal(gpio.pinCheckMinutes({ "pin-check": 2000 }), 10);
    assert.equal(gpio.pinCheckMinutes({ "pin-check": 1.5 }), 10);
    assert.equal(gpio.pinCheckMinutes({ "pin-check": "5" }), 10);
});

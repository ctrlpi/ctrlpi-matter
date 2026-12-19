// A new callback key (agent-api.js pushCallback): for 60 s both the previous key and the new one
// are accepted, so an event queued with the old key, or sent with the new one before the bridge
// read it back, is not refused; then each is forgotten.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import * as gpio from "../agent-api.js";

const freePort = () => new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// An agent that stores the bridges block and echoes it, like a real one.
function fakeAgent(port) {
    let bridges = {};
    return createServer((req, res) => {
        let raw = "";
        req.on("data", c => { raw += c; });
        req.on("end", () => {
            if (req.url === "/config/update") bridges = { ...bridges, ...JSON.parse(raw).bridges };
            res.end(JSON.stringify({ bridges, gpios: {} }));
        });
    }).listen(port, "127.0.0.1");
}

test("the previous and the new key are both accepted after a push, a wrong one never", async () => {
    const agentPort = await freePort(), hookPort = await freePort();
    const agent = fakeAgent(agentPort);
    await gpio.init({ agents: [{ name: "pi7", ip: "127.0.0.1", port: agentPort }], "webhook-port": hookPort, "webhook-host": "127.0.0.1" });
    const keys = [];
    for (let i = 0; i < 2; i++) {
        await gpio.pushCallback("pi7");
        const cfg = await (await fetch(`http://127.0.0.1:${agentPort}/config/read`)).json();
        keys.push(Object.entries(cfg.bridges).find(([k]) => k.endsWith("_key"))[1]);
    }
    assert.notEqual(keys[0], keys[1]);
    assert.ok(gpio.acceptsKey("pi7", keys[1]), "the new key");
    assert.ok(gpio.acceptsKey("pi7", keys[0]), "the previous key, within 60 s");
    assert.ok(!gpio.acceptsKey("pi7", "AAAAAAAAAAAA"), "a wrong key");
    assert.ok(!gpio.acceptsKey("pi7", ""), "no key");
    agent.close();
    gpio.cleanup();
});

test("a grace key is forgotten when its time is up", async () => {
    gpio.allowFor("pi6", "OldKey123456", 30);
    assert.ok(gpio.acceptsKey("pi6", "OldKey123456"));
    await new Promise(r => setTimeout(r, 60));
    assert.ok(!gpio.acceptsKey("pi6", "OldKey123456"));
});

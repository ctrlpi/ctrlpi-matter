// The host the agents post events to (agent-api.js callbackHost): this machine's LAN address,
// looked up on every push, and never 127.0.0.1 when there is none.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callbackHost } from "../agent-api.js";

test("the LAN address found now is the callback host", async () => {
    assert.equal(await callbackHost(async () => "192.168.68.20"), "192.168.68.20");
});

test("with no LAN address yet the push fails instead of using 127.0.0.1", async () => {
    await assert.rejects(callbackHost(async () => null), /no LAN address yet/);
});

test("each push looks the address up again", async () => {
    let calls = 0;
    const lookup = async () => (++calls === 1 ? null : "10.0.0.7");
    await assert.rejects(callbackHost(lookup));
    assert.equal(await callbackHost(lookup), "10.0.0.7");
});

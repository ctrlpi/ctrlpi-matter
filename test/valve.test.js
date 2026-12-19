// The valve handler (accessories.js ValveDevice): the run time goes to the agent as `duration`,
// and a latching valve takes its starting position from its position sensor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDevice } from "../accessories.js";

// A handler whose agent calls are recorded instead of sent; `pins` are the levels reads return.
function make(device, pins = {}) {
    const valve = buildDevice({ name: "Tap", device: "valve", gpio: 5, agent: "local", ...device }, {});
    const calls = { writes: [], pushed: [] };
    valve.configurePin = async () => ({});
    valve.readPin = async (pin) => ({ gpio: pin, value: pins[pin] ?? 0 });
    valve.writePin = async (pin, value, durationMs) => { calls.writes.push([pin, value, durationMs]); };
    valve.push = (state) => { calls.pushed.push(state); };
    return { valve, calls };
}

test("opening a timed valve sends the run time to the agent as duration", async () => {
    const { valve, calls } = make({ valveDuration: 2 });
    await valve.setActive(true, 120);
    clearTimeout(valve.closeTimer);
    assert.deepEqual(calls.writes, [[5, 1, 120_000]]);
});

test("a normally open valve opens with a timed 0", async () => {
    const { valve, calls } = make({ valveType: 1 });
    await valve.setActive(true, 60);
    clearTimeout(valve.closeTimer);
    assert.deepEqual(calls.writes, [[5, 0, 60_000]]);
});

test("no run time and closing send no duration", async () => {
    const { valve, calls } = make({});
    await valve.setActive(true, 0);
    await valve.setActive(false);
    assert.deepEqual(calls.writes, [[5, 1, undefined], [5, 0, undefined]]);
});

test("a latching valve with a position sensor starts where the sensor says", async () => {
    const { valve, calls } = make({ valveType: 2, closeGpio: 6, inUseGpio: 7 }, { 7: 1 });
    await valve.configureAgent();
    const state = calls.pushed.at(-1).valveConfigurationAndControl;
    assert.equal(valve.active, true);
    assert.equal(state.targetState, state.currentState);
    assert.deepEqual(calls.writes, [], "nothing is pulsed at startup");
});

test("a latching valve follows its position sensor after startup, including when moved by hand", async () => {
    const { valve, calls } = make({ valveType: 2, closeGpio: 6, inUseGpio: 7 }, { 7: 1 });
    await valve.configureAgent();
    valve.onEvent({ gpio: 7, value: 0 });
    assert.equal(valve.active, false);
    valve.onEvent({ gpio: 7, value: 1 });
    assert.equal(valve.active, true);
    assert.deepEqual(calls.writes, [], "following the sensor writes nothing");
});

test("an open valve given a new run is closed first, so the agent's revert ends closed", async () => {
    const { valve, calls } = make({ valveDuration: 2 });
    await valve.setActive(true, 120);
    calls.writes.length = 0;
    await valve.setActive(true, 120);
    clearTimeout(valve.closeTimer);
    assert.deepEqual(calls.writes, [[5, 0, undefined], [5, 1, 120_000]]);
});

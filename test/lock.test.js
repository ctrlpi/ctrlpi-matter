// The lock handler (accessories.js LockDevice): a fail-safe maglock with no locked sensor
// starts from its held pin instead of being assumed locked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DoorLock } from "@matter/main/clusters";
import { buildDevice } from "../accessories.js";

// A handler whose agent calls are recorded instead of sent; `pins` are the levels reads return.
function make(device, pins = {}) {
    const lock = buildDevice({ name: "Door", device: "lock", gpio: 10, agent: "local", ...device }, {});
    const calls = { writes: [], pushed: [] };
    lock.configurePin = async () => ({});
    lock.readPin = async (pin) => ({ gpio: pin, value: pins[pin] ?? 0 });
    lock.writePin = async (...args) => { calls.writes.push(args); };
    lock.push = (state) => { calls.pushed.push(state); };
    return { lock, calls };
}
const shown = (calls) => calls.pushed.at(-1).doorLock.lockState;

test("a maglock whose pin is 0 (unpowered) starts unlocked, and nothing is written", async () => {
    const { lock, calls } = make({ lockType: 1 }, { 10: 0 });
    await lock.configureAgent();
    assert.equal(shown(calls), DoorLock.LockState.Unlocked);
    assert.deepEqual(calls.writes, []);
});

test("a maglock whose pin is 1 starts locked", async () => {
    const { lock, calls } = make({ lockType: 1 }, { 10: 1 });
    await lock.configureAgent();
    assert.equal(shown(calls), DoorLock.LockState.Locked);
});

test("a maglock whose pin cannot be read is assumed locked", async () => {
    const { lock, calls } = make({ lockType: 1 });
    lock.readPin = async () => { throw new Error("offline"); };
    await lock.configureAgent();
    assert.equal(shown(calls), DoorLock.LockState.Locked);
});

test("a fail-secure lock with its pin at 0 is still assumed locked", async () => {
    const { lock, calls } = make({ lockType: 0 }, { 10: 0 });
    await lock.configureAgent();
    assert.equal(shown(calls), DoorLock.LockState.Locked);
});

test("a maglock with no locked sensor watches its pin and follows it", async () => {
    const { lock, calls } = make({ lockType: 1 }, { 10: 1 });
    const configs = [];
    lock.configurePin = async (pin, cfg) => { configs.push([pin, cfg]); return {}; };
    await lock.configureAgent();
    assert.equal(configs.find(([pin]) => pin === 10)[1].watched, true);
    assert.ok(lock.watchedPins().includes(10));
    lock.onEvent({ gpio: 10, value: 0 });
    assert.equal(shown(calls), DoorLock.LockState.Unlocked);
    lock.onEvent({ gpio: 10, value: 1 });
    assert.equal(shown(calls), DoorLock.LockState.Locked);
    assert.deepEqual(calls.writes, []);
});

test("a maglock with a locked sensor does not watch its pin", () => {
    const { lock } = make({ lockType: 1, lockedSensor: 13 });
    assert.ok(!lock.watchedPins().includes(10));
});

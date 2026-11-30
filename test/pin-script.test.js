// The pin script of a device: its rules in validation.js and what is pushed to the agent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateConfiguration, pinScriptError, canonicalPinScript } from "../validation.js";
import { pinScriptToPush } from "../agent-api.js";

const resolve = () => "local";
const outlet = (extra = {}) => ({ name: "Relay", device: "outlet", gpio: 19, ...extra });

test("a pin script is stored in the agents' form: no space after the prefix, single spaces", () => {
    const [device] = validateConfiguration([outlet({ script: "On:   relay.sh   fast " })], resolve);
    assert.equal(device.script, "on:relay.sh fast");
    assert.equal(canonicalPinScript("OFF: relay.sh"), "off:relay.sh");
    assert.equal(canonicalPinScript("relay.sh 1"), "relay.sh 1");
    assert.equal(canonicalPinScript("  "), "");
});

test("a bad pin script skips the device with the reason", () => {
    for (const bad of ["../x.sh", "sub/x.sh", ".hidden", "relay.sh a-b", "on:", "off: ", "a".repeat(33)]) {
        assert.ok(pinScriptError(bad), bad);
        assert.deepEqual(validateConfiguration([outlet({ script: bad })], resolve), [], bad);
    }
    assert.equal(pinScriptError(""), undefined);
});

test("an empty script means none, and a device without its own gpio ignores the field", () => {
    const [empty] = validateConfiguration([outlet({ script: "  " })], resolve);
    assert.ok(!("script" in empty));
    const [irrigation] = validateConfiguration([{ name: "Lawn", device: "irrigation", script: "relay.sh", zones: [{ gpio: 4 }] }], resolve);
    assert.ok(!("script" in irrigation));
});

test("on a measured device `script` stays the sensor script", () => {
    const [temp] = validateConfiguration([{ name: "Attic", device: "temperature", script: "cpu-temp.sh" }], resolve);
    assert.equal(temp.script, "cpu-temp.sh");
});

test("what is pushed: the device's script, a clear only when the agent still has one, else nothing", () => {
    assert.equal(pinScriptToPush("on:relay.sh", undefined), "on:relay.sh");
    assert.equal(pinScriptToPush(undefined, { script: "off:old.sh" }), "");
    assert.equal(pinScriptToPush(undefined, { type: "output" }), undefined);
    assert.equal(pinScriptToPush(undefined, undefined), undefined);
});

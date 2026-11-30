// The button handler (accessories.js ButtonDevice): single, double and long press.
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { buildDevice } from "../accessories.js";

const SINGLE = "single press", DOUBLE = "double press", LONG = "long press";
const make = () => buildDevice({ name: "Bell", device: "button", gpio: 21, agent: "local" }, {});
let button;

// The lone-tap rule on the button handler alone, on a fake clock: the ESP32 and Pico agents
// send the pin value when the webhook goes out, so a quick tap can arrive as a lone 0,
// often repeated about 1.3 s later.
let presses = [];
const at = (ms) => mock.timers.tick(ms);
const send = (value) => button.onEvent({ gpio: 21, value });

beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
    button = make();
    button.done = function (_, label) {
        clearTimeout(this.windowTimer);
        this.pressedAt = undefined;
        presses.push(typeof label === "string" ? label : _);
    };
    presses = [];
});
afterEach(() => mock.timers.reset());

test("a 1 and its 0 are one single press, as before", () => {
    send(1); at(300); send(0); at(3000);
    assert.deepEqual(presses, [SINGLE]);
});

test("a lone 0 is a tap: single press at 3 s", () => {
    send(0); at(2999);
    assert.deepEqual(presses, []);
    at(1);
    assert.deepEqual(presses, [SINGLE]);
});

test("a lone 0 repeated 1.3 s later is one single press", () => {
    send(0); at(1300); send(0); at(1700);
    assert.deepEqual(presses, [SINGLE]);
});

test("a repeated 0 right after a long press fires nothing", () => {
    send(1); at(2500); send(0); at(1300); send(0); at(3000);
    assert.deepEqual(presses, [LONG]);
});

test("a lone 0 then a 1 within 3 s is a double press", () => {
    send(0); at(500); send(1);
    assert.deepEqual(presses, [DOUBLE]);
});

test("two lone 0s more than 2 s apart within the window are a double press", () => {
    send(0); at(2100); send(0);
    assert.deepEqual(presses, [DOUBLE]);
});

test("a 0 after a 1 held past 3 s is its release, not a new tap", () => {
    send(1); at(3200); send(0); at(3200);
    assert.deepEqual(presses, [SINGLE]);
});

test("a Pi double press (1, 0, 1, 0) is one double press", () => {
    send(1); at(150); send(0); at(250); send(1); at(150); send(0); at(3200);
    assert.deepEqual(presses, [DOUBLE]);
});


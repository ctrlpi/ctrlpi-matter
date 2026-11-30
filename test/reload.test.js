// reload.js: restarting under pm2, systemd or nothing, and restarting on a saved config change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const RELOAD = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "reload.js")).href;
const QUIET = 600;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A stand-in for ctrlpi-matter.js: "watch" watches the file, "restart" restarts at once. A copy started
// by restartBridge() (GEN=1) writes its own arguments to `out` and exits.
const HARNESS = `
import { readFileSync, writeFileSync } from "fs";
const [mode, file, out] = process.argv.slice(2);
const { watchConfig, restartBridge, configText } = await import(${JSON.stringify(RELOAD)});
if (process.env.GEN === "1") {
    writeFileSync(out, JSON.stringify(process.argv.slice(2)));
    process.exit(0);
}
if (mode === "watch") {
    const running = configText(JSON.parse(readFileSync(file, "utf-8")));
    watchConfig(file, () => running);
    setInterval(() => {}, 1000);
    console.log("ready");
} else {
    process.env.GEN = "1";
    console.log("returned " + restartBridge("test"));
    setTimeout(() => process.exit(3), 1000);
}
`;

const dir = mkdtempSync(path.join(tmpdir(), "ctrlpi-reload-"));
const harness = path.join(dir, "harness.mjs");
writeFileSync(harness, HARNESS);
test.after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function run(mode, { env = {}, args = [] } = {}) {
    const file = path.join(dir, `config-${++n}.json`);
    const out = path.join(dir, `out-${n}.json`);
    writeFileSync(file, JSON.stringify({ name: "Test", devices: [{ name: "A", gpio: 1 }] }, null, 4));
    const base = { ...process.env, CTRLPI_RELOAD_QUIET_MS: String(QUIET) };
    delete base.pm_id;
    delete base.INVOCATION_ID;
    delete base.GEN;
    const child = spawn(process.execPath, [harness, mode, file, out, ...args], { env: { ...base, ...env } });
    const proc = { child, file, out, stdout: "", stderr: "", code: undefined };
    child.stdout.on("data", (d) => { proc.stdout += d; });
    child.stderr.on("data", (d) => { proc.stderr += d; });
    proc.exited = new Promise((r) => child.on("exit", (code) => { proc.code = code; proc.exitedAt = Date.now(); r(code); }));
    proc.ready = (async () => { while (!proc.stdout.includes("ready") && proc.code === undefined) await sleep(20); await sleep(200); })();
    return proc;
}
const stop = async (proc) => { if (proc.code === undefined) { proc.child.kill(); await proc.exited; } };

test("a changed, valid config restarts once it has stayed unchanged for the quiet period", async () => {
    const proc = run("watch", { env: { pm_id: "0" } });
    await proc.ready;
    writeFileSync(proc.file, JSON.stringify({ name: "Test", devices: [{ name: "A", gpio: 1, device: "switch" }] }));
    await sleep(QUIET / 2);
    writeFileSync(proc.file, JSON.stringify({ name: "Test", devices: [{ name: "A", gpio: 1, device: "outlet" }] }));
    const lastSave = Date.now();
    const code = await Promise.race([proc.exited, sleep(QUIET * 6).then(() => "timeout")]);
    await stop(proc);
    assert.equal(code, 0, proc.stdout + proc.stderr);
    assert.match(proc.stdout, /\[RESTART\] config-\d+\.json changed, restarting/);
    assert.ok(proc.exitedAt - lastSave >= QUIET, `restarted ${proc.exitedAt - lastSave} ms after the last save`);
});

for (const [what, content, message] of [
    ["the same config, only reformatted", JSON.stringify({ name: "Test", devices: [{ name: "A", gpio: 1 }] }), null],
    ["invalid JSON", '{ "name": "Test", ', /cannot be loaded/],
    ["JSON that is not an object", "[1, 2]", /not a JSON object/],
]) {
    test(`${what} does not restart`, async () => {
        const proc = run("watch", { env: { pm_id: "0" } });
        await proc.ready;
        writeFileSync(proc.file, content);
        await sleep(QUIET * 3);
        const running = proc.code === undefined;
        await stop(proc);
        assert.ok(running, `exited with ${proc.code}: ${proc.stdout}${proc.stderr}`);
        assert.doesNotMatch(proc.stdout, /\[RESTART\]/);
        if (message) assert.match(proc.stderr, message);
    });
}

test("under pm2 a restart only exits, so pm2 starts the one new copy", async () => {
    const proc = run("restart", { env: { pm_id: "4" } });
    assert.equal(await proc.exited, 0);
    assert.equal(existsSync(proc.out), false, "a second copy was started");
});

test("under systemd a restart exits non-zero, so Restart=on-failure starts it again", async () => {
    const proc = run("restart", { env: { INVOCATION_ID: "abc" } });
    assert.equal(await proc.exited, 1);
    assert.equal(existsSync(proc.out), false, "a second copy was started");
});

test("with no supervisor a restart starts a new copy, without -c", async () => {
    const proc = run("restart", { args: ["-c", "--storage-clear", "--no-scan"] });
    assert.equal(await proc.exited, 0);
    for (let i = 0; i < 100 && !existsSync(proc.out); i++) await sleep(50);
    const args = JSON.parse(readFileSync(proc.out, "utf-8"));
    assert.ok(args.includes("--no-scan"), JSON.stringify(args));
    assert.ok(!args.includes("-c") && !args.includes("--storage-clear"), JSON.stringify(args));
});

test("under pm2 a bridge started with -c does not restart, which would clear the pairing again", async () => {
    const proc = run("restart", { env: { pm_id: "4" }, args: ["-c"] });
    assert.equal(await proc.exited, 3);
    assert.match(proc.stdout, /returned false/);
    assert.match(proc.stderr, /started with -c under pm2/);
});

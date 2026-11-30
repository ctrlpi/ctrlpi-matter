// Restarting the bridge, and restarting it when its own config file changes.
import { watchFile, readFileSync } from "fs";
import { spawn } from "child_process";
import path from "path";

// How long a changed config must stay unchanged before it is loaded, and how often its size and
// save time are checked (one stat call, the file is not read). The environment override is for
// the tests only.
const QUIET_MS = Number(process.env.CTRLPI_RELOAD_QUIET_MS) || 20_000;
const POLL_MS = Math.min(5_000, QUIET_MS);

// The flags that clear the pairing. A restart never passes them on.
const CLEAR_FLAGS = ["-c", "--storage-clear"];

// pm2 and systemd start the process again once it exits; anything else needs a new copy.
export function supervisor() {
    if (process.env.pm_id !== undefined) return "pm2";
    if (process.env.INVOCATION_ID) return "systemd";
    return null;
}

// Restarts this process. Under pm2 it only exits (a new copy here as well would leave two
// bridges on the same ports); under systemd it exits non-zero, so `Restart=on-failure` starts
// it again. Returns false, and does nothing, when a supervisor would pass -c again and clear
// the pairing.
export function restartBridge(reason, cleanup) {
    const by = supervisor();
    if (by && process.argv.slice(2).some((a) => CLEAR_FLAGS.includes(a))) {
        console.warn(`[RESTART] ${reason}, but not restarting: this bridge was started with -c under ${by}, ` +
            `which would clear the pairing again. Restart it by hand without -c.`);
        return false;
    }
    console.log(`[RESTART] ${reason}, restarting`);
    try { cleanup?.(); } catch { /* exiting anyway */ }
    if (by === "pm2") process.exit(0);
    if (by === "systemd") process.exit(1);
    const args = process.argv.slice(1).filter((a) => !CLEAR_FLAGS.includes(a));
    spawn(process.argv[0], args, { detached: true, stdio: "inherit" }).unref();
    process.exit(0);
}

// The config as compared: parsed and written back, so spacing and indentation do not count.
export const configText = (config) => JSON.stringify(config);

// Restarts the bridge once `file` has been saved and then left unchanged for QUIET_MS, and only
// when it is a valid JSON object that differs from `running()`, the running config's text.
export function watchConfig(file, running, cleanup) {
    let timer = null;
    const check = () => {
        let config;
        try {
            config = JSON.parse(readFileSync(file, "utf-8"));
        } catch (e) {
            console.warn(`[CONFIG] ${path.basename(file)} changed but cannot be loaded (${e.message}), not reloading`);
            return;
        }
        if (!config || typeof config !== "object" || Array.isArray(config)) {
            console.warn(`[CONFIG] ${path.basename(file)} changed but is not a JSON object, not reloading`);
            return;
        }
        if (configText(config) === running()) return;
        restartBridge(`${path.basename(file)} changed`, cleanup);
    };
    watchFile(file, { interval: POLL_MS }, (cur, prev) => {
        if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size) return;
        clearTimeout(timer);
        timer = setTimeout(check, QUIET_MS);
    }).unref();
}

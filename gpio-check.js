// REST client to the gpio-api agent behind the bridge. Used for the independent
// hardware verification (read a pin raw and compare) and for driving the wired
// GPIO 6 → 13 loopback that exercises the bridge's input path.

export class AgentClient {
    constructor({ ip, port, key }) {
        this.base = `http://${ip}:${port}`;
        this.key = key || "";
    }

    async #req(path, { method = "GET", body } = {}) {
        const headers = { "Api-Key": this.key };
        const opts = { method, headers, signal: AbortSignal.timeout(5000) };
        if (body !== undefined) {
            headers["Content-Type"] = "application/json";
            opts.body = JSON.stringify(body);
        }
        const res = await fetch(this.base + path, opts);
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(`${res.status} ${path} ${text}`.trim());
        }
        return res.json().catch(() => ({}));
    }

    readConfig() { return this.#req("/config/read"); }
    loadConfig(cfg) { return this.#req("/config/load", { method: "POST", body: cfg }); }
    configPin(gpio, body) { return this.#req(`/gpio/config/${gpio}`, { method: "POST", body }); }
    writePin(gpio, value) { return this.#req(`/gpio/write/${gpio}`, { method: "POST", body: { value } }); }

    // Raw pin value as the agent reports it (pins are configured non-reversed by the bridge).
    async readPin(gpio) {
        const info = await this.#req(`/gpio/read/${gpio}`);
        console.log(`[RAW READ ${gpio}]`, info);
        // The PHYSICAL level, which is what expectedRaw() describes. A reversed output
        // has value (logical) and level (physical) differ - the bridges now configure
        // `reversed` on the agent itself, so reading `value` here would report the
        // logical state and every reversed-relay assertion would invert. `level` is
        // omitted when it carries no extra information, hence the fallback.
        return info.level ?? info.value ?? null;
    }

    // Named script sensors. The bridge polls these over /sensor/read/{name} for its
    // sensor-backed devices; the tests point one at a fixture script to make the
    // reading deterministic. `script` is a bare filename in the agent's scripts/ folder.
    // No remove() counterpart: restoring the captured config at the end of the run
    // puts back the original `sensors` map, which drops whatever the tests added.
    configSensor(name, script) {
        return this.#req(`/sensor/config/${name}`, { method: "POST", body: { script } });
    }
}

// The raw value the agent should hold for a logical on/off, given the device's reversed and
// relay flags.
export function expectedRaw(logical, device) {
    const reversed = device.reversed === true || (device.relay === true && device.reversed === undefined);
    return reversed ? (logical ? 0 : 1) : (logical ? 1 : 0);
}

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import "@matter/nodejs"; // registers Node platform (storage/network/crypto) into Environment.default
import { CommissioningController } from "@project-chip/matter.js";
import { Environment, StorageService } from "@matter/general";
import { ControllerCommissioningFlow, NodeDiscoveryType, PeerSet } from "@matter/main/protocol";
import { ManualPairingCodeCodec } from "@matter/types";
import { GeneralCommissioning, BridgedDeviceBasicInformation } from "@matter/types/clusters";

// Thin wrapper around matter.js's high-level controller. Commissions a remote
// matter bridge (e.g. ctrlpi-matter on a Raspberry Pi) over the LAN and
// exposes its bridged endpoints + cluster clients.
export class MatterController {
    constructor() {
        this.storageDir = mkdtempSync(join(tmpdir(), "matter-ctrl-"));
        this.env = new Environment("ctrlpi-matter-tester", Environment.default);
        this.env.vars.set("storage.path", this.storageDir);
        this.controller = null;
        this.node = null;
        this.nodeId = null;
    }

    async start() {
        this.env.get(StorageService);
        this.controller = new CommissioningController({
            environment: { environment: this.env, id: "ctrlpi-matter-tester" },
            autoConnect: false,
            adminFabricLabel: "ctrlpi-matter-tester",
        });
        await this.controller.start();
    }

    // Commission via a manual pairing code; returns a fully-initialized PairedNode.
    // A couple of retries smooths over slow mDNS propagation on busy networks.
    async commission(manualPairingCode, { retries = 3, retryDelayMs = 3000, knownAddress } = {}) {
        const { shortDiscriminator, passcode } = ManualPairingCodeCodec.decode(manualPairingCode);
        // Complete the real CASE handshake at the supplied address before the
        // standard flow continues. Local tests need no multicast rediscovery.
        const peers = this.controller.node.env.get(PeerSet);
        const commissioningFlowImpl = knownAddress ? class extends ControllerCommissioningFlow {
            constructor(interaction, ca, fabric, options, transitionToCase) {
                super(interaction, ca, fabric, options, async (address, concurrent) => {
                    await peers.connect(address, {
                        operationalAddress: knownAddress,
                        discoveryOptions: { discoveryType: NodeDiscoveryType.None },
                    });
                    return transitionToCase(address, concurrent);
                });
            }
        } : undefined;
        const options = {
            commissioning: {
                regulatoryLocation: GeneralCommissioning.RegulatoryLocationType.IndoorOutdoor,
                regulatoryCountryCode: "XX",
            },
            discovery: {
                identifierData: { shortDiscriminator },
                knownAddress,
                discoveryCapabilities: { ble: false, onIpNetwork: true },
            },
            passcode,
        };

        let lastErr;
        for (let attempt = 1; attempt <= retries; attempt++) {
            try {
                this.nodeId = await this.controller.commissionNode(options, { commissioningFlowImpl });
                break;
            } catch (e) {
                lastErr = e;
                if (!/No device discovered/.test(e.message) || attempt === retries) throw e;
                await new Promise(r => setTimeout(r, retryDelayMs));
            }
        }
        if (this.nodeId === undefined || this.nodeId === null) throw lastErr;

        this.node = await this.controller.getNode(this.nodeId);
        if (!this.node.initialized) await this.node.events.initializedFromRemote;
        return this.node;
    }

    // All endpoints, flattened (bridged devices are children of the aggregator).
    endpoints() {
        const out = [];
        const walk = ep => { out.push(ep); for (const c of ep.getChildEndpoints()) walk(c); };
        for (const ep of this.node.getDevices()) walk(ep);
        return out;
    }

    // Only the bridged device endpoints (those carrying BridgedDeviceBasicInformation).
    bridgedEndpoints() {
        return this.endpoints().filter(ep => ep.getClusterClient(BridgedDeviceBasicInformation.Cluster));
    }

    // Find a bridged endpoint by its nodeLabel (the device's name in config.json).
    async endpointByLabel(label) {
        for (const ep of this.bridgedEndpoints()) {
            const basic = ep.getClusterClient(BridgedDeviceBasicInformation.Cluster);
            try {
                if ((await basic.getNodeLabelAttribute()) === label) return ep;
            } catch { /* skip */ }
        }
        return undefined;
    }

    // Remove the bridge from our test fabric so the next run starts clean.
    async decommission() {
        try {
            if (this.nodeId != null) await this.controller.removeNode(this.nodeId, true);
        } catch { /* device may be unreachable; ignore */ }
    }

    async close() {
        await this.decommission();
        try { if (this.controller) await this.controller.close(); } catch { /* ignore */ }
        try { rmSync(this.storageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
}

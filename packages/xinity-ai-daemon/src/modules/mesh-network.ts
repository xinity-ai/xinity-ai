import { networkInterfaces } from "node:os";
import { inSubnet, type MeshEndpoint, type MeshHealth, type MeshPeer } from "common-env";

import { config } from "../config";
import { rootLogger } from "../logger";
import { reportMesh } from "./tether-client";

const log = rootLogger.child({ name: "mesh" });

const MESH_ROUND_MS = 25_000;

let peers: MeshPeer[] = [];

function meshAddressOn(network: string): string | null {
  const candidates = Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? [])
      .filter((address) => address.family === "IPv4" && !address.internal)
      .map((address) => ({ name, address: address.address })),
  );
  const isOnNetwork = network.includes("/")
    ? (candidate: { address: string }) => inSubnet(candidate.address, network)
    : (candidate: { name: string }) => candidate.name === network;
  return candidates.find(isOnNetwork)?.address ?? null;
}

// Read on every call, since the network's interface can come up after the daemon starts.
function meshEndpoint(): MeshEndpoint | null {
  if (!config.mesh) {
    return null;
  }
  const address = meshAddressOn(config.mesh.network);
  return address ? { address, probePort: config.mesh.probePort } : null;
}

export function meshHealth(): MeshHealth | undefined {
  if (!config.mesh) {
    return undefined;
  }
  return { network: config.mesh.network, address: meshEndpoint()?.address ?? null };
}

function setPeers(next: MeshPeer[]): void {
  if (!Bun.deepEquals(next, peers)) {
    log.info({ peers: next.map(({ nodeId, address }) => ({ nodeId, address })) }, "Mesh peers changed");
  }
  peers = next;
}

export function startMesh(nodeId: string): () => void {
  let timer: Timer | undefined;
  let stopped = false;
  const round = async () => {
    const answer = await reportMesh({ nodeId, endpoint: meshEndpoint(), reachable: [] });
    if (answer) {
      setPeers(answer.peers);
    }
    // A node outside the mesh reports once, so a membership from an earlier config does not outlive it.
    if (!stopped && (config.mesh || !answer)) {
      timer = setTimeout(() => void round(), MESH_ROUND_MS);
    }
  };
  void round();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

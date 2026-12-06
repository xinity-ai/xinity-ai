import type { Server } from "bun";
import { networkInterfaces } from "node:os";
import { inSubnet, type MeshEndpoint, type MeshHealth, type MeshPeer } from "common-env";

import { config } from "../config";
import { rootLogger } from "../logger";
import { probeAnswerer, probePeer } from "./mesh-probe";
import { signPayloadAsNode } from "./statekeeper";
import { reportMesh } from "./tether-client";

const log = rootLogger.child({ name: "mesh" });

const MESH_ROUND_MS = 25_000;
const MISSES_BEFORE_LOST = 3;

let peers: MeshPeer[] = [];
let misses = new Map<string, number>();
let listener: { endpoint: MeshEndpoint; server: Server<undefined> } | null = null;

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

function listenFor(nodeId: string, endpoint: MeshEndpoint | null): void {
  if (Bun.deepEquals(endpoint, listener?.endpoint ?? null)) {
    return;
  }
  void listener?.server.stop(true);
  listener = null;
  if (!endpoint) {
    return;
  }
  try {
    const server = Bun.serve({ hostname: endpoint.address, port: endpoint.probePort, fetch: probeAnswerer(nodeId, signPayloadAsNode) });
    listener = { endpoint, server };
    log.info(endpoint, "Answering mesh probes");
  } catch (err) {
    log.error({ err, ...endpoint }, "Cannot answer mesh probes");
  }
}

async function probePeers(nodeId: string): Promise<string[]> {
  const results = await Promise.all(peers.map(async (peer) => ({ peer, reached: await probePeer(nodeId, peer) })));
  const previous = misses;
  misses = new Map(results.map(({ peer, reached }) => [peer.nodeId, reached ? 0 : (previous.get(peer.nodeId) ?? MISSES_BEFORE_LOST) + 1]));
  for (const { peer } of results) {
    if (misses.get(peer.nodeId) === MISSES_BEFORE_LOST) {
      log.warn({ nodeId: peer.nodeId, address: peer.address }, "Lost mesh peer");
    }
  }
  return [...misses].filter(([, missed]) => missed < MISSES_BEFORE_LOST).map(([peerId]) => peerId);
}

export function startMesh(nodeId: string): () => void {
  let timer: Timer | undefined;
  let stopped = false;
  const round = async () => {
    const endpoint = meshEndpoint();
    listenFor(nodeId, endpoint);
    const reachable = endpoint ? await probePeers(nodeId) : [];
    const answer = await reportMesh({ nodeId, endpoint, reachable });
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
    listenFor(nodeId, null);
  };
}

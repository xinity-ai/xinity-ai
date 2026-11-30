import { networkInterfaces } from "node:os";
import { inSubnet, type MeshHealth } from "common-env";

import { config } from "../config";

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
export function meshHealth(): MeshHealth | undefined {
  if (!config.mesh) {
    return undefined;
  }
  return { network: config.mesh.network, address: meshAddressOn(config.mesh.network) };
}

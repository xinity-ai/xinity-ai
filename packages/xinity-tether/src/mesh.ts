import { aiNodeT, and, eq, nodeIsLive, nodeMeshLinkT, notInArray, sql } from "common-db";
import type { MeshEndpoint, MeshPeer, UnsignedMeshReport } from "common-env";
import { getDB } from "./db";

// Every write to ai_node invalidates the gateway's routing cache, so an unchanged endpoint is left alone.
async function writeEndpoint(nodeId: string, endpoint: MeshEndpoint | null): Promise<void> {
  await getDB()
    .update(aiNodeT)
    .set({ mesh: endpoint })
    .where(sql`
        ${aiNodeT.id} = ${nodeId} 
      AND 
        ${aiNodeT.mesh} IS DISTINCT FROM ${endpoint && JSON.stringify(endpoint)}::jsonb
      `);
}

async function readMembers(): Promise<MeshPeer[]> {
  const rows = await getDB()
    .select({ nodeId: aiNodeT.id, mesh: aiNodeT.mesh, publicKey: aiNodeT.publicKey })
    .from(aiNodeT)
    .where(sql`${aiNodeT.mesh} IS NOT NULL AND ${aiNodeT.publicKey} IS NOT NULL AND ${nodeIsLive}`);
  return rows.map(({ nodeId, mesh, publicKey }) => ({ nodeId, publicKey: publicKey!, ...mesh! }));
}

async function writeReachable(nodeId: string, reachable: string[]): Promise<void> {
  await getDB().transaction(async (tx) => {
    await tx.delete(nodeMeshLinkT).where(and(eq(nodeMeshLinkT.nodeId, nodeId), notInArray(nodeMeshLinkT.peerId, reachable)));
    if (reachable.length > 0) {
      await tx.insert(nodeMeshLinkT).values(reachable.map((peerId) => ({ nodeId, peerId }))).onConflictDoNothing();
    }
  });
}

export async function recordMeshReport({ nodeId, endpoint, reachable }: UnsignedMeshReport): Promise<MeshPeer[]> {
  await writeEndpoint(nodeId, endpoint);
  const members = endpoint ? await readMembers() : [];
  const peers = members.filter((member) => member.nodeId !== nodeId);
  const peerIds = new Set(peers.map((peer) => peer.nodeId));
  await writeReachable(nodeId, reachable.filter((peerId) => peerIds.has(peerId)));
  return peers;
}

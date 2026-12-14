import { z } from "zod";

export const MESH_TRAFFIC_WARNING =
  "Traffic between mesh members is neither authenticated nor encrypted. Engines serving a model across nodes trust whatever arrives on their ports, "
  + "so anyone who can reach them can run code on this node. Only name a private network.";

export const MESH_DOCS_URL = "https://github.com/xinity-ai/xinity-ai/blob/main/docs/features/daemon.md#mesh";

export const DEFAULT_MESH_PROBE_PORT = 29401;

export const meshHealthSchema = z.object({
  network: z.string(),
  address: z.string().nullable(),
});
export type MeshHealth = z.infer<typeof meshHealthSchema>;

const meshLinkSchema = z.object({
  nodeIds: z.tuple([z.string(), z.string()]),
  mutual: z.boolean(),
});

const meshMemberSchema = z.object({
  nodeId: z.string(),
  address: z.string(),
});
type MeshMember = z.infer<typeof meshMemberSchema>;

export const meshOverviewSchema = z.object({
  members: z.array(meshMemberSchema),
  links: z.array(meshLinkSchema),
  meshes: z.array(z.object({ nodeIds: z.array(z.string()) })),
});
export type MeshOverview = z.infer<typeof meshOverviewSchema>;

type Reach = { nodeId: string; peerId: string };

// Bron-Kerbosch with pivoting.
function maximalCliques(neighbours: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const cliques: string[][] = [];
  const extend = (clique: string[], candidates: Set<string>, excluded: Set<string>) => {
    if (candidates.size === 0 && excluded.size === 0) {
      cliques.push(clique);
      return;
    }
    const coverage = (node: string) => [...candidates].filter((candidate) => neighbours.get(node)!.has(candidate)).length;
    const pivot = [...candidates, ...excluded].reduce((best, node) => (coverage(node) > coverage(best) ? node : best));
    for (const node of [...candidates].filter((candidate) => !neighbours.get(pivot)!.has(candidate))) {
      const near = neighbours.get(node)!;
      extend([...clique, node], new Set([...candidates].filter((c) => near.has(c))), new Set([...excluded].filter((c) => near.has(c))));
      candidates.delete(node);
      excluded.add(node);
    }
  };
  extend([], new Set(neighbours.keys()), new Set());
  return cliques;
}

export function deriveMeshOverview(meshMembers: readonly MeshMember[], reaches: readonly Reach[]): MeshOverview {
  const members = new Set(meshMembers.map(({ nodeId }) => nodeId));
  const reached = new Set(
    reaches
      .filter(({ nodeId, peerId }) => nodeId !== peerId && members.has(nodeId) && members.has(peerId))
      .map(({ nodeId, peerId }) => `${nodeId} ${peerId}`),
  );

  const links = new Map<string, z.infer<typeof meshLinkSchema>>();
  const neighbours = new Map([...members].map((id) => [id, new Set<string>()]));
  for (const key of reached) {
    const [a, b] = key.split(" ") as [string, string];
    const mutual = reached.has(`${b} ${a}`);
    const nodeIds: [string, string] = a < b ? [a, b] : [b, a];
    links.set(nodeIds.join(" "), { nodeIds, mutual });
    if (mutual) {
      neighbours.get(a)!.add(b);
    }
  }

  return {
    members: meshMembers.toSorted((a, b) => a.nodeId.localeCompare(b.nodeId)),
    links: [...links.values()],
    meshes: maximalCliques(neighbours)
      .filter((clique) => clique.length > 1)
      .map((clique) => ({ nodeIds: clique.sort() })),
  };
}

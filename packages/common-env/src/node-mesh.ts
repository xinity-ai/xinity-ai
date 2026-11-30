import { z } from "zod";

export const MESH_TRAFFIC_WARNING =
  "Traffic between mesh members is neither authenticated nor encrypted. Engines serving a model across nodes trust whatever arrives on their ports, "
  + "so anyone who can reach them can run code on this node. Only name a private network.";

export const DEFAULT_MESH_PROBE_PORT = 29401;

export const meshHealthSchema = z.object({
  network: z.string(),
  address: z.string().nullable(),
});
export type MeshHealth = z.infer<typeof meshHealthSchema>;

import type { EgressPolicy } from "common-env/egress-policy";
import type { LayoutServerLoad } from "./$types";
import { config } from "$lib/server/config";
import { buildClusterOverview, type ClusterOverview } from "$lib/server/orpc/procedures/cluster.procedure";

const emptyCluster: ClusterOverview = {
  maxNodeFreeCapacity: 0,
  availableDrivers: [],
  nodeFreeCapacities: [],
  nodeCapabilities: [],
  modelCompatibility: {},
  licensedVram: null,
};

export const load: LayoutServerLoad = async ({ parent, depends }) => {
  depends("resource:cluster");
  const { session } = await parent();
  const egress: EgressPolicy = { mode: config.egress.mode(), allowedOrigins: config.egress.allowedOrigins() };
  if (!session.activeOrganizationId) {
    return { cluster: emptyCluster, egress };
  }
  return { cluster: await buildClusterOverview(), egress };
};

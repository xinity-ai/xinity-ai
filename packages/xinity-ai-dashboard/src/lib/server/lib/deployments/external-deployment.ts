import { deploymentExternalT, deploymentT, externalOfDeployment, inArray } from "common-db";
import { getDB } from "$lib/server/db";
import type { DeploymentOutput } from "$lib/orpc/dtos/model.dto";
import type { DashboardDeploymentType } from "./deployment-types";

async function read(entries: Parameters<DashboardDeploymentType["read"]>[0]): Promise<DeploymentOutput[]> {
  const rows = await getDB().select().from(deploymentT)
    .innerJoin(deploymentExternalT, externalOfDeployment)
    .where(inArray(deploymentT.id, entries.map(({ id }) => id)));
  return rows.map(({ deployment, deployment_external }) => ({
    ...deployment,
    type: "external",
    external: {
      connection: deployment_external.connection,
      model: deployment_external.model,
      metadata: deployment_external.metadata,
      balancing: deployment_external.balancing,
    },
  }));
}

/** Nothing of an external deployment runs on the cluster, so it never needs capacity. */
export const externalDeployment: DashboardDeploymentType = {
  read,
  withStatus: read,
  requirements: async () => ({}),
  reviewUpdate: async () => ({}),
  update: async () => {},
};

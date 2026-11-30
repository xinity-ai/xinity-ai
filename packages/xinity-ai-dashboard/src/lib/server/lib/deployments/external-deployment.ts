import { deploymentExternalT, deploymentT, externalOfDeployment, inArray, sql } from "common-db";
import { egressAllowed } from "common-env";
import { getDB } from "$lib/server/db";
import { config } from "$lib/server/config";
import type { DeploymentOutput, ExternalDeploymentInput } from "$lib/orpc/dtos/model.dto";
import type { DashboardDeploymentType, Transaction, UpdateReview } from "./deployment-types";
import { hasChanges } from "./managed-deployment";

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

/** Why the egress policy keeps requests from going to this URL, or null when it lets them. */
export function egressRefusal(baseUrl: string): string | null {
  const policy = { mode: config.egress.mode(), allowedOrigins: config.egress.allowedOrigins() };
  return egressAllowed(policy, baseUrl)
    ? null
    : `The instance's egress policy does not allow requests to ${new URL(baseUrl).origin}. An instance admin decides which destinations are allowed.`;
}

export async function createExternal(tx: Transaction, input: ExternalDeploymentInput): Promise<string> {
  const [external] = await tx.insert(deploymentExternalT).values(input).returning({ id: deploymentExternalT.id });
  if (!external) {
    throw new Error("Insert into deploymentExternalT returned no row");
  }
  return external.id;
}

/** Nothing of an external deployment runs on the cluster, so it never needs capacity. */
export const externalDeployment: DashboardDeploymentType = {
  read,
  withStatus: read,
  requirements: async () => ({}),

  async reviewUpdate(_entry, input): Promise<UpdateReview> {
    const connection = input.external?.connection;
    const refusal = connection ? egressRefusal(connection.baseUrl) : null;
    return refusal === null ? {} : { rejected: refusal };
  },

  async update(tx, entry, input) {
    if (!entry.externalId || !hasChanges(input.external)) {
      return;
    }
    await tx.update(deploymentExternalT).set(input.external).where(sql`${deploymentExternalT.id} = ${entry.externalId}`);
  },
};

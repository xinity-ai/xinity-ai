import { deploymentExternalT, deploymentT, externalOfDeployment, inArray, sql, type Deployment } from "common-db";
import { egressAllowed } from "common-env";
import { getDB } from "$lib/server/db";
import { config } from "$lib/server/config";
import type { DeploymentOutput, DeploymentStatus, ExternalDeploymentInput } from "$lib/orpc/dtos/model.dto";
import { credentialHealth, discardCredentials, type CredentialHealth } from "./external-credentials";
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
    : `The instance's egress policy does not allow requests to ${new URL(baseUrl).origin}.`;
}

export async function createExternal(tx: Transaction, input: ExternalDeploymentInput): Promise<string> {
  const [external] = await tx.insert(deploymentExternalT).values(input).returning({ id: deploymentExternalT.id });
  if (!external) {
    throw new Error("Insert into deploymentExternalT returned no row");
  }
  return external.id;
}

const KIND_IS_FIXED = "An external deployment keeps the API it was created with. Create a new deployment for another one.";

const NO_USABLE_KEY ="The endpoint refuses every key right now, or no key can be read.";

// A deployment without credentials sends requests without authentication, so it never runs out of keys.
function externalStatus(baseUrl: string, { live, usable }: CredentialHealth): DeploymentStatus {
  const settled = { progress: null, wanted: [] };
  const refusal = egressRefusal(baseUrl);
  if (refusal !== null) {
    return { ...settled, phase: "blocked", error: refusal };
  }
  if (live > 0 && usable === 0) {
    return { ...settled, phase: "down", error: NO_USABLE_KEY };
  }
  return { ...settled, phase: usable < live ? "partial" : "ready", error: null };
}

async function withStatus(entries: Deployment[]): Promise<DeploymentOutput[]> {
  const externalIdOf = new Map(entries.flatMap(({ id, externalId }) => (externalId ? [[id, externalId] as const] : [])));
  const [deployments, health] = await Promise.all([read(entries), credentialHealth([...externalIdOf.values()])]);
  return deployments.map((deployment) => {
    const counts = health.get(externalIdOf.get(deployment.id) ?? "");
    return deployment.type === "external" && counts
      ? { ...deployment, status: externalStatus(deployment.external.connection.baseUrl, counts) }
      : deployment;
  });
}

/** Nothing of an external deployment runs on the cluster, so it never needs capacity. */
export const externalDeployment: DashboardDeploymentType = {
  read,
  withStatus,
  requirements: async () => ({}),

  async reviewUpdate(entry, input): Promise<UpdateReview> {
    const connection = input.external?.connection;
    if (!connection || !entry.externalId) {
      return {};
    }
    const [stored] = await getDB().select({ connection: deploymentExternalT.connection }).from(deploymentExternalT)
      .where(sql`${deploymentExternalT.id} = ${entry.externalId}`);
    if (stored && stored.connection.kind !== connection.kind) {
      return { rejected: KIND_IS_FIXED };
    }
    const refusal = egressRefusal(connection.baseUrl);
    return refusal === null ? {} : { rejected: refusal };
  },

  async update(tx, entry, input) {
    if (!entry.externalId || !hasChanges(input.external)) {
      return;
    }
    const baseUrl = input.external.connection?.baseUrl;
    if (baseUrl !== undefined) {
      const [stored] = await tx.select({ connection: deploymentExternalT.connection }).from(deploymentExternalT)
        .where(sql`${deploymentExternalT.id} = ${entry.externalId}`);
      if (stored && new URL(stored.connection.baseUrl).origin !== new URL(baseUrl).origin) {
        await discardCredentials(tx, entry.externalId);
      }
    }
    await tx.update(deploymentExternalT).set(input.external).where(sql`${deploymentExternalT.id} = ${entry.externalId}`);
  },
};

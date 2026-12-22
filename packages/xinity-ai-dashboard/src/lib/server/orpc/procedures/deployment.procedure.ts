import { rootOs, withOrganization, requirePermission, auditMiddleware } from "../root";
import { inArray, sql, deploymentT, deploymentCanaryT, modelInstallationT, modelInstallationStateT, canaryOfDeployment, installationOfDeployment, stateOfInstallation, type Deployment } from "common-db";
import z from "zod";
import { CanaryMemberInputDto, CanaryReplicasDto, DeploymentDto, ExternalCredentialDto, ExternalCredentialInputDto,MIN_CANARY_REPLICAS, RolloutDto, DeploymentInputDto, DeploymentUpdateDto, KvCacheSizeDto, ManagedDeploymentInputDto, ProgressDto, ReplicasDto, type CanaryMemberInput, type DeploymentUpdate, type ManagedDeploymentInput } from "$lib/orpc/dtos/model.dto";
import { getDB } from "$lib/server/db";
import { previewPlacement, syncDeployedModels, type Shortfall } from "$lib/server/lib/deployments/orchestration";
import { SHORTFALL_REASON_CODES, type ShortfallReason } from "$lib/server/lib/deployments/shortfall-reasons";
import { requirementsForCanaries, requirementsForDeployments, requirementsForManaged, type CanaryMemberPlan, type DeploymentPlan, type ManagedPlan, type ModelRequirementTable } from "$lib/server/lib/deployments/requirements";
import { byType, DASHBOARD_DEPLOYMENT_TYPES, type Transaction } from "$lib/server/lib/deployments/deployment-types";
import { createLegacy, migrateLegacy } from "$lib/server/lib/deployments/legacy-deployment";
import { modelTypeMismatch } from "$lib/server/lib/deployments/canary-deployment";
import { installationOwnersOf, uninstallOwnedBy } from "$lib/server/lib/deployments/deployment-reads";
import { reviewRollout } from "$lib/server/lib/deployments/rollouts";
import { createManaged } from "$lib/server/lib/deployments/managed-deployment";
import { createExternal, egressRefusal } from "$lib/server/lib/deployments/external-deployment";
import { addCredential, addCredentials, listCredentials, relabelCredential, removeCredential } from "$lib/server/lib/deployments/external-credentials";
import { DEPLOYMENT_TYPES, deploymentSettingsSchema, FOOTPRINT_PART_MEMORY, type FootprintPart, type FootprintPartKind } from "common-env";
import { resolveSchedulable } from "$lib/server/lib/models/model-catalog";
import { rootLogger } from "$lib/server/logging";
import { findOrgName } from "$lib/server/lib/org-queries";
import { notifyOrgMembers } from "$lib/server/notifications/notification.service";
import { NotificationType } from "$lib/server/notifications/events";
import { config } from "$lib/server/config";
import { formatGb, handleVariant, type VariantHandlers } from "$lib/util";
const log = rootLogger.child({ name: "deployment.orpc" });

const tags = ["Deployment"];
const SuccessDto = z.object({ success: z.literal(true) });
const successObject = { success: true } as const;

async function assertModelsInCatalog(
  specifiers: string[],
  errors: { BAD_REQUEST: (opts: { message: string }) => Error },
): Promise<void> {
  const statuses = await Promise.all(
    specifiers.map(async (specifier) => ({ specifier, resolution: await resolveSchedulable(specifier, null) })),
  );
  const missing = statuses.find((s) => s.resolution.status === "not_found");
  if (missing) {
    throw errors.BAD_REQUEST({ message: `Model "${missing.specifier}" was not found in the model catalog` });
  }
}

export const LegacyDraftDto = z.object({
  specifier: z.string().trim(),
  earlySpecifier: z.string().trim().nullish(),
  replicas: ReplicasDto.default(1),
  progress: ProgressDto.default(100),
  kvCacheSize: KvCacheSizeDto.nullish(),
  earlyKvCacheSize: KvCacheSizeDto.nullish(),
  preferredDriver: z.enum(["ollama", "vllm"]).nullish(),
  settings: deploymentSettingsSchema.optional(),
});

const CapacityCheckInput = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("legacy"),
    deploymentId: z.uuid().optional().describe("The deployment this draft changes. Its replicas that the draft keeps stay where they run"),
    legacy: LegacyDraftDto,
  }),
  z.object({
    type: z.literal("managed"),
    deploymentId: z.uuid().optional().describe("The deployment this draft changes. Its replicas that the draft keeps stay where they run"),
    managed: ManagedDeploymentInputDto,
  }),
  z.object({
    type: z.literal("canary"),
    deploymentId: z.uuid().optional().describe("The deployment this draft changes. Its replicas that the draft keeps stay where they run"),
    canary: z.object({
      replicas: CanaryReplicasDto.default(MIN_CANARY_REPLICAS),
      progress: ProgressDto.default(0),
      from: CanaryMemberInputDto,
      to: CanaryMemberInputDto,
    }),
  }),
]);

const FootprintPartDto = z.object({
  part: z.enum(Object.keys(FOOTPRINT_PART_MEMORY) as [FootprintPartKind, ...FootprintPartKind[]]),
  memory: z.enum(["gpu", "host"]),
  gb: z.number(),
});

const withMemory = (parts: FootprintPart[]) => parts.map(({ part, gb }) => ({ part, memory: FOOTPRINT_PART_MEMORY[part], gb }));

const PlannedMachineDto = z.object({
  machineName: z.string().describe("Name of the machine"),
  cards: z.number().describe("Cards the replica would use on this machine"),
  gpuGb: z.number().describe("GPU memory in GB the replica would occupy on this machine, over all its cards"),
  hostGb: z.number().describe("Host memory in GB the replica would occupy on this machine"),
  sharedMemory: z.boolean().describe("Whether host and GPU memory are one pool on this machine, so host parts count against its free memory"),
  parts: z.array(FootprintPartDto).describe("What the replica's memory on this machine consists of"),
});

const PlannedReplicaDto = z.object({
  specifier: z.string(),
  running: z.boolean().describe("Whether the replica already runs and stays where it is. Running across machines, or on a catalog entry that changed since, its machines carry no memory breakdown"),
  machines: z.array(PlannedMachineDto).describe("The machines the replica would run on, the one serving it first"),
});

const CapacityShortfallDto = z.object({
  specifier: z.string(),
  machines: z.number().describe("Machines one replica spans"),
  perMachine: z.array(z.object({
    machineName: z.string(),
    neededGb: z.number().describe("Memory in GB the replica would take on this machine, charged as this machine counts memory"),
    freeGb: z.number().describe("Memory in GB free on this machine now"),
    sharedMemory: z.boolean().describe("Whether host and GPU memory are one pool on this machine, so host parts count against its free memory"),
    parts: z.array(FootprintPartDto).describe("What the needed memory on this machine consists of"),
  })).describe("Each machine that could run the model, the one closest to fitting first"),
});

export const CapacityCheckOutput = z.object({
  deployable: z.boolean(),
  reason: z.string().optional(),
  reasonCode: z.enum(SHORTFALL_REASON_CODES).optional().describe("What keeps replicas from being placed, as `reason` says in words"),
  waiting: z.number().describe("Replicas that would not be placed now and wait for room"),
  replicas: z.array(PlannedReplicaDto).describe("Where each replica would be placed now, as the scheduler would place it"),
  shortfall: CapacityShortfallDto.optional().describe("What a model that does not fit needs, against what is free"),
});

export type CapacityCheckResult = z.infer<typeof CapacityCheckOutput>;
export type CapacityShortfall = z.infer<typeof CapacityShortfallDto>;
export type PlannedReplicaPreview = z.infer<typeof PlannedReplicaDto>;

const SHORTFALL_REASONS: Record<ShortfallReason, (shortfall: Shortfall) => string> = {
  catalog_unavailable: () => "Capacity could not be verified: model catalog is unavailable",
  not_found: ({ specifier }) => `Model "${specifier}" was not found in the model catalog`,
  no_compatible_node: ({ specifier, constraints }) => {
    const versionRequirement = constraints?.minVersion ? ` >= ${constraints.minVersion}` : "";
    const platforms = constraints?.requiredPlatforms ?? [];
    const platformRequirement = platforms.length ? `, platform: ${platforms.join("/")}` : "";
    return `No compatible node for "${specifier}" (requires ${constraints?.driver}${versionRequirement}${platformRequirement})`;
  },
  no_machine_left: ({ specifier, missing, machines }) =>
    `"${specifier}" already runs on every machine that can run it (${machines}), so ${missing} more ${missing === 1 ? "replica has" : "replicas have"} nowhere to go`,
  no_capacity: ({ specifier, need }) => need
    ? `"${specifier}" does not fit in the free memory`
    : `"${specifier}" needs more capacity than is currently available`,
  // The license caps the whole cluster, so the model that happened to be planned last is not the one to blame.
  license_limit: ({ license }) => !license
    ? "This would take the cluster past the VRAM your license allows"
    : license.usedGb >= license.limitGb
      ? `The cluster already uses ${formatGb(license.usedGb)} of VRAM, and your license allows ${formatGb(license.limitGb)}, so no more replicas can start`
      : `A replica needs ${formatGb(license.neededGb)} of VRAM, and only ${formatGb(license.limitGb - license.usedGb)} of the ${formatGb(license.limitGb)} your license allows is left`,
};

const DRAFT_DEPLOYMENT_ID = "draft";

function draftPlan(draft: z.infer<typeof LegacyDraftDto>, id = DRAFT_DEPLOYMENT_ID): DeploymentPlan {
  return {
    id,
    specifier: draft.specifier,
    earlySpecifier: draft.earlySpecifier ?? null,
    replicas: draft.replicas,
    progress: draft.progress,
    kvCacheSize: draft.kvCacheSize ?? null,
    earlyKvCacheSize: draft.earlyKvCacheSize ?? null,
    preferredDriver: draft.preferredDriver ?? null,
    settings: draft.settings ?? { version: 1 },
    canaryProgressFrom: null,
    canaryProgressUntil: null,
  };
}

function memberDraftPlan(draft: CanaryMemberInput, id = DRAFT_DEPLOYMENT_ID): CanaryMemberPlan {
  return {
    id,
    specifier: draft.specifier,
    kvCacheSize: draft.kvCacheSize ?? null,
    preferredDriver: draft.preferredDriver ?? null,
    settings: draft.settings ?? { version: 1 },
  };
}

function managedDraftPlan(draft: ManagedDeploymentInput, id = DRAFT_DEPLOYMENT_ID): ManagedPlan {
  return { ...memberDraftPlan(draft, id), replicas: draft.replicas };
}

const DRAFT_REQUIREMENTS: VariantHandlers<z.infer<typeof CapacityCheckInput>, ModelRequirementTable, [string[]]> = {
  legacy: ({ legacy }, [id]) => requirementsForDeployments([draftPlan(legacy, id)]),
  managed: ({ managed }, [id]) => requirementsForManaged([managedDraftPlan(managed, id)]),
  canary: ({ canary: { from, to, ...rollout } }, [fromId = "draft-from", toId = "draft-to"]) => requirementsForCanaries([{
    ...rollout,
    from: memberDraftPlan(from, fromId),
    to: memberDraftPlan(to, toId),
  }]),
};

async function checkDeploymentCapacity(requirements: ModelRequirementTable, changedOwnerIds: string[] = []): Promise<CapacityCheckResult> {
  const { replicas, shortfalls } = await previewPlacement(requirements, changedOwnerIds);
  // A model with at least one replica placed serves, and the rest wait for room.
  const blocking = shortfalls.find((shortfall) => shortfall.reason !== "catalog_unavailable" && shortfall.placed === 0);
  const shortfall = blocking ?? shortfalls.find((candidate) => candidate.reason !== "catalog_unavailable") ?? shortfalls[0];
  return {
    deployable: !blocking,
    reason: shortfall && SHORTFALL_REASONS[shortfall.reason](shortfall),
    reasonCode: shortfall?.reason,
    waiting: shortfalls.reduce((sum, { missing }) => sum + missing, 0),
    replicas: replicas.map((replica) => ({
      ...replica,
      machines: replica.machines.map((machine) => ({ ...machine, parts: withMemory(machine.parts) })),
    })),
    shortfall: shortfall?.need && {
      specifier: shortfall.specifier,
      machines: shortfall.need.machines,
      perMachine: shortfall.need.perMachine.map(({ machine, parts, ...rest }) => ({
        machineName: machine,
        ...rest,
        parts: withMemory(parts),
      })),
    },
  };
}

const matchActiveDeploymentInOrg = (id: string, orgId: string) =>
  sql`${deploymentT.id} = ${id}
    AND ${deploymentT.organizationId} = ${orgId}
    AND ${deploymentT.deletedAt} IS NULL`;

async function internalUpdateDeployment(orgId: string, id: string, params: Partial<Deployment>): Promise<Deployment | undefined> {
  const [deployment] = await getDB().update(deploymentT)
    .set(params)
    .where(matchActiveDeploymentInOrg(id, orgId))
    .returning();
  return deployment;
}

async function findActiveDeploymentInOrg(id: string, orgId: string): Promise<Deployment | undefined> {
  const [deployment] = await getDB().select().from(deploymentT)
    .where(matchActiveDeploymentInOrg(id, orgId))
    .limit(1);
  return deployment;
}

async function readDeployment(entry: Deployment) {
  const [deployment] = await DASHBOARD_DEPLOYMENT_TYPES[entry.type].read([entry]);
  return deployment;
}

function sharedFieldsOf({ name, description, enabled, publicSpecifier }: DeploymentUpdate) {
  return { name, description, enabled, publicSpecifier };
}

const listDeployments = rootOs.use(withOrganization)
  .use(requirePermission({ modelDeployment: ["read"] }))
  .route({ path: "/", method: "GET", tags, summary: "List Deployments", description: "Lists deployments accessible to the current user" })
  .input(z.object({ withStatus: z.coerce.boolean().default(false) }))
  .output(DeploymentDto.array())
  .handler(async ({ context, input }) => {
    const entries = await getDB().select().from(deploymentT).where(sql`
      ${deploymentT.organizationId} = ${context.activeOrganizationId}
      AND ${deploymentT.deletedAt} IS NULL
    `);
    const deployments = await byType(entries, (type, ofType) => input?.withStatus ? type.withStatus(ofType) : type.read(ofType));
    return deployments.flat();
  });
/** Updates a deployment and triggers a sync. */
const updateDeployment = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.update", resource: "modelDeployment", resourceId: { fromInput: "id" }, captureInput: ["external"] } })
  .route({
    path: "/{id}", method: "PATCH", tags, summary: "Update Deployment",
  })
  .input(DeploymentUpdateDto)
  .output(DeploymentDto)
  .errors({ NOT_FOUND: {}, BAD_REQUEST: {}, INSUFFICIENT_CAPACITY: { status: 409 }, CONFLICT: {} })
  .handler(async ({ context, input, errors }) => {
    const rlog = log.child({ traceId: context.traceId });
    const current = await findActiveDeploymentInOrg(input.id, context.activeOrganizationId);
    if (!current) throw errors.NOT_FOUND();
    const foreign = DEPLOYMENT_TYPES.find((other) => other !== current.type && input[other] !== undefined);
    if (foreign) {
      throw errors.BAD_REQUEST({ message: `This deployment is of type ${current.type}, so it has no ${foreign} part to change` });
    }
    const type = DASHBOARD_DEPLOYMENT_TYPES[current.type];

    const review = await type.reviewUpdate(current, input);
    if ("rejected" in review) {
      throw errors.BAD_REQUEST({ message: review.rejected });
    }
    if (review.mustFit) {
      const result = await checkDeploymentCapacity(review.mustFit.requirements, review.mustFit.changing);
      if (!result.deployable) {
        throw errors.INSUFFICIENT_CAPACITY({ message: result.reason });
      }
    }

    const updated = await getDB().transaction(async (tx) => {
      const [entry] = await tx.update(deploymentT)
        .set({ ...sharedFieldsOf(input), updatedAt: new Date() })
        .where(matchActiveDeploymentInOrg(input.id, context.activeOrganizationId))
        .returning();
      if (entry) {
        await type.update(tx, entry, input);
      }
      return entry;
    }).catch((err: unknown) => {
      rlog.error(err);
      throw errors.CONFLICT({ message: "Another deployment in this organization already uses this public name" });
    });
    const deployment = updated && await readDeployment(updated);
    if (!deployment) {
      throw errors.NOT_FOUND();
    }
    syncDeployedModels();
    return deployment;
  });

export const toggleEnabled = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.toggle_enabled", resource: "modelDeployment", resourceId: { fromInput: "id" }, captureInput: ["enabled"] } })
  .route({
    path: "/{id}/toggle-enabled", method: "PATCH", tags, summary: "Toggle Deployment Enabled State",
    description: "Updates the deployment, specifically by setting it enabled or disabled",
  })
  .input(z.object({ id: z.uuid(), enabled: z.boolean() }))
  .output(SuccessDto)
  .errors({ NOT_FOUND: {}, INSUFFICIENT_CAPACITY: { status: 409 } })
  .handler(async ({ context, input, errors }) => {
    if (input.enabled) {
      const current = await findActiveDeploymentInOrg(input.id, context.activeOrganizationId);
      if (!current) throw errors.NOT_FOUND();
      if (!current.enabled) {
        const result = await checkDeploymentCapacity(await DASHBOARD_DEPLOYMENT_TYPES[current.type].requirements([current]));
        if (!result.deployable) {
          throw errors.INSUFFICIENT_CAPACITY({ message: result.reason });
        }
      }
    }
    const deployment = await internalUpdateDeployment(context.activeOrganizationId, input.id, { enabled: input.enabled });
    if (!deployment) {
      throw errors.NOT_FOUND();
    }
    syncDeployedModels();
    return successObject;
  });
const getDeployment = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["read"] }))
  .route({
    summary: "Get Deployment",
    path: "/{id}", method: "GET", tags, description: `Endpoint to get a deployment by id.
    Unlike other deployment related endpoints, this one also returns computed properties such as those
    relevant for canary deployments, and exact deployment transition state`,
  })
  .input(z.object({ id: z.uuid(), withStatus: z.coerce.boolean().default(false) }))
  .output(DeploymentDto)
  .errors({ NOT_FOUND: {} })
  .handler(async ({ context, input, errors }) => {
    const entry = await findActiveDeploymentInOrg(input.id, context.activeOrganizationId);
    if (!entry) throw errors.NOT_FOUND();
    const [deployment] = input.withStatus
      ? await DASHBOARD_DEPLOYMENT_TYPES[entry.type].withStatus([entry])
      : [await readDeployment(entry)];
    if (!deployment) throw errors.NOT_FOUND();
    return deployment;
  });
export const deleteDeployment = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["delete"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.delete", resource: "modelDeployment", resourceId: { fromInput: "id" } } })
  .route({
    summary: "Delete Deployment",
    path: "/{id}", method: "DELETE", tags, description: `Endpoint to delete a deployment completely.
Immediately unregisters it, and drops it completely.
**Consider disabling it instead.**`
  })
  .input(z.object({ id: z.uuid() }))
  .errors({ NOT_FOUND: {} })
  .handler(async ({ context, input, errors }) => {
    const deleted = await getDB().transaction(async (tx) => {
      const [deployment] = await tx.update(deploymentT).set({ deletedAt: new Date() })
        .where(matchActiveDeploymentInOrg(input.id, context.activeOrganizationId))
        .returning();
      if (deployment) {
        await uninstallOwnedBy(tx, await installationOwnersOf(deployment, tx));
      }
      return deployment;
    });
    if (!deleted) {
      throw errors.NOT_FOUND();
    }
    syncDeployedModels();
    return { success: true };
  });
export const retryDeployment = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.retry", resource: "modelDeployment", resourceId: { fromInput: "id" } } })
  .route({
    path: "/{id}/retry", method: "POST", tags, summary: "Retry Failed Installations",
  })
  .input(z.object({ id: z.uuid() }))
  .output(SuccessDto)
  .errors({ NOT_FOUND: {} })
  .handler(async ({ context, input, errors }) => {
    const deployment = await findActiveDeploymentInOrg(input.id, context.activeOrganizationId);
    if (!deployment) throw errors.NOT_FOUND();

    const failed = await getDB()
      .select({ id: modelInstallationT.id, group: modelInstallationT.group })
      .from(deploymentT)
      .leftJoin(deploymentCanaryT, canaryOfDeployment)
      .innerJoin(modelInstallationT, installationOfDeployment)
      .innerJoin(modelInstallationStateT, sql`
        ${stateOfInstallation}
        AND ${modelInstallationStateT.lifecycleState} = ${"failed"}
      `)
      .where(sql`${deploymentT.id} = ${deployment.id} AND ${modelInstallationT.deletedAt} IS NULL`);

    // A daemon keeps a failure it has seen and a group keeps its spent restarts, so fresh installations
    // replace the failed ones, a group as a whole, instead of their states being cleared.
    if (failed.length > 0) {
      const groupIds = [...new Set(failed.flatMap(({ group }) => (group ? [group.id] : [])))];
      const failedGroups = groupIds.length > 0 ? sql` OR ${inArray(sql`${modelInstallationT.group}->>'id'`, groupIds)}` : sql``;
      await getDB()
        .update(modelInstallationT)
        .set({ deletedAt: new Date() })
        .where(sql`${modelInstallationT.deletedAt} IS NULL AND (${inArray(modelInstallationT.id, failed.map(({ id }) => id))}${failedGroups})`);
    }

    syncDeployedModels();
    return successObject;
  });

const findDeployment = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["read"] }))
  .route({
    summary: "Get Deployment by spec",
    path: "/find/", method: "GET", tags, description: "Endpoint to find deployments via the specifier (public)",
  })
  .input(z.object({ publicSpecifier: z.string().trim() }))
  .output(DeploymentDto)
  .errors({ NOT_FOUND: {} })
  .handler(async ({ context, input, errors }) => {
    const [entry] = await getDB().select().from(deploymentT)
      .where(sql`
        ${deploymentT.publicSpecifier} = ${input.publicSpecifier}
        AND ${deploymentT.organizationId} = ${context.activeOrganizationId}
        AND ${deploymentT.deletedAt} IS NULL
      `)
      .limit(1);
    const deployment = entry && await readDeployment(entry);
    if (!deployment) {
      throw errors.NOT_FOUND();
    }
    return deployment;
  });

type DeploymentCreation = {
  specifiers: string[];
  requirements: ModelRequirementTable;
  mismatch: () => Promise<string | null>;
  insert: (tx: Transaction) => Promise<{ legacyId: string } | { managedId: string } | { externalId: string }>;
};

const CREATIONS: VariantHandlers<z.infer<typeof DeploymentInputDto>, DeploymentCreation> = {
  legacy: ({ legacy }) => {
    const earlySpecifier = legacy.earlySpecifier ?? null;
    return {
      specifiers: [legacy.specifier, ...(earlySpecifier ? [earlySpecifier] : [])],
      requirements: requirementsForDeployments([draftPlan(legacy)]),
      mismatch: () => modelTypeMismatch(legacy.specifier, earlySpecifier),
      insert: async (tx) => ({ legacyId: await createLegacy(tx, { ...legacy, earlySpecifier }) }),
    };
  },
  managed: ({ managed }) => ({
    specifiers: [managed.specifier],
    requirements: requirementsForManaged([managedDraftPlan(managed)]),
    mismatch: async () => null,
    insert: async (tx) => ({ managedId: await createManaged(tx, managed) }),
  }),
  external: ({ external, credentials }) => ({
    specifiers: [],
    requirements: {},
    mismatch: async () => egressRefusal(external.connection.baseUrl),
    insert: async (tx) => {
      const externalId = await createExternal(tx, external);
      await addCredentials(tx, externalId, credentials);
      return { externalId };
    },
  }),
};

export const createDeployment = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["create"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.create", resource: "modelDeployment", resourceId: { fromOutput: "id" }, captureInput: ["name", "type", "legacy", "managed", "external"] } })
  .route({
    summary: "Create Deployment",
    path: "/", method: "POST", tags, description: `Endpoint to create new deployments`
  })
  .input(DeploymentInputDto)
  .output(DeploymentDto)
  .errors({ CONFLICT: {}, BAD_REQUEST: {}, INSUFFICIENT_CAPACITY: { status: 409 } })
  .handler(async ({ context, input, errors }) => {
    const creation = handleVariant(CREATIONS, input);
    if (creation.specifiers.some((specifier) => !specifier)) {
      throw errors.BAD_REQUEST({ message: "specifier is required when creating a deployment" });
    }

    await assertModelsInCatalog(creation.specifiers, errors);

    const rlog = log.child({ traceId: context.traceId });
    const mismatch = await creation.mismatch();
    if (mismatch) throw errors.BAD_REQUEST({ message: mismatch });

    if (input.enabled) {
      const result = await checkDeploymentCapacity(creation.requirements);
      if (!result.deployable) {
        throw errors.INSUFFICIENT_CAPACITY({ message: result.reason });
      }
    }

    try {
      const entry = await getDB().transaction(async (tx) => {
        const row = await creation.insert(tx);
        const [entry] = await tx
          .insert(deploymentT)
          .values({
            name: input.name,
            description: input.description,
            enabled: input.enabled,
            publicSpecifier: input.publicSpecifier,
            type: input.type,
            ...row,
            organizationId: context.activeOrganizationId,
          })
          .returning();
        return entry;
      });
      const deployment = entry && await readDeployment(entry);
      if (!deployment) throw new Error("Insert into deploymentT returned no row");
      void syncDeployedModels();
      const orgName = await findOrgName(context.activeOrganizationId);
      void notifyOrgMembers({
        type: NotificationType.deployment_created,
        organizationId: context.activeOrganizationId,
        data: {
          deploymentName: deployment.name,
          publicSpecifier: deployment.publicSpecifier,
          creatorName: context.session.user.name || context.session.user.email,
          orgName: orgName ?? "",
          dashboardUrl: `${config.origin}/modelhub/${deployment.id}`,
        },
      }).catch((err: unknown) => rlog.error({ err }, "Failed to send deployment created notification"));
      return deployment;
    } catch (err) {
      rlog.error(err);
      throw errors.CONFLICT({ message: "Another deployment in this organization already uses this public name" });
    }
  });

const checkCapacity = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["read"] }))
  .route({
    path: "/check-capacity", method: "POST", tags,
    summary: "Check Deployment Capacity",
    description: "Plans where a deployment with the given configuration would run. It is deployable when every model it serves gets at least one replica placed, and replicas without room wait until there is some",
  })
  .input(CapacityCheckInput)
  .output(CapacityCheckOutput)
  .handler(async ({ context, input }): Promise<CapacityCheckResult> =>  {
    const changed = input.deploymentId ? await findActiveDeploymentInOrg(input.deploymentId, context.activeOrganizationId) : undefined;
    const ownerIds = changed ? await installationOwnersOf(changed) : [];
    return checkDeploymentCapacity(handleVariant(DRAFT_REQUIREMENTS, input, ownerIds), ownerIds);
  });

const CHANGED_MEANWHILE = "The deployment was changed while this was being applied. Load it again and retry";

const pointsAtSameRows = (a: Deployment, b: Deployment) =>
  a.type === b.type && a.legacyId === b.legacyId && a.managedId === b.managedId && a.canaryId === b.canaryId && !b.deletedAt;

// Changes the deployment's type in one transaction. It keeps its id, so it reads back under the same one.
// The change was planned from `entry`, so it applies only while the deployment still points at the same rows: two
// people ending one canary on different sides would otherwise uninstall both.
async function reshapeDeployment(entry: Deployment, reshape: (tx: Transaction) => Promise<void>) {
  const applied = await getDB().transaction(async (tx) => {
    const [current] = await tx.select().from(deploymentT).where(sql`${deploymentT.id} = ${entry.id}`).for("update");
    if (!current || !pointsAtSameRows(entry, current)) {
      return false;
    }
    await reshape(tx);
    return true;
  });
  if (!applied) {
    return "changed meanwhile" as const;
  }
  syncDeployedModels();
  const [reshaped] = await getDB().select().from(deploymentT).where(sql`${deploymentT.id} = ${entry.id}`).limit(1);
  return reshaped && await readDeployment(reshaped);
}

const rolloutDeployment = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.rollout", resource: "modelDeployment", resourceId: { fromInput: "id" }, captureInput: ["type", "canary", "managed"] } })
  .route({
    path: "/{id}/rollout", method: "POST", tags, summary: "Start or End a Rollout",
    description: "Turns a managed deployment into a canary that moves its traffic to another model, ends a canary on one of its two models, or replaces a managed deployment's model at once. The deployment keeps its id and public name.",
  })
  .input(RolloutDto)
  .output(DeploymentDto)
  .errors({ NOT_FOUND: {}, BAD_REQUEST: {}, INSUFFICIENT_CAPACITY: { status: 409 }, CONFLICT: {} })
  .handler(async ({ context, input, errors }) => {
    const entry = await findActiveDeploymentInOrg(input.id, context.activeOrganizationId);
    if (!entry) throw errors.NOT_FOUND();
    const review = await reviewRollout(entry, input);
    if ("rejected" in review) {
      throw errors.BAD_REQUEST({ message: review.rejected });
    }
    await assertModelsInCatalog(review.models, errors);
    if (entry.enabled) {
      const result = await checkDeploymentCapacity(review.mustFit.requirements, review.mustFit.changing);
      if (!result.deployable) {
        throw errors.INSUFFICIENT_CAPACITY({ message: result.reason });
      }
    }

    const deployment = await reshapeDeployment(entry, review.apply);
    if (deployment === "changed meanwhile") throw errors.CONFLICT({ message: CHANGED_MEANWHILE });
    if (!deployment) throw errors.NOT_FOUND();
    return deployment;
  });

const migrateDeployment = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.migrate", resource: "modelDeployment", resourceId: { fromInput: "id" } } })
  .route({
    path: "/{id}/migrate", method: "POST", tags, summary: "Migrate Legacy Deployment",
    description: "Turns a legacy deployment into a managed one, or a canary when it is mid-rollout. What already runs keeps running, and the deployment keeps its id and public name.",
  })
  .input(z.object({ id: z.uuid() }))
  .output(DeploymentDto)
  .errors({ NOT_FOUND: {}, BAD_REQUEST: {}, CONFLICT: {} })
  .handler(async ({ context, input, errors }) => {
    const entry = await findActiveDeploymentInOrg(input.id, context.activeOrganizationId);
    if (!entry) throw errors.NOT_FOUND();
    if (entry.type !== "legacy") {
      throw errors.BAD_REQUEST({ message: `Only a legacy deployment can be migrated, and this one is of type ${entry.type}` });
    }

    const deployment = await reshapeDeployment(entry, (tx) => migrateLegacy(tx, entry));
    if (deployment === "changed meanwhile") throw errors.CONFLICT({ message: CHANGED_MEANWHILE });
    if (!deployment) throw errors.NOT_FOUND();
    return deployment;
  });

async function externalIdOf(
  id: string,
  orgId: string,
  errors: { NOT_FOUND: () => Error; BAD_REQUEST: (opts: { message: string }) => Error },
): Promise<string> {
  const entry = await findActiveDeploymentInOrg(id, orgId);
  if (!entry) {
    throw errors.NOT_FOUND();
  }
  if (!entry.externalId) {
    throw errors.BAD_REQUEST({ message: `Only an external deployment has credentials, and this one is of type ${entry.type}` });
  }
  return entry.externalId;
}

const DUPLICATE_LABEL = "Another credential of this deployment already uses this label";
const CredentialPathDto = z.object({ id: z.uuid(), credentialId: z.uuid() });

const listExternalCredentials = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["read"] }))
  .route({ path: "/{id}/credentials", method: "GET", tags, summary: "List Credentials", description: "Lists the credentials an external deployment authenticates with. Keys are never returned" })
  .input(z.object({ id: z.uuid() }))
  .output(ExternalCredentialDto.array())
  .errors({ NOT_FOUND: {}, BAD_REQUEST: {} })
  .handler(async ({ context, input, errors }) => listCredentials(await externalIdOf(input.id, context.activeOrganizationId, errors)));

const addExternalCredential = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.add_credential", resource: "modelDeployment", resourceId: { fromInput: "id" }, captureInput: ["label"], captureOutput: ["id"] } })
  .route({ path: "/{id}/credentials", method: "POST", tags, summary: "Add Credential", description: "Adds a key the external deployment balances requests over" })
  .input(ExternalCredentialInputDto.extend({ id: z.uuid() }))
  .output(ExternalCredentialDto)
  .errors({ NOT_FOUND: {}, BAD_REQUEST: {}, CONFLICT: {} })
  .handler(async ({ context, input: { id, ...credential }, errors }) => {
    const externalId = await externalIdOf(id, context.activeOrganizationId, errors);
    const added = await addCredential(externalId, credential).catch((err: unknown) => {
      log.child({ traceId: context.traceId }).error(err);
      throw errors.CONFLICT({ message: DUPLICATE_LABEL });
    });
    if (!added) {
      throw errors.NOT_FOUND();
    }
    return added;
  });

const relabelExternalCredential = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.relabel_credential", resource: "modelDeployment", resourceId: { fromInput: "id" }, captureInput: ["credentialId", "label"] } })
  .route({ path: "/{id}/credentials/{credentialId}", method: "PATCH", tags, summary: "Relabel Credential" })
  .input(CredentialPathDto.extend({ label: ExternalCredentialInputDto.shape.label }))
  .output(ExternalCredentialDto)
  .errors({ NOT_FOUND: {}, BAD_REQUEST: {}, CONFLICT: {} })
  .handler(async ({ context, input, errors }) => {
    const externalId = await externalIdOf(input.id, context.activeOrganizationId, errors);
    const relabelled = await relabelCredential(externalId, input.credentialId, input.label).catch((err: unknown) => {
      log.child({ traceId: context.traceId }).error(err);
      throw errors.CONFLICT({ message: DUPLICATE_LABEL });
    });
    if (!relabelled) {
      throw errors.NOT_FOUND();
    }
    return relabelled;
  });

const removeExternalCredential = rootOs
  .use(withOrganization)
  .use(requirePermission({ modelDeployment: ["update"] }))
  .use(auditMiddleware)
  .meta({ audit: { action: "modelDeployment.remove_credential", resource: "modelDeployment", resourceId: { fromInput: "id" }, captureInput: ["credentialId"] } })
  .route({
    path: "/{id}/credentials/{credentialId}", method: "DELETE", tags, summary: "Remove Credential",
    description: "Stops using a credential and discards its key. A deployment left without credentials sends requests without authentication",
  })
  .input(CredentialPathDto)
  .output(SuccessDto)
  .errors({ NOT_FOUND: {}, BAD_REQUEST: {} })
  .handler(async ({ context, input, errors }) => {
    const externalId = await externalIdOf(input.id, context.activeOrganizationId, errors);
    if (!await removeCredential(externalId, input.credentialId)) {
      throw errors.NOT_FOUND();
    }
    return successObject;
  });

export const deploymentsRouter = rootOs.prefix("/deployments").router({
  create: createDeployment,
  get: getDeployment,
  update: updateDeployment,
  delete: deleteDeployment,
  list: listDeployments,
  find: findDeployment,
  enable: toggleEnabled,
  retry: retryDeployment,
  checkCapacity,
  rollout: rolloutDeployment,
  migrate: migrateDeployment,
  credentials: listExternalCredentials,
  addCredential: addExternalCredential,
  relabelCredential: relabelExternalCredential,
  removeCredential: removeExternalCredential,
});

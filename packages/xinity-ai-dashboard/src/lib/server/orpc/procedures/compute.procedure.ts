import { rootOs, withInstanceAdmin, auditMiddleware } from "../root";
import {
  aiNodeT,
  modelInstallationT,
  modelInstallationStateT,
  usageEventT,
  sql,
  count,
  stateOfInstallation,
  nodeMeshLinkT,
} from "common-db";
import { getDB } from "$lib/server/db";
import { BUCKET_SECONDS, mergeHistorySeries, pickBucketUnit } from "$lib/server/lib/compute/compute";
import { config } from "$lib/server/config";
import { rootLogger } from "$lib/server/logging";
import z from "zod";
import { deriveInterconnectOverview, deriveMeshOverview, gpuSchema, interconnectOverviewSchema, meshOverviewSchema } from "common-env";

const tags = ["Compute"];


const RangeInputSchema = z.object({
  rangeHours: z.coerce.number().int().min(1).max(90 * 24).default(24),
});

function isValidTimeZone(timeZone: string): boolean {
  try {
    return Boolean(new Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions().timeZone);
  } catch {
    return false;
  }
}

const HistoryInputSchema = RangeInputSchema.extend({
  timeZone: z.string().refine(isValidTimeZone, "Unknown IANA time zone").default("UTC")
    .describe("IANA time zone that hour and day buckets are aligned to"),
});

const GpuInfoSchema = gpuSchema.pick({ vendor: true, name: true, vramMb: true });

const NodeModelSchema = z.object({
  name: z.string(),
  driver: z.string(),
  lifecycleState: z.string().nullable(),
  progress: z.number().nullable(),
  groupMachines: z.array(z.object({ nodeId: z.string(), name: z.string() })),
});

const NodeUsageSchema = z.object({
  requests: z.number(),
  failedRequests: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
});

const NodeSummarySchema = z.object({
  id: z.string(),
  host: z.string(),
  machineName: z.string().nullable(),
  online: z.boolean(),
  gpuCount: z.number(),
  gpus: z.array(GpuInfoSchema),
  estCapacity: z.number(),
  /** Driver name to detected version, e.g. {"vllm": "0.23.0"}. */
  driverVersions: z.record(z.string(), z.string()),
  /** Driver name to detected optional features, e.g. {"vllm": ["audio"]}. */
  driverFeatures: z.record(z.string(), z.array(z.string())),
  tls: z.boolean(),
  /** Epoch ms of the node's last registration write. */
  lastSeenMs: z.number(),
  firstSeenMs: z.number(),
  models: z.array(NodeModelSchema),
  usage: NodeUsageSchema,
});

const ComputeTotalsSchema = z.object({
  machinesOnline: z.number(),
  machinesTotal: z.number(),
  gpuCount: z.number(),
  requests: z.number(),
  failedRequests: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
});

const ComputeOverviewOutput = z.object({
  rangeHours: z.number(),
  nodes: z.array(NodeSummarySchema),
  totals: ComputeTotalsSchema,
  interconnect: interconnectOverviewSchema,
  mesh: meshOverviewSchema,
});
export type ComputeOverview = z.infer<typeof ComputeOverviewOutput>;
export type NodeSummary = z.infer<typeof NodeSummarySchema>;

const HistoryPointSchema = z.object({
  /** Bucket start in epoch seconds. */
  t: z.number(),
  tokens: z.number(),
  requests: z.number(),
});

const ComputeHistoryOutput = z.object({
  rangeHours: z.number(),
  bucketUnit: z.enum(["hour", "day"]),
  bucketSeconds: z.number(),
  /** Start of every bucket in the window in epoch seconds, empty ones included. The last one is still in progress. */
  buckets: z.array(z.number()),
  series: z.array(z.object({
    nodeId: z.string(),
    points: z.array(HistoryPointSchema),
  })),
});
export type ComputeHistory = z.infer<typeof ComputeHistoryOutput>;

const sumTokens = (column: unknown) => 
  sql<number>`coalesce(sum(${column}) filter (where ${usageEventT.modelType} is distinct from 'image'), 0)`.mapWith(Number);

export async function buildComputeOverview(rangeHours: number): Promise<ComputeOverview> {
  const since = new Date(Date.now() - rangeHours * 60 * 60 * 1000).toISOString();
  const db = getDB();

  const [nodes, installations, usageRows, meshReaches] = await Promise.all([
    db.select({
      id: aiNodeT.id,
      host: aiNodeT.host,
      machineName: aiNodeT.machineName,
      available: aiNodeT.available,
      gpuCount: aiNodeT.gpuCount,
      gpus: aiNodeT.gpus,
      interconnect: aiNodeT.interconnect,
      mesh: aiNodeT.mesh,
      estCapacity: aiNodeT.estCapacity,
      driverVersions: aiNodeT.driverVersions,
      driverFeatures: aiNodeT.driverFeatures,
      tls: aiNodeT.tls,
      createdAt: aiNodeT.createdAt,
      updatedAt: aiNodeT.updatedAt,
    }).from(aiNodeT).where(sql`${aiNodeT.deletedAt} IS NULL`),

    db.select({
      nodeId: modelInstallationT.nodeId,
      specifier: modelInstallationT.specifier,
      group: modelInstallationT.group,
      driver: modelInstallationT.driver,
      lifecycleState: modelInstallationStateT.lifecycleState,
      progress: modelInstallationStateT.progress,
    }).from(modelInstallationT)
      .leftJoin(modelInstallationStateT, stateOfInstallation)
      .where(sql`${modelInstallationT.deletedAt} IS NULL`),

    db.select({
      nodeId: usageEventT.nodeId,
      requests: count(),
      failedRequests: sql<number>`count(*) filter (where not ${usageEventT.success})`.mapWith(Number),
      inputTokens: sumTokens(usageEventT.inputTokens),
      outputTokens: sumTokens(usageEventT.outputTokens),
    }).from(usageEventT)
      .innerJoin(aiNodeT, sql`
        ${aiNodeT.id} = ${usageEventT.nodeId}
      AND
        ${aiNodeT.deletedAt} IS NULL
      `)
      .where(sql`
        ${usageEventT.createdAt} >= ${since}
      AND
        ${usageEventT.nodeId} IS NOT NULL
      `)
      .groupBy(usageEventT.nodeId),

    db.select({ nodeId: nodeMeshLinkT.nodeId, peerId: nodeMeshLinkT.peerId }).from(nodeMeshLinkT),
  ]);

  const nameOf = (nodeId: string) => {
    const node = nodes.find((candidate) => candidate.id === nodeId);
    return node?.machineName ?? node?.host ?? nodeId;
  };
  const groupMachines = (groupId: string) => installations
    .filter((installation) => installation.group?.id === groupId)
    .toSorted((a, b) => a.group!.rank - b.group!.rank)
    .map((installation) => ({ nodeId: installation.nodeId, name: nameOf(installation.nodeId) }));

  const usageByNode = new Map(usageRows.map((r) => [r.nodeId, r]));
  const modelsByNode = new Map<string, typeof installations>();
  for (const inst of installations) {
    const list = modelsByNode.get(inst.nodeId) ?? [];
    list.push(inst);
    modelsByNode.set(inst.nodeId, list);
  }

  const emptyUsage = { requests: 0, failedRequests: 0, inputTokens: 0, outputTokens: 0 };

  const nodeSummaries: NodeSummary[] = nodes.map((node) => {
    const usage = usageByNode.get(node.id);
    return {
      id: node.id,
      host: node.host,
      machineName: node.machineName,
      online: node.available,
      gpuCount: node.gpuCount,
      gpus: node.gpus,
      estCapacity: node.estCapacity,
      driverVersions: node.driverVersions,
      driverFeatures: node.driverFeatures,
      tls: node.tls,
      lastSeenMs: node.updatedAt.getTime(),
      firstSeenMs: node.createdAt.getTime(),
      models: (modelsByNode.get(node.id) ?? []).map((m) => ({
        name: m.specifier,
        driver: m.driver,
        lifecycleState: m.lifecycleState,
        progress: m.progress,
        groupMachines: m.group ? groupMachines(m.group.id) : [],
      })),
      usage: usage
        ? {
            requests: usage.requests,
            failedRequests: usage.failedRequests,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          }
        : emptyUsage,
    };
  });

  const totalUsage = usageRows.reduce(
    (acc, r) => ({
      requests: acc.requests + r.requests,
      failedRequests: acc.failedRequests + r.failedRequests,
      inputTokens: acc.inputTokens + r.inputTokens,
      outputTokens: acc.outputTokens + r.outputTokens,
    }),
    emptyUsage,
  );

  return {
    rangeHours,
    nodes: nodeSummaries,
    totals: {
      machinesOnline: nodeSummaries.filter((n) => n.online).length,
      machinesTotal: nodeSummaries.length,
      gpuCount: nodeSummaries.reduce((acc, n) => acc + n.gpuCount, 0),
      ...totalUsage,
    },
    interconnect: deriveInterconnectOverview(nodes),
    mesh: deriveMeshOverview(
      nodes.flatMap((node) => (node.available && node.mesh ? [{ nodeId: node.id, address: node.mesh.address }] : [])),
      meshReaches,
    ),
  };
}

export async function buildComputeHistory(rangeHours: number, timeZone: string): Promise<ComputeHistory> {
  const bucketUnit = pickBucketUnit(rangeHours);
  const bucketSeconds = BUCKET_SECONDS[bucketUnit];
  const bucketCount = Math.ceil(rangeHours * 60 * 60 / bucketSeconds);
  const db = getDB();

  // bucketUnit and bucketCount are server-derived, never user input.
  const unit = sql.raw(`'${bucketUnit}'`);
  const step = sql.raw(`interval '1 ${bucketUnit}'`);
  const lookback = sql.raw(`interval '${bucketCount - 1} ${bucketUnit}'`);
  // The window starts on a bucket boundary, so the first bucket is as complete as the others.
  const since = sql`date_trunc(${unit}, date_subtract(now(), ${lookback}, ${timeZone}), ${timeZone})`;
  const usageBucket = sql`extract(epoch from date_trunc(${unit}, ${usageEventT.createdAt}, ${timeZone}))`;

  const bucketRows = db.execute<{ t: string }>(sql`
    SELECT extract(epoch from bucket) AS t
    FROM generate_series(${since}, now(), ${step}, ${timeZone}) AS bucket
    ORDER BY bucket
  `);

  // Join against ai_node so series from deleted machines (e.g. cleaned-up test
  // nodes whose events linger) don't appear as ghost entries in the chart.
  const usageRows = db.select({
    nodeId: sql<string>`${usageEventT.nodeId}`,
    t: sql<number>`${usageBucket}`.mapWith(Number),
    tokens: sumTokens(sql`${usageEventT.inputTokens} + ${usageEventT.outputTokens}`),
    requests: count(),
  }).from(usageEventT)
    .innerJoin(aiNodeT, sql`
      ${aiNodeT.id} = ${usageEventT.nodeId}
    AND
      ${aiNodeT.deletedAt} IS NULL
    `)
    .where(sql`
      ${usageEventT.createdAt} >= ${since}
    AND
      ${usageEventT.nodeId} IS NOT NULL
    `)
    // By position, because the bound time zone parameter makes the bucket
    // expression in GROUP BY textually different from the one in SELECT.
    .groupBy(sql`1`, sql`2`);

  const [buckets, usage] = await Promise.all([bucketRows, usageRows]);

  return {
    rangeHours,
    bucketUnit,
    bucketSeconds,
    buckets: buckets.map((row) => Number(row.t)),
    series: mergeHistorySeries(usage),
  };
}

const computeOverview = rootOs
  .use(withInstanceAdmin)
  .route({
    path: "/overview", method: "GET", tags,
    summary: "Get Compute Overview",
    description: "Returns all compute nodes with hardware inventory, liveness, installed models, and request statistics",
  })
  .input(RangeInputSchema.optional())
  .output(ComputeOverviewOutput)
  .handler(({ input }) => buildComputeOverview(input?.rangeHours ?? 24));

const computeHistory = rootOs
  .use(withInstanceAdmin)
  .route({
    path: "/history", method: "GET", tags,
    summary: "Get Compute History",
    description: "Returns bucketed per-node time series of token volume per hour or day, aligned to the given time zone",
  })
  .input(HistoryInputSchema.optional())
  .output(ComputeHistoryOutput)
  .handler(({ input }) => buildComputeHistory(input?.rangeHours ?? 24, input?.timeZone ?? "UTC"));

// ─── Live metrics from Prometheus ────────────────────────────────────────────

type PromVectorResult = { metric: Record<string, string>; value: [number, string] };

async function queryPrometheusInstant(prometheusUrl: string, query: string): Promise<PromVectorResult[]> {
  const url = new URL("/api/v1/query", prometheusUrl);
  url.searchParams.set("query", query);
  const res = await fetch(url.toString(), { signal: AbortSignal.timeout(5000) });
  if (!res.ok) return [];
  const json = await res.json() as { status: string; data: { resultType: string; result: PromVectorResult[] } };
  if (json.status !== "success" || json.data.resultType !== "vector") return [];
  return json.data.result;
}

const LiveMetricsNodeSchema = z.object({
  nodeId: z.string(),
  utilizationAvg: z.number(),
  energyWh: z.number(),
});

const LiveMetricsOutput = z.object({
  available: z.boolean(),
  nodes: z.array(LiveMetricsNodeSchema),
});

const computeLiveMetrics = rootOs
  .use(withInstanceAdmin)
  .route({
    path: "/live-metrics", method: "GET", tags,
    summary: "Get Compute Live Metrics",
    description: "Queries Prometheus for real-time GPU utilization and energy. Returns available=false when PROMETHEUS_URL is not configured or Prometheus is unreachable.",
  })
  .input(z.object({}).optional())
  .output(LiveMetricsOutput)
  .handler(async () => {
    const prometheusUrl = config.compute.prometheusUrl();
    if (!prometheusUrl) return { available: false, nodes: [] };

    try {
      // Metrics are per-GPU; roll them up to one value per node.
      const [utilResults, energyResults] = await Promise.all([
        queryPrometheusInstant(prometheusUrl, "avg by (node_id) (daemon_gpu_utilization_percent)"),
        queryPrometheusInstant(prometheusUrl, "sum by (node_id) (daemon_gpu_energy_wh_total)"),
      ]);

      const nodeMap = new Map<string, { utilizationAvg: number; energyWh: number }>();

      for (const r of utilResults) {
        const nodeId = r.metric["node_id"];
        if (nodeId) nodeMap.set(nodeId, { utilizationAvg: parseFloat(r.value[1]) || 0, energyWh: 0 });
      }
      for (const r of energyResults) {
        const nodeId = r.metric["node_id"];
        if (!nodeId) continue;
        const existing = nodeMap.get(nodeId);
        const energyWh = parseFloat(r.value[1]) || 0;
        if (existing) existing.energyWh = energyWh;
        else nodeMap.set(nodeId, { utilizationAvg: 0, energyWh });
      }

      return {
        available: true,
        nodes: [...nodeMap.entries()].map(([nodeId, m]) => ({ nodeId, ...m })),
      };
    } catch (err) {
      rootLogger.warn({ err, prometheusUrl }, "Prometheus query failed; compute live metrics unavailable");
      return { available: false, nodes: [] };
    }
  });

const removeNode = rootOs
  .use(withInstanceAdmin)
  .use(auditMiddleware)
  .meta({ mcp: false, audit: { action: "compute.remove_node", resource: "node", resourceId: { fromInput: "nodeId" } } })
  .route({
    path: "/{nodeId}", method: "DELETE", tags,
    summary: "Remove Compute Node",
    description: "Soft-deletes a disconnected compute node so it no longer appears in the dashboard",
  })
  .input(z.object({ nodeId: z.uuid() }))
  .errors({ CONFLICT: {} })
  .handler(async ({ input, errors }) => {
    const db = getDB();
    const removed = await db
      .update(aiNodeT)
      .set({ deletedAt: new Date() })
      .where(sql`
        ${aiNodeT.id} = ${input.nodeId}
      AND
        ${aiNodeT.deletedAt} IS NULL
      AND
        NOT ${aiNodeT.available}
      `)
      .returning({ id: aiNodeT.id });
    if (removed.length === 0) {
      throw errors.CONFLICT({ message: "Only a disconnected node can be removed" });
    }
  });

export const computeRouter = rootOs.prefix("/compute").router({
  overview: computeOverview,
  history: computeHistory,
  liveMetrics: computeLiveMetrics,
  removeNode,
});

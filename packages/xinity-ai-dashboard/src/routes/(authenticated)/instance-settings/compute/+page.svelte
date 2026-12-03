<script lang="ts">
  import { onMount } from "svelte";
  import { orpc } from "$lib/orpc/orpc-client";
  import { createUrlSearchParamsStore } from "$lib/urlSearchParamsStore";
  import type { ComputeOverview, ComputeHistory, LiveMetrics, NodeSummary } from "$lib/compute/format";
  import MachineCard from "./MachineCard.svelte";
  import ActivityChart from "./ActivityChart.svelte";
  import AnimatedNumber from "./AnimatedNumber.svelte";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import { toastState } from "$lib/state/toast.svelte";
  import { formatTokens, formatPercent, formatEnergy, interconnectOfNode } from "$lib/compute/format";
  import { Server, Cpu, ArrowRightLeft, CircleCheck, Gauge, Zap } from "@lucide/svelte";

  const RANGES = [
    { label: "24h", hours: 24 },
    { label: "7d", hours: 7 * 24 },
    { label: "30d", hours: 30 * 24 },
  ];
  const POLL_INTERVAL_MS = 12_000;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const searchParams = createUrlSearchParamsStore();
  const rangeHours = $derived(RANGES.find((r) => String(r.hours) === $searchParams.range)?.hours ?? 24);

  let overview = $state<ComputeOverview | null>(null);
  let history = $state<ComputeHistory | null>(null);
  let liveMetrics = $state<LiveMetrics | null>(null);
  let loading = $state(true);

  let latestRefresh = 0;

  async function refresh(hours: number) {
    const refreshId = ++latestRefresh;
    try {
      const [overviewResult, historyResult, liveMetricsResult] = await Promise.all([
        orpc.compute.overview({ rangeHours: hours }),
        orpc.compute.history({ rangeHours: hours, timeZone }),
        orpc.compute.liveMetrics({}),
      ]);
      if (refreshId !== latestRefresh) {
        return;
      }
      if (!overviewResult[0] && overviewResult[1]) overview = overviewResult[1];
      if (!historyResult[0] && historyResult[1]) history = historyResult[1];
      if (!liveMetricsResult[0] && liveMetricsResult[1]) liveMetrics = liveMetricsResult[1];
    } finally {
      if (refreshId === latestRefresh) {
        loading = false;
      }
    }
  }

  function setRange(hours: number) {
    $searchParams.range = String(hours);
  }

  $effect(() => {
    void refresh(rangeHours);
  });

  onMount(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void refresh(rangeHours);
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  });

  const rangeLabel = $derived(RANGES.find((r) => r.hours === rangeHours)?.label ?? `${rangeHours}h`);

  const sortedNodes = $derived(
    overview
      ? [...overview.nodes].sort((a, b) =>
          Number(b.online) - Number(a.online) ||
          (a.machineName ?? a.host).localeCompare(b.machineName ?? b.host),
        )
      : [],
  );

  const nodeNames = $derived(
    overview ? new Map(overview.nodes.map((n) => [n.id, n.machineName ?? n.host])) : new Map(),
  );

  const liveByNodeId = $derived(
    liveMetrics?.available
      ? new Map(liveMetrics.nodes.map((n) => [n.nodeId, n]))
      : new Map<string, { utilizationAvg: number; energyWh: number }>(),
  );

  const successRate = $derived(
    overview && overview.totals.requests > 0
      ? ((overview.totals.requests - overview.totals.failedRequests) / overview.totals.requests) * 100
      : null,
  );

  const avgUtilization = $derived(
    liveMetrics?.available && liveMetrics.nodes.length > 0
      ? liveMetrics.nodes.reduce((sum, n) => sum + n.utilizationAvg, 0) / liveMetrics.nodes.length
      : null,
  );

  const totalEnergyWh = $derived(
    liveMetrics?.available && liveMetrics.nodes.length > 0
      ? liveMetrics.nodes.reduce((sum, n) => sum + n.energyWh, 0)
      : null,
  );

  let nodeToRemove = $state<NodeSummary | null>(null);
  let removeDialogOpen = $state(false);

  function requestRemoveNode(node: NodeSummary) {
    nodeToRemove = node;
    removeDialogOpen = true;
  }

  async function confirmRemoveNode() {
    if (!nodeToRemove) {
      return;
    }
    const node = nodeToRemove;
    nodeToRemove = null;
    removeDialogOpen = false;

    const [error] = await orpc.compute.removeNode({ nodeId: node.id });
    if (error) {
      toastState.add(error.message || "Failed to remove node", "error");
      void refresh(rangeHours);
      return;
    }
    toastState.add(`Removed "${node.machineName ?? node.host}"`, "success");
    void refresh(rangeHours);
  }
</script>

<svelte:head>
  <title>Compute · Xinity</title>
</svelte:head>

<div class="p-6 compact:p-3">
  <div class="flex flex-wrap items-center justify-between gap-3 mb-6 compact:mb-3">
    <div>
      <h1 class="text-3xl font-bold">Compute</h1>
      <p class="text-sm text-muted-foreground mt-1">
        Your machines, live. Statistics are approximate over the selected range.
      </p>
    </div>
    <div class="flex rounded-lg border border-border bg-card p-0.5 text-sm" role="group" aria-label="Time range">
      {#each RANGES as range}
        <button
          onclick={() => setRange(range.hours)}
          class="px-3 py-1 rounded-md transition-colors cursor-pointer {rangeHours === range.hours
            ? 'bg-xinity-purple/10 text-xinity-purple font-medium'
            : 'text-muted-foreground hover:text-foreground'}"
        >
          {range.label}
        </button>
      {/each}
    </div>
  </div>

  {#if loading}
    <div class="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-4 compact:gap-2 mb-6 compact:mb-3">
      {#each { length: 4 } as _}
        <div class="bg-card rounded-lg shadow p-4 compact:p-3 animate-pulse">
          <div class="h-3 bg-muted rounded w-2/3 mb-3"></div>
          <div class="h-7 bg-muted rounded w-1/2"></div>
        </div>
      {/each}
    </div>
  {:else if !overview || overview.nodes.length === 0}
    <div class="bg-card rounded-lg shadow p-10 text-center">
      <Server class="w-10 h-10 text-muted-foreground/50 mx-auto mb-3" />
      <h2 class="text-lg font-medium text-foreground">No compute connected yet</h2>
      <p class="text-sm text-muted-foreground mt-1 max-w-md mx-auto">
        Machines appear here automatically once the Xinity daemon is running on them.
      </p>
    </div>
  {:else}
    <!-- Compute totals -->
    <div class="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-4 compact:gap-2 mb-6 compact:mb-3">
      <div class="bg-card rounded-lg shadow p-4 compact:p-3">
        <p class="text-xs text-muted-foreground mb-1 flex items-center gap-1"><Server class="w-3.5 h-3.5" /> Machines</p>
        <p class="text-2xl font-bold">
          {overview.totals.machinesOnline}<span class="text-base font-medium text-muted-foreground">/{overview.totals.machinesTotal}</span>
        </p>
        <p class="text-xs {overview.totals.machinesOnline === overview.totals.machinesTotal ? 'text-success' : 'text-warning'} mt-1">
          {overview.totals.machinesOnline === overview.totals.machinesTotal ? "all online" : "online"}
        </p>
      </div>
      <div class="bg-card rounded-lg shadow p-4 compact:p-3">
        <p class="text-xs text-muted-foreground mb-1 flex items-center gap-1"><Cpu class="w-3.5 h-3.5" /> GPUs</p>
        <p class="text-2xl font-bold">{overview.totals.gpuCount}</p>
        <p class="text-xs text-muted-foreground mt-1">across all nodes</p>
      </div>
      {#if avgUtilization !== null}
        <div class="bg-card rounded-lg shadow p-4 compact:p-3">
          <p class="text-xs text-muted-foreground mb-1 flex items-center gap-1"><Gauge class="w-3.5 h-3.5" /> Compute load</p>
          <p class="text-2xl font-bold">
            <AnimatedNumber value={avgUtilization} format={(v) => `${Math.round(v)}%`} />
          </p>
          <p class="text-xs text-muted-foreground mt-1">right now</p>
        </div>
      {/if}
      <div class="bg-card rounded-lg shadow p-4 compact:p-3">
        <p class="text-xs text-muted-foreground mb-1 flex items-center gap-1"><ArrowRightLeft class="w-3.5 h-3.5" /> Tokens</p>
        <p class="text-2xl font-bold">
          <AnimatedNumber value={overview.totals.inputTokens + overview.totals.outputTokens} format={formatTokens} />
        </p>
        <p class="text-xs text-muted-foreground mt-1">
          {formatTokens(overview.totals.inputTokens)} in · {formatTokens(overview.totals.outputTokens)} out
        </p>
      </div>
      {#if totalEnergyWh !== null}
        <div class="bg-card rounded-lg shadow p-4 compact:p-3">
          <p class="text-xs text-muted-foreground mb-1 flex items-center gap-1"><Zap class="w-3.5 h-3.5" /> Energy</p>
          <p class="text-2xl font-bold">~ <AnimatedNumber value={totalEnergyWh} format={formatEnergy} /></p>
          <p class="text-xs text-muted-foreground mt-1">since daemon start</p>
        </div>
      {/if}
      <div class="bg-card rounded-lg shadow p-4 compact:p-3">
        <p class="text-xs text-muted-foreground mb-1 flex items-center gap-1"><CircleCheck class="w-3.5 h-3.5" /> Success</p>
        <p class="text-2xl font-bold">
          {#if successRate === null}
            <span class="text-muted-foreground/50">--</span>
          {:else}
            <AnimatedNumber value={successRate} format={formatPercent} />
          {/if}
        </p>
        <p class="text-xs text-muted-foreground mt-1">
          {formatTokens(overview.totals.requests)} requests
        </p>
      </div>
    </div>

    <!-- Activity -->
    <div class="bg-card rounded-lg shadow p-5 compact:p-3 mb-6 compact:mb-3">
      <h2 class="text-lg font-medium mb-4 compact:mb-2">Activity <span class="text-sm font-normal text-muted-foreground">tokens per {history?.bucketUnit ?? "hour"}, by machine · last {rangeLabel}</span></h2>
      <ActivityChart history={history ?? { rangeHours: 24, bucketUnit: "hour", bucketSeconds: 3600, buckets: [], series: [] }} {nodeNames} />
    </div>

    <!-- Machines -->
    <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 compact:gap-2">
      {#each sortedNodes as node (node.id)}
        <MachineCard
          {node}
          {rangeLabel}
          metrics={liveByNodeId.get(node.id) ?? null}
          interconnect={interconnectOfNode(overview.interconnect, node.id, (id) => nodeNames.get(id) ?? id)}
          onRemove={requestRemoveNode}
        />
      {/each}
    </div>
  {/if}
</div>

<ConfirmDialog
  bind:open={removeDialogOpen}
  title="Remove Compute Node"
  description="Are you sure you want to remove {nodeToRemove?.machineName ?? nodeToRemove?.host ?? 'this node'}? It will no longer appear in the dashboard. If its daemon connects again, it reappears."
  confirmLabel="Remove"
  onConfirm={() => void confirmRemoveNode()}
  onCancel={() => (nodeToRemove = null)}
/>

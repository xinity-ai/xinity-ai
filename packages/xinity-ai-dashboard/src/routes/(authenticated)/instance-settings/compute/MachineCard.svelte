<script lang="ts">
  import type { NodeInterconnect, NodeSummary } from "$lib/compute/format";
  import UtilizationRing from "./UtilizationRing.svelte";
  import AnimatedNumber from "./AnimatedNumber.svelte";
  import { humanDate } from "$lib/util";
  import { formatTokens, formatPercent, formatEnergy, formatRelativeTime, gpuSummary, totalVramGb } from "$lib/compute/format";
  import { Zap, ArrowRightLeft, CircleCheck, Trash2, Cpu, Lock, MemoryStick, Cable, TriangleAlert, Info } from "@lucide/svelte";
  import { experimentalGpuVendors, GPU_VENDOR_SUPPORT } from "common-env/model-catalog";
  import { GROUP_MEMBER_FEATURE } from "common-env/node-coupling";

  let { node, rangeLabel, metrics = null, interconnect, onRemove }: {
    node: NodeSummary;
    rangeLabel: string;
    metrics?: { utilizationAvg: number; energyWh: number } | null;
    interconnect: NodeInterconnect;
    onRemove: (node: NodeSummary) => void;
  } = $props();

  const successRate = $derived(
    node.usage.requests > 0
      ? ((node.usage.requests - node.usage.failedRequests) / node.usage.requests) * 100
      : null,
  );
  const vramGb = $derived(totalVramGb(node.gpus));
  const experimentalVendorLabels = $derived(experimentalGpuVendors(node.gpus).map((vendor) => GPU_VENDOR_SUPPORT[vendor].label));
  const drivers = $derived(Object.entries(node.driverVersions));
  const servesCoupled = $derived(node.driverFeatures.vllm?.includes(GROUP_MEMBER_FEATURE) ?? false);
  const lastSeen = $derived(formatRelativeTime(node.lastSeenMs, Date.now()));
  const shortName = (model: NodeSummary["models"][number]) => model.name.split("/").pop();
  const groupPeers = (model: NodeSummary["models"][number]) => model.groupMachines.filter((machine) => machine.nodeId !== node.id).map((machine) => machine.name);
  const lifecycleBadge: Record<string, string> = {
    ready: "bg-muted text-foreground",
    downloading: "bg-xinity-purple/10 text-xinity-purple animate-pulse",
    installing: "bg-xinity-purple/10 text-xinity-purple animate-pulse",
    failed: "bg-destructive/10 text-destructive",
  };
</script>

<div class="bg-card rounded-lg shadow p-5 compact:p-3 flex flex-col gap-4 {node.online ? '' : 'opacity-60'}" data-testid="machine-card">
  <div class="flex items-start justify-between gap-2">
    <div class="min-w-0">
      <div class="flex items-center gap-2">
        <span class="relative flex h-2.5 w-2.5 shrink-0" title={node.online ? "Online" : "Offline"}>
          {#if node.online}
            <span class="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-success opacity-60"></span>
            <span class="relative inline-flex rounded-full h-2.5 w-2.5 bg-success"></span>
          {:else}
            <span class="relative inline-flex rounded-full h-2.5 w-2.5 bg-muted-foreground/40"></span>
          {/if}
        </span>
        <h3 class="font-semibold text-foreground truncate">{node.machineName ?? node.host}</h3>
        {#if experimentalVendorLabels.length > 0}
          <span
            class="shrink-0 rounded-full px-2 py-0.5 text-xs font-medium bg-warning/10 text-warning"
            title="{experimentalVendorLabels.join(" and ")} GPU support is experimental and not thoroughly tested"
          >Experimental</span>
        {/if}
      </div>
      <p class="text-xs text-muted-foreground mt-0.5 truncate" title={gpuSummary(node.gpus)}>
        {node.machineName ? `${node.host} · ` : ""}{gpuSummary(node.gpus) || `${node.gpuCount || "no"} GPU`}
      </p>
    </div>
    <div class="flex items-center gap-2 shrink-0">
      {#if !node.online}
        <span class="text-xs text-muted-foreground whitespace-nowrap">offline</span>
        <button
          type="button"
          title="Remove node"
          onclick={() => onRemove(node)}
          class="text-muted-foreground hover:text-destructive transition-colors cursor-pointer p-1 -m-1 rounded"
        >
          <Trash2 class="w-4 h-4" />
        </button>
      {/if}
    </div>
  </div>

  {#if node.online && metrics !== null}
    <div class="flex items-center gap-4">
      <UtilizationRing value={metrics.utilizationAvg} />
      <div class="flex-1 min-w-0 text-sm text-muted-foreground">
        <p class="font-medium text-foreground">
          ~ <AnimatedNumber value={metrics.energyWh} format={formatEnergy} />
        </p>
        <p class="text-[10px] uppercase tracking-wide text-muted-foreground mt-0.5 flex items-center gap-1">
          <Zap class="w-3 h-3 text-xinity-coral" />energy since daemon start
        </p>
      </div>
    </div>
  {/if}

  <div class="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
    <div class="flex items-center gap-1.5 text-muted-foreground" title="{node.usage.inputTokens.toLocaleString()} input / {node.usage.outputTokens.toLocaleString()} output tokens">
      <ArrowRightLeft class="w-3.5 h-3.5 text-xinity-purple shrink-0" />
      <span>
        <AnimatedNumber value={node.usage.inputTokens} format={formatTokens} /> in ·
        <AnimatedNumber value={node.usage.outputTokens} format={formatTokens} /> out
      </span>
    </div>
    <div class="flex items-center gap-1.5 text-muted-foreground col-span-2" title="Successful requests in the selected range">
      <CircleCheck class="w-3.5 h-3.5 {successRate === null ? 'text-muted-foreground/50' : successRate < 95 ? 'text-warning' : 'text-success'} shrink-0" />
      {#if successRate === null}
        <span class="text-muted-foreground">no requests yet</span>
      {:else}
        <span>{formatPercent(successRate)} of <AnimatedNumber value={node.usage.requests} format={formatTokens} /> requests</span>
      {/if}
    </div>
  </div>

  <div class="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 border-t border-border text-xs text-muted-foreground">
    {#if vramGb !== null}
      <span class="inline-flex items-center gap-1" title="Total VRAM reported across {node.gpus.length} GPU{node.gpus.length === 1 ? '' : 's'}">
        <MemoryStick class="w-3 h-3 text-xinity-magenta shrink-0" />{vramGb} GB VRAM
      </span>
    {/if}
    {#each drivers as [driver, version]}
      <span class="inline-flex items-center gap-1">
        <Cpu class="w-3 h-3 text-xinity-purple shrink-0" />
        <span class="font-medium text-foreground">{driver}</span>
        <span class="font-mono" title={version}>{version.split("+")[0]}</span>
        {#each (node.driverFeatures[driver] ?? []).filter((feature) => feature !== GROUP_MEMBER_FEATURE) as feature}
          <span class="rounded bg-muted px-1 py-px text-[10px] uppercase tracking-wide text-muted-foreground">{feature}</span>
        {/each}
      </span>
    {/each}
    {#if drivers.length === 0}
      <span class="text-muted-foreground">no drivers reported</span>
    {/if}
    {#if node.tls}
      <span class="inline-flex items-center gap-1" title="This node serves traffic over TLS">
        <Lock class="w-3 h-3 text-success shrink-0" />TLS
      </span>
    {/if}
    <span class="ml-auto whitespace-nowrap" title="First seen {humanDate(new Date(node.firstSeenMs))}">
      seen {lastSeen}
    </span>
  </div>

  {#if interconnect.coupledWith.length > 0 || interconnect.issues.length > 0}
    <div class="flex flex-col gap-1 pt-1 border-t border-border text-xs">
      {#if interconnect.coupledWith.length > 0}
        <span
          class="inline-flex items-center gap-1 text-muted-foreground"
          title={servesCoupled ? "Can serve a model together with the machines it is coupled with" : undefined}
        >
          <Cable class="w-3 h-3 text-xinity-purple shrink-0" />Coupled with {interconnect.coupledWith.join(", ")}
        </span>
        {#if !servesCoupled}
          <span class="inline-flex items-start gap-1 text-warning">
            <TriangleAlert class="w-3 h-3 mt-px shrink-0" />Can't serve a model with the machines it is coupled with: needs RDMA devices, and Docker as root when models run in Docker
          </span>
        {/if}
      {/if}
      {#each interconnect.issues as issue}
        <span class="inline-flex items-start gap-1 text-warning">
          <TriangleAlert class="w-3 h-3 mt-px shrink-0" />{issue.text}
          <a href={issue.docsUrl} target="_blank" rel="noopener noreferrer" title="How to fix this" aria-label="How to fix this" class="text-muted-foreground hover:text-warning">
            <Info class="w-3 h-3 mt-px shrink-0" />
          </a>
        </span>
      {/each}
    </div>
  {/if}

  {#if node.models.length > 0}
    <div class="flex flex-wrap gap-1.5 pt-1 border-t border-border">
      {#each node.models as model}
        <span
          class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium {lifecycleBadge[model.lifecycleState ?? 'ready'] ?? lifecycleBadge.ready}"
          title="{model.name} ({model.driver}){model.lifecycleState && model.lifecycleState !== 'ready' ? ` · ${model.lifecycleState}` : ''}"
        >
          {shortName(model)}
          {#if groupPeers(model).length > 0}
            <Cable class="w-3 h-3 ml-1 shrink-0 opacity-70" aria-hidden="true" />
            <span class="ml-0.5 opacity-70">with {groupPeers(model).join(", ")}</span>
          {/if}
        </span>
      {/each}
    </div>
  {/if}
</div>

<script lang="ts">
  import { onMount } from "svelte";
  import { orpc } from "$lib/orpc/orpc-client";
  import type { ComputeOverview } from "$lib/compute/format";
  import MeshGraph from "../MeshGraph.svelte";
  import { Network } from "@lucide/svelte";
  import { MESH_DOCS_URL } from "common-env/node-mesh";

  const POLL_INTERVAL_MS = 12_000;

  let overview = $state<ComputeOverview | null>(null);
  let loading = $state(true);

  async function refresh() {
    try {
      const [error, result] = await orpc.compute.overview({ rangeHours: 24 });
      if (!error && result) {
        overview = result;
      }
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) {
        void refresh();
      }
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  });

  const nodeNames = $derived(new Map(overview?.nodes.map((n) => [n.id, n.machineName ?? n.host]) ?? []));
  const oneSidedLinks = $derived(overview?.mesh.links.filter(({ mutual }) => !mutual).length ?? 0);
  const couplings = $derived(overview?.interconnect.couplings ?? []);
</script>

<svelte:head>
  <title>Mesh · Xinity</title>
</svelte:head>

<div>
  <p class="text-sm text-muted-foreground mb-6 compact:mb-3">
    Machines that reach each other over the mesh network, and the machines coupled by cable. Each colored outline is a set of machines that all reach each other.
    Traffic between mesh members is neither authenticated nor encrypted, so the mesh network
    <a href={MESH_DOCS_URL} target="_blank" rel="noopener noreferrer" class="underline hover:text-foreground">must stay private</a>.
  </p>

  {#if loading}
    <div class="bg-card rounded-lg shadow h-[36rem] animate-pulse"></div>
  {:else if !overview || (overview.mesh.members.length === 0 && couplings.length === 0)}
    <div class="bg-card rounded-lg shadow p-10 text-center">
      <Network class="w-10 h-10 text-muted-foreground/50 mx-auto mb-3" />
      <h2 class="text-lg font-medium text-foreground">No machine is in a mesh or coupled</h2>
      <p class="text-sm text-muted-foreground mt-1 max-w-md mx-auto">
        Machines appear here once their daemon has a mesh network configured, or once they are coupled by cable.
      </p>
    </div>
  {:else}
    <div class="bg-card rounded-lg shadow p-5 compact:p-3">
      <p class="text-sm text-muted-foreground mb-3">
        {overview.mesh.members.length} mesh members · {overview.mesh.meshes.length} meshes · {couplings.length} {couplings.length === 1 ? "coupling" : "couplings"}
        {#if oneSidedLinks > 0}
          · <span class="text-warning">{oneSidedLinks} {oneSidedLinks === 1 ? "link" : "links"} reached from one side only</span>
        {/if}
      </p>
      <MeshGraph mesh={overview.mesh} {couplings} {nodeNames} class="h-[36rem]" />
    </div>
  {/if}
</div>
